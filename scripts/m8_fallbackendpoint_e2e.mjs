#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Fallback model with independent endpoint + API key (Unreleased, 0.26.1) E2E:
//   - settings exposes #llm-fallback-base-url, #llm-fallback-api-key and
//     #settings-clear-fallback-key; saving model=fallback-model,
//     fallback_base_url=http://127.0.0.1:<FALLBACK>/v1 and
//     fallback_api_key=fallback-secret-key persists the model/base URL in
//     prefs (never the plaintext key), shows the "已保存独立备用 API Key"
//     hint and survives a full page reload;
//   - Task 1: primary endpoint (PRIMARY server, primary-model, env key) returns
//     HTTP 400; fallback request goes to the independent FALLBACK server with
//     model=fallback-model and Authorization "Bearer fallback-secret-key";
//     task completes 独立端点完成; trace records 主模型调用失败，切换备用模型;
//   - clicking 清除备用 Key removes the independent key and disables itself;
//     Task 2 falls back to the same independent endpoint but with the primary
//     env key "Bearer primary-env-key" and completes 沿用主Key完成;
//   - an invalid fallback base URL (not http/https) is rejected with
//     备用模型 API 地址必须是合法的 http/https 网址 and leaves the saved base
//     URL unchanged.
//
// Usage: node scripts/m8_fallbackendpoint_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_fallbackendpoint_e2e';
const FALLBACK_VAULT_TARGET = VAULT_TARGET + '/Fallback API Key';
for (const t of [VAULT_TARGET, FALLBACK_VAULT_TARGET]) {
  try { spawnSync('cmdkey', ['/delete:' + t], {stdio: 'ignore'}); } catch (e) {}
}
process.on('exit', () => {
  for (const t of [VAULT_TARGET, FALLBACK_VAULT_TARGET]) {
    try { spawnSync('cmdkey', ['/delete:' + t], {stdio: 'ignore'}); } catch (e) {}
  }
});

const SITE_PORT = 19172;
const PRIMARY_PORT = 19173;
const FALLBACK_PORT = 19174;
const DEBUG_PORT = 19681;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PRIMARY_BASE = `http://127.0.0.1:${PRIMARY_PORT}/v1`;
const FALLBACK_BASE = `http://127.0.0.1:${FALLBACK_PORT}/v1`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const PRIMARY_KEY = 'primary-env-key';
const FALLBACK_KEY = 'fallback-secret-key';

