#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Credential vault (Windows Credential Manager) E2E:
//   - saving the API key stores it in the OS credential vault, NOT in the
//     profile Preferences file
//   - "测试连接" and a task both use the vaulted key
//   - after restarting the browser the key is still read from the vault
//   - "清除已保存的 Key" removes it from the vault
//
// Uses a dedicated vault target via ZSUBERA_VAULT_TARGET so a real saved key
// is never touched.
//
// Usage: node scripts/m8_vault_e2e.mjs
import {spawn} from 'node:child_process';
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
const SITE_PORT = 18907;
const DEBUG_PORT = 19576;
const BASE = `http://127.0.0.1:${SITE_PORT}/v1`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const SECRET = 'sk-vault-e2e-123456';
const VAULT_TARGET = 'Zsubera/LLM API Key E2E Test';

const log = (...args) => console.log('[m8-vault-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function startLlm(requests, chatMode) {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        requests.push({method: req.method, url: req.url, auth: req.headers.authorization || '', body});
        if (req.method === 'GET' && req.url.endsWith('/models')) {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({object: 'list', data: [{id: 'zsubera-test-model'}]}));
          return;
        }
        if (req.method === 'POST' && req.url.endsWith('/chat/completions')) {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-vault', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: 'stop',
                                             message: {role: 'assistant', content: '凭据金库测试完成'}}]}));
          return;
        }
        res.writeHead(404); res.end();
      });
    });
    s.listen(SITE_PORT, '127.0.0.1', () => resolve(s));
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
    settingsStatus: txt('#settings-status'),
    clearDisabled: !!document.querySelector('#settings-clear-key').disabled,
    startDisabled: !!document.querySelector('#start').disabled,
  };
})()`;

async function waitFor(cdp, pred, timeoutMs = 20000, stepMs = 150) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await cdp.ev(READ);
    if (pred(last)) return last;
    await sleep(stepMs);
  }
  return last;
}

let llmServer = null;
async function launch(profileDir, requests) {
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  delete env.ZSUBERA_LLM_API_KEY;
  const chrome = spawn(CHROME, [
    `--user-data-dir=${profileDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, 'about:blank',
  ], {
    env: {
      ...env,
      ZSUBERA_LLM_BASE_URL: BASE,
      ZSUBERA_LLM_MODEL: 'zsubera-test-model',
      ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_NO_SHELL_OPEN: '1',
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
    },
    stdio: 'ignore',
  });
  await waitDebug();
  return chrome;
}

