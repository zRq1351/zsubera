#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Signed update feed (Unreleased, 0.29 batch #4) E2E:
//   - a feed signed with the release Ed25519 key (sig_alg=ed25519 over
//     "zsubera-update-v1\n<version>\n<sha256>\n<size>\n<url>") is accepted and
//     the update panel reports 清单签名校验通过（Ed25519）;
//   - tampering sha256/url or using a non-ed25519 sig_alg is rejected with
//     「更新源签名校验失败：更新清单可能被篡改，已拒绝使用」 (no install button);
//   - an unsigned feed is still accepted by default and reported as 清单未签名;
//   - enabling 「仅接受带 Ed25519 签名的更新清单」 makes unsigned feeds fail with
//     「已开启「仅接受带签名的更新清单」，但更新源未提供 Ed25519 签名」 while
//     signed feeds keep working;
//   - scripts/make-update-feed.mjs signs a generated feed with the local key
//     and the signature verifies against the public key embedded in
//     agent_updater.cc (--no-sign writes an unsigned feed).
//
// Usage: node scripts/m9_updatesign_e2e.mjs
import {spawn, spawnSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.ZSUBERA_CHROME ||
    path.join(REPO, 'chromium', 'src', 'out', 'Agent', 'chrome.exe');
const AGENTD = path.join(REPO, 'agentd', 'target', 'release', 'agentd.exe');
const POLICY = path.join(REPO, 'policy.toml');
const FEED_PORT = 19210;
const DEBUG_PORT = 19680;
const BASE = `http://127.0.0.1:${FEED_PORT}`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m9_updatesign_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

// Test fixture signed by the production release key (see
// scripts/update-signing-key.mjs; the private key never lives in the repo).
const PUBLIC_KEY_B64 = '5tEByfEcF87ZGa6W1jk+UC1BZwfch9yIRSczr1kM7OQ=';
const FIXTURE = {
  version: '9.8.7',
  url: `${BASE}/Zsubera-9.8.7-win64-Setup.exe`,
  sha256: '6cdd534d7416ffa72ed77caf9d2d87e0e5db4c081d73cb1caf7033a3e5caa6f9',
  size: 27,
  sig: 'Lt21Jpygh/SoAzMrw+4NS3KMQCqULsHCptwTYOhBYcfSCwREirziw/joA+E7c9dk75QHMthtYEym/BfYcKIaCA==',
};

const log = (...args) => console.log('[m9-updatesign-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function feeds() {
  const signed = {
    version: FIXTURE.version, notes: '签名更新测试：新增示例功能。',
    url: FIXTURE.url, sha256: FIXTURE.sha256, size: FIXTURE.size,
    sig_alg: 'ed25519', signature: FIXTURE.sig,
  };
  const unsigned = {
    version: FIXTURE.version, notes: '未签名更新测试。',
    url: FIXTURE.url, sha256: FIXTURE.sha256, size: FIXTURE.size,
  };
  const tampered = {...signed, sha256: 'f'.repeat(64)};
  const tamperedUrl = {...signed, url: `${BASE}/Zsubera-9.8.7-win64-Other.exe`};
  const badAlg = {...signed, sig_alg: 'rsa'};
  return {
    '/signed.json': signed,
    '/unsigned.json': unsigned,
    '/tampered.json': tampered,
    '/tampered-url.json': tamperedUrl,
    '/badalg.json': badAlg,
  };
}

// Built-in update source (0.30.7): the browser has no editable feed URL, so
// this test overrides it with ZSUBERA_UPDATE_FEED_URL and switches the route
// served at that URL for each scenario.
const feedState = {route: '/signed.json'};

function startFeedServer() {
  const routes = feeds();
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const route = req.url === '/update.json' ? routes[feedState.route] : null;
      if (!route) {
        res.writeHead(404); res.end(); return;
      }
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify(route));
    });
    server.listen(FEED_PORT, '127.0.0.1', () => resolve(server));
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
    await sleep(400);
  }
  throw new Error('DevTools endpoint did not come up');
}

const READ = `(() => {
  const q = (s) => document.querySelector(s);
  const txt = (s) => ((q(s) || {}).textContent || '').trim();
  const st = q('#update-status');
  return {
    settingsShown: q('#view-settings') ? !q('#view-settings').hidden : false,
    onboardingShown: q('#onboarding-overlay') ? !q('#onboarding-overlay').hidden : false,
    status: txt('#update-status'),
    statusError: st ? st.classList.contains('error') : false,
    installVisible: q('#update-install') ? !q('#update-install').hidden : false,
    feedInputPresent: Boolean(q('#update-feed-url')),
    requireSigned: q('#update-require-signed') ? q('#update-require-signed').checked : false,
    requireSignedStatus: txt('#update-require-signed-status'),
  };
})()`;

async function waitUi(cdp, pred, timeoutMs = 15000, stepMs = 120) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await cdp.ev(READ);
    if (pred(last)) return last;
    await sleep(stepMs);
  }
  return last;
}

