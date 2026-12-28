#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Background task queue (0.14.0) E2E (queue lives in the panel; the service
// still runs one background task at a time):
//   - while a slow background task is running, 「后台运行」 queues the composed
//     intent instead of rejecting it; the background card shows
//     「后台排队（N）：1. … 2. …」 plus a 清空排队 button and the status pill
//     reports 已加入后台排队（第 N 位）;
//   - at most 3 intents can wait: the 4th click is rejected with
//     「后台队列已满（最多 3 个）…」 and the queue stays at 3;
//   - 清空排队 hides the queue row and the cleared intents never run;
//   - cancelling the running background task drains the queue automatically in
//     order (甲 completes, then 乙 starts and completes), results are ingested
//     into the session chips and the queue row hides once drained.
//
// Usage: node scripts/m8_bgqueue_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_bgqueue_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18974;
const LLM_PORT = 18975;
const DEBUG_PORT = 19610;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m8-bgqueue-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>后台队列测试页</title></head>
<body><h1>后台队列测试页</h1><p>一个小页面。</p></body></html>`;

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(PAGE_HTML);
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
        const allUser = messages.filter((m) => m.role === 'user')
            .map((m) => String(m.content || '')).join('\n');
        const reply = (content) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-bgqueue', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: 'stop',
                                             message: {role: 'assistant', content}}]}));
        };
        if (allUser.includes('后台慢队列任务')) { await sleep(3500); reply('后台慢任务完成。'); return; }
        if (allUser.includes('排队任务甲')) { await sleep(150); reply('排队甲完成。'); return; }
        if (allUser.includes('排队任务乙')) { await sleep(150); reply('排队乙完成。'); return; }
        if (allUser.includes('排队任务丙')) { await sleep(150); reply('排队丙完成。'); return; }
        if (allUser.includes('排队任务丁')) { await sleep(150); reply('排队丁完成。'); return; }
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
    bgHidden: document.querySelector('#background-card').hidden,
    bgStatus: txt('#bg-status'),
    bgIntent: txt('#bg-intent'),
    bgConclusion: txt('#bg-conclusion'),
    bgCancelHidden: document.querySelector('#bg-cancel').hidden,
    bgQueueHidden: document.querySelector('#bg-queue-row').hidden,
    bgQueueText: txt('#bg-queue'),
    bgQueueClearHidden: document.querySelector('#bg-queue-clear').hidden,
    chips: Array.from(document.querySelectorAll('.session-chip')).map((c) =>
        ((c.querySelector('.chip-label') || {}).textContent || '').trim()),
  };
})()`;

