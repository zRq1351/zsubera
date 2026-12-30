#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Password-encrypted backup (Unreleased, 0.29 batch #3) E2E:
//   - profile 1 runs a task that saves a site note + archived session, then
//     exports an encrypted backup with a password and hint:
//     zsubera-agent-backup-encrypted-<ts>.json with format=zsubera-agent-backup-encrypted,
//     version=1, kdf=pbkdf2-hmac-sha256, iterations=120000, cipher=aes-256-gcm,
//     16-byte salt, 12-byte nonce, ciphertext (base64), hint; the raw file has
//     no plaintext intent/note and the password field is cleared afterwards;
//   - profile 2: importing the encrypted file without a password reports
//     「该备份文件已加密，请输入导出口令」; importing with a wrong password
//     reports 「解密失败：口令错误或备份文件已损坏/被篡改」 and adds nothing;
//     tampering the ciphertext also fails authentication;
//   - importing with the right password restores the site note + archived
//     session and reports 「导入完成：新增模板 0 条、站点记忆 1 条、历史任务 1 条」.
//
// Usage: node scripts/m9_encryptedbackup_e2e.mjs
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.ZSUBERA_CHROME ||
    path.join(REPO, 'chromium', 'src', 'out', 'Agent', 'chrome.exe');
const AGENTD = path.join(REPO, 'agentd', 'target', 'release', 'agentd.exe');
const POLICY = path.join(REPO, 'policy.toml');
const SITE_PORT = 19048;
const LLM_PORT = 19049;
const DEBUG_PORTS = [19678, 19679];
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const ORIGIN = `http://127.0.0.1:${SITE_PORT}`;
const NOTE = 'ENC加密备份站点偏好';
const INTENT = '加密备份任务：记住站点偏好';
const PASSWORD = 'Zsubera-Backup-Pass-2026';
const HINT = '常用口令提示';
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m9_encryptedbackup_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const log = (...args) => console.log('[m9-encryptedbackup-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>加密备份测试页</title></head>
<body><h1>加密备份测试页</h1><p>一个小页面。</p></body></html>`;

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(PAGE_HTML);
    });
    s.listen(SITE_PORT, '127.0.0.1', () => resolve(s));
  });
}

function startLlm() {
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
        const messages = parsed.messages || [];
        const tools = messages.filter((m) => m.role === 'tool');
        const reply = (msg) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-encbackup', object: 'chat.completion',
                                  choices: [{index: 0,
                                             finish_reason: msg.tool_calls ? 'tool_calls' : 'stop',
                                             message: msg}]}));
        };
        await sleep(60);
        if (tools.length === 0) {
          reply({role: 'assistant', content: '', tool_calls: [{
            id: 'call-note', type: 'function',
            function: {name: 'remember_site_note', arguments: JSON.stringify({note: NOTE})},
          }]});
          return;
        }
        reply({role: 'assistant', content: '加密备份源任务完成：已记住站点偏好。'});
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

const READ = `(() => {
  const q = (s) => document.querySelector(s);
  const txt = (s) => ((q(s) || {}).textContent || '').trim();
  const val = (s) => { const el = q(s); return el ? el.value : ''; };
  return {
    ready: Boolean(q('#start')) && Boolean(q('#backup-export')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function',
    onboardingShown: q('#onboarding-overlay') ? !q('#onboarding-overlay').hidden : false,
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    startDisabled: q('#start') ? q('#start').disabled : true,
    backupStatus: txt('#backup-status'),
    backupPassword: val('#backup-password'),
    backupHint: val('#backup-hint'),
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

async function launchProfile(ud, port, exportsDir) {
  const D = `http://127.0.0.1:${port}`;
  const env = {...process.env};
  Object.assign(env, {
    ZSUBERA_EXPORT_DIR: exportsDir,
    ZSUBERA_AGENTD_PATH: AGENTD,
    ZSUBERA_POLICY_FILE: POLICY,
    ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
    ZSUBERA_LLM_API_KEY: '[REDACTED]',
    ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
    ZSUBERA_VAULT_TARGET: VAULT_TARGET,
    ZSUBERA_NO_SHELL_OPEN: '1',
  });
  const proc = spawn(CHROME, [
    `--user-data-dir=${ud}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${port}`, PAGE_URL,
  ], {env, stdio: 'ignore'});
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${D}/json/version`)).ok) break; } catch (e) {}
    await sleep(400);
  }
  await sleep(700);
  const tab = await (await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'})).json();
  await sleep(900);
  const ac = new Cdp(tab.webSocketDebuggerUrl);
  await ac.open();
  for (let i = 0; i < 80; i++) {
    const ok = await ac.ev(`Boolean(document.querySelector('#backup-export')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
    if (ok) break;
    await sleep(300);
  }
  let snap = await ac.ev(READ);
  if (snap.onboardingShown) {
    await ac.ev(`(() => { const b = document.querySelector('#ob-skip'); if (b) b.click(); return true; })()`);
    await waitUi(ac, (s) => !s.onboardingShown, 5000);
  }
  return {proc, ac};
}

const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; } };

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const llm = await startLlm();
  const ud1 = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m9-encbackup-1-'));
  const ud2 = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m9-encbackup-2-'));
  const exp1 = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m9-encbackup-exp-'));
  let p1 = null, p2 = null;
  let exitCode = 1;
  try {
    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    // ---- Profile 1: produce data + export encrypted backup ----
    p1 = await launchProfile(ud1, DEBUG_PORTS[0], exp1);
    await p1.ac.ev(`(() => {
      const el = document.querySelector('#intent');
      el.value = ${JSON.stringify(INTENT)};
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#start').click();
      return true;
    })()`);
    let snap = await waitUi(p1.ac, (s) => !s.startDisabled && s.conclusion.includes('加密备份源任务完成'), 20000);
    for (let i = 0; i < 30; i++) {
      const n = readJson(path.join(ud1, 'Default', 'zsubera-agent-site-notes.json'));
      const h = readJson(path.join(ud1, 'Default', 'zsubera-agent-sessions.json'));
      if (n && (n.notes || []).length === 1 && h && (h.sessions || []).length === 1) break;
      await sleep(150);
    }
    await p1.ac.ev(`(() => { document.querySelector('#tab-settings').click(); return true; })()`);
    await sleep(350);
    const setBackupFields = async (ac, password, hint) => ac.ev(`(() => {
      const p = document.getElementById('backup-password');
      p.value = ${JSON.stringify(password)};
      p.dispatchEvent(new Event('input', {bubbles: true}));
      const h = document.getElementById('backup-hint');
      h.value = ${JSON.stringify(hint)};
      h.dispatchEvent(new Event('input', {bubbles: true}));
      return true;
    })()`);
    await setBackupFields(p1.ac, PASSWORD, HINT);
    await p1.ac.ev(`(() => { document.getElementById('backup-export').click(); return true; })()`);
    snap = await waitUi(p1.ac, (s) => s.backupStatus.startsWith('加密备份已导出：'), 12000);
    const encName = fs.readdirSync(exp1).find((n) => n.startsWith('zsubera-agent-backup-encrypted-'));
    const encPath = encName ? path.join(exp1, encName) : '';
    const encRaw = encPath ? fs.readFileSync(encPath, 'utf8') : '';
    let env = null;
    try { env = JSON.parse(encRaw); } catch (e) {}
    const b64ok = (v, len) => typeof v === 'string' && v.length > 0 && Buffer.from(v, 'base64').length >= len;
    check('导出加密备份 writes zsubera-agent-backup-encrypted-<ts>.json with PBKDF2-SHA256/AES-256-GCM envelope (salt 16B, nonce 12B, ciphertext, hint), no plaintext data, and clears the password field',
          snap.backupStatus.includes('加密备份已导出：') && Boolean(env) &&
          env.format === 'zsubera-agent-backup-encrypted' && env.version === 1 &&
          env.kdf === 'pbkdf2-hmac-sha256' && env.iterations === 120000 &&
          env.cipher === 'aes-256-gcm' &&
          b64ok(env.salt, 16) && Buffer.from(env.salt, 'base64').length === 16 &&
          b64ok(env.nonce, 12) && Buffer.from(env.nonce, 'base64').length === 12 &&
          b64ok(env.ciphertext, 32) && env.hint === HINT &&
          typeof env.created_at === 'number' &&
          !encRaw.includes(INTENT) && !encRaw.includes(NOTE) &&
          !encRaw.includes(PASSWORD) &&
          snap.backupPassword === '' && snap.backupHint === '',
          JSON.stringify({status: snap.backupStatus, keys: env ? Object.keys(env) : [],
                          saltLen: env ? Buffer.from(env.salt, 'base64').length : -1,
                          nonceLen: env ? Buffer.from(env.nonce, 'base64').length : -1,
                          pwdCleared: snap.backupPassword === ''}));
    spawnSync('taskkill', ['/PID', String(p1.proc.pid), '/T', '/F'], {stdio: 'ignore'});
    p1.ac.close(); p1 = null;
    await sleep(700);

    // ---- Profile 2: import encrypted backup ----
    p2 = await launchProfile(ud2, DEBUG_PORTS[1], path.join(exp1, 'unused'));
    await p2.ac.ev(`(() => { document.querySelector('#tab-settings').click(); return true; })()`);
    await sleep(350);
    const importViaFile = async (content, fileName) => p2.ac.ev(`(() => {
      const file = new File([${JSON.stringify(content)}], ${JSON.stringify(fileName)}, {type: 'application/json'});
      const dt = new DataTransfer();
      dt.items.add(file);
      const input = document.getElementById('backup-import-file');
      input.files = dt.files;
      input.dispatchEvent(new Event('change', {bubbles: true}));
      return true;
    })()`);
    const readImported = () => ({
      notes: readJson(path.join(ud2, 'Default', 'zsubera-agent-site-notes.json')),
      sessions: readJson(path.join(ud2, 'Default', 'zsubera-agent-sessions.json')),
    });

    // 1) No password.
    await importViaFile(encRaw, encName);
    snap = await waitUi(p2.ac, (s) => s.backupStatus.includes('该备份文件已加密'), 8000);
    const afterNoPass = readImported();
    check('importing the encrypted file without a password reports 「该备份文件已加密，请输入导出口令」 and adds nothing',
          snap.backupStatus === '该备份文件已加密，请输入导出口令' &&
          !((afterNoPass.notes && afterNoPass.notes.notes) || []).length &&
          !((afterNoPass.sessions && afterNoPass.sessions.sessions) || []).length,
          JSON.stringify({status: snap.backupStatus, files: afterNoPass}));

    // 2) Wrong password.
    await setBackupFields(p2.ac, 'wrong-password-123', '');
    await importViaFile(encRaw, encName);
    snap = await waitUi(p2.ac, (s) => s.backupStatus.includes('解密失败'), 8000);
    const afterWrong = readImported();
    check('importing with a wrong password reports 「解密失败：口令错误或备份文件已损坏/被篡改」 and adds nothing',
          snap.backupStatus === '解密失败：口令错误或备份文件已损坏/被篡改' &&
          !((afterWrong.notes && afterWrong.notes.notes) || []).length &&
          !((afterWrong.sessions && afterWrong.sessions.sessions) || []).length,
          JSON.stringify({status: snap.backupStatus}));

    // 3) Tampered ciphertext with the right password.
    const tampered = JSON.parse(encRaw);
    const ct = Buffer.from(tampered.ciphertext, 'base64');
    ct[0] ^= 0x01;
    tampered.ciphertext = ct.toString('base64');
    await setBackupFields(p2.ac, PASSWORD, '');
    await importViaFile(JSON.stringify(tampered), 'tampered.json');
    snap = await waitUi(p2.ac, (s) => s.backupStatus.includes('解密失败'), 8000);
    const afterTamper = readImported();
    check('a tampered ciphertext fails AES-GCM authentication with 「解密失败」 even with the right password, adding nothing',
          snap.backupStatus === '解密失败：口令错误或备份文件已损坏/被篡改' &&
          !((afterTamper.notes && afterTamper.notes.notes) || []).length &&
          !((afterTamper.sessions && afterTamper.sessions.sessions) || []).length,
          JSON.stringify({status: snap.backupStatus}));

    // 4) Right password restores data.
    await setBackupFields(p2.ac, PASSWORD, '');
    await importViaFile(encRaw, encName);
    snap = await waitUi(p2.ac, (s) => s.backupStatus.includes('导入完成：'), 10000);
    let restored = readImported();
    for (let i = 0; i < 30; i++) {
      restored = readImported();
      if (((restored.notes && restored.notes.notes) || []).length === 1 &&
          ((restored.sessions && restored.sessions.sessions) || []).length === 1) break;
      await sleep(150);
    }
    const notes = (restored.notes && restored.notes.notes) || [];
    const sessions = (restored.sessions && restored.sessions.sessions) || [];
    check('importing the encrypted backup with the right password decrypts it and restores the site note + archived session (新增模板 0 条、站点记忆 1 条、历史任务 1 条)',
          snap.backupStatus.includes('新增模板 0 条、站点记忆 1 条、历史任务 1 条') &&
          notes.length === 1 && notes[0].origin === ORIGIN && notes[0].note === NOTE &&
          sessions.length === 1 && String(sessions[0].intent || '').includes('加密备份任务') &&
          snap.backupPassword === '',
          JSON.stringify({status: snap.backupStatus, notes: notes.length, sessions: sessions.length,
                          pwdCleared: snap.backupPassword === ''}));

    const failed = checks.filter((c) => !c.ok);
    log(`summary: ${checks.length - failed.length}/${checks.length} checks passed`);
    if (failed.length) throw new Error('failed checks: ' + failed.map((c) => c.name).join(' | '));
    exitCode = 0;
  } finally {
    for (const p of [p1, p2]) {
      if (p) {
        try { p.ac.close(); } catch (e) {}
        try { spawnSync('taskkill', ['/PID', String(p.proc.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
      }
    }
    try { site.close(); llm.close(); } catch (e) {}
    await sleep(500);
    for (const p of [p1, p2]) {
      if (p) { try { spawnSync('taskkill', ['/PID', String(p.proc.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {} }
    }
    for (const d of [ud1, ud2, exp1]) {
      for (let i = 0; i < 4; i++) {
        try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); break; } catch (e) { await sleep(300); }
      }
    }
  }
  process.exit(exitCode);
}

main().catch((e) => {
  console.error('[m9-encryptedbackup-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
