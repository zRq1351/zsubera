#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Auto-update channel E2E (dry-run):
//   - feed check reports a newer version with notes/size
//   - download verifies size + SHA-256 and stores the package under
//     <profile>/zsubera-updates/
//   - installUpdate in ZSUBERA_UPDATE_DRY_RUN mode reports the prepared package
//     without closing the browser
//   - a tampered feed (wrong sha256) is rejected and the file removed
//   - an up-to-date feed reports "已是最新版本"
//
// Usage: node scripts/m8_update_e2e.mjs
import {spawn, spawnSync} from 'node:child_process';
import crypto from 'node:crypto';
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_update_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18895;
const DEBUG_PORT = 19569;
const BASE = `http://127.0.0.1:${SITE_PORT}`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PAYLOAD = Buffer.alloc(64 * 1024, 0x5a);
const PAYLOAD_SHA = crypto.createHash('sha256').update(PAYLOAD).digest('hex');

const log = (...args) => console.log('[m8-update-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function startUpdateServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url === '/update.json' || req.url === '/same.json') {
        const version = req.url === '/update.json' ? '9.9.9' : '0.30.1';
        const body = JSON.stringify({
          version,
          notes: '测试更新：新增示例功能与修复。',
          url: `${BASE}/Zsubera-${version}-win64-Setup.exe`,
          sha256: PAYLOAD_SHA,
          size: PAYLOAD.length,
        });
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(body);
        return;
      }
      if (req.url === '/bad.json') {
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({
          version: '9.9.9', notes: 'bad hash',
          url: `${BASE}/Zsubera-9.9.9-win64-Setup.exe`,
          sha256: '0'.repeat(64), size: PAYLOAD.length,
        }));
        return;
      }
      if (req.url === '/Zsubera-9.9.9-win64-Setup.exe') {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': PAYLOAD.length,
        });
        res.end(PAYLOAD);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(SITE_PORT, '127.0.0.1', () => resolve(server));
  });
}

class Cdp {
  constructor(url) {
    this.url = url;
    this.id = 0;
    this.pending = new Map();
  }
  async open() {
    this.ws = new WebSocket(this.url);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, {once: true});
      this.ws.addEventListener('error', () => reject(new Error('ws error')), {once: true});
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
    if (out.exceptionDetails) {
      throw new Error('evaluate failed: ' + JSON.stringify(out.exceptionDetails).slice(0, 300));
    }
    return out.result ? out.result.value : undefined;
  }
  close() {
    this.ws.close();
  }
}

async function waitForDebugger() {
  for (let i = 0; i < 80; i++) {
    try {
      if ((await fetch(`${D}/json/version`)).ok) return;
    } catch (e) {}
    await sleep(500);
  }
  throw new Error('DevTools endpoint did not come up');
}

const READ = `(() => {
  const txt = (s) => (document.querySelector(s) || {}).textContent || '';
  const el = (s) => document.querySelector(s);
  return {
    version: txt('#update-current').trim(),
    status: txt('#update-status').trim(),
    installVisible: el('#update-install') ? !el('#update-install').hidden : false,
    checkDisabled: el('#update-check') ? !!el('#update-check').disabled : true,
    feedUrl: el('#update-feed-url') ? el('#update-feed-url').value : '',
    settingsShown: el('#view-settings') && !el('#view-settings').hidden,
  };
})()`;

