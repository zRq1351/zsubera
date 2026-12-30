#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Local Agent data encryption (Unreleased, 0.26.1) E2E:
//   - fresh profile: adding a global note writes plaintext JSON to
//     Default/zsubera-agent-global-notes.json; #encrypt-local-data exists in
//     the settings page and is unchecked;
//   - enabling 本地数据加密 + 保存加密设置 shows 本地数据加密已开启 and re-writes
//     loaded local data files as Windows DPAPI envelopes
//     (format=zsubera-agent-encrypted, cipher=dpapi) with no plaintext note
//     left in global notes / sessions / templates / site notes / schedules /
//     background queue; the note remains visible in the UI;
//   - restarting Chrome with the same profile decrypts the encrypted files:
//     the global note is shown again, #encrypt-local-data stays checked and
//     the files remain encrypted;
//   - disabling encryption + saving rewrites files as plaintext JSON
//     containing the note again and shows 本地数据加密已关闭.
//
// Usage: node scripts/m8_localencrypt_e2e.mjs
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.ZSUBERA_CHROME ||
    path.join(REPO, 'chromium', 'src', 'out', 'Agent', 'chrome.exe');
const AGENTD = process.env.ZSUBERA_AGENTD_PATH ||
    path.join(REPO, 'agentd', 'target', 'release', 'agentd.exe');
const POLICY = path.join(REPO, 'policy.toml');
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_localencrypt_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const DEBUG_PORT_1 = 19682;
const DEBUG_PORT_2 = 19683;
const NOTE = '加密测试偏好：回答保持简洁';

const log = (...args) => console.log('[m8-localencrypt-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

async function waitDebug(port) {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/json/version`)).ok) return; } catch (e) {}
    await sleep(500);
  }
  throw new Error('DevTools endpoint did not come up on ' + port);
}

const READ = `(() => {
  const q = (s) => document.querySelector(s);
  const txt = (s) => (q(s) || {}).textContent || '';
  return {
    rowHidden: q('#global-notes-row') ? q('#global-notes-row').hidden : true,
    notesText: txt('#global-notes-list'),
    noteStatus: txt('#global-note-status'),
    settingsShown: q('#view-settings') ? !q('#view-settings').hidden : false,
    hasEncryptControls: Boolean(q('#encrypt-local-data')) && Boolean(q('#encrypt-local-save')),
    encryptChecked: Boolean(q('#encrypt-local-data') && q('#encrypt-local-data').checked),
    encryptStatus: txt('#encrypt-local-status'),
    onboardingShown: q('#onboarding-overlay') ? !q('#onboarding-overlay').hidden : false,
  };
})()`;

async function waitUi(cdp, pred, timeoutMs = 10000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await cdp.ev(READ);
    if (pred(last)) return last;
    await sleep(stepMs);
  }
  return last;
}

function launchChrome(userDataDir, port) {
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${port}`, 'about:blank',
  ], {
    env: {
      ...env,
      ZSUBERA_LLM_BASE_URL: 'http://127.0.0.1:9/v1',
      ZSUBERA_LLM_API_KEY: 'dummy-test-key',
      ZSUBERA_LLM_MODEL: 'dummy-model',
      ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
      ZSUBERA_NO_SHELL_OPEN: '1',
    },
    stdio: 'ignore',
  });
  return chrome;
}

