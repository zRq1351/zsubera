#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// In-page HUD "停止" button E2E test (m4):
//   - while a task runs, the HUD pill carries a visible "停止" button
//     (pointer-events enabled inside the pointer-events:none overlay)
//   - clicking it cancels the running task within a couple of seconds (a
//     10s wait_for is aborted), records a `ui` trace + `done: 任务已取消`,
//     and stops further model requests
//   - the HUD disappears afterwards and the page's own click listeners never
//     see the click
//   - the service is immediately reusable: a second task runs to completion
//
// Usage: node scripts/m4_hudstop_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m4_hudstop_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18833;
const LLM_PORT = 18834;
const DEBUG_PORT = 19553;
const START_URL = `http://127.0.0.1:${SITE_PORT}/start.html`;

const log = (...args) => console.log('[m4-hudstop-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const START_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>页内停止按钮测试页</title></head>
<body>
<h1>页内停止按钮测试页</h1>
<p id="note">这一页用于验证页内停止按钮。</p>
<input id="q" placeholder="输入">
<button id="go" type="button">提交</button>
<div id="out">未提交</div>
<script>
  window.__pageClicks = 0;
  document.addEventListener('click', function() { window.__pageClicks++; });
  document.getElementById('go').onclick = function() {
    document.getElementById('out').textContent =
        '已提交:' + document.getElementById('q').value;
  };
</script>
</body></html>`;

function startSiteServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(START_HTML);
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
        const userText = String(
            (messages.find((m) => m.role === 'user') || {}).content || '');
        const respond = (message) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-m4-hudstop',
            object: 'chat.completion',
            choices: [{index: 0, message, finish_reason: 'stop'}],
          }));
        };
        const callTool = (name, args) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-m4-hudstop',
            object: 'chat.completion',
            choices: [{
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{
                  id: `call_${name}_${toolMsgs.length}`,
                  type: 'function',
                  function: {name, arguments: JSON.stringify(args || {})},
                }],
              },
            }],
          }));
        };

        // Task 1 ("停止按钮测试…"): block in a 10s wait_for so the stop button
        // can be clicked while the task is mid-tool. Task 2: a quick read.
        if (toolMsgs.length === 0) {
          if (/停止按钮测试/.test(userText)) {
            callTool('wait_for', {selector: '#never-appears', timeout_ms: 10000});
            return;
          }
          callTool('read_page', {});
          return;
        }
        if (/取消后/.test(userText)) {
          respond({role: 'assistant', content: '取消后任务完成'});
          return;
        }
        respond({role: 'assistant', content: '停止按钮测试：等待超时'});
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
  const txt = (sel) => (document.querySelector(sel) || {}).textContent || '';
  const traceItems = Array.from(document.querySelectorAll('#trace li')).map(li => ({
    kind: (li.querySelector('.kind') || {}).textContent || '',
    title: (li.querySelector('summary span:last-child') || {}).textContent || '',
    detail: ((li.querySelector('pre') || {}).textContent || '').slice(0, 300),
  }));
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    traceItems,
    traceTitles: traceItems.map(t => t.kind + ':' + t.title),
    auditItems: Array.from(document.querySelectorAll('#audit > li')).map(li => ({
      body: (li.querySelector('pre') || {}).textContent || '',
    })),
  };
})()`;

const PROBE_PAGE = `JSON.stringify((() => {
  const hud = document.getElementById('__zsubera_hud__');
  const hl = document.getElementById('__zsubera_hl__');
  const sr = hud && hud.shadowRoot;
  let hudStatus = '', stopText = '', stopDisabled = null, stopPointer = '',
      stopWidth = 0, stopHeight = 0, stopAria = '', stopTitle = '';
  if (sr) {
    const s = sr.getElementById('status');
    const b = sr.getElementById('stop');
    hudStatus = s ? s.textContent : '';
    if (b) {
      stopText = b.textContent || '';
      stopDisabled = !!b.disabled;
      stopPointer = getComputedStyle(b).pointerEvents || '';
      const r = b.getBoundingClientRect();
      stopWidth = Math.round(r.width);
      stopHeight = Math.round(r.height);
      stopAria = b.getAttribute('aria-label') || '';
      stopTitle = b.getAttribute('title') || '';
    }
  }
  return {
    hudPresent: !!hud, hudStatus, hl: hl ? (hl.textContent || '') : '',
    stopText, stopDisabled, stopPointer, stopWidth, stopHeight, stopAria,
    stopTitle, pageClicks: window.__pageClicks || 0,
    resultHidden: !sr ? true : !!((sr.getElementById('result') || {}).hidden),
    resultText: sr && sr.getElementById('result') ? (sr.getElementById('result').textContent || '') : '',
    resultClass: sr && sr.getElementById('result') ? (sr.getElementById('result').className || '') : '',
  };
})())`;

async function main() {
  if (!fs.existsSync(CHROME)) {
    throw new Error('chrome.exe not found: ' + CHROME);
  }
  if (!fs.existsSync(AGENTD)) {
    throw new Error('agentd.exe not found: ' + AGENTD);
  }
  const siteServer = await startSiteServer();
  const {server: llmServer, calls} = await startFakeLlm();
  const userDataDir = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m4-hudstop-')); process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} }); return d; })();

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
  let pageCdp = null;
  try {
    await waitForDebugger();
    let pageTarget = null;
    for (let i = 0; i < 40; i++) {
      const list = await (await fetch(
          `http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
      pageTarget = list.find(
          (x) => x.type === 'page' && x.url.startsWith(`http://127.0.0.1:${SITE_PORT}/`));
      if (pageTarget) {
        break;
      }
      await sleep(200);
    }
    if (!pageTarget) {
      throw new Error('page target not found');
    }
    pageCdp = new CdpConnection(pageTarget.webSocketDebuggerUrl);
    await pageCdp.open();
    const probe = async () => JSON.parse(await pageCdp.evaluate(PROBE_PAGE));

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

    // ---- Task 1: start a task that blocks in wait_for(10s) ----
    await cdp.evaluate(`(() => {
      document.querySelector('#tab-task').click();
      const el = document.querySelector('#intent');
      el.value = '停止按钮测试：等待一个不会出现的元素';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#start').click();
      return true;
    })()`);

    // Wait until the HUD pill with its stop button is visible mid-task.
    let running = null;
    for (let i = 0; i < 200; i++) {
      await sleep(60);
      const p = await probe();
      if (p.hudPresent && p.stopText) {
        running = p;
        break;
      }
    }
    if (!running) {
      throw new Error('HUD stop button never appeared');
    }
    log('running HUD: ' + JSON.stringify(running));
    check('HUD shows a visible, clickable 停止 button while the task runs',
          running.stopText === '停止' && running.stopDisabled === false &&
          running.stopPointer === 'auto' && running.stopWidth > 20 &&
          running.stopHeight > 10 && running.stopAria === '停止任务' &&
          running.stopTitle === '停止任务',
          JSON.stringify({text: running.stopText, pointer: running.stopPointer,
                          w: running.stopWidth, h: running.stopHeight,
                          aria: running.stopAria}));

    // Make sure the first model request has actually been dispatched (under
    // load the HUD appears before agentd session + request are in flight):
    // the baseline must include it, otherwise an already-sent request arriving
    // right after the stop click is miscounted as "a request after stop".
    for (let i = 0; i < 150 && calls.length < 1; i++) {
      await sleep(60);
    }
    await sleep(200);
    const callsBeforeStop = calls.length;

    // Click the stop button from inside the page (as a user would).
    const tClick = Date.now();
    const clickResult = await pageCdp.evaluate(`(() => {
      const hud = document.getElementById('__zsubera_hud__');
      const b = hud && hud.shadowRoot && hud.shadowRoot.getElementById('stop');
      if (!b) return 'no-button';
      b.click();
      return 'clicked';
    })()`);

    // The task must flip to 已取消 quickly (well before the 10s wait_for ends).
    let snap = null;
    let elapsed = 0;
    for (let i = 0; i < 80; i++) {
      await sleep(50);
      snap = await cdp.evaluate(READ_STATE);
      if (snap.status === '已取消' || snap.status === '失败' ||
          snap.status === '已完成') {
        elapsed = Date.now() - tClick;
        break;
      }
    }
    log(`click=${clickResult} status=${snap && snap.status} elapsed=${elapsed}ms`);
    check('clicking the HUD 停止 button cancels the task promptly',
          clickResult === 'clicked' && snap && snap.status === '已取消' &&
          elapsed > 0 && elapsed < 4000,
          JSON.stringify({click: clickResult, status: snap && snap.status,
                          elapsedMs: elapsed}));

    await sleep(350);
    const badgeProbe = await probe();
    const cancelBadge = badgeProbe.hudPresent && !badgeProbe.resultHidden &&
        /已取消/.test(badgeProbe.resultText || '') &&
        /cancel/.test(badgeProbe.resultClass || '');
    let afterStop = badgeProbe;
    let hudGone = !afterStop.hudPresent;
    for (let i = 0; i < 80 && !hudGone; i++) {
      await sleep(100);
      afterStop = await probe();
      hudGone = !afterStop.hudPresent;
    }
    snap = await cdp.evaluate(READ_STATE);
    const uiTrace = snap.traceItems.find(
        (t) => t.kind === 'ui' && t.title.includes('停止按钮'));
    const cancelTrace = snap.traceItems.find(
        (t) => t.kind === 'done' && t.title.includes('任务已取消'));
    log('trace after stop: ' + snap.traceTitles.join(' | '));
    check('stop is traced (ui: 用户点击页内停止按钮 + done: 任务已取消) and no further model request is made',
          Boolean(uiTrace) && Boolean(cancelTrace) &&
          /停止/.test(uiTrace.detail) && calls.length === callsBeforeStop,
          JSON.stringify({ui: uiTrace && uiTrace.title, cancel: cancelTrace && cancelTrace.title,
                          callsBeforeStop, callsNow: calls.length}));
    check('HUD shows an 已取消 badge after the cancel and then removes itself',
          cancelBadge && hudGone && afterStop.hudPresent === false,
          JSON.stringify({cancelBadge, hudGone, hudPresent: afterStop.hudPresent,
                          badge: badgeProbe.resultText}));
    check('clicking the HUD button does not reach the page click listeners',
          afterStop.pageClicks === 0,
          JSON.stringify({pageClicks: afterStop.pageClicks}));

    // ---- Task 2: the service must be immediately reusable ----
    await cdp.evaluate(`(() => {
      const el = document.querySelector('#intent');
      el.value = '取消后再运行一个任务：读取页面内容';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#start').click();
      return true;
    })()`);
    let snap2 = null;
    for (let i = 0; i < 200; i++) {
      await sleep(80);
      snap2 = await cdp.evaluate(READ_STATE);
      if (snap2.status === '已完成' || snap2.status === '失败' ||
          snap2.status === '已取消') {
        await sleep(400);
        snap2 = await cdp.evaluate(READ_STATE);
        break;
      }
    }
    const audit2 = snap2.auditItems.map((a) => JSON.parse(a.body));
    log(`task2 status=${snap2.status} conclusion=${(snap2.conclusion || '').slice(0, 60)}`);
    check('a normal task right after the cancel completes successfully',
          snap2.status === '已完成' &&
          /取消后任务完成/.test(snap2.conclusion) &&
          calls.length === callsBeforeStop + 2 &&
          !snap2.traceTitles.some((t) => t.startsWith('ui:')),
          JSON.stringify({status: snap2.status, calls: calls.length,
                          conclusion: (snap2.conclusion || '').slice(0, 80)}));
    check('the post-cancel task only produces a read-only read_page audit',
          audit2.length === 1 && audit2[0].type === 'read_page' &&
          audit2[0].risk === 'read' && audit2[0].decision === 'allow',
          JSON.stringify(audit2.map((r) => [r.type, r.risk, r.decision])));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m4-hudstop-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    try {
      if (pageCdp) {
        pageCdp.close();
      }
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