async function waitUi(cdp, pred, timeoutMs = 20000, stepMs = 100) {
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-bgqueue-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, PAGE_URL,
  ], {
    env: {
      ...env,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'sk-e2e-bgqueue',
      ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
      ZSUBERA_NO_SHELL_OPEN: '1',
    },
    stdio: 'ignore',
  });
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
    const runBgWith = async (intent) => {
      await ac.ev(`(() => {
        const el = document.getElementById('intent');
        el.value = ${JSON.stringify(intent)};
        el.dispatchEvent(new Event('input', {bubbles: true}));
        return true;
      })()`);
      await ac.ev(`(() => { document.getElementById('run-background').click(); return true; })()`);
    };

    // 1) Start the slow background task, then queue one intent while it runs.
    await runBgWith('后台慢队列任务：慢一点回答');
    let snap = await waitUi(ac, (s) => !s.bgHidden && !s.bgCancelHidden &&
        s.bgIntent.includes('后台慢队列任务'), 20000);
    const slowRunning = !snap.bgCancelHidden && snap.bgIntent.includes('后台慢队列任务');
    await runBgWith('排队任务甲：排队一');
    snap = await waitUi(ac, (s) => !s.bgQueueHidden &&
        s.bgQueueText.includes('排队任务甲'), 6000);
    check('clicking 后台运行 while a background task runs queues the intent and shows the queue list',
          slowRunning && !snap.bgQueueHidden && !snap.bgQueueClearHidden &&
          snap.bgQueueText.includes('后台排队（1）') &&
          snap.bgQueueText.includes('排队任务甲') &&
          snap.status.includes('已加入后台排队（第 1 位）') &&
          !snap.bgCancelHidden,
          JSON.stringify({queue: snap.bgQueueText, status: snap.status}));

    // 2) Fill the queue to 3 and verify the 4th is rejected.
    await runBgWith('排队任务乙：排队二');
    await waitUi(ac, (s) => s.bgQueueText.includes('后台排队（2）') &&
        s.bgQueueText.includes('排队任务乙'), 6000);
    await runBgWith('排队任务丙：排队三');
    snap = await waitUi(ac, (s) => s.bgQueueText.includes('后台排队（3）') &&
        s.bgQueueText.includes('排队任务丙'), 6000);
    const fullQueueText = snap.bgQueueText;
    await runBgWith('排队任务丁：排队四');
    snap = await waitUi(ac, (s) => s.status.includes('后台队列已满'), 5000);
    check('the queue holds at most 3 intents: the 4th is rejected with a hint',
          fullQueueText.includes('后台排队（3）') &&
          snap.status.includes('后台队列已满（最多 3 个）') &&
          snap.bgQueueText.includes('后台排队（3）') &&
          !snap.bgQueueText.includes('排队任务丁'),
          JSON.stringify({status: snap.status.slice(0, 30), queue: snap.bgQueueText}));

    // 3) 清空排队 hides the row; cleared intents never run.
    await ac.ev(`(() => { document.getElementById('bg-queue-clear').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.bgQueueHidden, 5000);
    const cleared = snap.bgQueueHidden && snap.status.includes('已清空后台排队');
    check('「清空排队」 hides the queue row and reports the queue was cleared',
          cleared && !snap.bgCancelHidden,
          JSON.stringify({status: snap.status, queueHidden: snap.bgQueueHidden}));

    // 4) Queue 甲 and 乙 again, cancel the slow task -> they auto-run in order.
    await runBgWith('排队任务甲：排队一');
    await waitUi(ac, (s) => !s.bgQueueHidden && s.bgQueueText.includes('排队任务甲'), 6000);
    await runBgWith('排队任务乙：排队二');
    snap = await waitUi(ac, (s) => s.bgQueueText.includes('后台排队（2）') &&
        s.bgQueueText.includes('排队任务乙'), 6000);
    const requeued = snap.bgQueueText.includes('排队任务甲') && snap.bgQueueText.includes('排队任务乙');
    await ac.ev(`(() => { document.getElementById('bg-cancel').click(); return true; })()`);
    let sawJia = false;
    let sawYi = false;
    const deadline = Date.now() + 30000;
    let finalSnap = null;
    while (Date.now() < deadline) {
      const s = await ac.ev(READ);
      if ((s.bgConclusion || '').includes('排队甲完成')) sawJia = true;
      if ((s.bgConclusion || '').includes('排队乙完成')) {
        sawYi = true;
        if (s.bgQueueHidden && s.bgCancelHidden) { finalSnap = s; break; }
      }
      await sleep(120);
    }
    if (!finalSnap) finalSnap = await waitUi(ac, (s) => s.bgQueueHidden && s.bgCancelHidden, 8000);
    await sleep(800);
    finalSnap = await ac.ev(READ);
    const calledBing = calls.some((c) => (c.messages || []).some(
        (m) => m.role === 'user' && String(m.content || '').includes('排队任务丙')));
    const calledDing = calls.some((c) => (c.messages || []).some(
        (m) => m.role === 'user' && String(m.content || '').includes('排队任务丁')));
    check('cancelling the running background task auto-runs queued intents in order',
          requeued && sawJia && sawYi &&
          finalSnap.bgConclusion.includes('排队乙完成') &&
          finalSnap.bgStatus === '已完成' &&
          finalSnap.bgQueueHidden && finalSnap.bgCancelHidden,
          JSON.stringify({requeued, sawJia, sawYi, final: finalSnap.bgConclusion.slice(0, 30),
                          bgStatus: finalSnap.bgStatus}));
    check('queued results are ingested as session chips and cleared intents never ran',
          finalSnap.chips.some((c) => c.includes('排队任务甲')) &&
          finalSnap.chips.some((c) => c.includes('排队任务乙')) &&
          !finalSnap.chips.some((c) => c.includes('排队任务丙')) &&
          !calledBing && !calledDing,
          JSON.stringify({chips: finalSnap.chips.map((c) => c.slice(0, 10)),
                          calledBing, calledDing}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m8-bgqueue-e2e] ERROR', e);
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
