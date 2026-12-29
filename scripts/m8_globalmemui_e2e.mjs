#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Global memory manual management UI (Unreleased) E2E:
//   - with no notes, #global-notes-row is hidden but the manual add row
//     (#global-note-input / #global-note-add) is visible; adding
//     "手动偏好：回答用要点列表，避免长段落" shows the note in #global-notes-list,
//     clears the input, sets status 已保存全局记忆 and persists it to
//     zsubera-agent-global-notes.json;
//   - clicking add with an empty input sets status 全局记忆内容不能为空 and does
//     not change the stored note count;
//   - clicking .chip-edit opens #global-note-editor prefilled with the note;
//     saving "手动偏好：回答用三句话以内的要点列表" hides the editor, updates the
//     list + status, and persists the new note while keeping the same id and
//     adding updated_at.
//
// Usage: node scripts/m8_globalmemui_e2e.mjs
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.ZSUBERA_CHROME ||
    path.join(REPO, 'chromium', 'src', 'out', 'Agent', 'chrome.exe');
const DEBUG_PORT = 19679;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const NOTE1 = '手动偏好：回答用要点列表，避免长段落';
const NOTE2 = '手动偏好：回答用三句话以内的要点列表';

const log = (...args) => console.log('[m8-globalmemui-e2e]', ...args);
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

