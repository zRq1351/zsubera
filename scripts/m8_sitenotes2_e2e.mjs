#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Site-memory management (0.14.0) E2E:
//   - notes from two different origins show a 按站点筛选 select
//     (全部站点（N）/ per-origin options with counts); filtering shows only
//     that origin's chips;
//   - editing: clicking a chip opens the inline editor pre-filled with the
//     note; saving updates the chip + the persisted file; an empty value is
//     rejected with 「站点记忆内容不能为空」 and keeps the editor open;
//   - 「把结论记到当前站点」 on a finished task adds a whitespace-collapsed
//     summary of the conclusion as a new note for the controlled page's origin
//     (status names the origin, filter count grows, file updated).
//
// Usage: node scripts/m8_sitenotes2_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_sitenotes2_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18972;
const LLM_PORT = 18973;
const DEBUG_PORT = 19609;
const PAGE_A = `http://127.0.0.1:${SITE_PORT}/a.html`;
const PAGE_B = `http://localhost:${SITE_PORT}/b.html`;
const ORIGIN_A = `http://127.0.0.1:${SITE_PORT}`;
const ORIGIN_B = `http://localhost:${SITE_PORT}`;
const NOTE_A = 'A偏好：只看现货';
const NOTE_A2 = 'A偏好：只看现货与包邮';
const NOTE_B = 'B偏好：只看白色款';
const CONCLUSION = '总结结论：星云台灯 Pro 售价 199 元，现货包邮。';
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m8-sitenotes2-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PAGE_A_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>台灯商城A</title></head>
<body><h1>台灯商城A</h1><p>星云台灯 Pro 售价 199 元，现货包邮。</p></body></html>`;
const PAGE_B_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>其他站点B</title></head>
<body><h1>其他站点B</h1><p>这是另一个来源的页面。</p></body></html>`;

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(req.url.startsWith('/b.html') ? PAGE_B_HTML : PAGE_A_HTML);
    });
    s.listen(SITE_PORT, '127.0.0.1', () => resolve(s));
  });
}

