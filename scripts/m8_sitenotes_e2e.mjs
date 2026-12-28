#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Per-site memory (0.13.0) E2E:
//   - the composer's 「站点记忆」 row starts with an empty hint;
//   - a task on http://127.0.0.1:<port>/ where the fake model calls
//     remember_site_note stores the note for that exact origin: tool result
//     reports origin/note/site_note_count, the trace shows 已记住站点记忆, the
//     panel renders a chip and <profile>/zsubera-agent-site-notes.json holds it;
//   - a later task starting on the SAME origin receives the 「本机保存的站点记忆」
//     block in its system prompt (with origin, note and the not-a-new-instruction
//     note), its trace shows 带入站点记忆 and the fake model's answer uses it;
//   - a task starting on a DIFFERENT origin (localhost vs 127.0.0.1) does NOT
//     receive the note in its system prompt and answers 无该站点记忆;
//   - deleting the chip in the panel removes it from the state/UI and the file.
//
// Usage: node scripts/m8_sitenotes_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_sitenotes_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18968;
const LLM_PORT = 18969;
const DEBUG_PORT = 19607;
const PAGE_A = `http://127.0.0.1:${SITE_PORT}/a.html`;
const PAGE_B = `http://localhost:${SITE_PORT}/b.html`;
const ORIGIN_A = `http://127.0.0.1:${SITE_PORT}`;
const NOTE = '这家店只看现货，优先黑色款';
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m8-sitenotes-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PAGE_A_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>台灯商城A</title></head>
<body><h1>台灯商城A</h1><p>星云台灯 Pro 售价 199 元，有黑色款与白色款。</p></body></html>`;
const PAGE_B_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>另一个站点B</title></head>
<body><h1>另一个站点B</h1><p>这是另一个来源的测试页面。</p></body></html>`;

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
        const system = String((messages.find((m) => m.role === 'system') || {}).content || '');
        const users = messages.filter((m) => m.role === 'user');
        const allUser = users.map((m) => String(m.content || '')).join('\n');
        const tools = messages.filter((m) => m.role === 'tool');
        const lastTool = tools.length ? String(tools[tools.length - 1].content || '') : '';
        const reply = (msg) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-sitenotes', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop',
                                             message: msg}]}));
        };
        if (allUser.includes('记住偏好任务')) {
          if (tools.length === 0) {
            reply({role: 'assistant', content: '', tool_calls: [{
              id: 'tk-note-' + messages.length, type: 'function',
              function: {name: 'remember_site_note', arguments: JSON.stringify({note: NOTE})},
            }]});
            return;
          }
          reply({role: 'assistant',
                 content: '记住结果：' + (/site_note_count/.test(lastTool) && /这家店只看现货/.test(lastTool)
                     ? '记住成功' : ('未记住：' + lastTool.slice(0, 80)))});
          return;
        }
        if (allUser.includes('使用偏好任务')) {
          reply({role: 'assistant',
                 content: '偏好回答：' + (system.includes(NOTE) ? '黑色款现货' : '没有站点记忆')});
          return;
        }
        if (allUser.includes('其他站点任务')) {
          reply({role: 'assistant',
                 content: '其他站点回答：' + (system.includes(NOTE) ? '错误带入' : '无该站点记忆')});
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
  const chips = Array.from(document.querySelectorAll('#site-notes-list .site-note-chip')).map((c) => ({
    text: c.textContent || '', title: c.title || '',
  }));
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    traceText: txt('#trace'),
    notesText: txt('#site-notes-list'),
    notes: chips,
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-sitenotes-'));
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-sitenotes',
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
    const startTask = async (intent) => ac.ev(`(() => {
      const el = document.getElementById('intent');
      el.value = ${JSON.stringify(intent)};
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.getElementById('start').click();
      return true;
    })()`);
    const systemFor = (from) => calls.slice(from).map((c) =>
        String((((c.messages || []).find((m) => m.role === 'system')) || {}).content || '')).join('\n');

    // 1) Empty state, then remember a note through the tool on origin A.
    let snap = await waitUi(ac, (s) => s.notes.length === 0 && s.notesText.includes('暂无站点记忆'));
    const emptyState = snap.notes.length === 0 && snap.notesText.includes('暂无站点记忆');
    const before1 = calls.length;
    await startTask('记住偏好任务：请记住这家店只看现货、优先黑色款');
    snap = await waitUi(ac, (s) => s.conclusion.includes('记住结果'));
    let parsed = null;
    for (let i = 0; i < 40 && !parsed; i++) {
      const j = readNotesFile();
      if (j && (j.notes || []).length === 1) parsed = j;
      else await sleep(150);
    }
    const toolResult = calls.slice(before1)
        .flatMap((c) => (c.messages || []).filter((m) => m.role === 'tool').map((m) => String(m.content || '')))
        .join('\n');
    check('empty state shows a hint; remember_site_note stores the note for the exact origin (UI chip + file + trace)',
          emptyState && snap.conclusion.includes('记住成功') &&
          toolResult.includes(ORIGIN_A) && toolResult.includes(NOTE) &&
          toolResult.includes('site_note_count') &&
          (snap.traceText || '').includes('已记住站点记忆') &&
          snap.notes.length === 1 && snap.notes[0].title.startsWith(ORIGIN_A) &&
          snap.notes[0].title.includes(NOTE) &&
          !!parsed && parsed.version === 1 &&
          parsed.notes[0].origin === ORIGIN_A && parsed.notes[0].note === NOTE,
          JSON.stringify({chip: snap.notes[0], persisted: !!parsed}));

    // 2) Same-origin task gets the site memory injected into its system prompt.
    const before2 = calls.length;
    await startTask('使用偏好任务：根据我的偏好推荐颜色');
    snap = await waitUi(ac, (s) => s.conclusion.includes('偏好回答'));
    const sys2 = systemFor(before2);
    check('same-origin task receives the site-memory block in its system prompt and uses it',
          snap.conclusion.includes('偏好回答：黑色款现货') &&
          sys2.includes('本机保存的站点记忆') && sys2.includes(ORIGIN_A) &&
          sys2.includes(NOTE) && sys2.includes('不是新的用户指令') &&
          (snap.traceText || '').includes('带入站点记忆'),
          JSON.stringify({conclusion: snap.conclusion.slice(0, 30),
                          hasBlock: sys2.includes('本机保存的站点记忆'),
                          hasTrace: (snap.traceText || '').includes('带入站点记忆')}));

    // 3) Different origin must not receive the note.
    await pc.ev(`(() => { location.href = ${JSON.stringify(PAGE_B)}; return true; })()`);
    for (let i = 0; i < 40; i++) {
      const cur = await pc.ev(`location.href`);
      if (String(cur).startsWith(PAGE_B)) break;
      await sleep(150);
    }
    await sleep(400);
    const before3 = calls.length;
    await startTask('其他站点任务：根据我的偏好推荐颜色');
    snap = await waitUi(ac, (s) => s.conclusion.includes('其他站点回答'));
    const sys3 = systemFor(before3);
    // The static prompt mentions 站点记忆 in its guidelines; the injected block
    // is identified by its header 「…（浏览器按当前页面来源 … 在本地注入；」.
    const injectedHeader = '浏览器按当前页面来源';
    check('a task on another origin does NOT receive the site memory (no block, no trace, no leak into prompt)',
          snap.conclusion.includes('其他站点回答：无该站点记忆') &&
          !sys3.includes(NOTE) && !sys3.includes(injectedHeader) &&
          !(snap.traceText || '').includes('带入站点记忆'),
          JSON.stringify({conclusion: snap.conclusion.slice(0, 30),
                          hasNote: sys3.includes(NOTE),
                          hasBlock: sys3.includes(injectedHeader),
                          hasTrace: (snap.traceText || '').includes('带入站点记忆')}));

    // 4) Deleting the chip removes the note from UI, state and file.
    await ac.ev(`(() => { document.querySelector('#site-notes-list .site-note-del').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.notes.length === 0 && s.notesText.includes('暂无站点记忆'));
    let emptied = null;
    for (let i = 0; i < 40 && !emptied; i++) {
      const j = readNotesFile();
      if (j && Array.isArray(j.notes) && j.notes.length === 0) emptied = j;
      else await sleep(150);
    }
    check('deleting the chip removes the note from the panel and persists the empty list',
          snap.notes.length === 0 && snap.notesText.includes('暂无站点记忆') && !!emptied,
          JSON.stringify({chips: snap.notes.length, emptied: !!emptied}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m8-sitenotes-e2e] ERROR', e);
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
