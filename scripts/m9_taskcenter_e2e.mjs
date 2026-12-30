#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Task center (0.30.0) E2E:
//   - starting a slow foreground task shows it in #task-center
//     (#tc-fg-text 运行中 + intent, 停止前台 visible); clicking #tc-fg-cancel
//     stops it and the row returns to 空闲;
//   - starting a slow background task shows it in #tc-bg-text + 取消后台;
//   - two intents queued while it runs appear as two .tc-queue-item rows with
//     移除 buttons and summary 「后台排队 2 条」;
//   - clicking the first 移除 removes only 排队任务甲 (model never receives it);
//     the remaining 排队任务乙 stays queued;
//   - clicking #tc-bg-cancel cancels the slow background task, the remaining
//     queued 排队任务乙 starts automatically and finishes (bg conclusion),
//     and the queue list becomes empty; #tc-automation-text summarizes
//     schedules/workflows/history.
//
// Usage: node scripts/m9_taskcenter_e2e.mjs
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.ZSUBERA_CHROME ||
    path.join(REPO, 'chromium', 'src', 'out', 'Agent', 'chrome.exe');
const AGENTD = path.join(REPO, 'agentd', 'target', 'release', 'agentd.exe');
const POLICY = path.join(REPO, 'policy.toml');
const SITE_PORT = 19098;
const LLM_PORT = 19099;
const DEBUG_PORT = 19685;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m9_taskcenter_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const log = (...args) => console.log('[m9-taskcenter-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>任务中心测试页</title></head>
<body><h1>任务中心测试页</h1><p>一个小页面。</p></body></html>`;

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
        const allUser = (parsed.messages || []).filter((m) => m.role === 'user')
            .map((m) => String(m.content || '')).join('\n');
        const reply = (content) => {
          if (res.writableEnded || res.destroyed) return;
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-taskcenter', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: 'stop',
                                             message: {role: 'assistant', content}}]}));
        };
        if (allUser.includes('前台慢任务')) { await sleep(60000); reply('不应完成'); return; }
        if (allUser.includes('后台慢任务')) { await sleep(60000); reply('不应完成'); return; }
        if (allUser.includes('排队任务甲')) { await sleep(120); reply('排队甲完成。'); return; }
        if (allUser.includes('排队任务乙')) { await sleep(120); reply('排队乙完成。'); return; }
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
      for (const {reject} of this.pending.values()) reject(new Error('CDP closed'));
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

async function waitDebug() {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${D}/json/version`)).ok) return; } catch (e) {}
    await sleep(400);
  }
  throw new Error('DevTools endpoint did not come up');
}

const READ = `(() => {
  const q = (s) => document.querySelector(s);
  const txt = (s) => ((q(s) || {}).textContent || '').trim();
  const queue = Array.from(document.querySelectorAll('#tc-queue-list .tc-queue-item')).map((el) => ({
    index: el.dataset['index'] || '',
    text: ((el.querySelector('span') || {}).textContent || '').trim(),
    hasRemove: Boolean(el.querySelector('.tc-queue-remove')),
  }));
  return {
    ready: Boolean(q('#tc-fg-text')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function',
    onboardingShown: q('#onboarding-overlay') ? !q('#onboarding-overlay').hidden : false,
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    tcSummary: txt('#tc-summary'),
    tcFgText: txt('#tc-fg-text'),
    tcFgCancelHidden: q('#tc-fg-cancel') ? q('#tc-fg-cancel').hidden : true,
    tcBgText: txt('#tc-bg-text'),
    tcBgCancelHidden: q('#tc-bg-cancel') ? q('#tc-bg-cancel').hidden : true,
    tcQueue: queue,
    tcQueueText: txt('#tc-queue-list'),
    tcAutomation: txt('#tc-automation-text'),
    bgConclusion: txt('#bg-conclusion'),
    bgQueueText: txt('#bg-queue'),
    bgStatus: txt('#bg-status'),
  };
})()`;

async function waitUi(cdp, pred, timeoutMs = 20000, stepMs = 120) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await cdp.ev(READ);
    if (pred(last)) return last;
    await sleep(stepMs);
  }
  return last;
}

