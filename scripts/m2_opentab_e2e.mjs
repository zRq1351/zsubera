#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// M2 open_tab end-to-end test:
//   - open_tab is exposed in the tool schema
//   - open_tab creates a new foreground tab next to the controlled one, loads
//     the URL, moves control there and returns that page's snapshot
//   - the original tab is NOT navigated away (still shows 起始页)
//   - list_tabs sees both tabs with the new one controlled; switch_tab goes
//     back to the original tab; read_page sees its content
//   - all steps are read-only audit records (navigate + read_page, allow/read)
//
// Usage: node scripts/m2_opentab_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m2_opentab_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18807;
const LLM_PORT = 18808;
const DEBUG_PORT = 19540;
const START_URL = `http://127.0.0.1:${SITE_PORT}/start.html`;
const URL_B = `http://127.0.0.1:${SITE_PORT}/b.html`;

const log = (...args) => console.log('[m2-opentab-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const START_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>起始页</title></head>
<body><h1>起始页</h1><p>起始页正文：这里是用户的原始标签页。</p>
<a href="/b.html">去页面B</a></body></html>`;

const PAGE_B = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>页面B</title></head>
<body><h1>商品 B 详情</h1><p>商品B 价格 ¥200，三日达。</p></body></html>`;

function startSiteServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const pathname = new URL(req.url, 'http://x').pathname;
      if (pathname === '/start.html' || pathname === '/') {
        res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
        res.end(START_HTML);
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
            id: 'chatcmpl-m2-opentab',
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
          callTool('open_tab', {url: URL_B});
          return;
        }
        if (toolMsgs.length === 1) {
          callTool('list_tabs', {});
          return;
        }
        if (toolMsgs.length === 2) {
          const tabs = listResult(1).tabs || [];
          const start = tabs.find((t) => String(t.url).endsWith('/start.html'));
          callTool('switch_tab', {index: start ? start.index : -1});
          return;
        }
        if (toolMsgs.length === 3) {
          callTool('read_page', {});
          return;
        }
        respond(
            {role: 'assistant', content: '新标签页打开并返回比较完成'}, 'stop');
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

async function siteTargets() {
  const list = await (await fetch(
      `http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
  return list.filter((x) =>
      x.type === 'page' && x.url.startsWith(`http://127.0.0.1:${SITE_PORT}/`));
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
  const userDataDir = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m2-opentab-')); process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} }); return d; })();

  log('launching chrome with profile', userDataDir);
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`,
    START_URL,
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
      const pages = await siteTargets();
      if (pages.length === 1 && pages[0].url === START_URL) {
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

    await cdp.evaluate(`(() => {
      document.querySelector('#tab-task').click();
      const el = document.querySelector('#intent');
      el.value = '在新标签页打开页面B，然后回到起始页确认它没变';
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
    log(`audit=${snap.auditItems.map((a) => a.summary).join(' | ')}`);

    // ---- 1) Tool schema ----
    const toolNames = ((calls[0] || {}).tools || []).map(
        (t) => t.function && t.function.name);
    check('tool schema exposes open_tab',
          toolNames.includes('open_tab'), JSON.stringify(toolNames));

    // ---- 2) Tool results seen by the model ----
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
    const opened = toolContent(0);
    const listed = toolContent(1);
    const backSnap = toolContent(2);
    const backRead = toolContent(3);

    check('open_tab creates a tab, switches control and returns the new page snapshot',
          opened.ok === true && opened.opened_new_tab === true &&
          opened.tab_index === 1 &&
          /\/b\.html$/.test(opened.url || '') && opened.title === '页面B' &&
          /商品B 价格 ¥200/.test(opened.text || ''),
          JSON.stringify({index: opened.tab_index, url: opened.url,
                          title: opened.title}));

    const tabs = listed.tabs || [];
    const tabA = tabs.find((t) => String(t.url).endsWith('/start.html'));
    const tabB = tabs.find((t) => String(t.url).endsWith('/b.html'));
    check('original tab is preserved and the new tab is the controlled one',
          tabs.length === 2 && Boolean(tabA) && Boolean(tabB) &&
          tabA.index === 0 && tabA.title === '起始页' &&
          tabA.controlled === false && tabB.index === 1 &&
          tabB.controlled === true && listed.controlled_index === 1,
          JSON.stringify(tabs));

    check('switch_tab goes back to the untouched original tab',
          backSnap.ok === true && backSnap.tab_index === 0 &&
          /\/start\.html$/.test(backSnap.url || '') &&
          backSnap.title === '起始页' &&
          /起始页正文/.test(backSnap.text || '') &&
          backRead.title === '起始页' &&
          /起始页正文/.test(backRead.text || ''),
          JSON.stringify({back: backSnap.title, read: backRead.title}));

    // ---- 3) Outcome, trace, audit ----
    check('task completes with a cross-tab conclusion and no confirmation card',
          snap.status === '已完成' && !snap.pending &&
          /新标签页打开并返回比较完成/.test(snap.conclusion),
          JSON.stringify({status: snap.status, conclusion: snap.conclusion}));
    const actions = snap.traceItems.filter((t) => t.kind === 'action');
    check('trace records open_tab, list_tabs, switch_tab and read_page',
          actions.map((t) => t.title).join(',') ===
              'open_tab,list_tabs,switch_tab,read_page' &&
          actions[0].detail.includes(URL_B),
          JSON.stringify(actions.map((t) => [t.title, t.detail.slice(0, 60)])));
    const audits = snap.auditItems.map((a) => JSON.parse(a.body));
    check('all open_tab steps are allowed read-only audit records',
          audits.length === 4 &&
          audits[0].type === 'navigate' && audits[0].risk === 'read' &&
          audits[0].decision === 'allow' &&
          audits.slice(1).every((r) => r.type === 'read_page' &&
              r.risk === 'read' && r.decision === 'allow'),
          JSON.stringify(audits.map((r) => [r.type, r.risk, r.decision])));

    // ---- 4) Real tab strip: two site tabs exist, original untouched ----
    const pages = await siteTargets();
    const urls = pages.map((p) => p.url).sort();
    const startTarget = pages.find((p) => p.url === START_URL);
    let startText = '';
    if (startTarget) {
      const pageCdp = new CdpConnection(startTarget.webSocketDebuggerUrl);
      await pageCdp.open();
      try {
        startText = await pageCdp.evaluate('document.body.innerText');
      } finally {
        pageCdp.close();
      }
    }
    check('browser really has both tabs and the original page content is intact',
          urls.length === 2 && urls.includes(START_URL) &&
          urls.includes(URL_B) &&
          /起始页正文/.test(startText) && /去页面B/.test(startText),
          JSON.stringify({urls, startText: startText.slice(0, 40)}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m2-opentab-e2e] ERROR', e);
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
