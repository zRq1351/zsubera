#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Local data backup & restore (Unreleased) E2E:
//   - profile 1 has one archived task (备份源任务：记住偏好, which also saves a
//     site note ZZB... via remember_site_note) and two templates; clicking
//     「导出备份」 writes zsubera-agent-backup-<ts>.json into ZSUBERA_EXPORT_DIR
//     with format=zsubera-agent-backup, version=1, 2 templates, 1 site note,
//     1 session — and no API key / secrets;
//   - a fresh profile 2 imports that file through the settings file input
//     (FileReader → importBackup): status 「导入完成：新增模板 2 条、站点记忆 1
//     条、历史任务 1 条」, templates / site notes / sessions files + UI chips
//     are restored;
//   - importing the same file again reports +0/+0/+0 and does not duplicate;
//   - malformed JSON reports 「不是有效的 Zsubera Agent 备份文件…」 and leaves
//     data untouched.
//
// Usage: node scripts/m8_databackup_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_databackup_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19008;
const LLM_PORT = 19009;
const DEBUG_PORTS = [19641, 19642];
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const ORIGIN = `http://127.0.0.1:${SITE_PORT}`;
const NOTE = 'ZZBACKUP只看现货';
const T1 = '备份模板甲：总结当前页';
const T2 = '备份模板乙：提取商品价格';

const log = (...args) => console.log('[m8-databackup-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>备份测试页</title></head>
<body><h1>备份测试页</h1><p>一个小页面。</p></body></html>`;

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
        const allUser = messages.filter((m) => m.role === 'user')
            .map((m) => String(m.content || '')).join('\n');
        const tools = messages.filter((m) => m.role === 'tool');
        const reply = (msg) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-databackup', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop',
                                             message: msg}]}));
        };
        await sleep(100);
        if (allUser.includes('备份源任务')) {
          if (tools.length === 0) {
            reply({role: 'assistant', content: '', tool_calls: [{
              id: 'tk-note', type: 'function',
              function: {name: 'remember_site_note', arguments: JSON.stringify({note: NOTE})},
            }]});
            return;
          }
          reply({role: 'assistant', content: '备份任务完成：记录已保存。'});
          return;
        }
        reply({role: 'assistant', content: '默认完成。'});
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

async function waitDebug(port) {
  const D = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${D}/json/version`)).ok) return D; } catch (e) {}
    await sleep(500);
  }
  throw new Error('DevTools endpoint did not come up on ' + port);
}

