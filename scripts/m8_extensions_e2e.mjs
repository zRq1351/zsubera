#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Extension governance switch E2E:
//   - with an unpacked test extension loaded via --load-extension, its content
//     script runs on a normal page
//   - the Agent settings "禁用所有扩展" switch persists to the profile pref
//     extensions.disabled and blocks the extension after a browser restart
//   - turning the switch off and restarting re-enables the extension
//
// Usage: node scripts/m8_extensions_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_extensions_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18918;
const LLM_PORT = 18919;
const DEBUG_PORT = 19580;
const SITE_URL = `http://127.0.0.1:${SITE_PORT}/ext.html`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const EXT_MARK = 'data-zsubera-ext-e2e';

const log = (...args) => console.log('[m8-extensions-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>扩展测试页</title></head><body><h1>扩展测试页</h1><p>用于验证扩展治理开关。</p></body></html>');
    });
    s.listen(SITE_PORT, '127.0.0.1', () => resolve(s));
  });
}

function startLlm() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(404); res.end();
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

const listTargets = async () => (await (await fetch(`${D}/json/list`)).json());
async function waitDebug() {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${D}/json/version`)).ok) return; } catch (e) {}
    await sleep(500);
  }
  throw new Error('DevTools endpoint did not come up');
}

async function launch(profileDir, extDir) {
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  const chrome = spawn(CHROME, [
    `--user-data-dir=${profileDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--load-extension=${extDir}`,
    `--remote-debugging-port=${DEBUG_PORT}`, SITE_URL,
  ], {
    env: {
      ...env,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'e2e-test-key', ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
      ZSUBERA_NO_SHELL_OPEN: '1',
    },
    stdio: 'ignore',
  });
  await waitDebug();
  return chrome;
}

async function closeBrowserGracefully(chrome) {
  try {
    const ver = await (await fetch(`${D}/json/version`)).json();
    const b = new Cdp(ver.webSocketDebuggerUrl);
    await b.open();
    b.ws.send(JSON.stringify({id: 1, method: 'Browser.close'}));
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      if (chrome.exitCode !== null) break;
    }
    try { b.close(); } catch (e) {}
  } catch (e) {}
  try { chrome.kill(); } catch (e) {}
  await sleep(1200);
}

async function openSite() {
  // Use the already-open site tab.
  let target = null;
  for (let i = 0; i < 60; i++) {
    target = (await listTargets()).find((t) => t.url.startsWith(SITE_URL));
    if (target) break;
    await sleep(250);
  }
  if (!target) throw new Error('site target not found');
  const page = new Cdp(target.webSocketDebuggerUrl);
  await page.open();
  return page;
}

async function extActive(page) {
  for (let i = 0; i < 30; i++) {
    try {
      const v = await page.ev(`(function(){ return document.documentElement.getAttribute('${EXT_MARK}') || ''; })()`);
      if (v === 'on') return true;
    } catch (e) {}
    await sleep(150);
  }
  return false;
}

async function openSettings() {
  const tabRes = await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/#settings'), {method: 'PUT'});
  const tab = await tabRes.json();
  await sleep(700);
  const ac = new Cdp(tab.webSocketDebuggerUrl);
  await ac.open();
  let ready = false;
  for (let i = 0; i < 60; i++) {
    ready = await ac.ev(`Boolean(document.querySelector('#ext-save')) && !document.querySelector('#view-settings').hidden`);
    if (ready) break;
    await sleep(300);
  }
  if (!ready) throw new Error('settings view not ready');
  return ac;
}

async function waitSettings(cdp, pred, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await cdp.ev(`(() => {
      const txt = (s) => (document.querySelector(s) || {}).textContent || '';
      return {checked: !!document.querySelector('#ext-disable').checked,
              status: txt('#ext-status')};
    })()`);
    if (pred(last)) return last;
    await sleep(150);
  }
  return last;
}

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const llm = await startLlm();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-ext-'));
  const extDir = path.join(workDir, 'ext');
  fs.mkdirSync(extDir, {recursive: true});
  fs.writeFileSync(path.join(extDir, 'manifest.json'), JSON.stringify({
    manifest_version: 3, name: 'Zsubera E2E Test Extension', version: '1.0',
    content_scripts: [{matches: ['<all_urls>'], js: ['content.js'], run_at: 'document_idle'}],
  }));
  fs.writeFileSync(path.join(extDir, 'content.js'),
      `document.documentElement.setAttribute('${EXT_MARK}', 'on');`);
  const profileDir = path.join(workDir, 'profile');
  fs.mkdirSync(profileDir, {recursive: true});

  let chrome = null;
  let page = null;
  let ac = null;
  const cdpList = [];
  let exitCode = 1;
  try {
    // ---- 1) baseline: the unpacked extension runs its content script ----
    chrome = await launch(profileDir, extDir);
    page = await openSite();
    cdpList.push(page);
    await sleep(1200);
    try { await page.ev(`location.reload()`); } catch (e) {}
    await sleep(800);
    const activeBefore = await extActive(page);
    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };
    check('baseline: unpacked test extension content script runs on a page', activeBefore);
    page.close(); page = null;

    // ---- 2) turn the governance switch ON via the Agent settings UI ----
    ac = await openSettings();
    cdpList.push(ac);
    const initial = await waitSettings(ac, (s) => s.status.length > 0 || !s.checked, 3000);
    const wasUnchecked = initial && initial.checked === false;
    await ac.ev(`(() => { document.querySelector('#ext-disable').click(); return true; })()`);
    await ac.ev(`(() => { document.querySelector('#ext-save').click(); return true; })()`);
    const savedOn = await waitSettings(ac, (s) => s.status.includes('已保存'));
    check('settings switch saves the extension policy (restart required notice)',
          wasUnchecked && savedOn.checked && savedOn.status.includes('重启浏览器后生效'),
          JSON.stringify({checked: savedOn && savedOn.checked}));
    ac.close(); ac = null;

    // ---- 3) restart: the extension must NOT load while governance is ON ----
    await closeBrowserGracefully(chrome);
    chrome = await launch(profileDir, extDir);
    page = await openSite();
    cdpList.push(page);
    await sleep(1500);
    const activeBlocked = await extActive(page);
    check('after restart with governance enabled the extension is blocked', !activeBlocked);
    page.close(); page = null;

    // ---- 4) turn the switch OFF and restart: extension works again ----
    ac = await openSettings();
    cdpList.push(ac);
    const onState = await waitSettings(ac, (s) => s.checked === true, 5000);
    await ac.ev(`(() => { document.querySelector('#ext-disable').click(); return true; })()`);
    await ac.ev(`(() => { document.querySelector('#ext-save').click(); return true; })()`);
    const savedOff = await waitSettings(ac, (s) => s.status.includes('已保存'));
    check('settings reflects the persisted ON state and can save OFF',
          onState && onState.checked === true && savedOff && savedOff.checked === false,
          JSON.stringify({on: onState && onState.checked, off: savedOff && savedOff.checked}));
    ac.close(); ac = null;

    await closeBrowserGracefully(chrome);
    chrome = await launch(profileDir, extDir);
    page = await openSite();
    cdpList.push(page);
    await sleep(1200);
    try { await page.ev(`location.reload()`); } catch (e) {}
    await sleep(800);
    const activeAgain = await extActive(page);
    check('after restart with governance disabled the extension loads again', activeAgain);

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m8-extensions-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    for (const c of cdpList) { try { c.close(); } catch (e) {} }
    try { if (chrome) chrome.kill(); } catch (e) {}
    site.close();
    llm.close();
    await sleep(800);
    try { fs.rmSync(workDir, {recursive: true, force: true, maxRetries: 5}); } catch (e) {}
  }
  process.exit(exitCode);
}

main();