function canonicalFeedMessage(feed) {
  return `zsubera-update-v1\n${feed.version}\n${feed.sha256}\n${feed.size}\n${feed.url}`;
}

function verifyWithEmbeddedPublicKey(feed) {
  const spki = Buffer.concat([
    Buffer.from('302a300506032b6570032100', 'hex'),
    Buffer.from(PUBLIC_KEY_B64, 'base64'),
  ]);
  const publicKey = crypto.createPublicKey({key: spki, format: 'der', type: 'spki'});
  return crypto.verify(null, Buffer.from(canonicalFeedMessage(feed), 'utf8'),
                       publicKey, Buffer.from(feed.signature, 'base64'));
}

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const server = await startFeedServer();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m9-updatesign-'));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m9-updatesign-feed-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  Object.assign(env, {
    ZSUBERA_UPDATE_FEED_URL: `${BASE}/update.json`,
    ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
    ZSUBERA_LLM_BASE_URL: 'http://127.0.0.1:1/v1',
    ZSUBERA_LLM_API_KEY: '[REDACTED]',
    ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
    ZSUBERA_VAULT_TARGET: VAULT_TARGET,
    ZSUBERA_NO_SHELL_OPEN: '1',
  });
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, 'about:blank',
  ], {env, stdio: 'ignore'});
  let cdp = null;
  let exitCode = 1;
  try {
    await waitDebug();
    const tab = await (await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/#settings'), {method: 'PUT'})).json();
    await sleep(800);
    cdp = new Cdp(tab.webSocketDebuggerUrl);
    await cdp.open();
    let ready = false;
    for (let i = 0; i < 80; i++) {
      ready = await cdp.ev(`Boolean(document.querySelector('#update-check')) && Boolean(document.querySelector('#update-require-signed')) && Boolean(document.querySelector('#view-settings')) && !document.querySelector('#view-settings').hidden && typeof chrome !== 'undefined'`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('agent settings view not ready');
    let snap = await cdp.ev(READ);
    if (snap.onboardingShown) {
      await cdp.ev(`(() => { const b = document.querySelector('#ob-skip'); if (b) b.click(); return true; })()`);
      await waitUi(cdp, (s) => !s.onboardingShown, 5000);
      await sleep(200);
    }
    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };
    const setFeed = async (route) => {
      feedState.route = route;
      await cdp.ev(`(() => { const s = document.querySelector('#update-status'); if (s) s.textContent = ''; return true; })()`);
    };
    const clickCheck = () => cdp.ev(`(() => { document.querySelector('#update-check').click(); return true; })()`);

    check('update source is built in: no editable feed URL field in settings',
          snap.feedInputPresent === false, JSON.stringify({feedInputPresent: snap.feedInputPresent}));

    // 1) Valid signature accepted.
    await setFeed('/signed.json');
    await clickCheck();
    snap = await waitUi(cdp, (s) => s.status.includes('发现新版本 9.8.7'), 10000);
    check('a valid Ed25519-signed feed is accepted: 发现新版本 9.8.7 and 清单签名校验通过（Ed25519）, install button shown',
          snap.status.includes('发现新版本 9.8.7') && snap.status.includes('清单签名校验通过（Ed25519）') &&
          !snap.statusError && snap.installVisible === true,
          JSON.stringify({status: snap.status, installVisible: snap.installVisible}));

    // 2) Tampered sha256 rejected.
    await setFeed('/tampered.json');
    await clickCheck();
    snap = await waitUi(cdp, (s) => s.status.includes('签名校验失败'), 8000);
    check('tampering sha256 (signature kept) is rejected: 更新源签名校验失败, error style, no install button',
          snap.status === '更新源签名校验失败：更新清单可能被篡改，已拒绝使用' &&
          snap.statusError === true && snap.installVisible === false,
          JSON.stringify({status: snap.status, error: snap.statusError, install: snap.installVisible}));

    // 3) Tampered url rejected.
    await setFeed('/tampered-url.json');
    await clickCheck();
    snap = await waitUi(cdp, (s) => s.status.includes('签名校验失败'), 8000);
    const tamperUrlOk = snap.status === '更新源签名校验失败：更新清单可能被篡改，已拒绝使用' && snap.statusError === true && snap.installVisible === false;
    // 4) Wrong algorithm rejected.
    await setFeed('/badalg.json');
    await clickCheck();
    snap = await waitUi(cdp, (s) => s.status.includes('签名校验失败'), 8000);
    check('tampering the download url or using sig_alg=rsa is also rejected with the signature error',
          tamperUrlOk && snap.status === '更新源签名校验失败：更新清单可能被篡改，已拒绝使用' && snap.installVisible === false,
          JSON.stringify({badalg: snap.status}));

    // 5) Unsigned feed accepted by default with a clear notice.
    await setFeed('/unsigned.json');
    await clickCheck();
    snap = await waitUi(cdp, (s) => s.status.includes('发现新版本 9.8.7'), 10000);
    check('an unsigned feed is accepted by default and reported as 清单未签名（仅校验 HTTPS 与 SHA-256）',
          snap.status.includes('发现新版本 9.8.7') && snap.status.includes('清单未签名（仅校验 HTTPS 与 SHA-256）') &&
          !snap.statusError && snap.installVisible === true && snap.requireSigned === false,
          JSON.stringify({status: snap.status, requireSigned: snap.requireSigned}));

    // 6) Enforce signed-only pref: unsigned rejected, signed still accepted.
    await cdp.ev(`(() => { const el = document.querySelector('#update-require-signed'); el.checked = true;
      el.dispatchEvent(new Event('change', {bubbles: true}));
      document.querySelector('#update-require-signed-save').click(); return true; })()`);
    snap = await waitUi(cdp, (s) => s.requireSignedStatus.includes('仅接受带 Ed25519 签名的更新清单'), 8000);
    const savedOk = snap.requireSignedStatus.includes('仅接受带 Ed25519 签名的更新清单') && !snap.requireSignedStatus.includes('失败');
    await setFeed('/unsigned.json');
    await clickCheck();
    snap = await waitUi(cdp, (s) => s.status.includes('仅接受带签名的更新清单'), 8000);
    const unsignedRejected = snap.status === '已开启「仅接受带签名的更新清单」，但更新源未提供 Ed25519 签名' && snap.statusError === true && snap.installVisible === false;
    await setFeed('/signed.json');
    await clickCheck();
    snap = await waitUi(cdp, (s) => s.status.includes('发现新版本 9.8.7'), 10000);
    const signedStillOk = snap.status.includes('清单签名校验通过（Ed25519）') && snap.installVisible === true;
    check('enabling 仅接受带 Ed25519 签名的更新清单 rejects unsigned feeds with 已开启「仅接受带签名的更新清单」… while signed feeds still pass',
          savedOk && unsignedRejected && signedStillOk,
          JSON.stringify({saved: snap.requireSignedStatus, rejected: unsignedRejected, signedOk: signedStillOk}));

    // 7) make-update-feed.mjs signs with the local key and verifies against the embedded public key.
    const fakeSetup = path.join(workDir, 'Zsubera-9.8.7-win64-Setup.exe');
    fs.writeFileSync(fakeSetup, Buffer.from('zsubera-update-sign-fixture'));
    const outFeed = path.join(workDir, 'update.json');
    const mk = spawnSync(process.execPath, [
      path.join(REPO, 'scripts', 'make-update-feed.mjs'),
      '--version', '9.8.7', '--setup', fakeSetup, '--base-url', BASE,
      '--out', outFeed,
    ], {encoding: 'utf8'});
    let feed = null;
    try { feed = JSON.parse(fs.readFileSync(outFeed, 'utf8')); } catch (e) {}
    const genOk = mk.status === 0 && feed && feed.sig_alg === 'ed25519' &&
        typeof feed.signature === 'string' && Buffer.from(feed.signature, 'base64').length === 64 &&
        verifyWithEmbeddedPublicKey(feed) &&
        feed.sha256 === FIXTURE.sha256 && feed.size === FIXTURE.size && feed.url === FIXTURE.url;
    const outUnsigned = path.join(workDir, 'update-unsigned.json');
    const mk2 = spawnSync(process.execPath, [
      path.join(REPO, 'scripts', 'make-update-feed.mjs'), '--no-sign',
      '--version', '9.8.7', '--setup', fakeSetup, '--base-url', BASE, '--out', outUnsigned,
    ], {encoding: 'utf8'});
    let feedU = null;
    try { feedU = JSON.parse(fs.readFileSync(outUnsigned, 'utf8')); } catch (e) {}
    const unsignedOk = mk2.status === 0 && feedU && !('signature' in feedU) && !('sig_alg' in feedU);
    check('make-update-feed.mjs signs with the local Ed25519 key so the signature verifies against the embedded public key/format; --no-sign writes an unsigned feed',
          genOk && unsignedOk,
          JSON.stringify({status: mk.status, sigLen: feed ? Buffer.from(feed.signature || '', 'base64').length : -1,
                          verified: feed ? verifyWithEmbeddedPublicKey(feed) : false,
                          noSignStatus: mk2.status, unsignedKeys: feedU ? Object.keys(feedU) : []}));

    const failed = checks.filter((c) => !c.ok);
    log(`summary: ${checks.length - failed.length}/${checks.length} checks passed`);
    if (failed.length) throw new Error('failed checks: ' + failed.map((c) => c.name).join(' | '));
    exitCode = 0;
  } finally {
    try { if (cdp) cdp.close(); } catch (e) {}
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
    try { server.close(); } catch (e) {}
    await sleep(500);
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
    for (const d of [userDataDir, workDir]) {
      for (let i = 0; i < 4; i++) {
        try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); break; } catch (e) { await sleep(300); }
      }
    }
  }
  process.exit(exitCode);
}

main().catch((e) => {
  console.error('[m9-updatesign-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
