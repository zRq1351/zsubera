#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Native persistent background queue (0.16.0) E2E:
//   - queuing while a background task runs is handled by the service (not
//     panel memory): the queue is written to
//     <profile>/zsubera-agent-bgqueue.json in order and shown from state;
//   - a fresh chrome://agent tab shows the same queue (proves it is not held
//     by the panel page);
//   - the running background task is persisted as `running` in the queue file;
//   - after killing the browser with a slow background task running and two
//     intents queued, relaunching on the same profile auto-runs the recovered
//     task first (【恢复上次中断的后台任务】+ original intent), then drains the
//     queue in order (甲 then 乙) without opening the panel; all three results
//     are ingested into archived sessions and appear as chips when the panel
//     opens; the queue file ends with queue [] and running null;
//   - 「清空排队」 persists an empty queue and the cleared intent never runs
//     (no model call) even after the running background task finishes.
//
// Usage: node scripts/m8_bgqueue2_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_bgqueue2_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18984;
const LLM_PORT = 18985;
const DEBUG_PORTS = [19616, 19617];
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;

const log = (...args) => console.log('[m8-bgqueue2-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>持久后台队列测试页</title></head>
<body><h1>持久后台队列测试页</h1><p>一个小页面。</p></body></html>`;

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
          if (res.writableEnded || res.destroyed) return;
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-bgqueue2', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: 'stop',
                                             message: {role: 'assistant', content}}]}));
        };
        if (allUser.includes('恢复上次中断的后台任务')) { await sleep(150); reply('持久慢任务恢复完成。'); return; }
        if (allUser.includes('持久慢任务')) { await sleep(6000); reply('持久慢任务完成。'); return; }
        if (allUser.includes('持久队列甲')) { await sleep(200); reply('持久甲完成。'); return; }
        if (allUser.includes('持久队列乙')) { await sleep(200); reply('持久乙完成。'); return; }
        if (allUser.includes('重启后队列丙')) { await sleep(200); reply('丙不应运行。'); return; }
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
  close() { try { this.ws.close(); } catch (e) {} }
}

async function waitDebug(port) {
  const D = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${D}/json/version`)).ok) return D; } catch (e) {}
    await sleep(500);
  }
  throw new Error('DevTools endpoint did not come up on ' + port);
}

