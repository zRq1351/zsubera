#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Unified memory & knowledge hub (Unreleased, 0.28 batch #1) E2E:
//   - settings has a 记忆与知识 section (nav item data-section="memory-panel")
//     showing summary counts (global/site/history) and all seeded notes +
//     archived tasks in one unified list with type badges and read-only
//     history rows;
//   - scope filters 全部/全局记忆/站点记忆/历史任务 show only that scope and
//     update the filter status;
//   - keyword search uses AND across whitespace tokens over note text (global),
//     origin+note (site) and intent+conclusion (history), with empty-state text
//     when nothing matches; clearing restores all items;
//   - inline add/edit/delete in the hub persists to the global/site note JSON
//     files via the existing messages (global-note-saved / site-note-result);
//   - after reloading the page the persisted edits/additions are still shown
//     in the hub and the old task-view global list reflects the same state.
//
// Usage: node scripts/m8_memoryhub_e2e.mjs
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.ZSUBERA_CHROME ||
    path.join(REPO, 'chromium', 'src', 'out', 'Agent', 'chrome.exe');
const DEBUG_PORT = 19670;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const log = (...args) => console.log('[m8-memoryhub-e2e]', ...args);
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
    navSections: qa('.settings-nav-item[data-section]').length,
    memorySummary: txt('#memory-summary'),
    memorySearchValue: val('#memory-search'),
    memoryFilterStatus: txt('#memory-filter-status'),
    memoryStatus: txt('#memory-status'),
    memoryGlobalInput: val('#memory-global-add-input'),
    memoryItems: qa('#memory-results .memory-item').map((li) => ({
      type: li.dataset['type'] || '',
      id: li.dataset['id'] || '',
      badge: ((li.querySelector('.memory-badge') || {}).textContent || '').trim(),
      origin: ((li.querySelector('.memory-origin') || {}).textContent || '').trim(),
      text: (li.textContent || '').replace(/\\s+/g, ' ').trim(),
      hasEdit: Boolean(li.querySelector('.memory-edit')),
      hasRemove: Boolean(li.querySelector('.memory-remove')),
      editing: Boolean(li.querySelector('.memory-edit-input')),
      editValue: li.querySelector('.memory-edit-input') ?
          li.querySelector('.memory-edit-input').value : null,
    })),
    memoryEmpty: ((q('#memory-results .memory-empty') || {}).textContent || '').trim(),
    oldGlobalText: txt('#global-notes-list'),
    oldGlobalRowVisible: q('#global-notes-row') ? !q('#global-notes-row').hidden : false,
    onboardingShown: q('#onboarding-overlay') ? !q('#onboarding-overlay').hidden : false,
  };
})()`;

async function waitUi(cdp, pred, timeoutMs = 8000, stepMs = 100) {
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-memoryhub-'));
  const defaultDir = path.join(userDataDir, 'Default');
  fs.mkdirSync(defaultDir, {recursive: true});
  const globalPath = path.join(defaultDir, 'zsubera-agent-global-notes.json');
  const sitePath = path.join(defaultDir, 'zsubera-agent-site-notes.json');
  const sessionsPath = path.join(defaultDir, 'zsubera-agent-sessions.json');
  const now = Date.now();
  const G1 = '偏好：回答先给三句话结论，预算 500 元';
  const G2 = '排版偏好：使用简洁表格';
  const S1 = '型号偏好：27Q 显示器只考虑银色';
  const S2 = '文档偏好：先给 TL;DR 摘要';
  const H1_INTENT = '查询 27Q 显示器价格与预算';
  const H1_CONCLUSION = '27Q 售价 2399 元，高于预算 500 元';
  const H2_INTENT = '整理文档摘要';
  const H2_ERROR = '页面加载超时';
  fs.writeFileSync(globalPath, JSON.stringify({version: 1, notes: [
    {id: 'g1', note: G1, created_at: now - 30000},
    {id: 'g2', note: G2, created_at: now - 20000},
  ]}, null, 2));
  fs.writeFileSync(sitePath, JSON.stringify({version: 1, notes: [
    {id: 's1', origin: 'https://shop.example.com', note: S1, created_at: now - 15000},
    {id: 's2', origin: 'https://docs.example.com', note: S2, created_at: now - 10000},
  ]}, null, 2));
  fs.writeFileSync(sessionsPath, JSON.stringify({version: 1, sessions: [
    {id: 'h1', intent: H1_INTENT, status: '已完成', conclusion: H1_CONCLUSION,
     error: '', created_at: now - 5000},
    {id: 'h2', intent: H2_INTENT, status: '失败', conclusion: '',
     error: H2_ERROR, created_at: now - 4000},
  ]}, null, 2));
  const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; } };
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  Object.assign(env, {
    TEMP: 'D:\\zsubera-test-temp', TMP: 'D:\\zsubera-test-temp',
    ZSUBERA_AGENTD_PATH: path.join(REPO, 'agentd', 'target', 'release', 'agentd.exe'),
    ZSUBERA_POLICY_FILE: path.join(REPO, 'policy.toml'),
    ZSUBERA_LLM_BASE_URL: 'http://127.0.0.1:9/v1',
    ZSUBERA_LLM_API_KEY: 'sk-e2e-memoryhub',
    ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
    ZSUBERA_VAULT_TARGET: 'Zsubera/LLM-API-Key-E2E/m8_memoryhub_e2e',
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
      ready = await ac.ev(`Boolean(document.querySelector('#memory-summary')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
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
    await sleep(300);
    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    // 1) Memory hub renders all three scopes with counts and metadata.
    snap = await waitUi(ac, (s) => s.viewSettingsShown &&
        s.memorySummary.includes('全局记忆 2/10') &&
        s.memorySummary.includes('站点记忆 2/50') &&
        s.memorySummary.includes('历史任务 2 条') &&
        s.memoryItems.length === 6, 8000);
    const allTypes = snap.memoryItems.map((i) => i.type).join(',');
    const noteItems = snap.memoryItems.filter((i) => i.type !== 'history');
    const histItems = snap.memoryItems.filter((i) => i.type === 'history');
    const originS1 = snap.memoryItems.find((i) => i.id === 's1');
    const h1 = snap.memoryItems.find((i) => i.id === 'h1');
    const h2 = snap.memoryItems.find((i) => i.id === 'h2');
    check('settings 记忆与知识 hub renders summary 2/10 · 2/50 · 2 history and a unified list of 2 global + 2 site + 2 history rows with badges/origin/status; notes have 编辑/删除 while history is read-only',
          snap.navSections === 13 &&
          snap.memorySummary === '全局记忆 2/10 · 站点记忆 2/50 · 历史任务 2 条' &&
          snap.memoryItems.length === 6 &&
          allTypes === 'global,global,site,site,history,history' &&
          noteItems.every((i) => i.hasEdit && i.hasRemove && !i.editing) &&
          histItems.every((i) => !i.hasEdit && !i.hasRemove) &&
          Boolean(originS1) && originS1.badge === '站点' &&
          originS1.origin === 'https://shop.example.com' &&
          Boolean(h1) && h1.badge === '历史' && h1.text.includes(H1_INTENT) &&
          h1.text.includes(H1_CONCLUSION) && h1.text.includes('已完成') &&
          Boolean(h2) && h2.text.includes(H2_INTENT) && h2.text.includes(H2_ERROR) &&
          h2.text.includes('失败') &&
          snap.memoryFilterStatus === '共 6 条' &&
          snap.oldGlobalRowVisible && snap.oldGlobalText.includes(G1),
          JSON.stringify({navSections: snap.navSections, summary: snap.memorySummary,
                          items: snap.memoryItems.map((i) => [i.type, i.id]),
                          filterStatus: snap.memoryFilterStatus,
                          s1: originS1 && originS1.origin, h2: h2 && h2.text.slice(0, 80)}));

    // 2) Scope filters.
    const clickFilter = async (scope) => {
      await ac.ev(`(() => { const b = document.querySelector('.memory-filter[data-memory-filter="${scope}"]'); if (b) b.click(); return true; })()`);
    };
    await clickFilter('global');
    let sGlobal = await waitUi(ac, (s) => s.memoryItems.length === 2 &&
        s.memoryItems.every((i) => i.type === 'global') && s.memoryFilterStatus === '共 2 条', 3000);
    await clickFilter('site');
    let sSite = await waitUi(ac, (s) => s.memoryItems.length === 2 &&
        s.memoryItems.every((i) => i.type === 'site') && s.memoryFilterStatus === '共 2 条', 3000);
    await clickFilter('history');
    let sHistory = await waitUi(ac, (s) => s.memoryItems.length === 2 &&
        s.memoryItems.every((i) => i.type === 'history'), 3000);
    await clickFilter('all');
    let sAll = await waitUi(ac, (s) => s.memoryItems.length === 6, 3000);
    check('scope filters 全局记忆 / 站点记忆 / 历史任务 narrow the unified list and 全部 restores all 6 rows',
          sGlobal.memoryItems.length === 2 && sGlobal.memoryItems.every((i) => i.type === 'global') &&
          sSite.memoryItems.length === 2 && sSite.memoryItems.every((i) => i.type === 'site') &&
          sSite.memoryItems.some((i) => i.origin === 'https://docs.example.com') &&
          sHistory.memoryItems.length === 2 && sHistory.memoryItems.every((i) => i.type === 'history') &&
          sAll.memoryItems.length === 6,
          JSON.stringify({global: sGlobal.memoryItems.length, site: sSite.memoryItems.length,
                          history: sHistory.memoryItems.length, all: sAll.memoryItems.length}));

    // 3) Keyword AND search across scopes + combined filter.
    const setSearch = async (q) => {
      await ac.ev(`(() => { const el = document.getElementById('memory-search'); el.value = ${JSON.stringify(q)};
        el.dispatchEvent(new Event('input', {bubbles: true})); return true; })()`);
    };
    await setSearch('预算');
    let sSearch1 = await waitUi(ac, (s) => s.memoryItems.length === 2 &&
        s.memoryFilterStatus === '匹配 2 条' && s.memoryItems.some((i) => i.id === 'g1') &&
        s.memoryItems.some((i) => i.id === 'h1'), 3000);
    await setSearch('27Q 银色');
    let sSearch2 = await waitUi(ac, (s) => s.memoryItems.length === 1 &&
        s.memoryItems[0].id === 's1' && s.memoryFilterStatus === '匹配 1 条', 3000);
    await setSearch('预算');
    await clickFilter('global');
    let sSearch3 = await waitUi(ac, (s) => s.memoryItems.length === 1 &&
        s.memoryItems[0].id === 'g1', 3000);
    await clickFilter('all');
    await setSearch('不存在词XYZ');
    let sSearch4 = await waitUi(ac, (s) => s.memoryItems.length === 0 &&
        s.memoryEmpty.includes('没有匹配「不存在词XYZ」'), 3000);
    await setSearch('');
    let sSearch5 = await waitUi(ac, (s) => s.memoryItems.length === 6 &&
        s.memoryFilterStatus === '共 6 条', 3000);
    check('keyword search matches notes/history with AND tokens (预算 → global+history; 27Q 银色 → site only), combines with scope filter, shows empty-state text for no match and clears back to 6',
          sSearch1.memoryItems.length === 2 && sSearch1.memoryItems.every((i) => ['g1', 'h1'].includes(i.id)) &&
          sSearch2.memoryItems.length === 1 && sSearch2.memoryItems[0].id === 's1' &&
          sSearch3.memoryItems.length === 1 && sSearch3.memoryItems[0].id === 'g1' &&
          sSearch4.memoryItems.length === 0 && sSearch4.memoryEmpty.includes('没有匹配「不存在词XYZ」的记忆或历史任务') &&
          sSearch5.memoryItems.length === 6,
          JSON.stringify({q1: sSearch1.memoryItems.map((i) => i.id),
                          q2: sSearch2.memoryItems.map((i) => i.id),
                          q3: sSearch3.memoryItems.map((i) => i.id),
                          q4: sSearch4.memoryEmpty, q5: sSearch5.memoryItems.length}));

    // 4) Inline add / edit / delete persists to note JSON files.
    const NEW_G = '新全局：默认用中文回答';
    await ac.ev(`(() => { const el = document.getElementById('memory-global-add-input'); el.value = ${JSON.stringify(NEW_G)};
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.getElementById('memory-global-add').click(); return true; })()`);
    let sAdd = await waitUi(ac, (s) => s.memoryStatus === '已添加全局记忆' &&
        s.memoryGlobalInput === '' && s.memoryItems.length === 7 &&
        s.memoryItems.some((i) => i.type === 'global' && i.text.includes(NEW_G)), 5000);
    const G1_EDIT = '偏好：回答先给一句话结论，预算 500 元';
    await ac.ev(`(() => {
      const row = Array.from(document.querySelectorAll('#memory-results .memory-item'))
          .find((li) => li.dataset['type'] === 'global' && li.dataset['id'] === 'g1');
      if (!row) return false; row.querySelector('.memory-edit').click(); return true;
    })()`);
    let sEditOpen = await waitUi(ac, (s) => s.memoryItems.some((i) => i.id === 'g1' && i.editing &&
        i.editValue === G1), 3000);
    await ac.ev(`(() => {
      const row = Array.from(document.querySelectorAll('#memory-results .memory-item'))
          .find((li) => li.dataset['type'] === 'global' && li.dataset['id'] === 'g1');
      const input = row.querySelector('.memory-edit-input');
      input.value = ${JSON.stringify(G1_EDIT)};
      input.dispatchEvent(new Event('input', {bubbles: true}));
      row.querySelector('.memory-edit-save').click();
      return true;
    })()`);
    let sEditGlobal = await waitUi(ac, (s) => s.memoryStatus === '已保存全局记忆' &&
        s.memoryItems.some((i) => i.id === 'g1' && !i.editing && i.text.includes(G1_EDIT)) &&
        s.oldGlobalText.includes('一句话结论'), 5000);
    const S2_EDIT = '文档偏好：先给三行 TL;DR 摘要';
    await ac.ev(`(() => {
      const row = Array.from(document.querySelectorAll('#memory-results .memory-item'))
          .find((li) => li.dataset['type'] === 'site' && li.dataset['id'] === 's2');
      if (!row) return false; row.querySelector('.memory-edit').click(); return true;
    })()`);
    await waitUi(ac, (s) => s.memoryItems.some((i) => i.id === 's2' && i.editing), 3000);
    await ac.ev(`(() => {
      const row = Array.from(document.querySelectorAll('#memory-results .memory-item'))
          .find((li) => li.dataset['type'] === 'site' && li.dataset['id'] === 's2');
      const input = row.querySelector('.memory-edit-input');
      input.value = ${JSON.stringify(S2_EDIT)};
      input.dispatchEvent(new Event('input', {bubbles: true}));
      row.querySelector('.memory-edit-save').click();
      return true;
    })()`);
    let sEditSite = await waitUi(ac, (s) => s.memoryStatus === '站点记忆已保存' &&
        s.memoryItems.some((i) => i.id === 's2' && !i.editing && i.text.includes(S2_EDIT)), 5000);
    await ac.ev(`(() => {
      const row = Array.from(document.querySelectorAll('#memory-results .memory-item'))
          .find((li) => li.dataset['type'] === 'global' && li.dataset['id'] === 'g2');
      if (!row) return false; row.querySelector('.memory-remove').click(); return true;
    })()`);
    let sDelete = await waitUi(ac, (s) => s.memoryStatus === '已删除全局记忆' &&
        s.memoryItems.length === 6 && !s.memoryItems.some((i) => i.id === 'g2') &&
        s.memorySummary.includes('全局记忆 2/10'), 5000);
    let gFile = null;
    let sFile = null;
    for (let i = 0; i < 30; i++) {
      gFile = readJson(globalPath);
      sFile = readJson(sitePath);
      const gNotes = (gFile && gFile.notes) || [];
      const sNotes = (sFile && sFile.notes) || [];
      if (gNotes.some((n) => n.id === 'g1' && n.note === G1_EDIT) &&
          gNotes.some((n) => n.note === NEW_G) && !gNotes.some((n) => n.id === 'g2') &&
          sNotes.some((n) => n.id === 's2' && n.note === S2_EDIT)) break;
      await sleep(150);
    }
    const gNotes = (gFile && gFile.notes) || [];
    const sNotes = (sFile && sFile.notes) || [];
    check('hub add/edit/delete persists: new global note added and input cleared, g1 edited in place with same id, s2 site note edited, g2 deleted; files reflect all changes',
          sAdd.memoryItems.length === 7 && sAdd.memoryGlobalInput === '' &&
          sEditOpen.memoryItems.some((i) => i.id === 'g1' && i.editing) &&
          sEditGlobal.memoryStatus === '已保存全局记忆' &&
          sEditSite.memoryStatus === '站点记忆已保存' &&
          sDelete.memoryItems.length === 6 && sDelete.memoryStatus === '已删除全局记忆' &&
          gNotes.length === 2 &&
          gNotes.some((n) => n.id === 'g1' && n.note === G1_EDIT && n.updated_at) &&
          gNotes.some((n) => n.note === NEW_G) &&
          !gNotes.some((n) => n.id === 'g2') &&
          sNotes.length === 2 &&
          sNotes.some((n) => n.id === 's2' && n.note === S2_EDIT) &&
          sNotes.some((n) => n.id === 's1' && n.note === S1),
          JSON.stringify({addCount: sAdd.memoryItems.length, editOpen: sEditOpen.memoryItems.some((i) => i.id === 'g1' && i.editing),
                          globalStatus: sEditGlobal.memoryStatus, siteStatus: sEditSite.memoryStatus,
                          deleteCount: sDelete.memoryItems.length,
                          gNotes: gNotes.map((n) => [n.id, n.note]), sNotes: sNotes.map((n) => [n.id, n.note])}));

    // 5) Reload page: hub reflects persisted data (and old task-view list).
    await ac.send('Page.enable');
    await ac.send('Page.reload', {ignoreCache: true});
    await sleep(1200);
    let reloaded = false;
    for (let i = 0; i < 60; i++) {
      reloaded = await ac.ev(`Boolean(document.querySelector('#memory-summary')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (reloaded) break;
      await sleep(300);
    }
    snap = await ac.ev(READ);
    if (snap.onboardingShown) {
      await ac.ev(`(() => { const b = document.querySelector('#ob-skip'); if (b) b.click(); return true; })()`);
      await waitUi(ac, (s) => !s.onboardingShown, 5000);
    }
    await ac.ev(`(() => { document.querySelector('#tab-settings').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.viewSettingsShown &&
        s.memorySummary.includes('全局记忆 2/10') &&
        s.memorySummary.includes('站点记忆 2/50') &&
        s.memorySummary.includes('历史任务 2 条') &&
        s.memoryItems.length === 6, 8000);
    check('after reload the hub still shows the persisted edited/added notes, deletion and seeded history; old task-view global list reflects the same state',
          snap.memorySummary === '全局记忆 2/10 · 站点记忆 2/50 · 历史任务 2 条' &&
          snap.memoryItems.length === 6 &&
          snap.memoryItems.some((i) => i.id === 'g1' && i.text.includes(G1_EDIT)) &&
          snap.memoryItems.some((i) => i.text.includes(NEW_G)) &&
          !snap.memoryItems.some((i) => i.id === 'g2') &&
          snap.memoryItems.some((i) => i.id === 's2' && i.text.includes(S2_EDIT)) &&
          snap.memoryItems.filter((i) => i.type === 'history').length === 2 &&
          snap.oldGlobalRowVisible && snap.oldGlobalText.includes('一句话结论'),
          JSON.stringify({summary: snap.memorySummary, count: snap.memoryItems.length,
                          ids: snap.memoryItems.map((i) => i.id),
                          oldGlobal: snap.oldGlobalText.slice(0, 100)}));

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
  console.error('[m8-memoryhub-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