const lastUserText = (req) => (req.messages || []).filter((m) => m.role === 'user')
    .map((m) => String(m.content || '')).join('\n');

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const calls = [];
  const llm = await startLlm(calls);
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m9-taskcenter-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  Object.assign(env, {
    ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
    ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
    ZSUBERA_LLM_API_KEY: '[REDACTED]',
    ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
    ZSUBERA_VAULT_TARGET: VAULT_TARGET,
    ZSUBERA_NO_SHELL_OPEN: '1',
  });
  const chrome = spawn(CHROME, [
    `--user-data-dir=${ud}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, PAGE_URL,
  ], {env, stdio: 'ignore'});
  let ac = null;
  let exitCode = 1;
  try {
    await waitDebug();
    await sleep(700);
    const tab = await (await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'})).json();
    await sleep(900);
    ac = new Cdp(tab.webSocketDebuggerUrl);
    await ac.open();
    let ready = false;
    for (let i = 0; i < 80; i++) {
      ready = await ac.ev(`Boolean(document.querySelector('#tc-fg-text')) && Boolean(document.querySelector('#tc-queue-list')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('agent UI not ready');
    let snap = await ac.ev(READ);
    if (snap.onboardingShown) {
      await ac.ev(`(() => { const b = document.querySelector('#ob-skip'); if (b) b.click(); return true; })()`);
      await waitUi(ac, (s) => !s.onboardingShown, 5000);
    }
    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };
    const setIntent = async (intent) => ac.ev(`(() => {
      const el = document.getElementById('intent');
      el.value = ${JSON.stringify(intent)};
      el.dispatchEvent(new Event('input', {bubbles: true}));
      return true;
    })()`);
    const runBg = async (intent) => {
      await setIntent(intent);
      await ac.ev(`(() => { document.getElementById('run-background').click(); return true; })()`);
    };

    // 1) Foreground task appears in the task center and can be stopped there.
    check('task center is present with idle foreground/background rows and an automation summary',
          snap.tcFgText.includes('空闲') && snap.tcBgText.includes('空闲') &&
          snap.tcFgCancelHidden === true && snap.tcBgCancelHidden === true &&
          snap.tcAutomation.includes('定时任务 0 个（启用 0）') &&
          snap.tcAutomation.includes('自动化流程 0 个'),
          JSON.stringify({fg: snap.tcFgText, bg: snap.tcBgText, automation: snap.tcAutomation}));
    await setIntent('前台慢任务：慢慢回答');
    await ac.ev(`(() => { document.getElementById('start').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.tcFgText.includes('运行中') &&
        s.tcFgText.includes('前台慢任务') && s.tcFgCancelHidden === false, 15000);
    const fgRunningOk = snap.tcFgText.includes('运行中') &&
        snap.tcFgText.includes('前台慢任务') && snap.tcFgCancelHidden === false;
    await ac.ev(`(() => { document.getElementById('tc-fg-cancel').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.tcFgText.includes('空闲') &&
        s.tcFgCancelHidden === true && !s.status.includes('运行中'), 10000);
    check('slow foreground task shows 运行中 + intent + 停止前台 in #task-center; clicking 停止前台 stops it and the row returns to 空闲',
          fgRunningOk && snap.tcFgText.includes('空闲') &&
          snap.tcFgCancelHidden === true &&
          snap.status.includes('已取消'),
          JSON.stringify({status: snap.status, fg: snap.tcFgText}));

    // 2) Slow background task + two queued tasks appear in the task center.
    await runBg('后台慢任务：慢慢执行');
    snap = await waitUi(ac, (s) => s.tcBgText.includes('运行中') &&
        s.tcBgText.includes('后台慢任务') && s.tcBgCancelHidden === false, 20000);
    const bgRunningOk = snap.tcBgText.includes('运行中') &&
        snap.tcBgText.includes('后台慢任务') && snap.tcBgCancelHidden === false;
    await runBg('排队任务甲：队列一');
    await waitUi(ac, (s) => s.tcQueue.length === 1 && s.tcQueueText.includes('排队任务甲'), 6000);
    await runBg('排队任务乙：队列二');
    snap = await waitUi(ac, (s) => s.tcQueue.length === 2 &&
        s.tcQueueText.includes('排队任务甲') && s.tcQueueText.includes('排队任务乙') &&
        s.tcSummary.includes('后台排队 2 条'), 8000);
    check('background task shows 运行中 + 取消后台; two queued intents render as .tc-queue-item rows with 移除 buttons and summary 「后台排队 2 条」',
          bgRunningOk && snap.tcQueue.length === 2 &&
          snap.tcQueue.every((q) => q.hasRemove) &&
          snap.tcQueueText.includes('排队任务甲') && snap.tcQueueText.includes('排队任务乙') &&
          snap.tcSummary.includes('后台排队 2 条') &&
          snap.tcBgCancelHidden === false,
          JSON.stringify({bg: snap.tcBgText, queue: snap.tcQueueText, summary: snap.tcSummary}));

    // 3) Remove the first queued task only.
    await ac.ev(`(() => { const b = document.querySelector('#tc-queue-list .tc-queue-item .tc-queue-remove'); if (b) b.click(); return Boolean(b); })()`);
    snap = await waitUi(ac, (s) => s.tcQueue.length === 1 &&
        s.tcQueueText.includes('排队任务乙') && !s.tcQueueText.includes('排队任务甲'), 8000);
    const removeOk = snap.tcQueue.length === 1 &&
        snap.tcQueueText.includes('排队任务乙') &&
        !snap.tcQueueText.includes('排队任务甲') &&
        snap.bgQueueText.includes('后台排队（1）') &&
        snap.bgQueueText.includes('排队任务乙') &&
        (snap.tcSummary.includes('后台排队 1 条') ||
         snap.tcSummary.includes('已移除后台排队任务 #1'));
    check('clicking the first 移除 removes only 排队任务甲: task center and background card both keep only 排队任务乙',
          removeOk && snap.tcBgCancelHidden === false,
          JSON.stringify({queue: snap.tcQueueText, bgQueue: snap.bgQueueText, summary: snap.tcSummary}));

    // 4) Cancel slow background -> 排队任务乙 auto-starts and completes.
    await ac.ev(`(() => { document.getElementById('tc-bg-cancel').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.tcQueue.length === 0 &&
        s.tcQueueText.includes('无排队任务') &&
        s.bgConclusion.includes('排队乙完成') &&
        s.tcBgText.includes('空闲'), 20000);
    const userTexts = calls.map(lastUserText);
    const sawJia = userTexts.some((t) => t.includes('排队任务甲'));
    const sawYi = userTexts.some((t) => t.includes('排队任务乙'));
    check('clicking 取消后台 cancels the slow task and the remaining queued 排队任务乙 auto-runs to completion; 排队任务甲 is never sent to the model; task center settles to empty queue/空闲',
          snap.tcQueue.length === 0 && snap.tcQueueText.includes('无排队任务') &&
          snap.bgConclusion.includes('排队乙完成') &&
          snap.tcBgCancelHidden === true &&
          snap.tcBgText.includes('空闲') &&
          sawYi && !sawJia &&
          snap.tcAutomation.includes('历史任务'),
          JSON.stringify({bgConclusion: snap.bgConclusion.slice(0, 30), sawJia, sawYi,
                          queue: snap.tcQueueText, automation: snap.tcAutomation}));

    const failed = checks.filter((c) => !c.ok);
    log(`summary: ${checks.length - failed.length}/${checks.length} checks passed`);
    if (failed.length) throw new Error('failed checks: ' + failed.map((c) => c.name).join(' | '));
    exitCode = 0;
  } finally {
    try { if (ac) ac.close(); } catch (e) {}
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
    try { site.close(); llm.close(); } catch (e) {}
    await sleep(500);
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
    for (let i = 0; i < 4; i++) {
      try { fs.rmSync(ud, {recursive: true, force: true, maxRetries: 2}); break; } catch (e) { await sleep(300); }
    }
  }
  process.exit(exitCode);
}

main().catch((e) => {
  console.error('[m9-taskcenter-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
