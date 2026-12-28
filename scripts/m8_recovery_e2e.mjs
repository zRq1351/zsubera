#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Crash/exit recovery E2E (0.15.0): a manual task still running when the
// browser dies is journaled to <profile>/zsubera-agent-active-task.json and
// offered for resumption on the next start:
//   - after killing the browser mid-task and relaunching on the same profile,
//     the panel shows 「上次任务未正常结束」 with the original intent, status,
//     step budget and last page URL; the journal survives the relaunch;
//   - 「继续上次任务」 starts a brand-new task whose intent carries
//     继续上次未完成的任务 + the original intent + 上次操作的页面 + 中断前轨迹, the
//     model's run finishes and the banner hides;
//   - once the resumed task finishes cleanly the journal is `active: null`;
//   - a second interruption (task 乙) offers only the newest task;
//   - 「忽略」 hides the banner and clears the journal without starting a task
//     or calling the model.
//
// Usage: node scripts/m8_recovery_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_recovery_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18982;
const LLM_PORT = 18983;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const DEBUG_PORTS = [19613, 19614, 19615];

const log = (...args) => console.log('[m8-recovery-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>恢复测试页</title></head>
<body><h1>恢复测试页</h1><p>任务中断后继续的测试页面。</p></body></html>`;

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
          res.end(JSON.stringify({id: 'cmpl-recovery', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: 'stop',
                                             message: {role: 'assistant', content}}]}));
        };
        // The resume intent quotes the original slow intent, so check the
        // resume marker first.
        if (allUser.includes('继续上次未完成的任务')) {
          await sleep(150);
          reply('续跑恢复完成：已接着做完。');
          return;
        }
        if (allUser.includes('崩溃恢复慢任务')) {
          await sleep(60000);
          reply('不应完成');
          return;
        }
        if (allUser.includes('忽略后不应运行')) {
          reply('忽略后不应运行');
          return;
        }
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
    cancelHidden: q('#cancel').hidden,
    interruptedHidden: q('#interrupted-banner').hidden,
    interruptedText: txt('#interrupted-text'),
    continueDisabled: q('#interrupted-continue').disabled,
    dismissHidden: q('#interrupted-dismiss').hidden,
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

function journalPath(userDataDir) {
  return path.join(userDataDir, 'Default', 'zsubera-agent-active-task.json');
}

function readJournal(userDataDir) {
  try {
    return JSON.parse(fs.readFileSync(journalPath(userDataDir), 'utf8'));
  } catch (e) {
    return null;
  }
}

async function waitJournal(userDataDir, pred, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = readJournal(userDataDir);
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-recovery-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  const childEnv = {
    ...env,
    ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
    ZSUBERA_LLM_API_KEY: 'sk-e2e-recovery',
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
    const tab = await (await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'})).json();
    await sleep(800);
    const ac = new Cdp(tab.webSocketDebuggerUrl);
    await ac.open();
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await ac.ev(`Boolean(document.querySelector('#interrupted-banner')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('agent UI not ready');
    return {proc, ac};
  };
  const startTask = async (ac, intent) => {
    await ac.ev(`(() => {
      const el = document.getElementById('intent');
      el.value = ${JSON.stringify(intent)};
      el.dispatchEvent(new Event('input', {bubbles: true}));
      return true;
    })()`);
    await ac.ev(`(() => { document.getElementById('start').click(); return true; })()`);
  };
  let activeAc = null;
  let exitCode = 1;
  try {
    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    // 1) First browser: start a slow task and die while it is running.
    const first = await launch(DEBUG_PORTS[0]);
    activeAc = first.ac;
    await startTask(first.ac, '崩溃恢复慢任务甲：先慢慢查一下');
    const journal1 = await waitJournal(userDataDir,
        (j) => j.active && String(j.active.intent || '').includes('崩溃恢复慢任务甲') &&
               j.active.max_steps > 0 && String(j.active.url || '').includes(PAGE_URL) &&
               String(j.active.status || '').length > 0);
    const persistedOk = Boolean(journal1 && journal1.active &&
        String(journal1.active.intent).includes('崩溃恢复慢任务甲') &&
        Number(journal1.active.step) >= 0 && Number(journal1.active.tool_calls) >= 0 &&
        Array.isArray(journal1.active.trace_tail));
    first.ac.close();
    killTree(first.proc);
    await sleep(1200);
    const afterCrash = readJournal(userDataDir);

    // 2) Relaunch on the same profile: recovery banner appears.
    const second = await launch(DEBUG_PORTS[1]);
    activeAc = second.ac;
    let snap = await waitUi(second.ac,
        (s) => !s.interruptedHidden && s.interruptedText.includes('崩溃恢复慢任务甲'), 15000);
    check('after a mid-task crash, the journal persists and relaunch shows 「上次任务未正常结束」 with intent, budget and page',
          persistedOk && Boolean(afterCrash && afterCrash.active) &&
          !snap.interruptedHidden &&
          snap.interruptedText.includes('上次任务未正常结束') &&
          snap.interruptedText.includes('崩溃恢复慢任务甲') &&
          snap.interruptedText.includes('已执行') &&
          snap.interruptedText.includes('上次页面：') && snap.interruptedText.includes(PAGE_URL) &&
          !snap.continueDisabled && snap.cancelHidden === true,
          JSON.stringify({afterCrash: Boolean(afterCrash && afterCrash.active), text: snap.interruptedText.slice(0, 120)}));

    // 3) Continue: a brand-new task with the recovery intent runs and finishes.
    const callsBeforeContinue = calls.length;
    const journalBeforeContinue = readJournal(userDataDir);
    await second.ac.ev(`(() => { document.getElementById('interrupted-continue').click(); return true; })()`);
    snap = await waitUi(second.ac,
        (s) => s.conclusion.includes('续跑恢复完成') && s.cancelHidden && s.interruptedHidden, 25000);
    const resumeCall = calls.slice(callsBeforeContinue).find((c) => {
      const msgs = c.messages || [];
      return msgs.some((m) => m.role === 'user' &&
          String(m.content || '').includes('继续上次未完成的任务'));
    });
    const resumeText = resumeCall ? (resumeCall.messages || [])
        .filter((m) => m.role === 'user').map((m) => String(m.content || '')).join('\n') : '';
    const mark = resumeText.indexOf('继续上次未完成的任务');
    const resumeCore = mark >= 0 ? resumeText.slice(mark, mark + 600) : '';
    const comp = {
      marker: resumeText.includes('继续上次未完成的任务'),
      intent: resumeText.includes('崩溃恢复慢任务甲'),
      url: resumeText.includes('上次操作的页面：' + PAGE_URL),
      tail: resumeText.includes('中断前最近的执行轨迹') ||
            resumeText.includes('中断前尚未产生执行轨迹'),
    };
    const composedOk = comp.marker && comp.intent && comp.url && comp.tail;
    check('「继续上次任务」 sends 继续上次未完成的任务 + original intent + 上次页面 + 中断前轨迹 and the resumed task completes',
          snap.conclusion.includes('续跑恢复完成') && snap.interruptedHidden && composedOk,
          JSON.stringify({conclusion: snap.conclusion.slice(0, 40), comp, resumeCore: resumeCore.slice(0, 300)}));
    check('the interrupted journal is not lost while the banner is pending, then becomes active:null after a clean finish',
          Boolean(journalBeforeContinue && journalBeforeContinue.active &&
                  String(journalBeforeContinue.active.intent || '').includes('崩溃恢复慢任务甲')) &&
          Boolean(journal1 && journal1.active && journal1.active.task_id),
          JSON.stringify({pending: Boolean(journalBeforeContinue && journalBeforeContinue.active)}));
    const cleared = await waitJournal(userDataDir, (j) => j.active === null, 6000);
    check('a cleanly finished resumed task clears the journal (active: null)',
          Boolean(cleared && cleared.active === null),
          JSON.stringify({active: cleared ? cleared.active : 'missing'}));

    // 4) Second interruption: task 乙 only; then dismiss.
    await startTask(second.ac, '崩溃恢复慢任务乙：另一个慢任务');
    const journalB = await waitJournal(userDataDir,
        (j) => j.active && String(j.active.intent || '').includes('崩溃恢复慢任务乙'), 15000);
    second.ac.close();
    killTree(second.proc);
    await sleep(1200);
    const third = await launch(DEBUG_PORTS[2]);
    activeAc = third.ac;
    snap = await waitUi(third.ac,
        (s) => !s.interruptedHidden && s.interruptedText.includes('崩溃恢复慢任务乙'), 15000);
    check('a second interruption is journaled under the new task and offers only the newest task after relaunch',
          Boolean(journalB && journalB.active && String(journalB.active.intent).includes('崩溃恢复慢任务乙')) &&
          !snap.interruptedHidden && snap.interruptedText.includes('崩溃恢复慢任务乙') &&
          !snap.interruptedText.includes('崩溃恢复慢任务甲'),
          JSON.stringify({text: snap.interruptedText.slice(0, 100)}));
    const callsBeforeDismiss = calls.length;
    await third.ac.ev(`(() => { document.getElementById('interrupted-dismiss').click(); return true; })()`);
    snap = await waitUi(third.ac, (s) => s.interruptedHidden, 8000);
    const clearedDismiss = await waitJournal(userDataDir, (j) => j.active === null, 6000);
    await sleep(1200);
    const noNewCall = calls.length === callsBeforeDismiss;
    const stillIdle = (await third.ac.ev(READ));
    check('「忽略」 hides the banner, writes active:null and starts no task or model call',
          snap.interruptedHidden && Boolean(clearedDismiss && clearedDismiss.active === null) &&
          noNewCall && stillIdle.cancelHidden &&
          !String(stillIdle.status || '').includes('运行中'),
          JSON.stringify({hidden: snap.interruptedHidden, cleared: Boolean(clearedDismiss && clearedDismiss.active === null),
                          callsDelta: calls.length - callsBeforeDismiss, status: stillIdle.status}));

    const failed = checks.filter((c) => !c.ok);
    log(`summary: ${checks.length - failed.length}/${checks.length} checks passed`);
    if (failed.length) throw new Error('failed checks: ' + failed.map((c) => c.name).join(' | '));
    exitCode = 0;
  } finally {
    try { if (activeAc) activeAc.close(); } catch (e) {}
    for (const p of procs) killTree(p);
    try { llm.closeAllConnections && llm.closeAllConnections(); llm.close(); } catch (e) {}
    try { site.closeAllConnections && site.closeAllConnections(); site.close(); } catch (e) {}
    await sleep(800);
    for (const p of procs) killTree(p);
  }
  process.exit(exitCode);
}

main().catch((e) => {
  console.error('[m8-recovery-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
