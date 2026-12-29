#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Per-task token budget (Unreleased) E2E:
//   - settings budget panel exposes #budget-max-tokens; saving {max_steps:14,
//     max_seconds:300, max_tokens:200} returns 预算已保存 and reloads as 200;
//   - fake LLM answers every turn with usage 100/50/150; a task needs two
//     model turns (tool_call read_page → final answer 预算内完成。):
//       limit 200: turn 1 total 150 < 200 runs the tool; turn 2 total 300 ≥ 200
//       fails BEFORE handling the answer with 已达到单任务 Token 预算上限（上限
//       200 tokens，本次已用 300 tokens）, trace 达到单任务 Token 预算上限,
//       no third model call (calls=2), status 失败, budget row shows
//       Token 300/上限 200 and usage row shows 本次 100+100/50+50/300;
//       limit 0 (unlimited): the same two-turn task completes with 预算内完成。,
//       task usage 300, session usage 600, and no Token limit in budget text.
//
// Usage: node scripts/m8_tokenbudget_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_tokenbudget_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19120;
const LLM_PORT = 19121;
const DEBUG_PORT = 19665;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;

const log = (...args) => console.log('[m8-tokenbudget-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Token 预算测试页</title></head>
<body><h1>Token 预算测试页</h1><p>测试页面内容。</p></body></html>`;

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
        const msgs = parsed.messages || [];
        const hasToolResult = msgs.some((m) => m.role === 'tool');
        await sleep(50);
        const usage = {prompt_tokens: 100, completion_tokens: 50, total_tokens: 150};
        let message;
        let finish = 'stop';
        if (!hasToolResult) {
          message = {role: 'assistant', content: '', tool_calls: [{id: 'call_read_1', type: 'function',
              function: {name: 'read_page', arguments: '{}'}}]};
          finish = 'tool_calls';
        } else {
          message = {role: 'assistant', content: '预算内完成。'};
        }
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({id: 'cmpl-tokenbudget', object: 'chat.completion',
            choices: [{index: 0, finish_reason: finish, message}], usage}));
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

async function waitDebug() {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${D}/json/version`)).ok) return; } catch (e) {}
    await sleep(500);
  }
  throw new Error('DevTools endpoint did not come up');
}

