#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Account balance query (Unreleased) E2E:
//   - settings panel exposes #balance-query / #balance-status; the browser is
//     launched with ZSUBERA_LLM_API_KEY=sk-e2e-balance and
//     ZSUBERA_BALANCE_ENDPOINT=http://127.0.0.1:19152/user/balance so all
//     provider adapters hit the local fake server;
//   - DeepSeek base URL + mode ok: GET /user/balance with Authorization Bearer
//     sk-e2e-balance → UI 账户余额：¥110.00（DeepSeek · CNY） · 充值余额 100.00 ·
//     赠金 10.00 · 当前可调用 · 更新于 …; button re-enabled;
//   - OpenAI base URL: unsupported (OpenAI未公开 API 余额查询接口 … 费用估算),
//     no HTTP request sent;
//   - Moonshot base URL + moonshot response: 账户余额：¥49.59（Kimi（Moonshot） ·
//     CNY） · 代金券 46.59 · 现金 3.00;
//   - OpenRouter base URL + credits response: 账户余额：$74.75（OpenRouter ·
//     USD） · 已购 100.50 - 已用 25.75（查询需管理 Key）;
//   - DeepSeek + HTTP 401 error JSON: 查询余额失败：HTTP 401（API Key 无效或
//     无权查询余额）：invalid api key; button re-enabled.
//
// Usage: node scripts/m8_balance_e2e.mjs
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.ZSUBERA_CHROME ||
    path.join(REPO, 'chromium', 'src', 'out', 'Agent', 'chrome.exe');
