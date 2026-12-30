#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Scoped memory export/import (Unreleased, 0.28 batch #2) E2E:
//   - the 记忆与知识 hub has a scope select (#memory-export-scope), 导出记忆
//     (#memory-export) and 导入记忆文件 (#memory-import-file);
//   - exporting with scope=all writes zsubera-agent-memory-all-<ts>.json with
//     format=zsubera-agent-memory/version=1/scope=all, counts 2/2/2 and the
//     seeded global_notes/site_notes/sessions, without API keys;
//   - exporting global/site/history separately writes only the selected list
//     and zeroes the other counts;
//   - importing a memory file merges new global/site notes and archived
//     sessions (dedupes existing by text/origin+note/id), reports
//     入完成：新增全局记忆 1 条、站点记忆 1 条、历史任务 1 条, refreshes the hub
//     summary 3/10 · 3/50 · 3 条 and persists the files;
//   - importing an invalid JSON is rejected with 不是有效的 Zsubera 记忆文件…;
//     re-importing the exported all file adds 0/0/0.
//
// Usage: node scripts/m8_memoryexport_e2e.mjs
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.ZSUBERA_CHROME ||
    path.join(REPO, 'chromium', 'src', 'out', 'Agent', 'chrome.exe');
const DEBUG_PORT = 19672;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const log = (...args) => console.log('[m8-memoryexport-e2e]', ...args);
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

