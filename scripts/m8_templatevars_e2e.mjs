#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Template variables (Unreleased) E2E:
//   - saving an intent with {{商品名}} / {{数量}} placeholders creates a
//     template chip whose title keeps the raw template text;
//   - clicking a template with placeholders does NOT overwrite the intent;
//     instead an inline fill row opens with one input per unique variable
//     ({{商品名}} used twice → still one input), titled 「填写模板参数（N 个）」;
//   - clicking 填入任务 with a missing value shows 「请填写所有模板参数」, keeps
//     the row open and leaves the intent unchanged;
//   - filling 星云台灯 Pro / 2 and applying hides the row, sets the intent to
//     the fully substituted text (both occurrences replaced, no {{…}} left)
//     with status 「已填入模板（已替换模板参数）」; running the task sends the
//     substituted text to the model;
//   - 取消 closes the row without changing the intent (status 已取消填写模板参数);
//   - a template without placeholders still fills the intent in one click and
//     never opens the fill row.
//
// Usage: node scripts/m8_templatevars_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_templatevars_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19004;
const LLM_PORT = 19005;
const DEBUG_PORT = 19639;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const TEMPLATE = '请把 {{商品名}} 按 {{数量}} 件加入购物车（{{商品名}}）';
const FILLED = '请把 星云台灯 Pro 按 2 件加入购物车（星云台灯 Pro）';

