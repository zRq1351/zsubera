#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// M4 temporary isolated session end-to-end test:
//   - ticking 「临时隔离会话」 runs the task in a fresh Off-the-record window
//     (a second window appears while the original tab stays untouched)
//   - the model opens the test page there, clicks a button that writes to
//     localStorage and reads the marker back
//   - when the task finishes the temporary window is closed automatically
//   - the user's normal window still shows the original page and the same
//     origin's localStorage in the normal profile does NOT contain the marker
//     (separate storage, discarded with the isolated window)
//
// Usage: node scripts/m4_isolate_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m4_isolate_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18817;
const LLM_PORT = 18818;
const DEBUG_PORT = 19545;
const START_URL = `http://127.0.0.1:${SITE_PORT}/start.html`;
const ISO_URL = `http://127.0.0.1:${SITE_PORT}/iso.html`;

const log = (...args) => console.log('[m4-isolate-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const START_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>起始页</title></head>
<body><h1>起始页</h1><p>用户正常窗口里的页面，不应被隔离任务改动。</p></body></html>`;

const ISO_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>隔离测试页</title></head>
<body>
<h1>隔离测试页</h1>
<button id="set-marker" type="button">写入标记</button>
<div id="out">未写入</div>
<script>
  document.getElementById('set-marker').addEventListener('click', function() {
    localStorage.setItem('iso_marker', 'yes');
    document.getElementById('out').textContent =
        '标记:' + localStorage.getItem('iso_marker');
  });
</script>
</body></html>`;

function startSiteServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const pathname = new URL(req.url, 'http://x').pathname;
      if (pathname === '/start.html' || pathname === '/') {
        res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
        res.end(START_HTML);
        return;
      }
      if (pathname === '/iso.html') {
        res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
        res.end(ISO_HTML);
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
            id: 'chatcmpl-m4-isolate',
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
        const intentText = String((messages.find((m) => m.role === 'user') ||
            {}).content || '');

        // Second (normal) task started after the isolated task: regression
        // guard for reusing the service/CDP session after the OTR window closed.
        if (intentText.includes('第二轮')) {
          if (toolMsgs.length === 0) {
            callTool('read_page', {});
            return;
          }
          respond({role: 'assistant', content: '第二轮正常完成'}, 'stop');
          return;
        }

        if (toolMsgs.length === 0) {
          callTool('open_url', {url: ISO_URL});
          return;
        }
        if (toolMsgs.length === 1) {
          callTool('click', {selector: '#set-marker'});
          return;
        }
        if (toolMsgs.length === 2) {
          // Hold ~0.9s so the test can observe both windows at once.
          callTool('wait_for', {selector: '#never-appears', timeout_ms: 900});
          return;
        }
        if (toolMsgs.length === 3) {
          callTool('read_page', {});
          return;
        }
        respond({role: 'assistant', content: '隔离标记已写入'}, 'stop');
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

async function pageTargets() {
  const list = await (await fetch(
      `http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
  return list.filter((x) => x.type === 'page');
}

async function evalOnTarget(target, expr) {
  const c = new CdpConnection(target.webSocketDebuggerUrl);
  await c.open();
  try {
    return await c.evaluate(expr);
  } finally {
    c.close();
  }
}

const READ_STATE = `(() => {
  const status = (document.querySelector('#status') || {}).textContent || '';
  const conclusion = (document.querySelector('#conclusion') || {}).textContent || '';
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
  return {status, conclusion, pending, traceItems, auditItems};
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
  const userDataDir = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m4-isolate-')); process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} }); return d; })();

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
      const pages = await pageTargets();
      if (pages.some((p) => p.url === START_URL)) {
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
          `Boolean(document.querySelector('#isolate-mode')) && ` +
          `typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) {
        break;
      }
      await sleep(500);
    }
    if (!ready) {
      throw new Error('chrome://agent WebUI did not become ready');
    }
    const startTarget = () => pageTargets().then(
        (pages) => pages.find((p) => p.url === START_URL));

    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok), extra});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    const beforeMarker = await evalOnTarget(
        await startTarget(), `String(localStorage.getItem('iso_marker'))`);
    check('normal profile localStorage has no marker before the task',
          beforeMarker === 'null', beforeMarker);

    // Tick 临时隔离会话 and start the task.
    await cdp.evaluate(`(() => {
      document.querySelector('#tab-task').click();
      const iso = document.querySelector('#isolate-mode');
      iso.checked = true;
      iso.dispatchEvent(new Event('change', {bubbles: true}));
      const el = document.querySelector('#intent');
      el.value = '在隔离窗口打开测试页，点击写入标记按钮，再读回标记';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#start').click();
      return true;
    })()`);

    let snap = null;
    let pendingSeen = false;
    let sawIsoAndStartTogether = false;
    let sawIso = false;
    for (let i = 0; i < 400; i++) {
      await sleep(120);
      snap = await cdp.evaluate(READ_STATE);
      if (snap.pending) {
        pendingSeen = true;
      }
      const pages = await pageTargets();
      const urls = pages.map((p) => p.url);
      const hasIso = urls.includes(ISO_URL);
      const hasStart = urls.includes(START_URL);
      if (hasIso) {
        sawIso = true;
        if (hasStart) {
          sawIsoAndStartTogether = true;
        }
      }
      if (snap.status === '已完成' || snap.status === '失败' ||
          snap.status === '已取消') {
        await sleep(1200);
        snap = await cdp.evaluate(READ_STATE);
        break;
      }
    }
    log(`status=${snap.status} conclusion=${(snap.conclusion || '').slice(0, 60)}`);
    log(`trace=${snap.traceItems.map((t) => `${t.kind}:${t.title}`).join(' | ')}`);
    log(`audit=${snap.auditItems.map((a) => a.summary).join(' | ')}`);

    // ---- 1) Tool results seen by the model ----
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
    const clicked = toolContent(1);
    const readBack = toolContent(3);
    check('model wrote the marker in the isolated window and read it back',
          opened.title === '隔离测试页' && clicked.ok === true &&
          readBack.title === '隔离测试页' &&
          /标记:yes/.test(readBack.text || '') &&
          snap.status === '已完成' && !pendingSeen &&
          /隔离标记已写入/.test(snap.conclusion),
          JSON.stringify({clicked: clicked.ok, title: readBack.title,
                          hasMarker: /标记:yes/.test(readBack.text || ''),
                          conclusion: snap.conclusion}));

    // ---- 2) A separate window existed during the task ----
    check('task ran in a second window: iso.html and the original start.html coexisted',
          sawIso && sawIsoAndStartTogether,
          JSON.stringify({sawIso, sawIsoAndStartTogether}));

    // ---- 3) Trace & audit ----
    check('trace records the temporary isolated window',
          snap.traceItems.some((t) => t.kind === 'isolate' &&
              /已创建临时隔离窗口/.test(t.title) &&
              /Off-the-record/.test(t.detail)),
          JSON.stringify(snap.traceItems.filter((t) => t.kind === 'isolate')));
    const audit = snap.auditItems.map((a) => JSON.parse(a.body));
    const clickAudit = audit.find((r) => r.type === 'click');
    check('isolated writes still go through preview + audit (same-site system consent)',
          audit.some((r) => r.type === 'navigate' && r.decision === 'allow') &&
          Boolean(clickAudit) && clickAudit.decision === 'allow' &&
          clickAudit.risk === 'write_same_site' && clickAudit.consent &&
          clickAudit.consent.by === 'system' &&
          audit.some((r) => r.type === 'read_page' && r.decision === 'allow'),
          JSON.stringify(audit.map(
              (r) => [r.type, r.risk, r.decision, r.consent && r.consent.by])));

    // ---- 4) Temporary window closed; normal profile storage untouched ----
    // chrome://agent may be reported as `browser_ui` (when its tab is active)
    // instead of `page`, so look at every target URL here.
    const allAfter = (await (await fetch(
        `http://127.0.0.1:${DEBUG_PORT}/json/list`)).json()).map((x) => x.url);
    check('temporary isolated window is closed automatically when the task ends',
          !allAfter.includes(ISO_URL) && allAfter.includes(START_URL) &&
          allAfter.some((u) => u.startsWith('chrome://agent')),
          JSON.stringify(allAfter));
    const markerAfter = await evalOnTarget(
        await startTarget(), `String(localStorage.getItem('iso_marker'))`);
    check('normal profile localStorage did NOT receive the isolated write',
          markerAfter === 'null', markerAfter);

    // ---- 5) A normal task can run after the isolated task (service/CDP reuse) ----
    await cdp.evaluate(`(() => {
      const iso = document.querySelector('#isolate-mode');
      iso.checked = false;
      iso.dispatchEvent(new Event('change', {bubbles: true}));
      const el = document.querySelector('#intent');
      el.value = '第二轮：正常任务仍能运行';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#start').click();
      return true;
    })()`);
    let second = null;
    for (let i = 0; i < 120; i++) {
      await sleep(250);
      second = await cdp.evaluate(READ_STATE);
      if (second.status === '已完成' || second.status === '失败' ||
          second.status === '已取消') {
        break;
      }
    }
    const thirdTargets = await pageTargets();
    check('a normal task runs fine right after an isolated task (no crash, service reusable)',
          Boolean(second) && second.status === '已完成' &&
          /第二轮正常完成/.test(second.conclusion || '') &&
          !second.traceItems.some((t) => t.kind === 'isolate') &&
          thirdTargets.some((p) => p.url === START_URL),
          JSON.stringify({status: second && second.status,
                          conclusion: second && second.conclusion,
                          urls: thirdTargets.map((p) => p.url)}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m4-isolate-e2e] ERROR', e);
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