async function openSettings() {
  const tabRes = await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/#settings'), {method: 'PUT'});
  const tab = await tabRes.json();
  await sleep(800);
  const cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.open();
  let ready = false;
  for (let i = 0; i < 60; i++) {
    ready = await cdp.ev(`Boolean(document.querySelector('#settings-save')) && !document.querySelector('#view-settings').hidden`);
    if (ready) break;
    await sleep(300);
  }
  if (!ready) throw new Error('settings view not ready');
  return cdp;
}

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const requests = [];
  llmServer = await startLlm(requests);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-vault-'));
  const prefsPath = path.join(userDataDir, 'Default', 'Preferences');
  let chrome = null;
  let cdp = null;
  try {
    chrome = await launch(userDataDir, requests);
    cdp = await openSettings();
    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    // 1) Save the key through the settings view.
    await cdp.ev(`(() => {
      const el = document.querySelector('#llm-api-key');
      el.value = ${JSON.stringify(SECRET)};
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#settings-save').click();
      return true;
    })()`);
    let snap = await waitFor(cdp, (s) => s.settingsStatus.includes('已保存') && s.clearDisabled === false);
    check('saving the API key succeeds in the settings view',
          snap.settingsStatus.includes('已保存') && snap.clearDisabled === false,
          JSON.stringify({settingsStatus: snap.settingsStatus}));

    // 2) The profile Preferences file must not contain the key (vault only).
    // Chromium flushes the prefs file on a ~10s timer, so wait for it.
    let raw = '';
    for (let i = 0; i < 40; i++) {
      raw = fs.existsSync(prefsPath) ? fs.readFileSync(prefsPath, 'utf8') : '';
      if (raw.includes('"zsubera"')) break;
      await sleep(500);
    }
    const apiKeyValues = [...raw.matchAll(/"api_key"\s*:\s*"([^"]*)"/g)].map((m) => m[1]);
    check('Preferences file does not store the API key (empty pref, no plaintext)',
          raw.length > 0 && !raw.includes(SECRET) &&
          apiKeyValues.every((v) => v === ''),
          JSON.stringify({prefApiKeyValues: apiKeyValues}));

    // 3) Test connection reads the key from the OS vault.
    const beforeTest = requests.length;
    await cdp.ev(`(() => { document.querySelector('#settings-test').click(); return true; })()`);
    snap = await waitFor(cdp, (s) => s.settingsStatus.includes('连接成功') || s.settingsStatus.includes('失败'));
    const testReq = requests.slice(beforeTest).find((r) => r.method === 'GET' && r.url.endsWith('/models'));
    check('connection test uses the vaulted key (Authorization: Bearer <key>)',
          snap.settingsStatus.includes('连接成功') && testReq && testReq.auth === `Bearer ${SECRET}`,
          JSON.stringify({status: snap.settingsStatus.slice(0, 30), auth: testReq && testReq.auth ? 'Bearer ***' : ''}));

    // 4) A real task (chat request) uses the vaulted key too.
    const beforeChat = requests.length;
    await cdp.ev(`(() => {
      document.querySelector('#tab-task').click();
      const el = document.querySelector('#intent');
      el.value = '凭据金库任务：测试已保存的 Key';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#start').click();
      return true;
    })()`);
    snap = await waitFor(cdp, (s) => s.status === '已完成' && s.startDisabled === false);
    const chatReq = requests.slice(beforeChat).find((r) => r.method === 'POST' && r.url.endsWith('/chat/completions'));
    check('a task uses the vaulted key for chat completions',
          snap.status === '已完成' && snap.conclusion.includes('凭据金库测试完成') &&
          chatReq && chatReq.auth === `Bearer ${SECRET}`,
          JSON.stringify({status: snap.status, auth: chatReq && chatReq.auth ? 'Bearer ***' : ''}));

    // 5) Restart the browser: the key is still read from the OS vault.
    cdp.close(); cdp = null;
    chrome.kill();
    await sleep(1200);
    const beforeRestartTest = requests.length;
    chrome = await launch(userDataDir, requests);
    cdp = await openSettings();
    await cdp.ev(`(() => { document.querySelector('#settings-test').click(); return true; })()`);
    snap = await waitFor(cdp, (s) => s.settingsStatus.includes('连接成功') || s.settingsStatus.includes('失败'));
    const restartedReq = requests.slice(beforeRestartTest).find((r) => r.method === 'GET' && r.url.endsWith('/models'));
    check('after restarting the browser the key is still read from the vault',
          snap.settingsStatus.includes('连接成功') && restartedReq && restartedReq.auth === `Bearer ${SECRET}`,
          JSON.stringify({status: snap.settingsStatus.slice(0, 30)}));

    // 6) Clear the saved key: the vault entry is removed.
    await cdp.ev(`(() => { document.querySelector('#settings-clear-key').click(); return true; })()`);
    snap = await waitFor(cdp, (s) => s.clearDisabled === true);
    await sleep(300);
    const beforeClearTest = requests.length;
    await cdp.ev(`(() => { document.querySelector('#settings-test').click(); return true; })()`);
    await waitFor(cdp, (s) => !s.settingsStatus.includes('正在测试') && s.settingsStatus.length > 0, 8000);
    const clearedReq = requests.slice(beforeClearTest).find((r) => r.method === 'GET' && r.url.endsWith('/models'));
    check('clearing the key removes it from the vault (next test sends no Authorization)',
          snap.clearDisabled === true && clearedReq && clearedReq.auth === '',
          JSON.stringify({clearDisabled: snap.clearDisabled, auth: clearedReq ? clearedReq.auth : 'no-request'}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    process.exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m8-vault-e2e] ERROR', e);
    process.exitCode = 1;
  } finally {
    try { if (cdp) cdp.close(); } catch (e) {}
    try { if (chrome) chrome.kill(); } catch (e) {}
    try { llmServer.close(); } catch (e) {}
    await sleep(600);
    try { fs.rmSync(userDataDir, {recursive: true, force: true, maxRetries: 3}); } catch (e) {}
  }
  process.exit(process.exitCode || 0);
}

main();
