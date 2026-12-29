#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Cost estimation (Unreleased) E2E:
//   - settings exposes 费用估算 panel (#cost-prompt-price, #cost-completion-price,
//     #cost-save, #cost-status); invalid negative price is rejected with
//     价格必须是 0–1000000 之间的数字; valid prices 2 / 8 (CNY per million
//     tokens) save with 费用估算设置已保存 and survive a settings reload;
//   - Task 1 fake usage 120/30/150 → usage row keeps the existing token text
//     and appends 估算费用：本次 ¥0.000480 / 会话 ¥0.000480
//     (120/1e6*2 + 30/1e6*8 = 0.00048);
//   - Task 2 fake usage 200/40/240 → task cost 200/1e6*2 + 40/1e6*8 = 0.00072
//     (¥0.000720), session prompt 320 / completion 70 → 0.00064 + 0.00056 =
//     0.0012 (¥0.001200); token text still shows 本次 240 / 会话累计 390.
//
// Usage: node scripts/m8_costestimate_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_costestimate_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19130;
const LLM_PORT = 19131;
const DEBUG_PORT = 19667;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;

const log = (...args) => console.log('[m8-costestimate-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>费用估算测试页</title></head>
<body><h1>费用估算测试页</h1><p>测试页面内容。</p></body></html>`;

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(PAGE_HTML);
    });
    s.listen(SITE_PORT, '127.0.0.1', () => resolve(s));
  });
}

function startLlm() {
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
        const userText = (parsed.messages || []).filter((m) => m.role === 'user')
            .map((m) => typeof m.content === 'string' ? m.content : '').join('\n');
        await sleep(50);
        let content = '默认完成。';
        let usage = {prompt_tokens: 10, completion_tokens: 5, total_tokens: 15};
        if (userText.includes('费用估算测试一')) {
          content = '费用估算完成。';
          usage = {prompt_tokens: 120, completion_tokens: 30, total_tokens: 150};
        } else if (userText.includes('费用估算测试二')) {
          content = '费用估算二完成。';
          usage = {prompt_tokens: 200, completion_tokens: 40, total_tokens: 240};
        }
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({id: 'cmpl-cost', object: 'chat.completion',
            choices: [{index: 0, finish_reason: 'stop',
                       message: {role: 'assistant', content}}], usage}));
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
    status: txt('#status'), conclusion: txt('#conclusion'), usageText: txt('#usage-text'),
    costStatus: txt('#cost-status'), costPromptValue: val('#cost-prompt-price'),
    costCompletionValue: val('#cost-completion-price'),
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
  const llm = await startLlm();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-cost-'));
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-cost',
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
      ready = await ac.ev(`Boolean(document.querySelector('#cost-prompt-price')) && Boolean(document.querySelector('#start')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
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
    const setCostFields = async (prompt, completion, clickSave = true) => {
      await ac.ev(`(() => {
        const set = (id, v) => { const el = document.getElementById(id); el.value = v;
          el.dispatchEvent(new Event('input', {bubbles: true})); };
        set('cost-prompt-price', ${JSON.stringify(String(prompt))});
        set('cost-completion-price', ${JSON.stringify(String(completion))});
        ${clickSave ? "document.getElementById('cost-save').click();" : ''}
        return true;
      })()`);
    };

    await ac.ev(`(() => { document.querySelector('#tab-settings').click(); return true; })()`);
    await waitUi(ac, (s) => s.settingsShown, 6000);
    // Validation.
    await setCostFields('-1', '8');
    snap = await waitUi(ac, (s) => s.costStatus.includes('价格必须是 0–1000000 之间的数字'), 6000);
    const invalidRejected = snap.costStatus.includes('价格必须是 0–1000000 之间的数字');
    // Valid save 2 / 8.
    await setCostFields('2', '8');
    snap = await waitUi(ac, (s) => s.costStatus === '费用估算设置已保存', 6000);
    const savedOk = snap.costStatus === '费用估算设置已保存';
    // Reload settings via tab switch.
    await ac.ev(`(() => { document.querySelector('#tab-task').click(); return true; })()`);
    await sleep(200);
    await ac.ev(`(() => { document.querySelector('#tab-settings').click(); return true; })()`);
    await sleep(500);
    snap = await waitUi(ac, (s) => s.settingsShown && s.costPromptValue === '2' && s.costCompletionValue === '8', 6000);
    check('settings rejects negative prices, saves input=2 / output=8 CNY per million tokens and restores both after reloading settings',
          invalidRejected && savedOk && snap.costPromptValue === '2' && snap.costCompletionValue === '8',
          JSON.stringify({invalidRejected, savedOk, prompt: snap.costPromptValue, completion: snap.costCompletionValue}));

    const submit = async (intent) => {
      await ac.ev(`(() => {
        const el = document.getElementById('intent');
        el.value = ${JSON.stringify(intent)};
        el.dispatchEvent(new Event('input', {bubbles: true}));
        return true;
      })()`);
      await ac.ev(`(() => { document.getElementById('start').click(); return true; })()`);
    };

    // Task 1: 120/30/150 → task & session cost ¥0.000480.
    await ac.ev(`(() => { document.querySelector('#tab-task').click(); return true; })()`);
    await sleep(200);
    await submit('费用估算测试一：单轮任务');
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status === '失败', 25000);
    check('Task 1 keeps the existing token usage text and appends 估算费用：本次 ¥0.000480 / 会话 ¥0.000480 (120/30 tokens at prices 2/8)',
          snap.status === '已完成' && (snap.conclusion || '').includes('费用估算完成。') &&
          snap.usageText.includes('模型用量：本次 输入 120 / 输出 30 tokens（共 150）') &&
          snap.usageText.includes('会话累计 输入 120 / 输出 30 tokens（共 150）') &&
          snap.usageText.includes('估算费用：本次 ¥0.000480 / 会话 ¥0.000480'),
          JSON.stringify({usage: snap.usageText}));

    // Task 2: 200/40/240 → task ¥0.000720, session ¥0.001200.
    await submit('费用估算测试二：第二轮任务');
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status === '失败', 25000);
    check('Task 2 accumulates session cost correctly: 本次 ¥0.000720 / 会话 ¥0.001200 (session 320/70 tokens) while tokens reset per task',
          snap.status === '已完成' && (snap.conclusion || '').includes('费用估算二完成。') &&
          snap.usageText.includes('模型用量：本次 输入 200 / 输出 40 tokens（共 240）') &&
          snap.usageText.includes('会话累计 输入 320 / 输出 70 tokens（共 390）') &&
          snap.usageText.includes('估算费用：本次 ¥0.000720 / 会话 ¥0.001200'),
          JSON.stringify({usage: snap.usageText}));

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
  console.error('[m8-costestimate-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