const log = (...args) => console.log('[m8-fallbackendpoint-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>备用端点测试页</title></head>
<body><h1>备用端点测试页</h1><p>测试页面内容。</p></body></html>`;

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(PAGE_HTML);
    });
    s.listen(SITE_PORT, '127.0.0.1', () => resolve(s));
  });
}

function startLlm(port, calls, mode) {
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
        const msgs = parsed.messages || [];
        const userMsgs = msgs.filter((m) => m.role === 'user');
        const lastUser = String(((userMsgs[userMsgs.length - 1]) || {}).content || '');
        const record = {
          server: mode,
          path: req.url,
          auth: String(req.headers['authorization'] || ''),
          model: String(parsed.model || ''),
          kind: lastUser.includes('端点测试一') ? 'one' :
                lastUser.includes('端点测试二') ? 'two' : 'other',
        };
        calls.push(record);
        await sleep(40);
        const json = (obj, status = 200) => {
          res.writeHead(status, {'Content-Type': 'application/json'});
          res.end(JSON.stringify(obj));
        };
        if (mode === 'primary') {
          json({error: {message: 'primary endpoint unavailable', type: 'invalid_request_error'}}, 400);
          return;
        }
        const conclusion = record.kind === 'two' ? '沿用主Key完成' : '独立端点完成';
        json({
          id: 'cmpl-fb-endpoint-' + record.kind,
          object: 'chat.completion',
          choices: [{index: 0, finish_reason: 'stop',
                     message: {role: 'assistant', content: conclusion}}],
          usage: {prompt_tokens: 80, completion_tokens: 16, total_tokens: 96},
        });
      });
    });
    s.listen(port, '127.0.0.1', () => resolve(s));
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
    fallbackModel: val('#llm-fallback-model'),
    fallbackBase: val('#llm-fallback-base-url'),
    fallbackKey: val('#llm-fallback-api-key'),
    fallbackKeySource: txt('#llm-fallback-api-key-source'),
    clearFallbackDisabled: q('#settings-clear-fallback-key') ? q('#settings-clear-fallback-key').disabled : true,
    hasFields: Boolean(q('#llm-fallback-base-url')) && Boolean(q('#llm-fallback-api-key')) && Boolean(q('#settings-clear-fallback-key')),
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

function profileContainsText(userDataDir, needle) {
  // Scan small profile metadata files (Preferences, Secure Preferences,
  // zsubera-*.json, Local State) for the plaintext secret. Chrome flushes
  // Preferences lazily, so this is best-effort rather than a strict pref dump.
  const roots = [userDataDir, path.join(userDataDir, 'Default')];
  for (const dir of roots) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) {}
    for (const name of names) {
      const p = path.join(dir, name);
      try {
        const st = fs.statSync(p);
        if (!st.isFile() || st.size > 4 * 1024 * 1024) continue;
        if (fs.readFileSync(p).includes(Buffer.from(needle))) return true;
      } catch (e) {}
    }
  }
  return false;
}

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const calls = [];
  const primary = await startLlm(PRIMARY_PORT, calls, 'primary');
  const fallback = await startLlm(FALLBACK_PORT, calls, 'fallback');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-fallbackendpoint-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, PAGE_URL,
  ], {
    env: {
      ...env,
      ZSUBERA_LLM_BASE_URL: PRIMARY_BASE,
      ZSUBERA_LLM_API_KEY: PRIMARY_KEY,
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
      ready = await ac.ev(`Boolean(document.querySelector('#llm-fallback-base-url')) && Boolean(document.querySelector('#llm-fallback-api-key')) && Boolean(document.querySelector('#settings-clear-fallback-key')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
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

    // 1) Save independent fallback endpoint/key; check UI + persistence + prefs.
    await ac.ev(`(() => { document.querySelector('#tab-settings').click(); return true; })()`);
    const initial = await waitUi(ac, (s) => s.settingsShown && s.hasFields, 6000);
    await ac.ev(`(() => {
      const set = (id, v) => {
        const el = document.getElementById(id);
        el.value = v;
        el.dispatchEvent(new Event('input', {bubbles: true}));
      };
      set('llm-fallback-model', 'fallback-model');
      set('llm-fallback-base-url', ${JSON.stringify(FALLBACK_BASE)});
      set('llm-fallback-api-key', ${JSON.stringify(FALLBACK_KEY)});
      document.getElementById('settings-save').click();
      return true;
    })()`);
    snap = await waitUi(ac, (s) => s.settingsStatus.includes('已保存') &&
        s.fallbackKeySource.includes('已保存独立备用 API Key') &&
        s.fallbackKey === '' && s.clearFallbackDisabled === false, 8000);
    await ac.send('Page.reload');
    await sleep(1200);
    ready = false;
    for (let i = 0; i < 50; i++) {
      ready = await ac.ev(`Boolean(document.querySelector('#llm-fallback-base-url')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(250);
    }
    snap = await ac.ev(READ);
    if (snap.onboardingShown) {
      await ac.ev(`(() => { const b = document.querySelector('#ob-skip'); if (b) b.click(); return true; })()`);
      await waitUi(ac, (s) => !s.onboardingShown, 5000);
    }
    await ac.ev(`(() => { document.querySelector('#tab-settings').click(); window.scrollTo(0, 0); return true; })()`);
    snap = await waitUi(ac, (s) => s.settingsShown && s.fallbackModel === 'fallback-model' &&
        s.fallbackBase === FALLBACK_BASE &&
        s.fallbackKeySource.includes('已保存独立备用 API Key') && s.clearFallbackDisabled === false, 7000);
    const plaintextInProfile = profileContainsText(userDataDir, FALLBACK_KEY);
    check('independent fallback fields exist; saving model/base/key persists model+base_url (no plaintext key in profile metadata), shows 已保存独立备用 API Key and survives reload',
          initial.hasFields && !plaintextInProfile &&
          snap.fallbackModel === 'fallback-model' && snap.fallbackBase === FALLBACK_BASE &&
          snap.fallbackKeySource.includes('已保存独立备用 API Key') &&
          snap.clearFallbackDisabled === false && snap.fallbackKey === '',
          JSON.stringify({initialHasFields: initial.hasFields, settingsStatus: snap.settingsStatus,
                          fallbackModel: snap.fallbackModel, fallbackBase: snap.fallbackBase,
                          source: snap.fallbackKeySource, plaintextInProfile}));

    // 2) Task 1: primary fails -> independent endpoint + independent key.
    await ac.ev(`(() => { document.querySelector('#tab-task').click(); return true; })()`);
    await sleep(200);
    await submit('端点测试一：主模型失败后使用独立端点与独立 Key');
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status === '失败', 25000);
    const one = calls.filter((c) => c.kind === 'one');
    const tr1 = snap.trace || '';
    check('Task 1 falls back to the independent API base URL with model fallback-model and Authorization Bearer fallback-secret-key, then completes 独立端点完成',
          snap.status === '已完成' && (snap.conclusion || '').includes('独立端点完成') &&
          one.length === 2 &&
          one[0].server === 'primary' && one[0].model === 'primary-model' &&
          one[0].auth === 'Bearer ' + PRIMARY_KEY &&
          one[1].server === 'fallback' && one[1].model === 'fallback-model' &&
          one[1].auth === 'Bearer ' + FALLBACK_KEY && one[1].path === '/v1/chat/completions' &&
          tr1.includes('主模型调用失败，切换备用模型') &&
          tr1.includes('独立备用 API 地址与 API Key'),
          JSON.stringify({status: snap.status, conclusion: snap.conclusion,
                          calls: one.map((c) => ({s: c.server, m: c.model, a: c.auth, k: c.kind})),
                          traceSwitch: tr1.includes('切换备用模型')}));

    // 3) Clear fallback key -> fallback endpoint still used with primary env key.
    await ac.ev(`(() => { document.querySelector('#tab-settings').click(); return true; })()`);
    await waitUi(ac, (s) => s.settingsShown, 5000);
    await ac.ev(`(() => { document.getElementById('settings-clear-fallback-key').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.fallbackKeySource.includes('未单独保存备用 Key') &&
        s.clearFallbackDisabled === true, 7000);
    const clearedHintOk = snap.fallbackKeySource.includes('未单独保存备用 Key') &&
        snap.clearFallbackDisabled === true;
    await ac.ev(`(() => { document.querySelector('#tab-task').click(); return true; })()`);
    await sleep(200);
    await submit('端点测试二：清除备用 Key 后沿用主 Key');
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status === '失败', 25000);
    const two = calls.filter((c) => c.kind === 'two');
    const tr2 = snap.trace || '';
    check('clearing 清除备用 Key removes the independent key (hint reverts, button disabled); the next fallback still uses the independent endpoint but with the primary key (Bearer primary-env-key) and completes 沿用主Key完成',
          clearedHintOk &&
          snap.status === '已完成' && (snap.conclusion || '').includes('沿用主Key完成') &&
          two.length === 2 &&
          two[0].server === 'primary' && two[0].auth === 'Bearer ' + PRIMARY_KEY &&
          two[1].server === 'fallback' && two[1].model === 'fallback-model' &&
          two[1].auth === 'Bearer ' + PRIMARY_KEY &&
          tr2.includes('主模型调用失败，切换备用模型') &&
          tr2.includes('独立备用 API 地址）'),
          JSON.stringify({clearedHintOk, status: snap.status, conclusion: snap.conclusion,
                          calls: two.map((c) => ({s: c.server, m: c.model, a: c.auth, k: c.kind})),
                          traceSwitch: tr2.includes('切换备用模型')}));

    // 4) Invalid fallback base URL rejected; saved pref unchanged.
    await ac.ev(`(() => { document.querySelector('#tab-settings').click(); return true; })()`);
    await waitUi(ac, (s) => s.settingsShown, 5000);
    await ac.ev(`(() => {
      const el = document.getElementById('llm-fallback-base-url');
      el.value = 'ftp://invalid.example/v1';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.getElementById('settings-save').click();
      return true;
    })()`);
    snap = await waitUi(ac, (s) => s.settingsStatus.includes('备用模型 API 地址必须是合法的 http/https 网址'), 7000);
    const invalidRejected = snap.settingsStatus.includes('备用模型设置：') &&
        snap.settingsStatus.includes('备用模型 API 地址必须是合法的 http/https 网址');
    await ac.send('Page.reload');
    await sleep(1200);
    ready = false;
    for (let i = 0; i < 50; i++) {
      ready = await ac.ev(`Boolean(document.querySelector('#llm-fallback-base-url')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(250);
    }
    snap = await ac.ev(READ);
    if (snap.onboardingShown) {
      await ac.ev(`(() => { const b = document.querySelector('#ob-skip'); if (b) b.click(); return true; })()`);
      await waitUi(ac, (s) => !s.onboardingShown, 5000);
    }
    await ac.ev(`(() => { document.querySelector('#tab-settings').click(); window.scrollTo(0, 0); return true; })()`);
    snap = await waitUi(ac, (s) => s.settingsShown && s.fallbackBase === FALLBACK_BASE &&
        s.fallbackModel === 'fallback-model', 7000);
    check('an invalid fallback base URL (ftp://) is rejected with 备用模型 API 地址必须是合法的 http/https 网址 and leaves the saved base URL unchanged',
          invalidRejected && snap.fallbackBase === FALLBACK_BASE &&
          snap.fallbackModel === 'fallback-model',
          JSON.stringify({invalidRejected, savedBaseAfterReload: snap.fallbackBase,
                          savedModel: snap.fallbackModel}));

    const failed = checks.filter((c) => !c.ok);
    log(`summary: ${checks.length - failed.length}/${checks.length} checks passed`);
    if (failed.length) throw new Error('failed checks: ' + failed.map((c) => c.name).join(' | '));
    exitCode = 0;
  } finally {
    try { if (ac) ac.close(); } catch (e) {}
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
    try { primary.close(); } catch (e) {}
    try { fallback.close(); } catch (e) {}
    try { site.close(); } catch (e) {}
    await sleep(500);
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
  }
  process.exit(exitCode);
}

main().catch((e) => {
  console.error('[m8-fallbackendpoint-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