async function waitDebug() {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${D}/json/version`)).ok) return; } catch (e) {}
    await sleep(500);
  }
  throw new Error('DevTools endpoint did not come up');
}

const READ = `(() => {
  const txt = (s) => (document.querySelector(s) || {}).textContent || '';
  const q = (s) => document.querySelector(s);
  const val = (s) => { const el = q(s); return el ? el.value : ''; };
  return {
    rowHidden: q('#global-notes-row') ? q('#global-notes-row').hidden : true,
    notesText: txt('#global-notes-list'),
    status: txt('#global-note-status'),
    addVisible: q('#global-note-add-row') ? !q('#global-note-add-row').hidden : false,
    inputValue: val('#global-note-input'),
    editorHidden: q('#global-note-editor') ? q('#global-note-editor').hidden : true,
    editValue: val('#global-note-edit-input'),
    onboardingShown: q('#onboarding-overlay') ? !q('#onboarding-overlay').hidden : false,
  };
})()`;

async function waitUi(cdp, pred, timeoutMs = 8000, stepMs = 80) {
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-globalmemui-'));
  const notesPath = path.join(userDataDir, 'Default', 'zsubera-agent-global-notes.json');
  const readFileNotes = () => {
    try {
      const j = JSON.parse(fs.readFileSync(notesPath, 'utf8'));
      return Array.isArray(j.notes) ? j.notes : [];
    } catch (e) { return []; }
  };
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, 'about:blank',
  ], {
    env: {ZSUBERA_NO_SHELL_OPEN: '1', PATH: process.env.PATH, TEMP: process.env.TEMP,
          TMP: process.env.TMP, SystemRoot: process.env.SystemRoot, USERPROFILE: process.env.USERPROFILE},
    stdio: 'ignore',
  });
  let ac = null;
  let exitCode = 1;
  try {
    await waitDebug();
    await sleep(600);
    const tab = await (await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'})).json();
    await sleep(800);
    ac = new Cdp(tab.webSocketDebuggerUrl);
    await ac.open();
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await ac.ev(`Boolean(document.querySelector('#global-note-input')) && Boolean(document.querySelector('#global-note-add')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('agent UI not ready');
    let snap = await ac.ev(READ);
    if (snap.onboardingShown) {
      await ac.ev(`(() => { const b = document.querySelector('#ob-skip'); if (b) b.click(); return true; })()`);
      await waitUi(ac, (s) => !s.onboardingShown, 5000);
    }
    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    // 1) Add manually from empty state.
    const initial = await ac.ev(READ);
    await ac.ev(`(() => {
      const el = document.getElementById('global-note-input');
      el.value = ${JSON.stringify(NOTE1)};
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.getElementById('global-note-add').click();
      return true;
    })()`);
    snap = await waitUi(ac, (s) => s.status.includes('已保存全局记忆') &&
        !s.rowHidden && s.notesText.includes('手动偏好'));
    let fileNotes = [];
    for (let i = 0; i < 60; i++) {
      fileNotes = readFileNotes();
      if (fileNotes.some((n) => n.note === NOTE1)) break;
      await sleep(150);
    }
    const addedEntry = fileNotes.find((n) => n.note === NOTE1) || null;
    check('manual add works even with no existing notes: row becomes visible, list/input/status update and the note is persisted',
          initial.rowHidden === true && initial.addVisible === true &&
          snap.rowHidden === false && snap.notesText.includes('手动偏好') &&
          snap.inputValue === '' && snap.status.includes('已保存全局记忆') &&
          Boolean(addedEntry) && Boolean(addedEntry.id) && fileNotes.length === 1,
          JSON.stringify({initialRowHidden: initial.rowHidden, status: snap.status,
                          notes: fileNotes}));

    // 2) Empty input validation.
    await ac.ev(`(() => {
      const el = document.getElementById('global-note-input');
      el.value = '';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.getElementById('global-note-add').click();
      return true;
    })()`);
    snap = await waitUi(ac, (s) => s.status.includes('全局记忆内容不能为空'));
    await sleep(250);
    check('adding an empty note is rejected with 全局记忆内容不能为空 and leaves stored notes unchanged',
          snap.status.includes('全局记忆内容不能为空') && readFileNotes().length === 1,
          JSON.stringify({status: snap.status, count: readFileNotes().length}));

    // 3) Edit existing note; id preserved, updated_at added.
    await ac.ev(`(() => { document.querySelector('#global-notes-list .chip-edit').click(); return true; })()`);
    snap = await waitUi(ac, (s) => !s.editorHidden && s.editValue === NOTE1);
    const editPrefilled = !snap.editorHidden && snap.editValue === NOTE1;
    await ac.ev(`(() => {
      const el = document.getElementById('global-note-edit-input');
      el.value = ${JSON.stringify(NOTE2)};
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.getElementById('global-note-save').click();
      return true;
    })()`);
    snap = await waitUi(ac, (s) => s.editorHidden && s.status.includes('已保存全局记忆') &&
        s.notesText.includes('回答用三句话以内'));
    let edited = null;
    for (let i = 0; i < 60; i++) {
      const list = readFileNotes();
      edited = list.find((n) => n.note === NOTE2) || null;
      if (edited && !list.some((n) => n.note === NOTE1)) break;
      await sleep(150);
    }
    const listAfter = readFileNotes();
    check('editing a note prefills #global-note-edit-input, saves the new text, updates list/status, keeps the same id and adds updated_at',
          editPrefilled && snap.editorHidden === true &&
          snap.notesText.includes('回答用三句话以内') &&
          !snap.notesText.includes('避免长段落') &&
          snap.status.includes('已保存全局记忆') &&
          Boolean(edited) && edited.id === addedEntry.id &&
          Number(edited.updated_at || 0) > 0 &&
          !listAfter.some((n) => n.note === NOTE1) && listAfter.length === 1,
          JSON.stringify({editPrefilled, status: snap.status, saved: edited}));

    // 4) Duplicate check when renaming to another existing note.
    const NOTE3 = '注意：预算统一用人民币';
    await ac.ev(`(() => {
      const el = document.getElementById('global-note-input');
      el.value = ${JSON.stringify(NOTE3)};
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.getElementById('global-note-add').click();
      return true;
    })()`);
    let twoNotes = [];
    for (let i = 0; i < 60; i++) {
      twoNotes = readFileNotes();
      if (twoNotes.some((n) => n.note === NOTE3)) break;
      await sleep(150);
    }
    await ac.ev(`(() => {
      const item = Array.from(document.querySelectorAll('#global-notes-list .template-item'))
          .find((el) => (el.textContent || '').includes('回答用三句话以内'));
      item.querySelector('.chip-edit').click();
      const el = document.getElementById('global-note-edit-input');
      el.value = ${JSON.stringify(NOTE3)};
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.getElementById('global-note-save').click();
      return true;
    })()`);
    snap = await waitUi(ac, (s) => s.status.includes('已存在相同的全局记忆'));
    await sleep(250);
    const listAfterDup = readFileNotes();
    const dupBlocked = snap.status.includes('已存在相同的全局记忆') &&
        snap.editorHidden === false && twoNotes.length === 2 &&
        listAfterDup.length === 2 &&
        listAfterDup.some((n) => n.note === NOTE2) &&
        listAfterDup.some((n) => n.note === NOTE3);
    await ac.ev(`(() => { document.getElementById('global-note-cancel').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.editorHidden === true);
    check('renaming a note to text already used by another note is rejected with 已存在相同的全局记忆, keeps the editor open and leaves both notes unchanged',
          dupBlocked && snap.editorHidden === true,
          JSON.stringify({status: snap.status, notes: listAfterDup}));

    const failed = checks.filter((c) => !c.ok);
    log(`summary: ${checks.length - failed.length}/${checks.length} checks passed`);
    if (failed.length) throw new Error('failed checks: ' + failed.map((c) => c.name).join(' | '));
    exitCode = 0;
  } finally {
    try { if (ac) ac.close(); } catch (e) {}
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
    await sleep(600);
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
  }
  process.exit(exitCode);
}

main().catch((e) => {
  console.error('[m8-globalmemui-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