async function waitDebug() {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${D}/json/version`)).ok) return; } catch (e) {}
    await sleep(500);
  }
  throw new Error('DevTools endpoint did not come up');
}

const READ = `(() => {
  const q = (s) => document.querySelector(s);
  const qa = (s) => Array.from(document.querySelectorAll(s));
  const txt = (s) => ((q(s) || {}).textContent || '').trim();
  const val = (s) => { const el = q(s); return el ? el.value : ''; };
  return {
    viewSettingsShown: q('#view-settings') ? !q('#view-settings').hidden : false,
    memorySummary: txt('#memory-summary'),
    memoryItems: qa('#memory-results .memory-item').map((li) => ({
      type: li.dataset['type'] || '',
      id: li.dataset['id'] || '',
      text: (li.textContent || '').replace(/\\s+/g, ' ').trim(),
    })),
    memoryTransferStatus: txt('#memory-transfer-status'),
    memoryExportStatusError: q('#memory-transfer-status') ?
        q('#memory-transfer-status').classList.contains('error') : false,
    memoryExportScope: val('#memory-export-scope'),
    memoryScopeOptions: qa('#memory-export-scope option').map((o) => o.value),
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

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-memoryexport-'));
  const defaultDir = path.join(userDataDir, 'Default');
  fs.mkdirSync(defaultDir, {recursive: true});
  const exportsDir = path.join('D:\\zsubera-test-temp', 'memexport_' + Date.now());
  fs.mkdirSync(exportsDir, {recursive: true});
  const globalPath = path.join(defaultDir, 'zsubera-agent-global-notes.json');
  const sitePath = path.join(defaultDir, 'zsubera-agent-site-notes.json');
  const sessionsPath = path.join(defaultDir, 'zsubera-agent-sessions.json');
  const now = Date.now();
  const G1 = '偏好：回答先给三句话结论，预算 500 元';
  const G2 = '排版偏好：使用简洁表格';
  const S1 = '型号偏好：27Q 显示器只考虑银色';
  const S2 = '文档偏好：先给 TL;DR 摘要';
  const H1_INTENT = '查询 27Q 显示器价格与预算';
  const H2_INTENT = '整理文档摘要';
  fs.writeFileSync(globalPath, JSON.stringify({version: 1, notes: [
    {id: 'g1', note: G1, created_at: now - 30000},
    {id: 'g2', note: G2, created_at: now - 20000},
  ]}, null, 2));
  fs.writeFileSync(sitePath, JSON.stringify({version: 1, notes: [
    {id: 's1', origin: 'https://shop.example.com', note: S1, created_at: now - 15000},
    {id: 's2', origin: 'https://docs.example.com', note: S2, created_at: now - 10000},
  ]}, null, 2));
  fs.writeFileSync(sessionsPath, JSON.stringify({version: 1, sessions: [
    {id: 'h1', intent: H1_INTENT, status: '已完成', conclusion: '27Q 售价 2399 元',
     error: '', created_at: now - 5000},
    {id: 'h2', intent: H2_INTENT, status: '失败', conclusion: '',
     error: '页面加载超时', created_at: now - 4000},
  ]}, null, 2));
  const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; } };
  const env = {...process.env};
  delete env.ZSUBERA_LLM_API_KEY;
  Object.assign(env, {
    TEMP: 'D:\\zsubera-test-temp', TMP: 'D:\\zsubera-test-temp',
    ZSUBERA_EXPORT_DIR: exportsDir,
    ZSUBERA_AGENTD_PATH: path.join(REPO, 'agentd', 'target', 'release', 'agentd.exe'),
    ZSUBERA_POLICY_FILE: path.join(REPO, 'policy.toml'),
    ZSUBERA_LLM_BASE_URL: 'http://127.0.0.1:9/v1',
    ZSUBERA_LLM_API_KEY: 'sk-e2e-memoryexport',
    ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
    ZSUBERA_VAULT_TARGET: 'Zsubera/LLM-API-Key-E2E/m8_memoryexport_e2e',
    ZSUBERA_NO_SHELL_OPEN: '1',
  });
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, 'about:blank',
  ], {env, stdio: 'ignore'});
  let ac = null;
  let exitCode = 1;
  try {
    await waitDebug();
    await sleep(700);
    const tab = await (await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'})).json();
    await sleep(900);
    ac = new Cdp(tab.webSocketDebuggerUrl);
    await ac.open();
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await ac.ev(`Boolean(document.querySelector('#memory-export')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('agent UI not ready');
    let snap = await ac.ev(READ);
    if (snap.onboardingShown) {
      await ac.ev(`(() => { const b = document.querySelector('#ob-skip'); if (b) b.click(); return true; })()`);
      await waitUi(ac, (s) => !s.onboardingShown, 5000);
    }
    await ac.ev(`(() => { document.querySelector('#tab-settings').click(); return true; })()`);
    await waitUi(ac, (s) => s.viewSettingsShown && s.memorySummary.includes('全局记忆 2/10') &&
        s.memoryItems.length === 6, 8000);
    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };
    const findExport = (scope) => {
      const files = fs.readdirSync(exportsDir)
          .filter((f) => new RegExp(`^zsubera-agent-memory-${scope}-\\d+\\.json$`).test(f))
          .map((f) => path.join(exportsDir, f));
      files.sort((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs);
      return files.length ? files[files.length - 1] : '';
    };
    const exportScope = async (scope, label) => {
      await ac.ev(`(() => { const el = document.getElementById('memory-export-scope'); el.value = ${JSON.stringify(scope)};
        el.dispatchEvent(new Event('change', {bubbles: true}));
        document.getElementById('memory-export').click(); return true; })()`);
      await waitUi(ac, (s) => s.memoryTransferStatus.startsWith('已导出' + label + '：') &&
          !s.memoryExportStatusError, 8000);
      let file = '';
      for (let i = 0; i < 30; i++) {
        file = findExport(scope);
        if (file) break;
        await sleep(100);
      }
      return file;
    };

    // 1) All-scope export.
    const allFile = await exportScope('all', '全部记忆');
    const allRaw = allFile ? fs.readFileSync(allFile, 'utf8') : '';
    const all = readJson(allFile);
    check('exporting 全部记忆 writes zsubera-agent-memory-all-<ts>.json with format/version/scope/counts 2/2/2 and all seeded global_notes, site_notes, sessions (no API key)',
          Boolean(allFile) && Boolean(all) &&
          all.format === 'zsubera-agent-memory' && all.version === 1 && all.scope === 'all' &&
          all.counts && all.counts.global_notes === 2 && all.counts.site_notes === 2 && all.counts.history === 2 &&
          Array.isArray(all.global_notes) && all.global_notes.length === 2 &&
          all.global_notes.some((n) => n.id === 'g1' && n.note === G1) &&
          Array.isArray(all.site_notes) && all.site_notes.length === 2 &&
          all.site_notes.some((n) => n.id === 's1' && n.origin === 'https://shop.example.com') &&
          Array.isArray(all.sessions) && all.sessions.length === 2 &&
          all.sessions.some((s) => s.id === 'h1' && s.intent === H1_INTENT) &&
          !/sk-e2e-memoryexport|"api_key"|"apiKey"/i.test(allRaw),
          JSON.stringify({file: allFile && path.basename(allFile),
                          format: all && all.format, scope: all && all.scope,
                          counts: all && all.counts,
                          lens: all && [all.global_notes && all.global_notes.length,
                            all.site_notes && all.site_notes.length, all.sessions && all.sessions.length]}));

    // 2) Scoped exports only include the selected list.
    const globalFile = await exportScope('global', '全局记忆');
    const siteFile = await exportScope('site', '站点记忆');
    const historyFile = await exportScope('history', '历史任务');
    const gExp = readJson(globalFile);
    const sExp = readJson(siteFile);
    const hExp = readJson(historyFile);
    check('scoped exports write only the selected scope: global has global_notes only, site has site_notes only, history has sessions only, with the other counts 0',
          Boolean(gExp) && gExp.scope === 'global' &&
          Array.isArray(gExp.global_notes) && gExp.global_notes.length === 2 &&
          !('site_notes' in gExp) && !('sessions' in gExp) &&
          gExp.counts.global_notes === 2 && gExp.counts.site_notes === 0 && gExp.counts.history === 0 &&
          Boolean(sExp) && sExp.scope === 'site' &&
          Array.isArray(sExp.site_notes) && sExp.site_notes.length === 2 &&
          !('global_notes' in sExp) && !('sessions' in sExp) &&
          sExp.counts.site_notes === 2 && sExp.counts.global_notes === 0 && sExp.counts.history === 0 &&
          Boolean(hExp) && hExp.scope === 'history' &&
          Array.isArray(hExp.sessions) && hExp.sessions.length === 2 &&
          !('global_notes' in hExp) && !('site_notes' in hExp) &&
          hExp.counts.history === 2 && hExp.counts.global_notes === 0 && hExp.counts.site_notes === 0 &&
          globalFile !== siteFile && siteFile !== historyFile,
          JSON.stringify({global: gExp && [gExp.scope, gExp.counts, Object.keys(gExp)],
                          site: sExp && [sExp.scope, sExp.counts, Object.keys(sExp)],
                          history: hExp && [hExp.scope, hExp.counts, Object.keys(hExp)]}));

    // 3) Import merges new entries and dedupes existing ones.
    const NEW_G = '导入全局：优先用中文回答';
    const NEW_S = '导入站点：新站点只显示摘要';
    const NEW_H = '导入任务：检查库存';
    const importFile = {
      format: 'zsubera-agent-memory',
      version: 1,
      scope: 'all',
      global_notes: [{note: NEW_G}, {id: 'g1', note: G1}],
      site_notes: [
        {origin: 'https://new.example.com', note: NEW_S},
        {origin: 'https://shop.example.com', note: S1},
      ],
      sessions: [
        {id: 'xh1', intent: NEW_H, status: '已完成', conclusion: '导入任务完成，库存充足', created_at: now + 1000},
        {id: 'h1', intent: H1_INTENT, status: '已完成', conclusion: '27Q 售价 2399 元', created_at: now - 5000},
      ],
    };
    const importViaFile = async (content, fileName) => {
      await ac.ev(`(() => {
        const text = ${JSON.stringify(JSON.stringify(content))};
        const file = new File([text], ${JSON.stringify(fileName)}, {type: 'application/json'});
        const dt = new DataTransfer();
        dt.items.add(file);
        const input = document.getElementById('memory-import-file');
        input.files = dt.files;
        input.dispatchEvent(new Event('change', {bubbles: true}));
        return true;
      })()`);
    };
    await importViaFile(importFile, 'memory-import.json');
    snap = await waitUi(ac, (s) => s.memoryTransferStatus.includes('导入完成：新增全局记忆 1 条、站点记忆 1 条、历史任务 1 条') &&
        s.memorySummary === '全局记忆 3/10 · 站点记忆 3/50 · 历史任务 3 条' &&
        s.memoryItems.length === 9 &&
        s.memoryItems.some((i) => i.text.includes(NEW_G)) &&
        s.memoryItems.some((i) => i.type === 'site' && i.text.includes(NEW_S)) &&
        s.memoryItems.some((i) => i.type === 'history' && i.text.includes(NEW_H)), 8000);
    for (let i = 0; i < 30; i++) {
      const g = readJson(globalPath);
      const s = readJson(sitePath);
      const sess = readJson(sessionsPath);
      if (((g && g.notes) || []).some((n) => n.note === NEW_G) &&
          ((s && s.notes) || []).some((n) => n.note === NEW_S) &&
          ((sess && sess.sessions) || []).some((x) => x.intent === NEW_H)) break;
      await sleep(150);
    }
    const gAfter = readJson(globalPath);
    const sAfter = readJson(sitePath);
    const sessAfter = readJson(sessionsPath);
    check('importing a memory file merges new global/site notes and a new archived task while deduping existing ones, reports 新增 1/1/1, updates hub summary 3/10 · 3/50 · 3 and persists the files',
          snap.memoryTransferStatus.includes('导入完成：新增全局记忆 1 条、站点记忆 1 条、历史任务 1 条') &&
          snap.memorySummary === '全局记忆 3/10 · 站点记忆 3/50 · 历史任务 3 条' &&
          snap.memoryItems.length === 9 &&
          ((gAfter && gAfter.notes) || []).length === 3 &&
          ((gAfter && gAfter.notes) || []).some((n) => n.note === NEW_G) &&
          ((sAfter && sAfter.notes) || []).length === 3 &&
          ((sAfter && sAfter.notes) || []).some((n) => n.origin === 'https://new.example.com' && n.note === NEW_S) &&
          ((sessAfter && sessAfter.sessions) || []).length === 3 &&
          ((sessAfter && sessAfter.sessions) || []).some((x) => x.id === 'xh1' && x.intent === NEW_H && x.imported === true) &&
          !((sessAfter && sessAfter.sessions) || []).some((x) => x.id === 'h1-import'),
          JSON.stringify({status: snap.memoryTransferStatus, summary: snap.memorySummary,
                          items: snap.memoryItems.length,
                          g: ((gAfter && gAfter.notes) || []).length,
                          s: ((sAfter && sAfter.notes) || []).length,
                          h: ((sessAfter && sessAfter.sessions) || []).length}));

    // 4) Invalid file rejected; re-importing existing all export adds 0/0/0.
    await importViaFile({format: 'zsubera-agent-backup', version: 1, global_notes: [{note: '不应导入'}]},
        'not-memory.json');
    snap = await waitUi(ac, (s) => s.memoryTransferStatus.includes('不是有效的 Zsubera 记忆文件') &&
        s.memoryExportStatusError, 5000);
    const badRejected = snap.memoryTransferStatus === '不是有效的 Zsubera 记忆文件（需要 format=zsubera-agent-memory、version=1）' &&
        snap.memoryItems.length === 9 &&
        snap.memorySummary === '全局记忆 3/10 · 站点记忆 3/50 · 历史任务 3 条' &&
        !((readJson(globalPath) || {}).notes || []).some((n) => n.note === '不应导入');
    await importViaFile(all, 'reimport-all.json');
    snap = await waitUi(ac, (s) => s.memoryTransferStatus.includes('导入完成：新增全局记忆 0 条、站点记忆 0 条、历史任务 0 条') &&
        !s.memoryExportStatusError, 5000);
    check('importing an invalid file is rejected (不是有效的 Zsubera 记忆文件…) without changing data; re-importing the exported all file adds 0/0/0 (dedupe)',
          badRejected &&
          snap.memoryTransferStatus.includes('导入完成：新增全局记忆 0 条、站点记忆 0 条、历史任务 0 条') &&
          snap.memoryItems.length === 9 &&
          snap.memorySummary === '全局记忆 3/10 · 站点记忆 3/50 · 历史任务 3 条',
          JSON.stringify({badRejected, reimportStatus: snap.memoryTransferStatus,
                          summary: snap.memorySummary, items: snap.memoryItems.length}));

    const failed = checks.filter((c) => !c.ok);
    log(`summary: ${checks.length - failed.length}/${checks.length} checks passed`);
    if (failed.length) throw new Error('failed checks: ' + failed.map((c) => c.name).join(' | '));
    exitCode = 0;
  } finally {
    try { if (ac) ac.close(); } catch (e) {}
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
    await sleep(700);
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
  }
  process.exit(exitCode);
}

main().catch((e) => {
  console.error('[m8-memoryexport-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
