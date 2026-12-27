#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// M2 per-tab rollback points end-to-end test:
//   - a single task fills tab A (页面A), opens tab B (页面B) via open_tab,
//     fills B, then switches back to A
//   - after the task the undo button reports only A's rollback points (1, not
//     2): rollback points are bound to the tab they were recorded on
//   - clicking undo restores A's field to A's previous value (not B's), leaves
//     B's write untouched, and hides the undo row (A has 0 points left)
//   - asking for undo again on A does not consume B's rollback point
//
// Usage: node scripts/m2_tabundo_e2e.mjs
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.ZSUBERA_CHROME ||
    path.join(REPO, 'chromium', 'src', 'out', 'Agent', 'chrome.exe');
const AGENTD = process.env.ZSUBERA_AGENTD_PATH ||
    path.join(REPO, 'agentd', 'target', 'release', 'agentd.exe');
const POLICY = path.join(REPO, 'policy.toml');
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m2_tabundo_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18809;
const LLM_PORT = 18810;
const DEBUG_PORT = 19541;
const URL_A = `http://127.0.0.1:${SITE_PORT}/a.html`;
const URL_B = `http://127.0.0.1:${SITE_PORT}/b.html`;

const log = (...args) => console.log('[m2-tabundo-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PAGE_A = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>页面A</title></head>
<body><h1>页面A</h1><p>页面A正文</p>
<input id="q" value="A初始"></body></html>`;

const PAGE_B = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>页面B</title></head>
<body><h1>页面B</h1><p>页面B正文</p>
<input id="q" value="B初始"></body></html>`;

function startSiteServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const pathname = new URL(req.url, 'http://x').pathname;
      if (pathname === '/a.html' || pathname === '/') {
        res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
        res.end(PAGE_A);
        return;
      }
      if (pathname === '/b.html') {
        res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
        res.end(PAGE_B);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    server.listen(SITE_PORT, '127.0.0.1', () => resolve(server));
  });
}

function startFakeLlm() {
  const calls = [];
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) {
        res.writeHead(404);
        res.end();
        return;
      }
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        let parsed = {};
        try {
          parsed = JSON.parse(body);
        } catch (e) {}
        calls.push(parsed);
        const messages = parsed.messages || [];
        const toolMsgs = messages.filter((m) => m.role === 'tool');
        const respond = (message, finishReason) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-m2-tabundo',
            object: 'chat.completion',
            choices: [{index: 0, message, finish_reason: finishReason}],
          }));
        };
        const callTool = (name, args) => respond(
            {
              role: 'assistant',
              content: '',
              tool_calls: [{
                id: `call_${name}_${toolMsgs.length}`,
                type: 'function',
                function: {name, arguments: JSON.stringify(args || {})},
              }],
            },
            'tool_calls');
        const listResult = (i) => {
          try {
            return JSON.parse(String(toolMsgs[i].content || '{}'));
          } catch (e) {
            return {};
          }
        };

        if (toolMsgs.length === 0) {
          callTool('fill', {selector: '#q', value: 'A写入'});
          return;
        }
        if (toolMsgs.length === 1) {
          callTool('open_tab', {url: URL_B});
          return;
        }
        if (toolMsgs.length === 2) {
          callTool('fill', {selector: '#q', value: 'B写入'});
          return;
        }
        if (toolMsgs.length === 3) {
          callTool('list_tabs', {});
          return;
        }
        if (toolMsgs.length === 4) {
          const tabs = listResult(3).tabs || [];
          const tabA = tabs.find((t) => String(t.url).endsWith('/a.html'));
          callTool('switch_tab', {index: tabA ? tabA.index : -1});
          return;
        }
        if (toolMsgs.length === 5) {
          callTool('read_page', {});
          return;
        }
        respond({role: 'assistant', content: '跨标签页写入完成'}, 'stop');
      });
    });
    server.listen(LLM_PORT, '127.0.0.1', () => resolve({server, calls}));
  });
}

async function waitForDebugger() {
  for (let i = 0; i < 80; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
      if (res.ok) {
        return;
      }
    } catch (e) {
      // not up yet
    }
    await sleep(500);
  }
  throw new Error('Chrome DevTools endpoint did not come up');
}

