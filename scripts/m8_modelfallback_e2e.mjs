#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Fallback model (Unreleased) E2E:
//   - settings exposes #llm-fallback-model; saving value fallback-model with
//     settings-save returns 设置已保存 and survives a settings reload;
//   - fake LLM: requests with model=primary-model answer HTTP 400 for tasks 1/2;
//     fallback-model answers success. Task 1 (回退测试一): primary 400 →
//     trace 主模型调用失败，切换备用模型 (HTTP 400) → fallback 200 备用模型完成。
//     exactly 2 calls [primary-model, fallback-model], usage 120;
//   - Task 2 (回退测试二): fallback first returns a read_page tool_call then the
//     final 多轮备用完成。 — calls are [primary-model, fallback-model,
//     fallback-model] (sticky fallback after the switch within the task);
//   - Task 3 (回退测试三): new task resets to primary-model (single call,
//     conclusion 主模型恢复完成。, fallback not called).
//
// Usage: node scripts/m8_modelfallback_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_modelfallback_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19170;
const LLM_PORT = 19171;
const DEBUG_PORT = 19675;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;

const log = (...args) => console.log('[m8-modelfallback-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>模型回退测试页</title></head>
<body><h1>模型回退测试页</h1><p>测试页面内容。</p></body></html>`;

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
    const counters = {};
    const s = http.createServer((req, res) => {
      if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) {
        res.writeHead(404); res.end(); return;
      }
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', async () => {
        let parsed = {};
        try { parsed = JSON.parse(body); } catch (e) {}
        const msgs = parsed.messages || [];
        const userMsgs = msgs.filter((m) => m.role === 'user');
        const lastUser = String(((userMsgs[userMsgs.length - 1]) || {}).content || '');
        let kind = 'other';
        if (lastUser.includes('回退测试一')) kind = 'one';
        else if (lastUser.includes('回退测试二')) kind = 'two';
        else if (lastUser.includes('回退测试三')) kind = 'three';
        counters[kind] = (counters[kind] || 0) + 1;
        calls.push({kind, n: counters[kind], model: String(parsed.model || ''), body: parsed});
        await sleep(50);
        const json = (obj, status = 200) => {
          res.writeHead(status, {'Content-Type': 'application/json'});
          res.end(JSON.stringify(obj));
        };
        const isFallback = String(parsed.model || '') === 'fallback-model';
        if ((kind === 'one' || kind === 'two') && !isFallback) {
          json({error: {message: 'primary model unavailable', type: 'invalid_request_error'}}, 400);
          return;
        }
        if (kind === 'three' && isFallback) {
          json({error: {message: 'fallback should not be used in new task'}}, 500);
          return;
        }
        const usage = {prompt_tokens: 100, completion_tokens: 20, total_tokens: 120};
        if (kind === 'one') {
          json({id: 'cmpl-fb-one', object: 'chat.completion',
                choices: [{index: 0, finish_reason: 'stop',
                           message: {role: 'assistant', content: '备用模型完成。'}}], usage});
          return;
        }
        if (kind === 'two') {
          const hasTool = msgs.some((m) => m.role === 'tool');
          if (!hasTool) {
            json({id: 'cmpl-fb-two-a', object: 'chat.completion',
                  choices: [{index: 0, finish_reason: 'tool_calls',
                             message: {role: 'assistant', content: '',
                                       tool_calls: [{id: 'call_rd_fb', type: 'function',
                                           function: {name: 'read_page', arguments: '{}'}}]}}], usage});
            return;
          }
          json({id: 'cmpl-fb-two-b', object: 'chat.completion',
                choices: [{index: 0, finish_reason: 'stop',
                           message: {role: 'assistant', content: '多轮备用完成。'}}], usage});
          return;
        }
        if (kind === 'three') {
          json({id: 'cmpl-fb-three', object: 'chat.completion',
                choices: [{index: 0, finish_reason: 'stop',
                           message: {role: 'assistant', content: '主模型恢复完成。'}}],
                usage: {prompt_tokens: 50, completion_tokens: 10, total_tokens: 60}});
          return;
        }
        json({id: 'cmpl-fb-other', object: 'chat.completion',
              choices: [{index: 0, finish_reason: 'stop',
                         message: {role: 'assistant', content: '默认完成。'}}], usage});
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
    usageText: txt('#usage-text'), settingsStatus: txt('#settings-status'),
    fallbackValue: val('#llm-fallback-model'),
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-modelfallback-'));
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-modelfallback',
      ZSUBERA_LLM_MODEL: 'primary-model',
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
      ready = await ac.ev(`Boolean(document.querySelector('#llm-fallback-model')) && Boolean(document.querySelector('#start')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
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
    const submit = async (intent) => {
      await ac.ev(`(() => {
        const el = document.getElementById('intent');
        el.value = ${JSON.stringify(intent)};
        el.dispatchEvent(new Event('input', {bubbles: true}));
        return true;
      })()`);
      await ac.ev(`(() => { document.getElementById('start').click(); return true; })()`);
    };

    // Save fallback model in settings and reload to verify persistence.
    await ac.ev(`(() => { document.querySelector('#tab-settings').click(); return true; })()`);
    await waitUi(ac, (s) => s.settingsShown, 6000);
    await ac.ev(`(() => {
      const el = document.getElementById('llm-fallback-model');
      el.value = 'fallback-model';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.getElementById('settings-save').click();
      return true;
    })()`);
    await waitUi(ac, (s) => s.settingsStatus.includes('已保存'), 8000);
    await ac.ev(`(() => { document.querySelector('#tab-task').click(); return true; })()`);
    await sleep(200);
    await ac.ev(`(() => { document.querySelector('#tab-settings').click(); return true; })()`);
    await sleep(500);
    const saved = await waitUi(ac, (s) => s.settingsShown && s.fallbackValue === 'fallback-model', 6000);
    const savedFieldOk = saved.fallbackValue === 'fallback-model';

    // Task 1: primary 400 → fallback success.
    await ac.ev(`(() => { document.querySelector('#tab-task').click(); return true; })()`);
    await sleep(200);
    await submit('回退测试一：主模型 400 后备用模型成功');
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status === '失败', 25000);
    const one = calls.filter((c) => c.kind === 'one');
    const tr1 = snap.trace || '';
    check('settings persists fallback_model; a primary HTTP 400 switches the same turn to fallback-model and completes (备用模型完成。), calls [primary-model, fallback-model]',
          savedFieldOk && snap.status === '已完成' &&
          (snap.conclusion || '').includes('备用模型完成。') &&
          one.length === 2 && one[0].model === 'primary-model' && one[1].model === 'fallback-model' &&
          tr1.includes('主模型调用失败，切换备用模型') &&
          tr1.includes('主模型 primary-model 失败') && tr1.includes('HTTP 400') &&
          tr1.includes('备用模型 fallback-model') &&
          snap.usageText.includes('本次 输入 100 / 输出 20 tokens（共 120）'),
          JSON.stringify({saved: savedFieldOk, status: snap.status, models: one.map((c) => c.model),
                          traceSwitch: tr1.includes('切换备用模型')}));

    // Task 2: sticky fallback across tool-call turns within the same task.
    await submit('回退测试二：工具调用后备用模型保持');
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status === '失败', 25000);
    const two = calls.filter((c) => c.kind === 'two');
    const tr2 = snap.trace || '';
    const switchCount = tr2.split('切换备用模型').length - 1;
    check('after switching, later model turns of the same task stay on fallback-model (calls [primary-model, fallback-model, fallback-model]) and complete 多轮备用完成。',
          snap.status === '已完成' && (snap.conclusion || '').includes('多轮备用完成。') &&
          two.length === 3 && two[0].model === 'primary-model' &&
          two[1].model === 'fallback-model' && two[2].model === 'fallback-model' &&
          switchCount === 1,
          JSON.stringify({status: snap.status, models: two.map((c) => c.model), switchCount}));

    // Task 3: new task resets to the primary model.
    await submit('回退测试三：新任务恢复主模型');
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status === '失败', 25000);
    const three = calls.filter((c) => c.kind === 'three');
    const tr3 = snap.trace || '';
    check('a new task resets to primary-model (single primary call, conclusion 主模型恢复完成。, fallback not called, no switch trace)',
          snap.status === '已完成' && (snap.conclusion || '').includes('主模型恢复完成。') &&
          three.length === 1 && three[0].model === 'primary-model' &&
          !tr3.includes('切换备用模型'),
          JSON.stringify({status: snap.status, models: three.map((c) => c.model)}));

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
  console.error('[m8-modelfallback-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
