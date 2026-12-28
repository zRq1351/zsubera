#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Parallel foreground + background tasks (0.11.0) E2E:
//   - while a slow foreground task is running, 「后台运行」 launches a second
//     task in a private worker with its OWN background tab; it completes while
//     the foreground task is still running (真并行), and its card shows the
//     live status/budget/conclusion;
//   - after both finish the foreground conclusion stays on top, the background
//     result is ingested into the session strip (chips include both), and the
//     background tab is closed again (only the page tab remains);
//   - independent cancel: cancelling the running background task marks it
//     已取消 without touching the still-running foreground task, and closes the
//     background tab; the foreground task then completes normally;
//   - a second background task is queued (native persistent queue, 0.16.0)
//     while one is already running, and 清空排队 removes it again;
//   - a background task that needs human confirmation surfaces its own card in
//     the background panel; approving it lets the worker continue (cross-site
//     click) and finish.
//
// Usage: node scripts/m8_parallel_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_parallel_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18956;
const LLM_PORT = 18957;
const DEBUG_PORT = 19601;
const PAGE_A = `http://127.0.0.1:${SITE_PORT}/a.html`;
const B_URL = `http://localhost:${SITE_PORT}/b.html`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const SITE_PREFIX = `http://127.0.0.1:${SITE_PORT}/`;

const log = (...args) => console.log('[m8-parallel-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PAGE_A_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>页面A</title></head>
<body><h1>页面A</h1><p>页面A内容：星云台灯 Pro 售价 199 元。</p>
<p><a id="cross" href="${B_URL}">跨站链接</a></p></body></html>`;
const PAGE_B_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>页面B</title></head>
<body><h1>页面B</h1><p>页面B内容：跨站落地页。</p></body></html>`;

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(req.url.startsWith('/b.html') ? PAGE_B_HTML : PAGE_A_HTML);
    });
    s.listen(SITE_PORT, '127.0.0.1', () => resolve(s));
  });
}

function startLlm(calls) {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) {
        res.writeHead(404); res.end(); return;
      }
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', async () => {
        let parsed = {};
        try { parsed = JSON.parse(body); } catch (e) {}
        calls.push(parsed);
        const messages = parsed.messages || [];
        const users = messages.filter((m) => m.role === 'user');
        const allUser = users.map((m) => String(m.content || '')).join('\n');
        const tools = messages.filter((m) => m.role === 'tool');
        const lastTool = tools.length ? String(tools[tools.length - 1].content || '') : '';
        const reply = (content) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-parallel', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: 'stop',
                                             message: {role: 'assistant', content}}]}));
        };
        if (allUser.includes('后台确认任务')) {
          if (tools.length === 0) {
            res.writeHead(200, {'Content-Type': 'application/json'});
            res.end(JSON.stringify({id: 'cmpl-parallel', object: 'chat.completion',
                                    choices: [{index: 0, finish_reason: 'tool_calls',
                                               message: {role: 'assistant', content: '', tool_calls: [{
                                                 id: 'tk-cross-' + messages.length, type: 'function',
                                                 function: {name: 'click', arguments: JSON.stringify({selector: '#cross'})},
                                               }]}}]}));
            return;
          }
          reply('后台确认完成：跨站点击已获批准并执行。');
          return;
        }
        if (allUser.includes('后台快速任务')) {
          await sleep(300);
          reply('后台任务完成：后台结论如下。');
          return;
        }
        if (allUser.includes('后台慢任务')) {
          await sleep(6000);
          reply('后台慢任务完成。');
          return;
        }
        if (allUser.includes('前台慢任务二')) {
          await sleep(4000);
          reply('前台任务二完成。');
          return;
        }
        if (allUser.includes('前台慢任务')) {
          await sleep(4000);
          reply('前台任务完成：前台结论。');
          return;
        }
        reply('默认完成。');
      });
    });
    s.listen(LLM_PORT, '127.0.0.1', () => resolve(s));
  });
}

class Cdp {
  constructor(url) { this.url = url; this.id = 0; this.pending = new Map(); }
  async open() {
    this.ws = new WebSocket(this.url);
    await new Promise((res, rej) => {
      this.ws.addEventListener('open', res, {once: true});
      this.ws.addEventListener('error', () => rej(new Error('ws error')), {once: true});
    });
    this.ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const {resolve, reject} = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
      }
    });
    this.ws.addEventListener('close', () => {
      for (const {reject} of this.pending.values()) reject(new Error('CDP websocket closed'));
      this.pending.clear();
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, {resolve, reject});
      this.ws.send(JSON.stringify({id, method, params}));
    });
  }
  async ev(expression) {
    const out = await this.send('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
    if (out.exceptionDetails) throw new Error('evaluate failed: ' + JSON.stringify(out.exceptionDetails).slice(0, 300));
    return out.result ? out.result.value : undefined;
  }
  close() { this.ws.close(); }
}

const listTargets = async () => (await (await fetch(`${D}/json/list`)).json());
const pageTabs = async () => (await listTargets()).filter((t) => t.type === 'page' && (t.url || '').startsWith(SITE_PREFIX)).length;

