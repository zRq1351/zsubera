#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Long-task UI responsiveness & history lazy-load E2E (0.31.1):
//   Reproduces the "after running a long time the window won't open / panel is
//   blank" report: a 100+ step task with large read_page snapshots used to push
//   multi-MB state (all archived sessions with full traces) on every streaming
//   tick and rebuild the whole trace/audit DOM each time. Now:
//   - live pushes strip archived session trace/audit/downloads;
//   - the trace DOM is rendered incrementally;
//   - archived session detail (trace/audit) is fetched on demand when a history
//     chip is clicked and fully rendered.
//
// Usage: node scripts/m9_uilongtask_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m9_uilongtask_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19052;
const LLM_PORT = 19053;
const DEBUG_PORT = 19822;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const LONG_STEPS = 80;

const log = (...args) => console.log('[m9-uilongtask-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const LONG_TEXT = '长任务页面正文填充内容用于放大快照体积。'.repeat(260);
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>长任务界面测试页</title></head><body>
<h1>长任务界面测试页</h1><p>${LONG_TEXT}</p>
<a href="#top">回到顶部</a>
</body></html>`;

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
      req.on('end', () => {
        let parsed = {};
        try { parsed = JSON.parse(body); } catch (e) {}
        calls.push(parsed);
        const messages = parsed.messages || [];
        const allUserText = messages.filter((m) => m.role === 'user')
            .map((m) => String(m.content || '')).join('\n');
        const tools = messages.filter((m) => m.role === 'tool');
        const reply = (message) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-m9-uilongtask', object: 'chat.completion',
            choices: [{index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop'}],
          }));
        };
        if (allUserText.includes('长任务界面测试')) {
          if (tools.length < LONG_STEPS) {
            reply({
              role: 'assistant', content: '',
              tool_calls: [{id: 'call_long_' + (tools.length + 1), type: 'function',
                            function: {name: 'read_page',
                                       arguments: JSON.stringify({max_chars: 6000})}}],
            });
          } else {
            reply({role: 'assistant', content: '长任务完成。'});
          }
          return;
        }
        if (allUserText.includes('短任务界面测试')) {
          if (tools.length === 0) {
            reply({
              role: 'assistant', content: '',
              tool_calls: [{id: 'call_short_1', type: 'function',
                            function: {name: 'read_page', arguments: '{}'}}],
            });
          } else {
            reply({role: 'assistant', content: '短任务完成。'});
          }
          return;
        }
        reply({role: 'assistant', content: '未知任务。'});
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
      for (const {reject} of this.pending.values()) {
        reject(new Error('CDP websocket closed'));
      }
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
    traceCount: document.querySelectorAll('#trace li').length,
    auditCount: document.querySelectorAll('#audit li').length,
    startDisabled: Boolean(document.querySelector('#start').disabled),
  };
})()`;

async function waitUi(cdp, pred, timeoutMs = 90000, stepMs = 120) {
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m9-uilongtask-'));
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-uilongtask',
      ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
      ZSUBERA_NO_SHELL_OPEN: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const chromeLog = fs.createWriteStream(path.join(os.tmpdir(), 'm9_uilongtask_chrome.log'));
  chrome.stdout.pipe(chromeLog);
  chrome.stderr.pipe(chromeLog);
  const cds = [];
  let exitCode = 1;
  try {
    await waitDebug();
    await sleep(600);
    const tab = await (await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'})).json();
    await sleep(800);
    const ac = new Cdp(tab.webSocketDebuggerUrl);
    await ac.open();
    cds.push(ac);
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await ac.ev(`Boolean(document.querySelector('#start')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('agent UI not ready');
    // Enable 无限模式 so the 80-step tool loop is not cut off by the default
    // step budget.
    await ac.ev(`(() => {
      const u = document.querySelector('#budget-unlimited');
      if (u) {
        u.checked = true;
        u.dispatchEvent(new Event('change', {bubbles: true}));
      }
      const save = document.querySelector('#budget-save');
      if (save) save.click();
      return Boolean(u && save);
    })()`);
    await sleep(700);

    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };
    const startTask = async (intent) => {
      await ac.ev(`(() => {
        const el = document.getElementById('intent');
        el.value = ${JSON.stringify(intent)};
        el.dispatchEvent(new Event('input', {bubbles: true}));
        document.getElementById('start').click();
        return true;
      })()`);
    };

    // 1) Long task (80 read_page steps with ~6KB snapshots each).
    const t0 = Date.now();
    await startTask('长任务界面测试：连续读取当前页面');
    // Sample UI responsiveness while the task runs.
    let maxEvalGap = 0;
    let lastTick = Date.now();
    let snap = null;
    const deadline = Date.now() + 110000;
    while (Date.now() < deadline) {
      snap = await ac.ev(READ);
      const now = Date.now();
      maxEvalGap = Math.max(maxEvalGap, now - lastTick);
      lastTick = now;
      if (snap.status === '已完成' || snap.status.includes('失败')) break;
      await sleep(100);
    }
    const elapsedSec = ((Date.now() - t0) / 1000).toFixed(1);
    const longTraceCount = snap ? snap.traceCount : 0;
    check('80-step long task finishes and renders its full trace',
          !!snap && snap.status === '已完成' &&
          snap.conclusion.includes('长任务完成。') &&
          longTraceCount >= 300,
          JSON.stringify({status: snap && snap.status, trace: longTraceCount,
                          audit: snap && snap.auditCount, elapsedSec}));
    check('panel stays responsive during and after the long task',
          !!snap && snap.startDisabled === false && maxEvalGap < 5000,
          JSON.stringify({maxEvalGap, startDisabled: snap && snap.startDisabled}));

    // 2) Short task so the long task becomes a non-current archived session.
    await startTask('短任务界面测试：读取一次当前页面');
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status.includes('失败'));
    check('short follow-up task completes and archives the long session',
          !!snap && snap.conclusion.includes('短任务完成。') &&
          (await ac.ev(`Array.from(document.querySelectorAll('#session-strip .session-chip')).some((c) => (c.title || '').includes('长任务界面测试'))`)) === true,
          JSON.stringify({status: snap && snap.status, conclusion: snap && snap.conclusion}));

    // 3) Click the archived long task chip: detail (trace/audit) fetched on demand.
    await ac.ev(`(() => {
      const c = Array.from(document.querySelectorAll('#session-strip .session-chip'))
          .find((el) => (el.title || '').includes('长任务界面测试'));
      if (c) c.click();
      return true;
    })()`);
    snap = await waitUi(ac,
        (s) => s.traceCount >= 300 && s.auditCount >= 50, 15000, 120);
    const historyOk = !!snap && snap.traceCount === longTraceCount &&
        snap.auditCount >= 50 && snap.conclusion.includes('长任务完成。');
    // Trace must render exactly once (no duplicated entries after switching views).
    const stable = await ac.ev(`document.querySelectorAll('#trace li').length`);
    check('history viewer loads the archived trace/audit on demand and renders it once',
          historyOk && stable === longTraceCount,
          JSON.stringify({trace: snap && snap.traceCount, expected: longTraceCount,
                          audit: snap && snap.auditCount, stable,
                          conclusion: snap && snap.conclusion}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m9-uilongtask-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    for (const c of cds) { try { c.close(); } catch (e) {} }
    try { chrome.kill(); } catch (e) {}
    site.close();
    llm.close();
    await sleep(700);
    if (!process.env.ZSUBERA_KEEP_TMP) {
      try { fs.rmSync(userDataDir, {recursive: true, force: true, maxRetries: 3}); } catch (e) {}
    }
  }
  process.exit(exitCode);
}

main();
