#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Update progress + disabled Chromium native updater (0.29.1) E2E:
//   - downloading from a throttled local update feed shows #update-progress
//     with connecting/downloading phases, live percent/fill width and status
//     lines such as 「正在下载更新包：N%（x MB / y MB）」, ending with 90%/verified
//     and 100%/dry_run in ZSUBERA_UPDATE_DRY_RUN mode;
//   - chrome://settings/help no longer runs Google Update: the about page shows
//     the Zsubera message 「Zsubera 已关闭 Chromium 原生更新（Google Update /
//     Chromium Updater）… chrome://agent「设置 → 软件更新」…」.
//
// Usage: node scripts/m9_updateprogress_e2e.mjs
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
const SITE_PORT = 19068;
const DEBUG_PORT = 19682;
const BASE = `http://127.0.0.1:${SITE_PORT}`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m9_updateprogress_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const log = (...args) => console.log('[m9-updateprogress-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAYLOAD = Buffer.alloc(32 * 1024 * 1024, 0x5a);
const PAYLOAD_SHA = crypto.createHash('sha256').update(PAYLOAD).digest('hex');

function startUpdateServer() {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      if (req.url === '/update.json') {
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({
          version: '9.9.9', notes: '进度条测试更新：新增更新进度与关闭原生更新。',
          url: `${BASE}/Zsubera-9.9.9-win64-Setup.exe`,
          sha256: PAYLOAD_SHA, size: PAYLOAD.length,
        }));
        return;
      }
      if (req.url === '/Zsubera-9.9.9-win64-Setup.exe') {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': PAYLOAD.length,
        });
        // Throttle the body so intermediate download percentages are observable.
        const chunkSize = 256 * 1024;
        for (let off = 0; off < PAYLOAD.length; off += chunkSize) {
          if (res.destroyed || res.writableEnded) return;
          res.write(PAYLOAD.subarray(off, Math.min(off + chunkSize, PAYLOAD.length)));
          await sleep(22);
        }
        res.end();
        return;
      }
      res.writeHead(404); res.end();
    });
    server.listen(SITE_PORT, '127.0.0.1', () => resolve(server));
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
  const prog = q('#update-progress');
  const fill = q('#update-progress-fill');
  const bar = q('#update-progress-bar');
  return {
    ready: Boolean(q('#update-check')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function',
    onboardingShown: q('#onboarding-overlay') ? !q('#onboarding-overlay').hidden : false,
    viewSettingsShown: q('#view-settings') ? !q('#view-settings').hidden : false,
    status: txt('#update-status'),
    statusError: q('#update-status') ? q('#update-status').classList.contains('error') : false,
    installVisible: q('#update-install') ? !q('#update-install').hidden : false,
    progressShown: prog ? !prog.hidden : false,
    progressPhase: prog ? (prog.dataset['phase'] || '') : '',
    phaseLabel: txt('#update-progress-phase'),
    percentText: txt('#update-progress-percent'),
    fillWidth: fill ? fill.style.width : '',
    ariaNow: bar ? (bar.getAttribute('aria-valuenow') || '') : '',
    speedText: txt('#update-progress-speed'),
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

const DEEP_TEXT = `(() => {
  let out = '';
  const walk = (node) => {
    if (!node) return;
    if (node.shadowRoot) walk(node.shadowRoot);
    for (const c of node.childNodes || []) {
      if (c.nodeType === 3) out += ' ' + (c.textContent || '');
      else walk(c);
    }
  };
  walk(document);
  return out.replace(/\\s+/g, ' ').trim();
})()`;

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const server = await startUpdateServer();
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m9-updateprogress-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  delete env.ZSUBERA_LLM_API_KEY;
  delete env.ZSUBERA_VAULT_TARGET;
  Object.assign(env, {
    ZSUBERA_UPDATE_DRY_RUN: '1',
    ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
    ZSUBERA_LLM_BASE_URL: 'http://127.0.0.1:1/v1',
    ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
    ZSUBERA_VAULT_TARGET: VAULT_TARGET,
    ZSUBERA_NO_SHELL_OPEN: '1',
  });
  const chrome = spawn(CHROME, [
    `--user-data-dir=${ud}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, 'about:blank',
  ], {env, stdio: 'ignore'});
  let cdp = null;
  let helpCdp = null;
  let exitCode = 1;
  try {
    await waitDebug();
    const tab = await (await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/#settings'), {method: 'PUT'})).json();
    await sleep(800);
    cdp = new Cdp(tab.webSocketDebuggerUrl);
    await cdp.open();
    let ready = false;
    for (let i = 0; i < 80; i++) {
      ready = await cdp.ev(`Boolean(document.querySelector('#update-check')) && Boolean(document.querySelector('#update-progress')) && Boolean(document.querySelector('#view-settings')) && !document.querySelector('#view-settings').hidden && typeof chrome !== 'undefined'`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('agent settings view not ready');
    let snap = await cdp.ev(READ);
    if (snap.onboardingShown) {
      await cdp.ev(`(() => { const b = document.querySelector('#ob-skip'); if (b) b.click(); return true; })()`);
      await waitUi(cdp, (s) => !s.onboardingShown, 5000);
    }
    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    // 1) Check for update, progress bar hidden before starting.
    check('update progress bar exists and is hidden before starting a download',
          snap.progressShown === false,
          JSON.stringify({shown: snap.progressShown}));
    await cdp.ev(`(() => { const el = document.querySelector('#update-feed-url'); el.value = ${JSON.stringify(`${BASE}/update.json`)};
      el.dispatchEvent(new Event('input', {bubbles: true})); document.querySelector('#update-check').click(); return true; })()`);
    snap = await waitUi(cdp, (s) => s.status.includes('发现新版本 9.9.9'), 10000);
    check('checking the throttled feed reports 发现新版本 9.9.9 with install button while progress stays hidden',
          snap.status.includes('发现新版本 9.9.9') && snap.installVisible === true &&
          snap.progressShown === false,
          JSON.stringify({status: snap.status, progressShown: snap.progressShown}));

    // 2) Download + verify + dry-run install with live progress polling.
    await cdp.ev(`(() => { document.querySelector('#update-install').click(); return true; })()`);
    const phases = new Set();
    const percentValues = [];
    const statuses = [];
    const speedTexts = [];
    let sawDownloadStatus = '';
    let sawVerifyStatus = '';
    let progressShownDuring = false;
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      snap = await cdp.ev(READ);
      if (snap.progressShown) progressShownDuring = true;
      if (snap.progressPhase) phases.add(snap.progressPhase);
      const rawPercent = (snap.percentText || '').replace('%', '');
      const pv = Number.parseInt(rawPercent, 10);
      if (!Number.isNaN(pv)) {
        if (percentValues.length === 0 || percentValues[percentValues.length - 1] !== pv) {
          percentValues.push(pv);
        }
      }
      if (snap.status && statuses[statuses.length - 1] !== snap.status) statuses.push(snap.status);
      if (snap.progressPhase === 'downloading' && snap.speedText &&
          speedTexts[speedTexts.length - 1] !== snap.speedText) {
        speedTexts.push(snap.speedText);
      }
      if (!sawDownloadStatus && /正在下载更新包：\d+%（[\d.]+ MB \/ [\d.]+ MB，速度 [\d.]+ (B|KB|MB)\/s）/.test(snap.status)) {
        sawDownloadStatus = snap.status;
      }
      if (!sawVerifyStatus && (snap.status.includes('正在校验更新包') || snap.status.includes('校验通过'))) {
        sawVerifyStatus = snap.status;
      }
      if (snap.status.includes('dry-run')) break;
      await sleep(45);
    }
    const intermediate = percentValues.filter((v) => v > 0 && v < 85);
    const maxDownload = Math.max(0, ...percentValues.filter((v) => v <= 85));
    const speedPattern = /^[\d.]+ (B|KB|MB)\/s$/;
    const speedOk = speedTexts.some((s) => speedPattern.test(s)) &&
        speedTexts.every((s) => speedPattern.test(s));
    check('during download the progress bar is visible and reports live percentages, 「正在下载更新包：N%（x MB / y MB，速度 S）」 status lines and a live #update-progress-speed rate',
          progressShownDuring &&
          (phases.has('connecting') || phases.has('downloading')) &&
          phases.has('downloading') &&
          intermediate.length >= 2 &&
          maxDownload >= 40 && maxDownload <= 85 &&
          Boolean(sawDownloadStatus) &&
          statuses.some((s) => s.includes('正在下载更新包：')) &&
          speedOk && speedTexts.length >= 1,
          JSON.stringify({phases: [...phases], intermediate: intermediate.slice(0, 12),
                          maxDownload, sawDownloadStatus, speedTexts,
                          samples: statuses.slice(0, 6).map((s) => s.slice(0, 90))}));

    const finalSnap = snap;
    const nonDecreasing = percentValues.every((v, i) => i === 0 || v >= percentValues[i - 1]);
    check('after download the progress advances to 100% and dry-run install ends with phase dry_run, full fill width, aria-valuenow 100 and dry-run status',
          finalSnap.status.includes('dry-run') &&
          finalSnap.progressShown === true &&
          finalSnap.progressPhase === 'dry_run' &&
          finalSnap.percentText === '100%' &&
          finalSnap.fillWidth === '100%' &&
          finalSnap.ariaNow === '100' &&
          finalSnap.phaseLabel.includes('dry-run') &&
          finalSnap.speedText === '' &&
          percentValues.includes(100) && nonDecreasing,
          JSON.stringify({status: finalSnap.status, phase: finalSnap.progressPhase,
                          speedText: finalSnap.speedText,
                          percent: finalSnap.percentText, width: finalSnap.fillWidth,
                          aria: finalSnap.ariaNow, label: finalSnap.phaseLabel,
                          percents: percentValues, nonDecreasing}));

    // 3) Chromium native updater disabled on chrome://settings/help.
    const helpTab = await (await fetch(`${D}/json/new?` + encodeURIComponent('chrome://settings/help'), {method: 'PUT'})).json();
    await sleep(700);
    helpCdp = new Cdp(helpTab.webSocketDebuggerUrl);
    await helpCdp.open();
    let helpText = '';
    const helpDeadline = Date.now() + 15000;
    while (Date.now() < helpDeadline) {
      try { helpText = await helpCdp.ev(DEEP_TEXT); } catch (e) { helpText = ''; }
      if (helpText.includes('Zsubera 已关闭 Chromium 原生更新')) break;
      await sleep(400);
    }
    check('chrome://settings/help shows that Chromium native update (Google Update / Chromium Updater) is disabled and points to chrome://agent 设置 → 软件更新',
          helpText.includes('Zsubera 已关闭 Chromium 原生更新') &&
          helpText.includes('Google Update / Chromium Updater') &&
          helpText.includes('chrome://agent') &&
          helpText.includes('软件更新') &&
          !helpText.includes('正在检查更新'),
          JSON.stringify({snippet: (() => {
            const idx = helpText.indexOf('Zsubera 已关闭');
            return idx >= 0 ? helpText.slice(Math.max(0, idx - 40), idx + 130) : helpText.slice(0, 200);
          })()}));

    const failed = checks.filter((c) => !c.ok);
    log(`summary: ${checks.length - failed.length}/${checks.length} checks passed`);
    if (failed.length) throw new Error('failed checks: ' + failed.map((c) => c.name).join(' | '));
    exitCode = 0;
  } finally {
    try { if (cdp) cdp.close(); } catch (e) {}
    try { if (helpCdp) helpCdp.close(); } catch (e) {}
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
    try { server.close(); } catch (e) {}
    await sleep(500);
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
    for (let i = 0; i < 4; i++) {
      try { fs.rmSync(ud, {recursive: true, force: true, maxRetries: 2}); break; } catch (e) { await sleep(300); }
    }
  }
  process.exit(exitCode);
}

main().catch((e) => {
  console.error('[m9-updateprogress-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