const READ = `(() => {
  const txt = (s) => (document.querySelector(s) || {}).textContent || '';
  const val = (s) => { const el = document.querySelector(s); return el ? el.value : ''; };
  const q = (s) => document.querySelector(s);
  return {
    status: txt('#status'), conclusion: txt('#conclusion'), error: txt('#error'), trace: txt('#trace'),
    budgetText: txt('#budget-text'), usageText: txt('#usage-text'),
    budgetStatus: txt('#budget-status'), budgetTokensValue: val('#budget-max-tokens'),
    settingsShown: q('#view-settings') ? !q('#view-settings').hidden : false,
    onboardingShown: q('#onboarding-overlay') ? !q('#onboarding-overlay').hidden : false,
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-tokenbudget-'));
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-tokenbudget',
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
      ready = await ac.ev(`Boolean(document.querySelector('#budget-max-tokens')) && Boolean(document.querySelector('#start')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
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
    const saveBudget = async (steps, seconds, tokens) => {
      await ac.ev(`(() => {
        const set = (id, v) => { const el = document.getElementById(id); el.value = v;
          el.dispatchEvent(new Event('input', {bubbles: true})); };
        set('budget-max-steps', ${JSON.stringify(String(steps))});
        set('budget-max-seconds', ${JSON.stringify(String(seconds))});
        set('budget-max-tokens', ${JSON.stringify(String(tokens))});
        document.getElementById('budget-save').click();
        return true;
      })()`);
      return await waitUi(ac, (s) => s.budgetStatus === '预算已保存', 6000);
    };
    const submit = async (intent) => {
      await ac.ev(`(() => {
        const el = document.getElementById('intent');
        el.value = ${JSON.stringify(intent)};
        el.dispatchEvent(new Event('input', {bubbles: true}));
        return true;
      })()`);
      await ac.ev(`(() => { document.getElementById('start').click(); return true; })()`);
    };

    // Save token limit 200 via the settings budget panel.
    await ac.ev(`(() => { document.querySelector('#tab-settings').click(); return true; })()`);
    await waitUi(ac, (s) => s.settingsShown, 6000);
    snap = await saveBudget(14, 300, 200);
    check('the budget panel saves max_tokens=200 alongside steps/seconds and reloads the value from settings',
          snap.budgetStatus === '预算已保存' && snap.budgetTokensValue === '200',
          JSON.stringify({status: snap.budgetStatus, value: snap.budgetTokensValue}));

    // Task with two turns (150 + 150 tokens) must fail at 300 >= 200.
    await ac.ev(`(() => { document.querySelector('#tab-task').click(); return true; })()`);
    await sleep(200);
    const callsBefore = calls.length;
    await submit('Token 预算测试：两步任务（限制 200）');
    snap = await waitUi(ac, (s) => s.status === '失败' || s.status === '已完成', 25000);
    const taskCalls = calls.length - callsBefore;
    check('limit 200 stops the task after the second response reaches 300 tokens: clear error, trace, budget & usage rows, no third model call',
          snap.status === '失败' &&
          (snap.trace || '').includes('已达到单任务 Token 预算上限') &&
          (snap.trace || '').includes('上限 200 tokens') &&
          (snap.trace || '').includes('本次已用 300 tokens') &&
          (snap.trace || '').includes('达到单任务 Token 预算上限') &&
          taskCalls === 2 &&
          !(snap.conclusion || '').includes('预算内完成。') &&
          snap.budgetText.includes('Token 300/上限 200') &&
          snap.usageText.includes('本次 输入 200 / 输出 100 tokens（共 300）'),
          JSON.stringify({status: snap.status, calls: taskCalls,
                          traceHasBudget: (snap.trace || '').includes('已达到单任务 Token 预算上限'),
                          budget: snap.budgetText, usage: snap.usageText}));

    // Set limit 0 (unlimited): the same task completes with 300 tokens.
    await ac.ev(`(() => { document.querySelector('#tab-settings').click(); return true; })()`);
    await waitUi(ac, (s) => s.settingsShown, 6000);
    snap = await saveBudget(14, 300, 0);
    const savedZero = snap.budgetStatus === '预算已保存' && snap.budgetTokensValue === '0';
    await ac.ev(`(() => { document.querySelector('#tab-task').click(); return true; })()`);
    await sleep(200);
    const callsBefore2 = calls.length;
    await submit('Token 预算测试：两步任务（不限）');
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status === '失败', 25000);
    const taskCalls2 = calls.length - callsBefore2;
    check('limit 0 means unlimited: the two-turn task completes (预算内完成。), task usage 300 and session usage 600, budget row hides the Token limit',
          savedZero && snap.status === '已完成' &&
          (snap.conclusion || '').includes('预算内完成。') && !(snap.error || '') &&
          taskCalls2 === 2 &&
          snap.budgetText.includes('模型步数 2/14') && !snap.budgetText.includes('Token ') &&
          snap.usageText.includes('本次 输入 200 / 输出 100 tokens（共 300）') &&
          snap.usageText.includes('会话累计 输入 400 / 输出 200 tokens（共 600）'),
          JSON.stringify({status: snap.status, calls: taskCalls2, budget: snap.budgetText,
                          usage: snap.usageText}));

    const failed = checks.filter((c) => !c.ok);
    log(`summary: ${checks.length - failed.length}/${checks.length} checks passed`);
    if (failed.length) throw new Error('failed checks: ' + failed.map((c) => c.name).join(' | '));
    exitCode = 0;
  } finally {
    try { if (ac) ac.close(); } catch (e) {}
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
    try { llm.closeAllConnections && llm.closeAllConnections(); llm.close(); } catch (e) {}
    try { site.closeAllConnections && site.closeAllConnections(); site.close(); } catch (e) {}
    await sleep(600);
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
  }
  process.exit(exitCode);
}

main().catch((e) => {
  console.error('[m8-tokenbudget-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