class CdpConnection {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
  }
  async open() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, {once: true});
      this.ws.addEventListener('error', () => reject(new Error('ws error')), {
        once: true,
      });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const {resolve, reject} = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) {
          reject(new Error(JSON.stringify(msg.error)));
        } else {
          resolve(msg.result);
        }
      }
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, {resolve, reject});
      this.ws.send(JSON.stringify({id, method, params}));
    });
  }
  async evaluate(expression) {
    const out = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (out.exceptionDetails) {
      throw new Error('evaluate failed: ' +
                      JSON.stringify(out.exceptionDetails).slice(0, 400));
    }
    return out.result ? out.result.value : undefined;
  }
  close() {
    this.ws.close();
  }
}

async function findTarget(suffix) {
  const list = await (await fetch(
      `http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
  return list.find((x) =>
      x.type === 'page' && String(x.url || '').endsWith(suffix));
}

async function evalOnPage(suffix, expr) {
  const target = await findTarget(suffix);
  if (!target) {
    return null;
  }
  const pageCdp = new CdpConnection(target.webSocketDebuggerUrl);
  await pageCdp.open();
  try {
    return await pageCdp.evaluate(expr);
  } finally {
    pageCdp.close();
  }
}

const READ_STATE = `(() => {
  const status = (document.querySelector('#status') || {}).textContent || '';
  const conclusion = (document.querySelector('#conclusion') || {}).textContent || '';
  const card = document.querySelector('#conclusion-card');
  const confirmCard = document.querySelector('#confirm-card');
  const pending = confirmCard && !confirmCard.hidden;
  const undoRow = document.querySelector('#undo-row');
  const undoBtn = document.querySelector('#undo-write');
  const traceItems = Array.from(document.querySelectorAll('#trace li')).map(li => ({
    kind: (li.querySelector('.kind') || {}).textContent || '',
    title: (li.querySelector('summary span:last-child') || {}).textContent || '',
    detail: (li.querySelector('pre') || {}).textContent || '',
  }));
  const auditItems = Array.from(document.querySelectorAll('#audit > li')).map(li => ({
    summary: (li.querySelector('summary') || {}).textContent || '',
    body: (li.querySelector('pre') || {}).textContent || '',
  }));
  return {
    status, conclusion, conclusionShown: card ? !card.hidden : false,
    pending, traceItems, auditItems,
    undo: {
      rowShown: undoRow ? !undoRow.hidden : false,
      text: undoBtn ? undoBtn.textContent : '',
      disabled: undoBtn ? undoBtn.disabled : true,
    },
  };
})()`;

async function main() {
  if (!fs.existsSync(CHROME)) {
    throw new Error('chrome.exe not found: ' + CHROME);
  }
  if (!fs.existsSync(AGENTD)) {
    throw new Error('agentd.exe not found: ' + AGENTD);
  }
  const siteServer = await startSiteServer();
  const {server: llmServer, calls} = await startFakeLlm();
  const userDataDir = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m2-tabundo-')); process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} }); return d; })();

  log('launching chrome with profile', userDataDir);
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`,
    URL_A,
  ], {
    env: {
      ...process.env,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'e2e-test-key',
      ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: AGENTD,
      ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
    },
    stdio: 'ignore',
  });

  let exitCode = 1;
  let cdp = null;
  try {
    await waitForDebugger();
    for (let i = 0; i < 40; i++) {
      const t = await findTarget('/a.html');
      if (t) {
        break;
      }
      await sleep(250);
    }
    const targetRes = await fetch(
        `http://127.0.0.1:${DEBUG_PORT}/json/new?` +
        encodeURIComponent('chrome://agent/'),
        {method: 'PUT'});
    if (!targetRes.ok) {
      throw new Error('failed to open chrome://agent tab: ' + targetRes.status);
    }
    const target = await targetRes.json();
    await sleep(800);
    cdp = new CdpConnection(target.webSocketDebuggerUrl);
    await cdp.open();
    await cdp.send('Runtime.enable');
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await cdp.evaluate(
          `Boolean(document.querySelector('#intent')) && ` +
          `typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) {
        break;
      }
      await sleep(500);
    }
    if (!ready) {
      throw new Error('chrome://agent WebUI did not become ready');
    }

    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok), extra});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    const pageValue = async (suffix) => JSON.parse(await evalOnPage(
        suffix, `JSON.stringify({q: document.querySelector('#q').value})`));

    await cdp.evaluate(`(() => {
      document.querySelector('#tab-task').click();
      const el = document.querySelector('#intent');
      el.value = '在页面A与页面B分别写入，然后回到页面A并只撤销页面A的写入';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#start').click();
      return true;
    })()`);
    let snap = null;
    for (let i = 0; i < 250; i++) {
      await sleep(300);
      snap = await cdp.evaluate(READ_STATE);
      if (snap.status === '已完成' || snap.status === '失败' ||
          snap.status === '已取消') {
        break;
      }
    }
    log(`status=${snap.status} conclusion=${(snap.conclusion || '').slice(0, 60)}`);
    log(`trace=${snap.traceItems.map((t) => `${t.kind}:${t.title}`).join(' | ')}`);
    log(`undo=${JSON.stringify(snap.undo)}`);
    const audit = snap.auditItems.map((a) => JSON.parse(a.body));

    // ---- 1) Task outcome: two same-site fills, cross-tab read-only steps ----
    check('task completes with two fills across tabs',
          snap.status === '已完成' && !snap.pending &&
          /跨标签页写入完成/.test(snap.conclusion) &&
          audit.filter((r) => r.type === 'fill' && r.decision === 'allow' &&
              r.risk === 'write_same_site').length === 2,
          JSON.stringify(audit.map((r) => [r.type, r.risk, r.decision])));

    const finalMsgs = calls.length ?
        (calls[calls.length - 1].messages || []).filter(
            (m) => m.role === 'tool') : [];
    const toolContent = (i) => {
      try {
        return JSON.parse(String((finalMsgs[i] || {}).content || '{}'));
      } catch (e) {
        return {};
      }
    };
    const opened = toolContent(1);
    const readBack = toolContent(5);
    check('writes landed in their own tabs and control returned to 页面A',
          opened.opened_new_tab === true && opened.title === '页面B' &&
          readBack.title === '页面A' &&
          (await pageValue('/a.html')).q === 'A写入' &&
          (await pageValue('/b.html')).q === 'B写入',
          JSON.stringify({a: (await pageValue('/a.html')).q,
                          b: (await pageValue('/b.html')).q}));

    // ---- 2) Rollback points are per tab: only A's entry counts ----
    check('undo button counts only the controlled tab (1, not 2)',
          snap.undo.rowShown && !snap.undo.disabled &&
          /（1）/.test(snap.undo.text || ''),
          JSON.stringify(snap.undo));

    // ---- 3) Undo restores A's own previous value, not B's ----
    await cdp.evaluate(
        `(() => { document.querySelector('#undo-write').click(); return true; })()`);
    let afterUndo = null;
    let aAfter = null;
    let bAfter = null;
    for (let i = 0; i < 40; i++) {
      await sleep(200);
      afterUndo = await cdp.evaluate(READ_STATE);
      aAfter = await pageValue('/a.html');
      bAfter = await pageValue('/b.html');
      if (aAfter.q === 'A初始' &&
          afterUndo.traceItems.some((t) => t.kind === 'undo' &&
              /已撤销上一步写入/.test(t.title))) {
        break;
      }
    }
    check('undo restores 页面A to A初始 (not B初始) and leaves 页面B untouched',
          aAfter.q === 'A初始' && bAfter.q === 'B写入' &&
          afterUndo.traceItems.some((t) => t.kind === 'undo' &&
              /已撤销上一步写入/.test(t.title) && /selector=#q/.test(t.detail) &&
              /tool=fill/.test(t.detail)),
          JSON.stringify({a: aAfter.q, b: bAfter.q}));
    check('undo row hides once 页面A has no rollback points left',
          !afterUndo.undo.rowShown && /（0）|^撤销/.test(afterUndo.undo.text || ''),
          JSON.stringify(afterUndo.undo));

    // ---- 4) Further undo on A does not consume 页面B's rollback point ----
    await cdp.evaluate(`(() => { chrome.send('undoWrite'); return true; })()`);
    await sleep(700);
    const exhausted = await cdp.evaluate(READ_STATE);
    const aFinal = await pageValue('/a.html');
    const bFinal = await pageValue('/b.html');
    check('undo on 页面A with no points left reports it and keeps 页面B rollback intact',
          exhausted.traceItems.some((t) => t.kind === 'undo' &&
              /没有可撤销的写入/.test(t.title)) &&
          aFinal.q === 'A初始' && bFinal.q === 'B写入' &&
          !exhausted.undo.rowShown,
          JSON.stringify({a: aFinal.q, b: bFinal.q}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m2-tabundo-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    try {
      if (cdp) {
        cdp.close();
      }
    } catch (e) {}
    try {
      chrome.kill();
    } catch (e) {}
    siteServer.close();
    llmServer.close();
    await sleep(500);
  }
  process.exit(exitCode);
}

main();