async function waitDebug() {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${D}/json/version`)).ok) return; } catch (e) {}
    await sleep(500);
  }
  throw new Error('DevTools endpoint did not come up');
}

const READ = `(() => {
  const txt = (s) => (document.querySelector(s) || {}).textContent || '';
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    cancelHidden: document.querySelector('#cancel').hidden,
    runBgDisabled: document.querySelector('#run-background').disabled,
    bgHidden: document.querySelector('#background-card').hidden,
    bgStatus: txt('#bg-status'),
    bgIntent: txt('#bg-intent'),
    bgBudget: txt('#bg-budget'),
    bgConclusion: txt('#bg-conclusion'),
    bgConfirmHidden: document.querySelector('#bg-confirm').hidden,
    bgConfirmSummary: txt('#bg-confirm-summary'),
    bgConfirmCountdown: txt('#bg-confirm-countdown'),
    bgCancelHidden: document.querySelector('#bg-cancel').hidden,
    bgQueueHidden: document.querySelector('#bg-queue-row').hidden,
    bgQueueText: txt('#bg-queue'),
    bgTraceCount: document.querySelectorAll('#bg-trace li').length,
    chips: Array.from(document.querySelectorAll('.session-chip')).map((c) =>
        ((c.querySelector('.chip-label') || {}).textContent || '').trim()),
  };
})()`;

async function waitUi(cdp, pred, timeoutMs = 25000, stepMs = 120) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await cdp.ev(READ);
    if (pred(last)) return last;
    await sleep(stepMs);
  }
  return last;
}

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const calls = [];
  const llm = await startLlm(calls);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-parallel-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, PAGE_A,
  ], {
    env: {
      ...env,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'sk-e2e-parallel',
      ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
      ZSUBERA_NO_SHELL_OPEN: '1',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const chromeErrLog = fs.createWriteStream(
      path.join(os.tmpdir(), 'm8_parallel_chrome.log'));
  chrome.stderr.pipe(chromeErrLog);
  let ac = null;
  let exitCode = 1;
  try {
    await waitDebug();
    await sleep(600);
    const tab = await (await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'})).json();
    await sleep(800);
    ac = new Cdp(tab.webSocketDebuggerUrl);
    await ac.open();
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await ac.ev(`Boolean(document.querySelector('#run-background')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('agent UI not ready');

    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };
    const setIntent = async (value) => ac.ev(`(() => {
      const el = document.getElementById('intent');
      el.value = ${JSON.stringify(value)};
      el.dispatchEvent(new Event('input', {bubbles: true}));
      return true;
    })()`);
    const clickStart = async () => ac.ev(`(() => { document.getElementById('start').click(); return true; })()`);
    const clickBackground = async () => ac.ev(`(() => { document.getElementById('run-background').click(); return true; })()`);

    // 1) Foreground slow task + background quick task in parallel.
    await setIntent('前台慢任务：先跑着');
    await clickStart();
    await waitUi(ac, (s) => !s.cancelHidden, 8000);
    await setIntent('后台快速任务：读取并总结当前页面');
    await clickBackground();
    let mid = await waitUi(ac, (s) => !s.bgHidden && s.bgConclusion.includes('后台任务完成'), 20000);
    mid = await ac.ev(READ);
    check('background task completes while the slow foreground task is still running (true parallel)',
          !mid.bgHidden && mid.bgStatus === '已完成' &&
          mid.bgConclusion.includes('后台任务完成：后台结论如下') &&
          mid.bgIntent.includes('后台快速任务') &&
          !mid.cancelHidden && !mid.conclusion.includes('前台任务完成'),
          JSON.stringify({bgStatus: mid.bgStatus, fgRunning: !mid.cancelHidden,
                          fgConclusion: mid.conclusion.slice(0, 20)}));

    // 2) Foreground finishes; background result ingested; background tab closed.
    let end = await waitUi(ac, (s) => s.conclusion.includes('前台任务完成'), 20000);
    await sleep(600);
    end = await ac.ev(READ);
    const tabsAfter = await pageTabs();
    const fgTargetStillA = (await listTargets()).some((t) => t.type === 'page' &&
        (t.url || '').startsWith(PAGE_A));
    check('foreground conclusion stays on top; background result becomes a session and its tab closes',
          end.conclusion.includes('前台任务完成：前台结论') &&
          end.bgConclusion.includes('后台任务完成') &&
          end.chips.some((c) => c.includes('后台快速任务')) &&
          end.chips.some((c) => c.includes('前台慢任务')) &&
          tabsAfter === 1 && fgTargetStillA && !end.runBgDisabled,
          JSON.stringify({tabsAfter, chips: end.chips.map((c) => c.slice(0, 12))}));

    // 3) Independent cancel: background slow task is cancelled, foreground still completes.
    await setIntent('前台慢任务二：继续跑');
    await clickStart();
    await waitUi(ac, (s) => !s.cancelHidden, 8000);
    await setIntent('后台慢任务：慢慢回答');
    await clickBackground();
    let running = await waitUi(ac, (s) => !s.bgHidden && !s.bgCancelHidden && s.bgIntent.includes('后台慢任务'), 15000);
    const tabsWhileBg = await pageTabs();
    // Native persistent queue (0.16.0): a second background task is queued
    // (not rejected) while one is running; clear it again so it cannot run
    // after the cancellation below.
    await ac.ev(`(() => { chrome.send('startBackgroundTask', ['另一个后台任务']); return true; })()`);
    const queued = await waitUi(ac, (s) => s.status.includes('已加入后台排队（第 1 位）') &&
        !s.bgQueueHidden && s.bgQueueText.includes('另一个后台任务'), 5000);
    await ac.ev(`(() => { document.getElementById('bg-queue-clear').click(); return true; })()`);
    const queueCleared = await waitUi(ac, (s) => s.bgQueueHidden &&
        s.status.includes('已清空后台排队'), 5000);
    await ac.ev(`(() => { document.getElementById('bg-cancel').click(); return true; })()`);
    let cancelled = await waitUi(ac, (s) => !s.bgHidden && s.bgStatus === '已取消' && s.bgCancelHidden, 8000);
    const fgStillRunning = !cancelled.cancelHidden && !cancelled.conclusion.includes('前台任务二完成');
    const tabsAfterCancel = await pageTabs();
    end = await waitUi(ac, (s) => s.conclusion.includes('前台任务二完成'), 20000);
    check('background task opens its own tab (2 page tabs) while the foreground target stays put',
          running.bgCancelHidden === false && tabsWhileBg === 2,
          JSON.stringify({tabsWhileBg}));
    check('a second background task is queued while one is running, and 清空排队 removes it again',
          queued.status.includes('已加入后台排队（第 1 位）') && !queued.bgQueueHidden &&
          queued.bgQueueText.includes('另一个后台任务') &&
          queueCleared.bgQueueHidden && queueCleared.status.includes('已清空后台排队'),
          JSON.stringify({queued: queued.status.slice(0, 30), cleared: queueCleared.bgQueueHidden}));
    check('cancelling the background task leaves the foreground task running; its tab closes and foreground completes',
          cancelled.bgStatus === '已取消' && fgStillRunning && tabsAfterCancel === 1 &&
          end.conclusion.includes('前台任务二完成') &&
          end.bgConclusion === '',
          JSON.stringify({bgStatus: cancelled.bgStatus, fgStillRunning, tabsAfterCancel}));

    // 4) Background task needing confirmation: approve from the background card.
    await setIntent('后台确认任务：点击页面上的跨站链接');
    await clickBackground();
    // A cold background worker (spawned agentd + copied-tab load + streamed
    // model turn) can take a while under parallel load: allow up to 45 s.
    let confirmSnap = await waitUi(ac, (s) => !s.bgHidden && !s.bgConfirmHidden &&
        s.bgConfirmSummary.length > 0, 45000);
    check('background worker surfaces its own confirmation card (summary + live countdown)',
          !confirmSnap.bgConfirmHidden && confirmSnap.bgIntent.includes('后台确认任务') &&
          confirmSnap.bgConfirmSummary.length > 0 && !confirmSnap.bgCancelHidden &&
          confirmSnap.bgConfirmCountdown.includes('确认有效期剩余') &&
          confirmSnap.bgConfirmCountdown.includes('秒'),
          JSON.stringify({summary: confirmSnap.bgConfirmSummary.slice(0, 40),
                          countdown: confirmSnap.bgConfirmCountdown,
                          bgStatus: confirmSnap.bgStatus, bgHidden: confirmSnap.bgHidden,
                          bgConfirmHidden: confirmSnap.bgConfirmHidden,
                          bgConclusion: confirmSnap.bgConclusion.slice(0, 40),
                          bgIntent: confirmSnap.bgIntent.slice(0, 30)}));
    await ac.ev(`(() => { document.getElementById('bg-approve').click(); return true; })()`);
    end = await waitUi(ac, (s) => !s.bgHidden && s.bgConclusion.includes('后台确认完成') &&
        s.bgStatus === '已完成' && s.bgConfirmHidden && s.bgCancelHidden, 25000);
    await sleep(600);
    const tabsAfterConfirm = await pageTabs();
    end = await ac.ev(READ);
    check('approving the background confirmation executes the cross-site click and the task finishes',
          end.bgConclusion.includes('后台确认完成：跨站点击已获批准并执行') &&
          end.chips.some((c) => c.includes('后台确认任务')) &&
          tabsAfterConfirm === 1,
          JSON.stringify({conclusion: end.bgConclusion.slice(0, 40), tabsAfterConfirm}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m8-parallel-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    if (ac) { try { ac.close(); } catch (e) {} }
    try { chrome.kill(); } catch (e) {}
    site.close();
    llm.close();
    await sleep(700);
    try { fs.rmSync(userDataDir, {recursive: true, force: true, maxRetries: 3}); } catch (e) {}
  }
  process.exit(exitCode);
}

main();