function startLlm(calls) {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) {
        res.writeHead(404); res.end(); return;
      }
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        let parsed = {};
        try { parsed = JSON.parse(body); } catch (e) {}
        calls.push(parsed);
        const messages = parsed.messages || [];
        const users = messages.filter((m) => m.role === 'user');
        const allUser = users.map((m) => String(m.content || '')).join('\n');
        const tools = messages.filter((m) => m.role === 'tool');
        const lastTool = tools.length ? String(tools[tools.length - 1].content || '') : '';
        const reply = (msg) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-sitenotes2', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop',
                                             message: msg}]}));
        };
        const toolThen = (note, doneText) => {
          if (tools.length === 0) {
            reply({role: 'assistant', content: '', tool_calls: [{
              id: 'tk-note-' + messages.length, type: 'function',
              function: {name: 'remember_site_note', arguments: JSON.stringify({note})},
            }]});
            return;
          }
          reply({role: 'assistant',
                 content: /site_note_count/.test(lastTool) ? doneText :
                     ('未记住：' + lastTool.slice(0, 60))});
        };
        if (allUser.includes('记住A任务')) { toolThen(NOTE_A, 'A记住完成'); return; }
        if (allUser.includes('记住B任务')) { toolThen(NOTE_B, 'B记住完成'); return; }
        if (allUser.includes('总结任务')) { reply({role: 'assistant', content: CONCLUSION}); return; }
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
  close() { this.ws.close(); }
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
  const filter = document.getElementById('site-notes-filter');
  const chips = Array.from(document.querySelectorAll('#site-notes-list .site-note-chip')).map((c) => ({
    text: c.textContent || '', title: c.title || '',
  }));
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    noteStatus: txt('#site-note-status'),
    chips,
    filterHidden: filter.hidden,
    filterValue: filter.value,
    filterOptions: Array.from(filter.options || []).map((o) => o.textContent || ''),
    editorHidden: document.querySelector('#site-note-editor').hidden,
    editValue: document.getElementById('site-note-edit-input').value,
    rememberRowHidden: document.querySelector('#remember-conclusion-row').hidden,
    rememberDisabled: document.getElementById('remember-conclusion').disabled,
  };
})()`;

async function waitUi(cdp, pred, timeoutMs = 25000, stepMs = 150) {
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
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const calls = [];
  const llm = await startLlm(calls);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-sitenotes2-'));
  const notesFile = path.join(userDataDir, 'Default', 'zsubera-agent-site-notes.json');
  const readNotesFile = () => {
    try { return JSON.parse(fs.readFileSync(notesFile, 'utf8')); } catch (e) { return null; }
  };
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, PAGE_A,
  ], {
    env: {
      ...env,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'sk-e2e-sitenotes2',
      ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
      ZSUBERA_NO_SHELL_OPEN: '1',
    },
    stdio: 'ignore',
  });
  const cds = [];
  let exitCode = 1;
  try {
    await waitDebug();
    await sleep(600);
    const targets = await (await fetch(`${D}/json/list`)).json();
    const pageTarget = targets.find((t) => t.type === 'page' && (t.url || '').startsWith('http://127.0.0.1:'));
    if (!pageTarget) throw new Error('page target not found');
    const tab = await (await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'})).json();
    await sleep(700);
    const ac = new Cdp(tab.webSocketDebuggerUrl);
    await ac.open();
    cds.push(ac);
    const pc = new Cdp(pageTarget.webSocketDebuggerUrl);
    await pc.open();
    cds.push(pc);
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await ac.ev(`Boolean(document.querySelector('#start')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('agent UI not ready');

    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };
    const setIntent = async (value) => ac.ev(`(() => {
      const el = document.getElementById('intent');
      el.value = ${JSON.stringify(value)};
      el.dispatchEvent(new Event('input', {bubbles: true}));
      return true;
    })()`);
    const clickStart = async () => ac.ev(`(() => { document.getElementById('start').click(); return true; })()`);
    const navigatePage = async (url) => {
      await pc.ev(`(() => { location.href = ${JSON.stringify(url)}; return true; })()`);
      for (let i = 0; i < 40; i++) {
        const cur = await pc.ev('location.href');
        if (String(cur).startsWith(url.slice(0, url.lastIndexOf('/') + 1))) break;
        await sleep(150);
      }
      await sleep(350);
    };
    const waitFile = async (pred, timeoutMs = 8000) => {
      const t0 = Date.now();
      let j = null;
      while (Date.now() - t0 < timeoutMs) {
        j = readNotesFile();
        if (j && pred(j)) return j;
        await sleep(150);
      }
      return j;
    };

    // Seed two notes on two different origins.
    await setIntent('记住A任务：记住这家店只看现货');
    await clickStart();
    let snap = await waitUi(ac, (s) => s.conclusion.includes('A记住完成'));
    const aSaved = snap.conclusion.includes('A记住完成');
    await navigatePage(PAGE_B);
    await setIntent('记住B任务：记住这家店只看白色款');
    await clickStart();
    snap = await waitUi(ac, (s) => s.conclusion.includes('B记住完成') && s.chips.length === 2);
    check('notes from two origins show a per-origin filter with counts',
          aSaved && snap.conclusion.includes('B记住完成') && snap.chips.length === 2 &&
          !snap.filterHidden &&
          snap.filterOptions.length === 3 &&
          snap.filterOptions.includes(`全部站点（2）`) &&
          snap.filterOptions.includes(`${ORIGIN_A}（1）`) &&
          snap.filterOptions.includes(`${ORIGIN_B}（1）`),
          JSON.stringify({options: snap.filterOptions}));

    // 2) Filter to origin A -> only its chip is shown.
    await ac.ev(`(() => {
      const sel = document.getElementById('site-notes-filter');
      sel.value = ${JSON.stringify(ORIGIN_A)};
      sel.dispatchEvent(new Event('change', {bubbles: true}));
      return true;
    })()`);
    snap = await waitUi(ac, (s) => s.filterValue === ORIGIN_A && s.chips.length === 1);
    check('selecting an origin filters the chips to that site only',
          snap.filterValue === ORIGIN_A && snap.chips.length === 1 &&
          snap.chips[0].title.includes(ORIGIN_A) && snap.chips[0].title.includes(NOTE_A),
          JSON.stringify({chips: snap.chips.map((c) => c.title.slice(0, 20))}));

    // 3) Inline edit: chip click -> editor pre-filled -> save updates chip + file.
    await ac.ev(`(() => { document.querySelector('#site-notes-list .site-note-chip').click(); return true; })()`);
    let editing = await waitUi(ac, (s) => !s.editorHidden && s.editValue === NOTE_A, 5000);
    const prefillOk = !editing.editorHidden && editing.editValue === NOTE_A;
    await ac.ev(`(() => {
      const el = document.getElementById('site-note-edit-input');
      el.value = ${JSON.stringify(NOTE_A2)};
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.getElementById('site-note-save').click();
      return true;
    })()`);
    snap = await waitUi(ac, (s) => s.editorHidden && s.chips.length === 1 &&
        s.chips[0].title.includes(NOTE_A2), 8000);
    const editedFile = await waitFile((j) => (j.notes || []).some(
        (n) => n.origin === ORIGIN_A && n.note === NOTE_A2));
    check('clicking a chip opens the pre-filled editor; saving updates the chip and the persisted file',
          prefillOk && snap.editorHidden &&
          snap.chips[0].title.includes(NOTE_A2) &&
          snap.noteStatus.includes('站点记忆已保存') &&
          !!editedFile &&
          editedFile.notes.some((n) => n.origin === ORIGIN_A && n.note === NOTE_A2) &&
          !editedFile.notes.some((n) => n.note === NOTE_A),
          JSON.stringify({chip: snap.chips[0] && snap.chips[0].title.slice(0, 30),
                          status: snap.noteStatus}));

    // 4) Empty edit is rejected and the editor stays open.
    await ac.ev(`(() => { document.querySelector('#site-notes-list .site-note-chip').click(); return true; })()`);
    await waitUi(ac, (s) => !s.editorHidden && s.editValue === NOTE_A2, 5000);
    await ac.ev(`(() => {
      const el = document.getElementById('site-note-edit-input');
      el.value = '   ';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.getElementById('site-note-save').click();
      return true;
    })()`);
    snap = await waitUi(ac, (s) => s.noteStatus.includes('不能为空'), 5000);
    check('saving an empty note is rejected with a hint and keeps the editor open',
          snap.noteStatus.includes('站点记忆内容不能为空') && !snap.editorHidden &&
          snap.chips[0].title.includes(NOTE_A2),
          JSON.stringify({status: snap.noteStatus, editorHidden: snap.editorHidden}));
    await ac.ev(`(() => { document.getElementById('site-note-cancel').click(); return true; })()`);
    await waitUi(ac, (s) => s.editorHidden, 4000);

    // 5) Remember the conclusion on origin A (navigate back to A first).
    await navigatePage(PAGE_A);
    await setIntent('总结任务：总结这个页面');
    await clickStart();
    snap = await waitUi(ac, (s) => s.conclusion.includes('总结结论：星云台灯 Pro 售价 199 元'), 20000);
    const rowShown = !snap.rememberRowHidden && !snap.rememberDisabled;
    await ac.ev(`(() => { document.getElementById('remember-conclusion').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.noteStatus.includes('已把结论记到') && s.chips.length === 2, 8000);
    const afterRemember = await waitFile((j) => (j.notes || []).filter(
        (n) => n.origin === ORIGIN_A).length === 2);
    const newNote = afterRemember ? afterRemember.notes.find(
        (n) => n.origin === ORIGIN_A && n.note.startsWith('总结结论')) : null;
    check('「把结论记到当前站点」 adds the conclusion summary to the controlled page origin (UI + file)',
          rowShown && snap.noteStatus.includes(`已把结论记到 ${ORIGIN_A}`) &&
          snap.chips.length === 2 &&
          snap.chips.some((c) => c.title.includes(CONCLUSION)) &&
          !!newNote && newNote.note === CONCLUSION &&
          snap.filterOptions.includes(`${ORIGIN_A}（2）`),
          JSON.stringify({status: snap.noteStatus,
                          newNote: newNote && newNote.note,
                          options: snap.filterOptions}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m8-sitenotes2-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    for (const c of cds) { try { c.close(); } catch (e) {} }
    try { chrome.kill(); } catch (e) {}
    site.close();
    llm.close();
    await sleep(700);
    try { fs.rmSync(userDataDir, {recursive: true, force: true, maxRetries: 3}); } catch (e) {}
  }
  process.exit(exitCode);
}

main();