async function openAgent(userDataDir, port) {
  const chrome = launchChrome(userDataDir, port);
  await waitDebug(port);
  await sleep(800);
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const target = targets.find((t) => t.type === 'page') || targets[0];
  const cdp = new Cdp(target.webSocketDebuggerUrl);
  await cdp.open();
  await cdp.send('Page.navigate', {url: 'chrome://agent/'});
  let ready = false;
  for (let i = 0; i < 70; i++) {
    ready = await cdp.ev(`Boolean(document.querySelector('#tab-settings')) && Boolean(document.querySelector('#global-note-input')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
    if (ready) break;
    await sleep(250);
  }
  if (!ready) throw new Error('agent UI not ready');
  await sleep(700);
  let snap = await cdp.ev(READ);
  if (snap.onboardingShown) {
    await cdp.ev(`(() => { const b = document.querySelector('#ob-skip'); if (b) b.click(); return true; })()`);
    await waitUi(cdp, (s) => !s.onboardingShown, 5000);
  }
  return {chrome, cdp};
}

async function killChrome(chrome, cdp) {
  try { if (cdp) cdp.close(); } catch (e) {}
  try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
  await sleep(800);
  try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
}

function fileContents(userDataDir, name) {
  const p = path.join(userDataDir, 'Default', name);
  try { return fs.readFileSync(p, 'utf8'); } catch (e) { return null; }
}

function isEncryptedEnvelope(raw) {
  if (!raw) return false;
  try {
    const j = JSON.parse(raw);
    return j && j.format === 'zsubera-agent-encrypted' && j.version === 1 &&
        j.cipher === 'dpapi' && typeof j.data === 'string' && j.data.length > 40;
  } catch (e) { return false; }
}

function isPlainGlobalNote(raw) {
  if (!raw) return false;
  try {
    const j = JSON.parse(raw);
    return Array.isArray(j.notes) && j.notes.some((n) => n && n.note === NOTE);
  } catch (e) { return false; }
}

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-localencrypt-'));
  let first = null;
  let second = null;
  let exitCode = 1;
  const checks = [];
  const check = (name, ok, extra = '') => {
    checks.push({name, ok: Boolean(ok)});
    log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
  };
  const localFiles = [
    'zsubera-agent-global-notes.json',
    'zsubera-agent-sessions.json',
    'zsubera-agent-templates.json',
    'zsubera-agent-site-notes.json',
    'zsubera-agent-schedules.json',
    'zsubera-agent-bgqueue.json',
  ];
  try {
    // Stage 1: default plaintext note + enable encryption.
    first = await openAgent(userDataDir, DEBUG_PORT_1);
    const ac = first.cdp;
    await ac.ev(`(() => {
      const el = document.getElementById('global-note-input');
      el.value = ${JSON.stringify(NOTE)};
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.getElementById('global-note-add').click();
      return true;
    })()`);
    let snap = await waitUi(ac, (s) => s.noteStatus.includes('已保存全局记忆') &&
        !s.rowHidden && s.notesText.includes('加密测试偏好'));
    let plainRaw = null;
    for (let i = 0; i < 40; i++) {
      plainRaw = fileContents(userDataDir, 'zsubera-agent-global-notes.json');
      if (isPlainGlobalNote(plainRaw)) break;
      await sleep(120);
    }
    await ac.ev(`(() => { document.querySelector('#tab-settings').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.settingsShown && s.hasEncryptControls, 6000);
    check('default: the global note is stored as plaintext JSON and 本地数据加密 controls exist with the checkbox unchecked',
          isPlainGlobalNote(plainRaw) && !isEncryptedEnvelope(plainRaw) &&
          snap.hasEncryptControls && snap.encryptChecked === false,
          JSON.stringify({plainNote: isPlainGlobalNote(plainRaw), hasControls: snap.hasEncryptControls,
                          checked: snap.encryptChecked}));

    await ac.ev(`(() => {
      const cb = document.getElementById('encrypt-local-data');
      cb.checked = true;
      cb.dispatchEvent(new Event('change', {bubbles: true}));
      document.getElementById('encrypt-local-save').click();
      return true;
    })()`);
    snap = await waitUi(ac, (s) => s.encryptStatus.includes('本地数据加密已开启'), 8000);
    let encryptedStates = {};
    let allEncrypted = false;
    let noteVisible = false;
    for (let i = 0; i < 60; i++) {
      encryptedStates = {};
      for (const name of localFiles) {
        const raw = fileContents(userDataDir, name);
        encryptedStates[name] = raw === null ? 'missing' : (isEncryptedEnvelope(raw) ? 'encrypted' : 'other');
      }
      allEncrypted = encryptedStates['zsubera-agent-global-notes.json'] === 'encrypted' &&
          encryptedStates['zsubera-agent-sessions.json'] === 'encrypted' &&
          localFiles.every((name) => encryptedStates[name] === 'encrypted' || encryptedStates[name] === 'missing');
      const rawNote = fileContents(userDataDir, 'zsubera-agent-global-notes.json');
      const noPlain = !rawNote || !rawNote.includes('加密测试偏好');
      const state = await ac.ev(READ);
      noteVisible = state.notesText.includes('加密测试偏好');
      if (snap.encryptStatus.includes('本地数据加密已开启') && allEncrypted && noPlain && noteVisible) {
        allEncrypted = allEncrypted && noPlain;
        break;
      }
      allEncrypted = false;
      await sleep(150);
    }
    check('enabling encryption shows 本地数据加密已开启, re-writes all local data files as DPAPI envelopes with no plaintext note, and keeps the note visible',
          snap.encryptStatus.includes('本地数据加密已开启') && allEncrypted && noteVisible,
          JSON.stringify({status: snap.encryptStatus, files: encryptedStates, noteVisible}));

    await killChrome(first.chrome, first.cdp);
    first = null;

    // Stage 2: restart same profile -> decrypt on load; disable -> plaintext.
    second = await openAgent(userDataDir, DEBUG_PORT_2);
    const ac2 = second.cdp;
    snap = await waitUi(ac2, (s) => !s.rowHidden && s.notesText.includes('加密测试偏好'), 8000);
    const afterRestartEncrypted = isEncryptedEnvelope(
        fileContents(userDataDir, 'zsubera-agent-global-notes.json'));
    await ac2.ev(`(() => { document.querySelector('#tab-settings').click(); return true; })()`);
    snap = await waitUi(ac2, (s) => s.settingsShown && s.hasEncryptControls && s.encryptChecked === true, 7000);
    check('restarting Chrome with the same profile decrypts the encrypted files: the note is shown again, the checkbox stays checked and files remain encrypted',
          !snap.rowHidden && snap.notesText.includes('加密测试偏好') &&
          snap.hasEncryptControls && snap.encryptChecked === true &&
          afterRestartEncrypted,
          JSON.stringify({notesText: snap.notesText, checked: snap.encryptChecked,
                          afterRestartEncrypted}));

    await ac2.ev(`(() => {
      const cb = document.getElementById('encrypt-local-data');
      cb.checked = false;
      cb.dispatchEvent(new Event('change', {bubbles: true}));
      document.getElementById('encrypt-local-save').click();
      return true;
    })()`);
    snap = await waitUi(ac2, (s) => s.encryptStatus.includes('本地数据加密已关闭'), 8000);
    let plainAgain = false;
    let rawAfter = null;
    for (let i = 0; i < 60; i++) {
      rawAfter = fileContents(userDataDir, 'zsubera-agent-global-notes.json');
      if (isPlainGlobalNote(rawAfter) && !isEncryptedEnvelope(rawAfter)) {
        plainAgain = true;
        break;
      }
      await sleep(150);
    }
    const sessionsPlain = (() => {
      const raw = fileContents(userDataDir, 'zsubera-agent-sessions.json');
      if (!raw) return false;
      try {
        const j = JSON.parse(raw);
        return Array.isArray(j.sessions) && !isEncryptedEnvelope(raw);
      } catch (e) { return false; }
    })();
    check('disabling encryption shows 本地数据加密已关闭 and rewrites the local files back to plaintext JSON with the note intact',
          snap.encryptStatus.includes('本地数据加密已关闭') && plainAgain && sessionsPlain,
          JSON.stringify({status: snap.encryptStatus, plainAgain, sessionsPlain}));

    const failed = checks.filter((c) => !c.ok);
    log(`summary: ${checks.length - failed.length}/${checks.length} checks passed`);
    if (failed.length) throw new Error('failed checks: ' + failed.map((c) => c.name).join(' | '));
    exitCode = 0;
  } finally {
    if (first) await killChrome(first.chrome, first.cdp);
    if (second) await killChrome(second.chrome, second.cdp);
    await sleep(400);
    try { fs.rmSync(userDataDir, {recursive: true, force: true, maxRetries: 5, retryDelay: 200}); } catch (e) {}
  }
  process.exit(exitCode);
}

main().catch((e) => {
  console.error('[m8-localencrypt-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
