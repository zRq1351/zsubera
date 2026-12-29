#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Background task crash recovery (0.18.0) E2E:
//   - while a background task is running it is persisted as `running` in
//     zsubera-agent-bgqueue.json (intent + start_url) alongside queued items;
//   - after killing the browser mid-task, relaunching on the same profile
//     auto-runs the recovered task FIRST with an intent carrying
//     【恢复上次中断的后台任务】+ the original intent, then runs the queued
//     intent — all without opening the panel; both results are ingested;
//   - the queue file ends normalized (queue [], running null);
//   - the panel shows chips for the recovered task and the queued one;
//   - a cleanly cancelled or finished background task clears `running` and is
//     NOT recovered after another restart.
//
// Usage: node scripts/m8_bgrecover_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_bgrecover_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18988;
const LLM_PORT = 18989;
const DEBUG_PORTS = [19619, 19620, 19623];
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;

const log = (...args) => console.log('[m8-bgrecover-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>后台恢复测试页</title></head>
<body><h1>后台恢复测试页</h1><p>一个小页面。</p></body></html>`;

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
          res.end(JSON.stringify({id: 'cmpl-bgrecover', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: 'stop',
                                             message: {role: 'assistant', content}}]}));
        };
        if (allUser.includes('恢复上次中断的后台任务')) { await sleep(150); reply('后台恢复完成：续做完毕。'); return; }
        if (allUser.includes('恢复测试慢任务')) { await sleep(60000); reply('不应完成'); return; }
        if (allUser.includes('取消测试任务')) { await sleep(60000); reply('不应完成'); return; }
        if (allUser.includes('排队跟随任务')) { await sleep(150); reply('跟随完成。'); return; }
        await sleep(150);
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-bgrecover-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  const childEnv = {
    ...env,
    ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
    ZSUBERA_LLM_API_KEY: 'sk-e2e-bgrecover',
    ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
    ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
    ZSUBERA_VAULT_TARGET: VAULT_TARGET,
    ZSUBERA_NO_SHELL_OPEN: '1',
  };
  const procs = [];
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
  let ac = null;
  let exitCode = 1;
  try {
    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    // 1) Browser 1: slow background task + one queued intent.
    const first = await launch(DEBUG_PORTS[0]);
    ac = await openAgent(first.D);
    await runBgWith(ac, '恢复测试慢任务：慢慢做');
    let snap = await waitUi(ac, (s) => !s.bgHidden && !s.bgCancelHidden &&
        s.bgIntent.includes('恢复测试慢任务'), 20000);
    const slowRunning = !snap.bgCancelHidden && snap.bgIntent.includes('恢复测试慢任务');
    await runBgWith(ac, '排队跟随任务：排后面');
    snap = await waitUi(ac, (s) => s.bgQueueText.includes('后台排队（1）') &&
        s.bgQueueText.includes('排队跟随任务'), 6000);
    const jq1 = await waitFile(queuePath(userDataDir),
        (j) => j.running && Array.isArray(j.queue) && j.queue.length === 1 &&
               String(j.running.intent || '').includes('恢复测试慢任务'), 8000);
    check('while a background task runs it is persisted as `running` (intent + start_url) alongside the queued intent',
          slowRunning && Boolean(jq1 && jq1.running) &&
          String(jq1.running.intent).includes('恢复测试慢任务') && jq1.running.start_url === PAGE_URL &&
          String(jq1.queue[0].intent || '').includes('排队跟随任务') &&
          !snap.bgQueueHidden && snap.bgQueueText.includes('后台排队（1）'),
          JSON.stringify({running: jq1 && jq1.running && String(jq1.running.intent).slice(0, 10),
                          startUrl: jq1 && jq1.running && jq1.running.start_url, queue: jq1 && jq1.queue && jq1.queue.length}));

    // 2) Kill and restart: recovered task first, then the queued one.
    const callsBeforeRestart = calls.length;
    ac.close(); ac = null;
    killTree(first.proc);
    await sleep(1200);
    const afterKill = readJson(queuePath(userDataDir));
    const second = await launch(DEBUG_PORTS[1]);   // no panel opened on purpose
    const sessions = await waitFile(sessionsPath(userDataDir), (j) => {
      const list = (j && Array.isArray(j.sessions)) ? j.sessions : [];
      const r = list.find((s) => String(s.conclusion || '').includes('后台恢复完成'));
      const f = list.find((s) => String(s.intent || '').includes('排队跟随任务'));
      return Boolean(r && f && String(f.conclusion || '').includes('跟随完成'));
    }, 45000);
    const sessList = (sessions && Array.isArray(sessions.sessions)) ? sessions.sessions : [];
    const entryR = sessList.find((s) => String(s.conclusion || '').includes('后台恢复完成'));
    const entryF = sessList.find((s) => String(s.intent || '').includes('排队跟随任务'));
    const after = calls.slice(callsBeforeRestart);
    const idxR = after.findIndex((c) => callsText(c).includes('恢复上次中断的后台任务'));
    const idxF = after.findIndex((c) => callsText(c).includes('排队跟随任务'));
    const recText = idxR >= 0 ? callsText(after[idxR]) : '';
    check('after a crash/restart the recovered task runs FIRST with 【恢复上次中断的后台任务】 + original intent, then the queued intent runs',
          Boolean(afterKill && afterKill.running &&
                  String(afterKill.running.intent || '').includes('恢复测试慢任务')) &&
          Boolean(entryR && entryF) &&
          String(entryR.intent || '').includes('【恢复上次中断的后台任务】') &&
          String(entryR.intent || '').includes('恢复测试慢任务') &&
          recText.includes('【恢复上次中断的后台任务】') && recText.includes('恢复测试慢任务') &&
          idxR >= 0 && idxF > idxR && String(entryR.background) === 'true',
          JSON.stringify({entryRIntent: entryR && String(entryR.intent).slice(0, 24),
                          idxR, idxF}));
    const jq2 = await waitFile(queuePath(userDataDir),
        (j) => Array.isArray(j.queue) && j.queue.length === 0 && !j.running, 8000);
    check('the queue file is normalized after recovery and drain (queue [] and running null)',
          Boolean(jq2 && jq2.queue.length === 0 && !jq2.running),
          JSON.stringify({queue: jq2 && jq2.queue && jq2.queue.length, running: jq2 && jq2.running}));

    // 3) Panel shows the recovered + queued results as chips.
    ac = await openAgent(second.D);
    snap = await waitUi(ac, (s) => {
      const joined = s.chips.join('\n');
      return joined.includes('恢复上次中断的后台任务') && joined.includes('排队跟随任务');
    }, 10000);
    const chipJoined = snap.chips.join('\n');
    check('the panel lists chips for the recovered task and the queued one, with the queue row hidden',
          chipJoined.includes('恢复上次中断的后台任务') && chipJoined.includes('排队跟随任务') &&
          snap.bgQueueHidden && snap.bgCancelHidden,
          JSON.stringify({chips: snap.chips.map((c) => c.slice(0, 12)), queueHidden: snap.bgQueueHidden}));

    // 4) Clean cancel and clean finish clear `running` and are not recovered.
    await runBgWith(ac, '取消测试任务：会被取消');
    await waitUi(ac, (s) => !s.bgHidden && !s.bgCancelHidden &&
        s.bgIntent.includes('取消测试任务'), 20000);
    const jqRunningCancel = await waitFile(queuePath(userDataDir),
        (j) => j.running && String(j.running.intent || '').includes('取消测试任务'), 6000);
    await ac.ev(`(() => { document.getElementById('bg-cancel').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.bgCancelHidden && s.bgStatus === '已取消', 10000);
    const jqCancelled = await waitFile(queuePath(userDataDir), (j) => !j.running, 6000);
    await runBgWith(ac, '快速完成任务：正常结束');
    snap = await waitUi(ac, (s) => s.bgCancelHidden && s.bgStatus === '已完成' &&
        s.bgIntent.includes('快速完成任务'), 20000);
    const jqFinished = await waitFile(queuePath(userDataDir), (j) => !j.running, 6000);
    const callsBeforeThird = calls.length;
    ac.close(); ac = null;
    killTree(second.proc);
    await sleep(1200);
    const third = await launch(DEBUG_PORTS[2]);   // no panel; wait to see if anything auto-runs
    await sleep(3500);
    const afterThird = calls.slice(callsBeforeThird);
    const reran = afterThird.some((c) => {
      const t = callsText(c);
      return t.includes('取消测试任务') || t.includes('恢复上次中断的后台任务') || t.includes('快速完成任务');
    });
    check('a cleanly cancelled or finished background task clears `running` and is NOT recovered after another restart',
          Boolean(jqRunningCancel && jqRunningCancel.running) &&
          Boolean(jqCancelled && !jqCancelled.running) &&
          Boolean(jqFinished && !jqFinished.running) &&
          !reran && afterThird.length === 0,
          JSON.stringify({cancelRunning: Boolean(jqRunningCancel && jqRunningCancel.running),
                          afterCancel: jqCancelled && jqCancelled.running,
                          afterFinish: jqFinished && jqFinished.running,
                          callsAfterThird: afterThird.length, reran}));
    killTree(third.proc);

    const failed = checks.filter((c) => !c.ok);
    log(`summary: ${checks.length - failed.length}/${checks.length} checks passed`);
    if (failed.length) throw new Error('failed checks: ' + failed.map((c) => c.name).join(' | '));
    exitCode = 0;
  } finally {
    try { if (ac) ac.close(); } catch (e) {}
    for (const p of procs) killTree(p);
    try { llm.closeAllConnections && llm.closeAllConnections(); llm.close(); } catch (e) {}
    try { site.closeAllConnections && site.closeAllConnections(); site.close(); } catch (e) {}
    await sleep(800);
    for (const p of procs) killTree(p);
  }
  process.exit(exitCode);
}

main().catch((e) => {
  console.error('[m8-bgrecover-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