const DEBUG_PORT = 19671;
const BALANCE_PORT = 19152;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const BALANCE_URL = `http://127.0.0.1:${BALANCE_PORT}/user/balance`;
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_balance_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const log = (...args) => console.log('[m8-balance-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function startBalanceServer(state, requests) {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      requests.push({method: req.method, url: req.url,
                     auth: String(req.headers['authorization'] || ''),
                     accept: String(req.headers['accept'] || '')});
      const send = (code, obj) => {
        res.writeHead(code, {'Content-Type': 'application/json'});
        res.end(JSON.stringify(obj));
      };
      if (state.mode === 'ok') {
        send(200, {is_available: true, balance_infos: [{currency: 'CNY',
            total_balance: '110.00', granted_balance: '10.00', topped_up_balance: '100.00'}]});
        return;
      }
      if (state.mode === 'unauth') {
        send(401, {error: {message: 'invalid api key', type: 'authentication_error'}});
        return;
      }
      if (state.mode === 'moonshot') {
        send(200, {code: 0, status: true, data: {available_balance: 49.58894,
            voucher_balance: 46.58893, cash_balance: 3.00001}});
        return;
      }
      if (state.mode === 'openrouter') {
        send(200, {data: {total_credits: 100.5, total_usage: 25.75}});
        return;
      }
      send(500, {error: {message: 'unknown mock mode'}});
    });
    s.listen(BALANCE_PORT, '127.0.0.1', () => resolve(s));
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
    settingsShown: q('#view-settings') ? !q('#view-settings').hidden : false,
    balanceStatus: txt('#balance-status'),
    balanceDisabled: q('#balance-query') ? q('#balance-query').disabled : false,
    settingsStatus: txt('#settings-status'),
    baseUrlValue: val('#llm-base-url'),
    presetValue: val('#llm-provider-preset'),
    onboardingShown: q('#onboarding-overlay') ? !q('#onboarding-overlay').hidden : false,
  };
})()`;

async function waitUi(cdp, pred, timeoutMs = 10000, stepMs = 80) {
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
  const state = {mode: 'ok'};
  const requests = [];
  const server = await startBalanceServer(state, requests);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-balance-'));
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, 'about:blank',
  ], {
    env: {
      ZSUBERA_NO_SHELL_OPEN: '1',
      ZSUBERA_LLM_API_KEY: 'sk-e2e-balance',
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
      ZSUBERA_BALANCE_ENDPOINT: BALANCE_URL,
      PATH: process.env.PATH, TEMP: process.env.TEMP, TMP: process.env.TMP,
      SystemRoot: process.env.SystemRoot, USERPROFILE: process.env.USERPROFILE,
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
      ready = await ac.ev(`Boolean(document.querySelector('#balance-query')) && Boolean(document.querySelector('#llm-base-url')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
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
    const openSettings = async () => {
      await ac.ev(`(() => { document.querySelector('#tab-settings').click(); return true; })()`);
      await sleep(250);
    };
    const saveFields = async (baseUrl, model) => {
      await ac.ev(`(() => {
        const set = (id, v) => { const el = document.getElementById(id); el.value = v;
          el.dispatchEvent(new Event('input', {bubbles: true})); };
        set('llm-base-url', ${JSON.stringify(baseUrl)});
        set('llm-model', ${JSON.stringify(model)});
        document.getElementById('settings-save').click();
        return true;
      })()`);
      await sleep(300);
      return await waitUi(ac, (s) => s.baseUrlValue === baseUrl &&
          s.settingsStatus.includes('已保存'), 6000);
    };
    const choosePreset = async (key, baseUrl) => {
      await ac.ev(`(() => { const el = document.getElementById('llm-provider-preset');
        el.value = ${JSON.stringify(key)};
        el.dispatchEvent(new Event('change', {bubbles: true})); return true; })()`);
      await sleep(150);
      await ac.ev(`(() => { document.getElementById('settings-save').click(); return true; })()`);
      await sleep(300);
      return await waitUi(ac, (s) => s.baseUrlValue === baseUrl &&
          s.settingsStatus.includes('已保存'), 6000);
    };
    const queryBalance = async (expectedSubstring) => {
      await ac.ev(`(() => { document.getElementById('balance-query').click(); return true; })()`);
      const done = await waitUi(ac,
          (s) => s.balanceStatus.includes(expectedSubstring) && !s.balanceDisabled, 12000);
      return done;
    };
    await openSettings();

    // 1) DeepSeek success.
    state.mode = 'ok';
    await choosePreset('deepseek', 'https://api.deepseek.com/v1');
    snap = await queryBalance('账户余额：¥110.00');
    const req1 = requests[requests.length - 1];
    check('DeepSeek balance query sends GET with Bearer key and displays 账户余额：¥110.00（DeepSeek · CNY） + breakdown + timestamp',
          snap.balanceStatus.includes('账户余额：¥110.00（DeepSeek · CNY）') &&
          snap.balanceStatus.includes('充值余额 100.00 · 赠金 10.00 · 当前可调用') &&
          snap.balanceStatus.includes('更新于') &&
          !snap.balanceDisabled &&
          requests.length === 1 && req1.method === 'GET' && req1.url === '/user/balance' &&
          req1.auth === 'Bearer sk-e2e-balance' && req1.accept === 'application/json',
          JSON.stringify({status: snap.balanceStatus, req: req1}));

    // 2) Unsupported OpenAI: explanatory message, no request.
    const requestsBeforeOpenAi = requests.length;
    await choosePreset('openai', 'https://api.openai.com/v1');
    snap = await queryBalance('OpenAI未公开 API 余额查询接口');
    check('OpenAI base URL returns an unsupported-provider explanation pointing to console/费用估算 without sending any request',
          snap.balanceStatus.includes('OpenAI未公开 API 余额查询接口') &&
          snap.balanceStatus.includes('费用估算') &&
          snap.balanceDisabled === false &&
          requests.length === requestsBeforeOpenAi,
          JSON.stringify({status: snap.balanceStatus, requests: requests.length}));

    // 3) Moonshot adapter.
    state.mode = 'moonshot';
    await saveFields('https://api.moonshot.cn/v1', 'kimi-latest');
    snap = await queryBalance('账户余额：¥49.59');
    check('Moonshot balance response is parsed: 账户余额：¥49.59（Kimi（Moonshot） · CNY） · 代金券 46.59 · 现金 3.00',
          snap.balanceStatus.includes('账户余额：¥49.59（Kimi（Moonshot） · CNY）') &&
          snap.balanceStatus.includes('代金券 46.59 · 现金 3.00') &&
          !snap.balanceDisabled && requests.length === requestsBeforeOpenAi + 1,
          JSON.stringify({status: snap.balanceStatus, requests: requests.length}));

    // 4) OpenRouter adapter (remaining = total_credits - total_usage).
    state.mode = 'openrouter';
    await saveFields('https://openrouter.ai/api/v1', 'openrouter/auto');
    snap = await queryBalance('账户余额：$74.75');
    check('OpenRouter credits response is parsed as remaining balance: 账户余额：$74.75（OpenRouter · USD） · 已购 100.50 - 已用 25.75（查询需管理 Key）',
          snap.balanceStatus.includes('账户余额：$74.75（OpenRouter · USD）') &&
          snap.balanceStatus.includes('已购 100.50 - 已用 25.75（查询需管理 Key）') &&
          !snap.balanceDisabled && requests.length === requestsBeforeOpenAi + 2,
          JSON.stringify({status: snap.balanceStatus, requests: requests.length}));

    // 5) HTTP 401 error for DeepSeek.
    state.mode = 'unauth';
    await choosePreset('deepseek', 'https://api.deepseek.com/v1');
    snap = await queryBalance('查询余额失败：HTTP 401');
    check('HTTP 401 error is surfaced as 查询余额失败：HTTP 401（API Key 无效或无权查询余额）… and re-enables the button',
          snap.balanceStatus.includes('查询余额失败：HTTP 401') &&
          snap.balanceStatus.includes('API Key 无效或无权查询余额') &&
          snap.balanceDisabled === false &&
          requests.length === requestsBeforeOpenAi + 3,
          JSON.stringify({status: snap.balanceStatus, requests: requests.length}));

    const failed = checks.filter((c) => !c.ok);
    log(`summary: ${checks.length - failed.length}/${checks.length} checks passed`);
    if (failed.length) throw new Error('failed checks: ' + failed.map((c) => c.name).join(' | '));
    exitCode = 0;
  } finally {
    try { if (ac) ac.close(); } catch (e) {}
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
    try { server.closeAllConnections && server.closeAllConnections(); server.close(); } catch (e) {}
    await sleep(600);
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
  }
  process.exit(exitCode);
}

main().catch((e) => {
  console.error('[m8-balance-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
