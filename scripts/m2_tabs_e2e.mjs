#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// M2 multi-tab end-to-end test:
//   - list_tabs / switch_tab are exposed in the tool schema
//   - the task starts controlling the first opened tab (页面A, index 0)
//   - list_tabs returns both open http(s) tabs with index/title/url/controlled
//   - switch_tab re-attaches CDP to another already-open tab and returns its
//     snapshot; read_page on that tab sees 页面B's content
//   - the model can go back to 页面A and compare; all steps are read-only audit
//     records and no confirmation card is shown
//
// Usage: node scripts/m2_tabs_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m2_tabs_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18803;
const LLM_PORT = 18804;
const DEBUG_PORT = 19538;
const URL_A = `http://127.0.0.1:${SITE_PORT}/a.html`;
const URL_B = `http://127.0.0.1:${SITE_PORT}/b.html`;

const log = (...args) => console.log('[m2-tabs-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PAGE_A = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>页面A</title></head>
<body><h1>商品 A 详情</h1><p>商品A 价格 ¥100，次日达。</p>
<a href="/b.html">去页面B</a></body></html>`;

const PAGE_B = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>页面B</title></head>
<body><h1>商品 B 详情</h1><p>商品B 价格 ¥200，三日达。</p>
<a href="/a.html">去页面A</a></body></html>`;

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
            id: 'chatcmpl-m2-tabs',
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

        // Resolve tab indices from the list_tabs result recorded earlier.
        const listResult = () => {
          try {
            return JSON.parse(String(toolMsgs[0].content || '{}'));
          } catch (e) {
            return {};
          }
        };
        const indexOf = (suffix) => {
          const tabs = listResult().tabs || [];
          const found = tabs.find((t) => String(t.url || '').endsWith(suffix));
          return found ? found.index : -1;
        };

        if (toolMsgs.length === 0) {
          callTool('list_tabs', {});
          return;
        }
        if (toolMsgs.length === 1) {
          callTool('switch_tab', {index: indexOf('/a.html')});
          return;
        }
        if (toolMsgs.length === 2) {
          callTool('read_page', {});
          return;
        }
        if (toolMsgs.length === 3) {
          callTool('switch_tab', {index: indexOf('/b.html')});
          return;
        }
        if (toolMsgs.length === 4) {
          callTool('read_page', {});
          return;
        }
        respond({role: 'assistant', content: '多标签比较完成：A与B'}, 'stop');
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

const READ_STATE = `(() => {
  const status = (document.querySelector('#status') || {}).textContent || '';
  const conclusion = (document.querySelector('#conclusion') || {}).textContent || '';
  const card = document.querySelector('#conclusion-card');
  const confirmCard = document.querySelector('#confirm-card');
  const pending = confirmCard && !confirmCard.hidden;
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
  const userDataDir = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m2-tabs-')); process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} }); return d; })();

  log('launching chrome with profile', userDataDir);
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`,
    URL_A,
    URL_B,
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
    // Let both tabs commit before the task starts.
    for (let i = 0; i < 40; i++) {
      const list = await (await fetch(
          `http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
      const pages = list.filter((x) =>
          x.type === 'page' &&
          x.url.startsWith(`http://127.0.0.1:${SITE_PORT}/`));
      const urls = pages.map((p) => p.url).sort();
      if (urls.length === 2 && urls[0] === URL_A && urls[1] === URL_B) {
        break;
      }
      await sleep(250);
    }
    // Opening the agent tab makes it the active tab; the task then attaches
    // to the first normal tab (tab A, index 0).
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

    await cdp.evaluate(`(() => {
      document.querySelector('#tab-task').click();
      const el = document.querySelector('#intent');
      el.value = '比较我已经打开的两个页面';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#start').click();
      return true;
    })()`);
    let snap = null;
    for (let i = 0; i < 200; i++) {
      await sleep(300);
      snap = await cdp.evaluate(READ_STATE);
      if (snap.status === '已完成' || snap.status === '失败' ||
          snap.status === '已取消') {
        break;
      }
    }
    log(`status=${snap.status} conclusion=${(snap.conclusion || '').slice(0, 60)}`);
    log(`trace=${snap.traceItems.map((t) => `${t.kind}:${t.title}`).join(' | ')}`);
    log(`audit=${snap.auditItems.map((a) => a.summary).join(' | ')}`);

    // ---- 1) Tool schema ----
    const toolNames = ((calls[0] || {}).tools || []).map(
        (t) => t.function && t.function.name);
    check('tool schema exposes list_tabs and switch_tab',
          toolNames.includes('list_tabs') && toolNames.includes('switch_tab'),
          JSON.stringify(toolNames));

    // ---- 2) list_tabs result ----
    const msgs = calls.length ?
        (calls[calls.length - 1].messages || []).filter(
            (m) => m.role === 'tool') : [];
    const toolContent = (i) => {
      try {
        return JSON.parse(String((msgs[i] || {}).content || '{}'));
      } catch (e) {
        return {};
      }
    };
    const listed = toolContent(0);
    const tabs = listed.tabs || [];
    const tabA = tabs.find((t) => String(t.url).endsWith('/a.html'));
    const tabB = tabs.find((t) => String(t.url).endsWith('/b.html'));
    check('list_tabs reports both open http(s) tabs with title/url/controlled',
          tabs.length === 2 && Boolean(tabA) && Boolean(tabB) &&
          tabA.title === '页面A' && tabB.title === '页面B' &&
          tabA.controlled === true && tabB.controlled === false &&
          tabB.index === tabA.index + 1,
          JSON.stringify(tabs));
    check('task starts controlling the first tab (页面A at index 0)',
          tabA && tabA.index === 0 && listed.controlled_index === 0,
          JSON.stringify({controlled_index: listed.controlled_index}));

    // ---- 3) Switching tabs returns each page's snapshot ----
    const snapA = toolContent(1);
    const readA = toolContent(2);
    const snapB = toolContent(3);
    const readB = toolContent(4);
    check('switch_tab returns a snapshot of 页面A',
          snapA.ok === true && snapA.tab_index === 0 &&
          /\/a\.html$/.test(snapA.url || '') && snapA.title === '页面A' &&
          /商品A 价格/.test(snapA.text || ''),
          JSON.stringify({index: snapA.tab_index, title: snapA.title}));
    check('switch_tab re-attaches to 页面B and returns its snapshot for reading',
          snapB.ok === true && snapB.tab_index === 1 &&
          /\/b\.html$/.test(snapB.url || '') && snapB.title === '页面B' &&
          /商品B 价格 ¥200/.test(snapB.text || '') &&
          readB.title === '页面B' && /商品B 价格 ¥200/.test(readB.text || '') &&
          readA.title === '页面A' && /商品A 价格 ¥100/.test(readA.text || ''),
          JSON.stringify({
            b: [snapB.tab_index, snapB.title, /商品B/.test(snapB.text || '')],
            readB: [readB.title, /商品B/.test(readB.text || '')],
          }));

    // ---- 4) Task outcome, trace and read-only audit ----
    check('task completes with a cross-tab conclusion and no confirmation card',
          snap.status === '已完成' && !snap.pending &&
          /多标签比较完成/.test(snap.conclusion),
          JSON.stringify({status: snap.status, conclusion: snap.conclusion}));
    const actionTitles = snap.traceItems.filter(
        (t) => t.kind === 'action').map((t) => t.title);
    const countOf = (name) => actionTitles.filter((t) => t === name).length;
    check('trace records list_tabs once, switch_tab twice and read_page twice',
          countOf('list_tabs') === 1 && countOf('switch_tab') === 2 &&
          countOf('read_page') === 2 &&
          snap.traceItems.some((t) => t.kind === 'action' &&
              t.title === 'switch_tab' && /#1 页面B/.test(t.detail)),
          JSON.stringify(actionTitles));
    const audits = snap.auditItems.map((a) => JSON.parse(a.body));
    check('all multi-tab steps are allowed read-only audit records',
          audits.length === 5 &&
          audits.every((r) => r.decision === 'allow' && r.risk === 'read' &&
              r.type === 'read_page'),
          JSON.stringify(audits.map((r) => [r.type, r.risk, r.decision])));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m2-tabs-e2e] ERROR', e);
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