const READ = `(() => {
  const txt = (s) => (document.querySelector(s) || {}).textContent || '';
  return {
    status: txt('#status'), conclusion: txt('#conclusion'),
    templates: Array.from(document.querySelectorAll('#template-list .template-chip')).map((c) => c.title || ''),
    notes: txt('#site-notes-list'),
    history: Array.from(document.querySelectorAll('.session-chip')).map((c) => (c.textContent || '').trim()),
    backupStatus: txt('#backup-status'),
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
function killTree(proc) {
  if (!proc || proc.exitCode !== null) return;
  try { spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
}
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; } };

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const llm = await startLlm();
  const exportsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-backup-exp-'));
  const ud1 = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-backup-1-'));
  const ud2 = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-backup-2-'));
  const env = {...process.env};
  const launch = async (ud, port) => {
    const D = await waitDebug(port).catch(() => null);
    const proc = spawn(CHROME, [
      `--user-data-dir=${ud}`, '--no-first-run', '--no-default-browser-check',
      '--disable-background-networking', '--disable-sync',
      `--remote-debugging-port=${port}`, PAGE_URL,
    ], {
      env: {
        ...env,
        ZSUBERA_EXPORT_DIR: exportsDir,
        ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
        ZSUBERA_LLM_API_KEY: 'sk-e2e-databackup',
        ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
        ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
        ZSUBERA_VAULT_TARGET: VAULT_TARGET,
        ZSUBERA_NO_SHELL_OPEN: '1',
      },
      stdio: 'ignore',
    });
    const D2 = await waitDebug(port);
    await sleep(600);
    const tab = await (await fetch(`${D2}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'})).json();
    await sleep(800);
    const ac = new Cdp(tab.webSocketDebuggerUrl);
    await ac.open();
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await ac.ev(`Boolean(document.querySelector('#start')) && Boolean(document.querySelector('#backup-export')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('agent UI not ready');
    return {proc, ac, D: D2};
  };
  let b1 = null, b2 = null;
  let exitCode = 1;
  try {
    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    // Profile 1: create session, note, 2 templates, export.
    b1 = await launch(ud1, DEBUG_PORTS[0]);
    const setIntent = (ac, v) => ac.ev(`(() => {
      const el = document.getElementById('intent'); el.value = ${JSON.stringify(v)};
      el.dispatchEvent(new Event('input', {bubbles: true})); return true; })()`);
    await setIntent(b1.ac, '备份源任务：记住偏好');
    await b1.ac.ev(`(() => { document.getElementById('start').click(); return true; })()`);
    await waitUi(b1.ac, (s) => s.status === '已完成' && (s.conclusion || '').includes('备份任务完成'), 20000);
    await setIntent(b1.ac, T1);
    await b1.ac.ev(`(() => { document.getElementById('template-save').click(); return true; })()`);
    await waitUi(b1.ac, (s) => s.templates.includes(T1), 6000);
    await setIntent(b1.ac, T2);
    await b1.ac.ev(`(() => { document.getElementById('template-save').click(); return true; })()`);
    let snap = await waitUi(b1.ac, (s) => s.templates.includes(T1) && s.templates.includes(T2), 6000);
    await b1.ac.ev(`(() => { document.getElementById('tab-settings').click(); return true; })()`);
    await sleep(300);
    await b1.ac.ev(`(() => { document.getElementById('backup-export').click(); return true; })()`);
    snap = await waitUi(b1.ac, (s) => s.backupStatus.includes('备份已导出：'), 8000);
    const files = fs.readdirSync(exportsDir).filter((f) => /^zsubera-agent-backup-\d+\.json$/.test(f));
    const backupPath = files.length ? path.join(exportsDir, files[files.length - 1]) : '';
    const backupRaw = backupPath ? fs.readFileSync(backupPath, 'utf8') : '';
    const backup = readJson(backupPath);
    const bt = (backup && backup.templates ? backup.templates : []).map((t) => String(t.text || ''));
    const bn = (backup && backup.site_notes) || [];
    const bs = (backup && backup.sessions) || [];
    check('「导出备份」 writes zsubera-agent-backup-<ts>.json with format/version and the 2 templates, 1 site note and 1 session (no API key)',
          snap.backupStatus.includes('备份已导出：') && Boolean(backup) &&
          backup.format === 'zsubera-agent-backup' && backup.version === 1 &&
          bt.includes(T1) && bt.includes(T2) && bt.length === 2 &&
          bn.length === 1 && bn[0].origin === ORIGIN && String(bn[0].note) === NOTE &&
          bs.length === 1 && String(bs[0].intent || '').includes('备份源任务') &&
          !/sk-e2e-databackup|"api_key"|"apiKey"/i.test(backupRaw),
          JSON.stringify({files: files.length, templates: bt.length, notes: bn.length, sessions: bs.length}));
    killTree(b1.proc); b1.ac.close(); b1 = null;
    await sleep(800);

    // Profile 2 (fresh): import through the settings file input.
    b2 = await launch(ud2, DEBUG_PORTS[1]);
    await b2.ac.ev(`(() => { document.getElementById('tab-settings').click(); return true; })()`);
    await sleep(300);
    const importViaFile = async (content, fileName) => b2.ac.ev(`(() => {
      const text = ${JSON.stringify(content)};
      const file = new File([text], ${JSON.stringify(fileName)}, {type: 'application/json'});
      const dt = new DataTransfer();
      dt.items.add(file);
      const input = document.getElementById('backup-import-file');
      input.files = dt.files;
      input.dispatchEvent(new Event('change', {bubbles: true}));
      return true;
    })()`);
    await importViaFile(backupRaw, 'zsubera-backup.json');
    snap = await waitUi(b2.ac, (s) => s.backupStatus.includes('导入完成：'), 8000);
    // The restored files are written asynchronously; wait until they are on disk.
    const readCounts = (ud) => ({
      tpl: readJson(path.join(ud, 'Default', 'zsubera-agent-templates.json')),
      notes: readJson(path.join(ud, 'Default', 'zsubera-agent-site-notes.json')),
      sess: readJson(path.join(ud, 'Default', 'zsubera-agent-sessions.json')),
    });
    for (let i = 0; i < 40; i++) {
      const c = readCounts(ud2);
      if (c.tpl && c.notes && c.sess &&
          ((c.tpl.templates) || []).length === 2 && ((c.notes.notes) || []).length === 1 &&
          ((c.sess.sessions) || []).length === 1) break;
      await sleep(120);
    }
    const tpl2 = readJson(path.join(ud2, 'Default', 'zsubera-agent-templates.json'));
    const notes2 = readJson(path.join(ud2, 'Default', 'zsubera-agent-site-notes.json'));
    const sess2 = readJson(path.join(ud2, 'Default', 'zsubera-agent-sessions.json'));
    const t2 = ((tpl2 && tpl2.templates) || []).map((t) => String(t.text || ''));
    const n2 = (notes2 && notes2.notes) || [];
    const s2 = (sess2 && sess2.sessions) || [];
    check('importing the file via the settings file input restores templates, site notes and archived sessions (summary +2/+1/+1)',
          snap.backupStatus.includes('导入完成：新增模板 2 条、站点记忆 1 条、历史任务 1 条') &&
          t2.includes(T1) && t2.includes(T2) && t2.length === 2 &&
          n2.length === 1 && n2[0].origin === ORIGIN && String(n2[0].note) === NOTE &&
          s2.length === 1 && String(s2[0].intent || '').includes('备份源任务') &&
          String(s2[0].conclusion || '').includes('备份任务完成'),
          JSON.stringify({status: snap.backupStatus.slice(0, 40), t: t2.length, n: n2.length, s: s2.length}));
    snap = await waitUi(b2.ac, (s) => s.templates.includes(T1) && s.templates.includes(T2) &&
        s.notes.includes('ZZB'), 5000);
    check('after import the panel shows both template chips, the site note chip and the restored history chip',
          snap.templates.includes(T1) && snap.templates.includes(T2) &&
          snap.notes.includes('ZZB') && snap.notes.includes('127.0.0.1') &&
          snap.history.some((h) => h.includes('备份源任务')),
          JSON.stringify({templates: snap.templates, notes: snap.notes.slice(0, 50),
                          history: snap.history.slice(0, 2)}));

    // Import the same file again → idempotent.
    await importViaFile(backupRaw, 'zsubera-backup.json');
    snap = await waitUi(b2.ac, (s) => s.backupStatus.includes('新增模板 0 条、站点记忆 0 条、历史任务 0 条'), 8000);
    const tpl2b = readJson(path.join(ud2, 'Default', 'zsubera-agent-templates.json'));
    const notes2b = readJson(path.join(ud2, 'Default', 'zsubera-agent-site-notes.json'));
    const sess2b = readJson(path.join(ud2, 'Default', 'zsubera-agent-sessions.json'));
    check('importing the same backup again is idempotent (+0/+0/+0, no duplicates)',
          snap.backupStatus.includes('导入完成：新增模板 0 条、站点记忆 0 条、历史任务 0 条') &&
          ((tpl2b && tpl2b.templates) || []).length === 2 &&
          ((notes2b && notes2b.notes) || []).length === 1 &&
          ((sess2b && sess2b.sessions) || []).length === 1,
          JSON.stringify({status: snap.backupStatus.slice(0, 40)}));

    // Malformed backup → error, nothing changes.
    await b2.ac.ev(`(() => { chrome.send('importBackup', ['{not valid json']); return true; })()`);
    snap = await waitUi(b2.ac, (s) => s.backupStatus.includes('不是有效的 Zsubera Agent 备份文件'), 5000);
    const notes2c = readJson(path.join(ud2, 'Default', 'zsubera-agent-site-notes.json'));
    check('a malformed backup shows 「不是有效的 Zsubera Agent 备份文件…」 and leaves data untouched',
          snap.backupStatus.includes('不是有效的 Zsubera Agent 备份文件') &&
          ((notes2c && notes2c.notes) || []).length === 1,
          JSON.stringify({status: snap.backupStatus.slice(0, 34)}));

    const failed = checks.filter((c) => !c.ok);
    log(`summary: ${checks.length - failed.length}/${checks.length} checks passed`);
    if (failed.length) throw new Error('failed checks: ' + failed.map((c) => c.name).join(' | '));
    exitCode = 0;
  } finally {
    try { if (b1) b1.ac.close(); } catch (e) {}
    try { if (b2) b2.ac.close(); } catch (e) {}
    if (b1) killTree(b1.proc);
    if (b2) killTree(b2.proc);
    try { llm.closeAllConnections && llm.closeAllConnections(); llm.close(); } catch (e) {}
    try { site.closeAllConnections && site.closeAllConnections(); site.close(); } catch (e) {}
    await sleep(600);
    if (b1) killTree(b1.proc);
    if (b2) killTree(b2.proc);
  }
  process.exit(exitCode);
}

main().catch((e) => {
  console.error('[m8-databackup-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