async function waitFor(cdp, pred, timeoutMs = 15000, stepMs = 150) {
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
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found: ' + CHROME);
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found: ' + AGENTD);
  const versionFile = path.join(path.dirname(CHROME), 'VERSION');
  const prevVersion = fs.existsSync(versionFile) ? fs.readFileSync(versionFile, 'utf8') : null;
  if (prevVersion === null) fs.writeFileSync(versionFile, '0.30.1', 'ascii');
  const server = await startUpdateServer();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-update-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  log('launching chrome with profile', userDataDir);
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, 'about:blank',
  ], {
    env: {
      ...env,
      ZSUBERA_UPDATE_DRY_RUN: '1',
      ZSUBERA_LLM_BASE_URL: 'http://127.0.0.1:1/v1',
      ZSUBERA_LLM_API_KEY: 'e2e-test-key', ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
      ZSUBERA_NO_SHELL_OPEN: '1',
    },
    stdio: 'ignore',
  });
  let exitCode = 1;
  let cdp = null;
  try {
    await waitForDebugger();
    const tabRes = await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/#settings'), {method: 'PUT'});
    const tab = await tabRes.json();
    await sleep(800);
    cdp = new Cdp(tab.webSocketDebuggerUrl);
    await cdp.open();
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await cdp.ev(`Boolean(document.querySelector('#update-check')) && Boolean(document.querySelector('#view-settings')) && !document.querySelector('#view-settings').hidden`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('agent settings view did not become ready');

    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };
    const setFeed = async (url) => {
      await cdp.ev(`(() => {
        const el = document.querySelector('#update-feed-url');
        el.value = ${JSON.stringify(url)};
        el.dispatchEvent(new Event('input', {bubbles: true}));
        return true;
      })()`);
    };
    const clickCheck = () => cdp.ev(`(() => { document.querySelector('#update-check').click(); return true; })()`);

    let snap = await cdp.ev(READ);
    check('settings view shows current version', snap.settingsShown && snap.version === '0.30.1',
          JSON.stringify({shown: snap.settingsShown, version: snap.version}));
    check('update feed URL defaults to the built-in GitHub Releases latest update.json',
          snap.feedUrl === 'https://github.com/zRq1351/zsubera/releases/latest/download/update.json',
          JSON.stringify({feedUrl: snap.feedUrl}));

    // 1) New version available -> download & verify -> dry-run install.
    await setFeed(`${BASE}/update.json`);
    await clickCheck();
    snap = await waitFor(cdp, (s) => s.status.includes('发现新版本') ? s : null);
    check('checking the feed reports the newer version with notes',
          snap.status.includes('发现新版本 9.9.9') && snap.status.includes('当前 0.30.1') &&
          snap.status.includes('测试更新') && snap.installVisible === true,
          JSON.stringify({status: snap.status, installVisible: snap.installVisible}));

    await cdp.ev(`(() => { document.querySelector('#update-install').click(); return true; })()`);
    snap = await waitFor(cdp, (s) => s.status.includes('dry-run') || s.status.includes('失败') || s.status.includes('校验失败') ? s : null, 15000);
    const updatesDir = path.join(userDataDir, 'Default', 'zsubera-updates');
    const pkg = path.join(updatesDir, 'Zsubera-9.9.9-win64-Setup.exe');
    const pkgOk = fs.existsSync(pkg) && Buffer.compare(fs.readFileSync(pkg), PAYLOAD) === 0;
    check('download stores the verified package under the profile updates dir',
          pkgOk, JSON.stringify({exists: fs.existsSync(pkg)}));
    check('dry-run install reports the prepared package without closing the browser',
          snap.status.includes('dry-run') && snap.status.includes('Zsubera-9.9.9-win64-Setup.exe') &&
          snap.status.includes('已准备更新包'),
          JSON.stringify({status: snap.status}));

    // 2) Up-to-date feed.
    await setFeed(`${BASE}/same.json`);
    await clickCheck();
    snap = await waitFor(cdp, (s) => s.status.includes('已是最新版本') ? s : null);
    check('an up-to-date feed reports 「已是最新版本」',
          snap.status.includes('已是最新版本') && snap.installVisible === false,
          JSON.stringify({status: snap.status}));

    // 3) Tampered feed (wrong sha256) is rejected and the file removed.
    await setFeed(`${BASE}/bad.json`);
    await clickCheck();
    snap = await waitFor(cdp, (s) => s.status.includes('发现新版本') ? s : null);
    if (snap.installVisible) {
      await cdp.ev(`(() => { document.querySelector('#update-install').click(); return true; })()`);
    }
    snap = await waitFor(cdp, (s) => s.status.includes('SHA-256 校验失败') || s.status.includes('dry-run') ? s : null, 15000);
    check('a tampered package (SHA-256 mismatch) is rejected and deleted',
          snap.status.includes('SHA-256 校验失败') &&
          !fs.existsSync(path.join(updatesDir, 'Zsubera-9.9.9-win64-Setup.exe')),
          JSON.stringify({status: snap.status}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m8-update-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    try { if (cdp) cdp.close(); } catch (e) {}
    try { chrome.kill(); } catch (e) {}
    server.close();
    await sleep(600);
    try { fs.rmSync(userDataDir, {recursive: true, force: true, maxRetries: 3}); } catch (e) {}
    if (prevVersion === null) {
      try { fs.rmSync(versionFile, {force: true}); } catch (e) {}
    }
  }
  process.exit(exitCode);
}

main();