const log = (...args) => console.log('[m8-templatevars-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>模板变量测试页</title></head>
<body><h1>模板变量测试页</h1><p>一个小页面。</p></body></html>`;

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
        await sleep(120);
        let content = '默认完成。';
        if (allUser.includes(FILLED)) {
          content = '模板任务完成：已按参数执行。';
        } else if (allUser.includes('{{')) {
          content = '模板未替换：' + allUser.slice(0, 60);
        }
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({id: 'cmpl-templatevars', object: 'chat.completion',
                                choices: [{index: 0, finish_reason: 'stop',
                                           message: {role: 'assistant', content}}]}));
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
  const q = (s) => document.querySelector(s);
  return {
    status: txt('#status'), conclusion: txt('#conclusion'), error: txt('#error'),
    intent: (document.getElementById('intent') || {}).value || '',
    templateStatus: txt('#template-status'),
    templates: Array.from(document.querySelectorAll('#template-list .template-chip')).map((c) => c.title || ''),
    fillHidden: q('#template-fill').hidden,
    fillTitle: txt('#template-fill-title'),
    fillStatus: txt('#template-fill-status'),
    fillVars: Array.from(document.querySelectorAll('#template-fill-fields .template-var-input')).map((el) => ({
      name: el.dataset.var || '', value: el.value, placeholder: el.placeholder || ''})),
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-templatevars-'));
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-templatevars',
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
      ready = await ac.ev(`Boolean(document.querySelector('#template-save')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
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
    const clickTemplate = async (title) => ac.ev(`(() => {
      const chip = Array.from(document.querySelectorAll('#template-list .template-chip'))
          .find((c) => c.title === ${JSON.stringify(title)});
      if (!chip) return false;
      chip.click();
      return true;
    })()`);
    const fillVars = async (values) => ac.ev(`(() => {
      const vals = ${JSON.stringify(values)};
      for (const input of Array.from(document.querySelectorAll('#template-fill-fields .template-var-input'))) {
        const name = input.dataset.var || '';
        input.value = Object.prototype.hasOwnProperty.call(vals, name) ? vals[name] : '';
        input.dispatchEvent(new Event('input', {bubbles: true}));
      }
      return true;
    })()`);

    // 1) Save a template with two placeholders (商品名 appears twice).
    await setIntent(TEMPLATE);
    await ac.ev(`(() => { document.getElementById('template-save').click(); return true; })()`);
    let snap = await waitUi(ac, (s) => s.templates.includes(TEMPLATE), 6000);
    check('saving an intent with {{…}} placeholders stores it as a template chip keeping the raw template text',
          snap.templates.includes(TEMPLATE) && snap.fillHidden === true,
          JSON.stringify({templates: snap.templates, status: snap.templateStatus.slice(0, 20)}));

    // 2) Clicking the parameterized template opens the inline fill row (unique vars only).
    await clickTemplate(TEMPLATE);
    snap = await waitUi(ac, (s) => s.fillHidden === false, 5000);
    check('clicking a template with placeholders opens 填写模板参数 with one input per unique variable (商品名, 数量) and does not overwrite the intent yet',
          snap.fillHidden === false && snap.fillVars.length === 2 &&
          snap.fillVars[0].name === '商品名' && snap.fillVars[1].name === '数量' &&
          snap.fillTitle.includes('填写模板参数（2 个）') &&
          snap.fillVars[0].placeholder.includes('商品名') && snap.fillVars[1].placeholder.includes('数量') &&
          snap.templateStatus.includes('模板包含 2 个参数'),
          JSON.stringify({title: snap.fillTitle, vars: snap.fillVars.map((v) => v.name), intent: snap.intent.slice(0, 20)}));

    // 3) Missing value: validation error, row stays open, intent unchanged.
    await fillVars({'商品名': '星云台灯 Pro', '数量': ''});
    await ac.ev(`(() => { document.getElementById('template-fill-apply').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.fillStatus.includes('请填写所有模板参数'), 5000);
    check('applying with a missing value shows 请填写所有模板参数, keeps the fill row open and leaves the intent unchanged',
          snap.fillStatus.includes('请填写所有模板参数') && snap.fillHidden === false &&
          snap.intent === TEMPLATE,
          JSON.stringify({status: snap.fillStatus, hidden: snap.fillHidden, intent: snap.intent.slice(0, 24)}));

    // 4) Fill both values and apply → substituted intent; run task uses it.
    await fillVars({'商品名': '星云台灯 Pro', '数量': '2'});
    await ac.ev(`(() => { document.getElementById('template-fill-apply').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.fillHidden === true && s.intent === FILLED, 5000);
    check('filling 星云台灯 Pro / 2 and applying hides the row and replaces every occurrence into the intent (no {{…}} left)',
          snap.fillHidden === true && snap.intent === FILLED &&
          !snap.intent.includes('{{') &&
          snap.templateStatus.includes('已填入模板（已替换模板参数）'),
          JSON.stringify({intent: snap.intent, status: snap.templateStatus}));
    const callsBefore = calls.length;
    await ac.ev(`(() => { document.getElementById('start').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.status === '已完成' && (s.conclusion || '').includes('模板任务完成'), 20000);
    const runUser = calls.slice(callsBefore).flatMap((c) => (c.messages || []))
        .filter((m) => m.role === 'user').map((m) => String(m.content || '')).join('\n');
    check('running the task sends the substituted intent to the model and completes (模板任务完成：已按参数执行。)',
          (snap.conclusion || '').includes('模板任务完成：已按参数执行。') &&
          runUser.includes(FILLED) && !runUser.includes('{{'),
          JSON.stringify({conclusion: snap.conclusion.slice(0, 30), hasFilled: runUser.includes(FILLED)}));

    // 5) Cancel keeps the current intent unchanged.
    const intentBeforeCancel = snap.intent;
    await clickTemplate(TEMPLATE);
    snap = await waitUi(ac, (s) => s.fillHidden === false, 5000);
    await ac.ev(`(() => { document.getElementById('template-fill-cancel').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.fillHidden === true && s.templateStatus.includes('已取消填写模板参数'), 5000);
    check('取消 closes the fill row, reports 已取消填写模板参数 and leaves the intent unchanged',
          snap.fillHidden === true && snap.intent === intentBeforeCancel &&
          snap.templateStatus.includes('已取消填写模板参数'),
          JSON.stringify({intent: snap.intent, status: snap.templateStatus}));

    // 6) A template without placeholders keeps the old one-click fill behavior.
    await setIntent('总结当前页面内容');
    await ac.ev(`(() => { document.getElementById('template-save').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.templates.includes('总结当前页面内容'), 6000);
    await setIntent('（占位）');
    await clickTemplate('总结当前页面内容');
    snap = await waitUi(ac, (s) => s.intent === '总结当前页面内容', 5000);
    check('a template without placeholders still fills the intent in one click and never opens the fill row',
          snap.intent === '总结当前页面内容' && snap.fillHidden === true &&
          snap.templateStatus === '已填入模板',
          JSON.stringify({intent: snap.intent, hidden: snap.fillHidden, status: snap.templateStatus}));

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
  console.error('[m8-templatevars-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