const READ = `(() => {
  const txt = (s) => (document.querySelector(s) || {}).textContent || '';
  const q = (s) => document.querySelector(s);
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    bgHidden: q('#background-card').hidden,
    bgStatus: txt('#bg-status'),
    bgIntent: txt('#bg-intent'),
    bgConclusion: txt('#bg-conclusion'),
    bgCancelHidden: q('#bg-cancel').hidden,
    bgQueueHidden: q('#bg-queue-row').hidden,
    bgQueueText: txt('#bg-queue'),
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

const queuePath = (ud) => path.join(ud, 'Default', 'zsubera-agent-bgqueue.json');
const sessionsPath = (ud) => path.join(ud, 'Default', 'zsubera-agent-sessions.json');
function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; } }
async function waitFile(p, pred, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = readJson(p);
    if (last && pred(last)) return last;
    await sleep(150);
  }
  return last;
}
function killTree(proc) {
  if (!proc || proc.exitCode !== null) return;
  try { spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
}

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const calls = [];
  const llm = await startLlm(calls);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-bgqueue2-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  const childEnv = {
    ...env,
    ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
    ZSUBERA_LLM_API_KEY: 'sk-e2e-bgqueue2',
    ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
    ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
    ZSUBERA_VAULT_TARGET: VAULT_TARGET,
    ZSUBERA_NO_SHELL_OPEN: '1',
  };
  const procs = [];
  const openAgent = async (D) => {
    const tab = await (await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'})).json();
    await sleep(800);
    const ac = new Cdp(tab.webSocketDebuggerUrl);
    await ac.open();
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await ac.ev(`Boolean(document.querySelector('#run-background')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('agent UI not ready');
    return ac;
  };
  const launch = async (debugPort) => {
    const proc = spawn(CHROME, [
      `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
      '--disable-background-networking', '--disable-sync',
      `--remote-debugging-port=${debugPort}`, PAGE_URL,
    ], {env: childEnv, stdio: 'ignore'});
    procs.push(proc);
    const D = await waitDebug(debugPort);
    await sleep(600);
    return {proc, D};
  };
  const runBgWith = async (ac, intent) => {
    await ac.ev(`(() => {
      const el = document.getElementById('intent');
      el.value = ${JSON.stringify(intent)};
      el.dispatchEvent(new Event('input', {bubbles: true}));
      return true;
    })()`);
    await ac.ev(`(() => { document.getElementById('run-background').click(); return true; })()`);
  };
  const callsText = (c) => (c.messages || []).filter((m) => m.role === 'user')
      .map((m) => String(m.content || '')).join('\n');
  let ac1 = null, ac2 = null;
  let exitCode = 1;
  try {
    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    // 1) Browser 1: slow background task running, queue two intents.
    const first = await launch(DEBUG_PORTS[0]);
    ac1 = await openAgent(first.D);
    await runBgWith(ac1, '持久慢任务：慢一点回答');
    let snap = await waitUi(ac1, (s) => !s.bgHidden && !s.bgCancelHidden &&
        s.bgIntent.includes('持久慢任务'), 20000);
    const slowRunning = !snap.bgCancelHidden && snap.bgIntent.includes('持久慢任务');
    await runBgWith(ac1, '持久队列甲：队列一');
    await waitUi(ac1, (s) => s.status.includes('已加入后台排队（第 1 位）') &&
        s.bgQueueText.includes('持久队列甲'), 6000);
    await runBgWith(ac1, '持久队列乙：队列二');
    snap = await waitUi(ac1, (s) => s.bgQueueText.includes('后台排队（2）') &&
        s.bgQueueText.includes('持久队列乙'), 6000);
    const jq1 = await waitFile(queuePath(userDataDir),
        (j) => Array.isArray(j.queue) && j.queue.length === 2, 6000);
    const q1 = jq1 && Array.isArray(jq1.queue) ? jq1.queue.map((x) => String(x.intent || '')) : [];
    const u1 = jq1 && Array.isArray(jq1.queue) ? jq1.queue.map((x) => String(x.start_url || '')) : [];
    const jrun1 = jq1 && jq1.running;
    check('queuing is handled by the service: zsubera-agent-bgqueue.json holds queue [甲, 乙] (start_url = the page tab) plus the running background task record, while the panel shows 后台排队（2）',
          slowRunning && q1.length === 2 && q1[0].includes('持久队列甲') && q1[1].includes('持久队列乙') &&
          u1.length === 2 && u1[0] === PAGE_URL && u1[1] === PAGE_URL &&
          Boolean(jrun1 && String(jrun1.intent || '').includes('持久慢任务') && jrun1.start_url === PAGE_URL) &&
          !snap.bgQueueHidden && snap.bgQueueText.includes('后台排队（2）') &&
          snap.bgQueueText.includes('持久队列甲') && snap.bgQueueText.includes('持久队列乙'),
          JSON.stringify({slowRunning, q: q1.map((x) => x.slice(0, 8)), urls: u1,
                          running: jrun1 && String(jrun1.intent || '').slice(0, 8), ui: snap.bgQueueText.slice(0, 40)}));

    // 2) A brand-new chrome://agent tab (fresh panel) still shows the queue.
    ac2 = await openAgent(first.D);
    snap = await waitUi(ac2, (s) => !s.bgQueueHidden &&
        s.bgQueueText.includes('后台排队（2）') && s.bgQueueText.includes('持久队列甲') &&
        s.bgQueueText.includes('持久队列乙'), 8000);
    check('a fresh chrome://agent panel renders the same queue from service state (not panel memory)',
          !snap.bgQueueHidden && snap.bgQueueText.includes('后台排队（2）') &&
          snap.bgQueueText.includes('持久队列甲') && snap.bgQueueText.includes('持久队列乙') &&
          !snap.bgCancelHidden && snap.bgIntent.includes('持久慢任务'),
          JSON.stringify({queue: snap.bgQueueText.slice(0, 50), bg: snap.bgIntent.slice(0, 20)}));

    // 3) Kill the browser with the slow task running and two intents queued.
    const callsBeforeRestart = calls.length;
    ac1.close(); ac2.close(); ac1 = null; ac2 = null;
    killTree(first.proc);
    await sleep(1200);
    const jqAfterKill = readJson(queuePath(userDataDir));
    const second = await launch(DEBUG_PORTS[1]);   // no panel opened on purpose
    const sessions = await waitFile(sessionsPath(userDataDir), (j) => {
      const list = (j && Array.isArray(j.sessions)) ? j.sessions : [];
      const a = list.find((s) => String(s.intent || '').includes('持久队列甲'));
      const b = list.find((s) => String(s.intent || '').includes('持久队列乙'));
      const r = list.find((s) => String(s.conclusion || '').includes('持久慢任务恢复完成'));
      return Boolean(a && b && r && String(a.conclusion || '').includes('持久甲完成') &&
                     String(b.conclusion || '').includes('持久乙完成'));
    }, 45000);
    const sessList = (sessions && Array.isArray(sessions.sessions)) ? sessions.sessions : [];
    const entryA = sessList.find((s) => String(s.intent || '').includes('持久队列甲'));
    const entryB = sessList.find((s) => String(s.intent || '').includes('持久队列乙'));
    const entryR = sessList.find((s) => String(s.conclusion || '').includes('持久慢任务恢复完成'));
    const afterRestartCalls = calls.slice(callsBeforeRestart);
    const idxR = afterRestartCalls.findIndex((c) => callsText(c).includes('恢复上次中断的后台任务'));
    const idxA = afterRestartCalls.findIndex((c) => callsText(c).includes('持久队列甲'));
    const idxB = afterRestartCalls.findIndex((c) => callsText(c).includes('持久队列乙'));
    const recoveredCallText = idxR >= 0 ? callsText(afterRestartCalls[idxR]) : '';
    const jqAfterRestart = await waitFile(queuePath(userDataDir),
        (j) => Array.isArray(j.queue) && j.queue.length === 0 && !j.running, 8000);
    check('after a browser restart the running task is recovered first (【恢复上次中断的后台任务】+ original intent, original page), then the queue drains in order (甲 then 乙) with no panel interaction',
          Boolean(jqAfterKill && jqAfterKill.queue && jqAfterKill.queue.length === 2 &&
                  jqAfterKill.running && String(jqAfterKill.running.intent || '').includes('持久慢任务')) &&
          Boolean(entryR && entryA && entryB) &&
          String(entryR.intent || '').includes('【恢复上次中断的后台任务】') &&
          String(entryR.intent || '').includes('持久慢任务') &&
          recoveredCallText.includes('【恢复上次中断的后台任务】') &&
          recoveredCallText.includes('持久慢任务') &&
          idxR >= 0 && idxA > idxR && idxB > idxA &&
          Boolean(jqAfterRestart && jqAfterRestart.queue && jqAfterRestart.queue.length === 0 && !jqAfterRestart.running),
          JSON.stringify({leftAfterKill: jqAfterKill && jqAfterKill.queue && jqAfterKill.queue.length,
                          runAfterKill: jqAfterKill && jqAfterKill.running && String(jqAfterKill.running.intent || '').slice(0, 8),
                          idxR, idxA, idxB}));

    // 4) Open the panel on browser 2: both results are chips, queue row hidden.
    const D2 = second.D;
    ac2 = await openAgent(D2);
    snap = await waitUi(ac2, (s) => {
      const joined = s.chips.join('\n');
      return joined.includes('持久队列甲') && joined.includes('持久队列乙') &&
             joined.includes('恢复上次中断的后台任务');
    }, 10000);
    const chipJoined = snap.chips.join('\n');
    check('the recovered task and both queued results were ingested into sessions and appear as chips in the panel; the queue row is hidden',
          (chipJoined.includes('持久队列甲') && chipJoined.includes('持久队列乙') &&
           chipJoined.includes('恢复上次中断的后台任务')) &&
          snap.bgQueueHidden && snap.bgCancelHidden &&
          (String(snap.bgConclusion || '').includes('持久乙完成') || String(snap.bgStatus || '').includes('已完成')),
          JSON.stringify({chips: snap.chips.map((c) => c.slice(0, 12)), queueHidden: snap.bgQueueHidden}));

    // 5) Clear persists: enqueue 丙 behind another slow task, clear it, let the
    //    slow task finish, and confirm 丙 never runs.
    await runBgWith(ac2, '持久慢任务：再慢一次');
    await waitUi(ac2, (s) => !s.bgHidden && !s.bgCancelHidden &&
        s.bgIntent.includes('持久慢任务：再慢一次'), 20000);
    await runBgWith(ac2, '重启后队列丙：会被清空');
    const jqWithBing = await waitFile(queuePath(userDataDir),
        (j) => Array.isArray(j.queue) && j.queue.length === 1 &&
               String(j.queue[0].intent || '').includes('重启后队列丙'), 6000);
    await ac2.ev(`(() => { document.getElementById('bg-queue-clear').click(); return true; })()`);
    snap = await waitUi(ac2, (s) => s.bgQueueHidden && s.status.includes('已清空后台排队'), 8000);
    const jqCleared = await waitFile(queuePath(userDataDir),
        (j) => Array.isArray(j.queue) && j.queue.length === 0 && !j.running, 15000);
    // Wait for the running slow task to finish on its own.
    let doneSnap = snap;
    const endWait = Date.now() + 20000;
    while (Date.now() < endWait) {
      doneSnap = await ac2.ev(READ);
      if (doneSnap.bgCancelHidden && String(doneSnap.bgConclusion || '').includes('持久慢任务完成')) break;
      await sleep(200);
    }
    await sleep(800);
    const finalSnap = await ac2.ev(READ);
    const bingCalled = calls.some((c) => callsText(c).includes('重启后队列丙'));
    check('「清空排队」 persists an empty queue and the cleared intent never runs (no model call) even after the running task completes',
          Boolean(jqWithBing && jqWithBing.queue && jqWithBing.queue.length === 1) &&
          snap.bgQueueHidden && snap.status.includes('已清空后台排队') &&
          Boolean(jqCleared && jqCleared.queue && jqCleared.queue.length === 0) &&
          !bingCalled && finalSnap.bgCancelHidden &&
          String(finalSnap.bgConclusion || '').includes('持久慢任务完成') &&
          finalSnap.bgQueueHidden && !finalSnap.status.includes('后台队列已满'),
          JSON.stringify({cleared: jqCleared && jqCleared.queue && jqCleared.queue.length,
                          bingCalled, bg: String(finalSnap.bgConclusion || '').slice(0, 20), status: finalSnap.status}));

    const failed = checks.filter((c) => !c.ok);
    log(`summary: ${checks.length - failed.length}/${checks.length} checks passed`);
    if (failed.length) throw new Error('failed checks: ' + failed.map((c) => c.name).join(' | '));
    exitCode = 0;
  } finally {
    try { if (ac1) ac1.close(); } catch (e) {}
    try { if (ac2) ac2.close(); } catch (e) {}
    for (const p of procs) killTree(p);
    try { llm.closeAllConnections && llm.closeAllConnections(); llm.close(); } catch (e) {}
    try { site.closeAllConnections && site.closeAllConnections(); site.close(); } catch (e) {}
    await sleep(800);
    for (const p of procs) killTree(p);
  }
  process.exit(exitCode);
}

main().catch((e) => {
  console.error('[m8-bgqueue2-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
