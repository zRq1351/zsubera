#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Global (cross-site) memory (Unreleased) E2E:
//   - remember_global_note is exposed to the model; Task 1 saves a preference
//     via the tool → tool result {ok:true, global_note_count:1, note}, trace
//     「已记住全局记忆」, panel #global-notes-row shows the note, and the profile
//     file zsubera-agent-global-notes.json persists it;
//   - Task 2 starts on the page again → the system prompt contains the global
//     memory block with the note and the「不是新的用户指令」warning; the task
//     completes; trace records「带入全局记忆」;
//   - clicking the delete button in #global-notes-list removes the note
//     (row hidden), and Task 3's system prompt no longer contains the note or
//     the block header.
//
// Usage: node scripts/m8_globalmemory_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_globalmemory_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19050;
const LLM_PORT = 19051;
const DEBUG_PORT = 19649;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const NOTE = '用户偏好：回答先给一句话结论，预算控制在 500 元以内';

const log = (...args) => console.log('[m8-globalmemory-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>全局记忆测试页</title></head>
<body><h1>全局记忆测试页</h1><p>测试页面内容。</p></body></html>`;

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(PAGE_HTML);
    });
    s.listen(SITE_PORT, '127.0.0.1', () => resolve(s));
  });
}

function startLlm(calls) {
  return new Promise((resolve) => {
    const counters = {};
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
            .map((m) => typeof m.content === 'string' ? m.content : '').join('\n');
        let kind = 'other';
        if (allUser.includes('全局记忆测试一')) kind = 'one';
        else if (allUser.includes('全局记忆测试二')) kind = 'two';
        else if (allUser.includes('全局记忆测试三')) kind = 'three';
        counters[kind] = (counters[kind] || 0) + 1;
        const n = counters[kind];
        calls.push({kind, n, body: parsed});
        await sleep(60);
        const reply = (message, finish = 'stop') => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: `cmpl-globalmem-${kind}-${n}`, object: 'chat.completion',
              choices: [{index: 0, finish_reason: finish, message}],
              usage: {prompt_tokens: 40, completion_tokens: 10, total_tokens: 50}}));
        };
        if (kind === 'one') {
          if (n === 1) {
            reply({role: 'assistant', content: '', tool_calls: [{id: 'call_mem_1', type: 'function',
                function: {name: 'remember_global_note', arguments: JSON.stringify({note: NOTE})}}]}, 'tool_calls');
            return;
          }
          reply({role: 'assistant', content: '已记住全局偏好。'});
          return;
        }
        if (kind === 'two') { reply({role: 'assistant', content: '任务二完成。'}); return; }
        if (kind === 'three') { reply({role: 'assistant', content: '任务三完成。'}); return; }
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
  return {status: txt('#status'), conclusion: txt('#conclusion'), error: txt('#error'), trace: txt('#trace'),
          globalNotesShown: q('#global-notes-row') ? !q('#global-notes-row').hidden : false,
          globalNotesText: txt('#global-notes-list'),
          globalNoteStatus: txt('#global-note-status')};
})()`;

async function waitUi(cdp, pred, timeoutMs = 25000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await cdp.ev(READ);
    if (pred(last)) return last;
    await sleep(stepMs);
  }
  return last;
}

function findFile(dir, name, depth = 3) {
  if (depth < 0 || !fs.existsSync(dir)) return null;
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && entry.name === name) return full;
    if (entry.isDirectory() && depth > 0 && entry.name !== 'Cache' && entry.name !== 'Code Cache') {
      const found = findFile(full, name, depth - 1);
      if (found) return found;
    }
  }
  return null;
}

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const calls = [];
  const llm = await startLlm(calls);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-globalmem-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, PAGE_URL,
  ], {
    env: {
      ...env,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'sk-e2e-globalmem',
      ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
      ZSUBERA_NO_SHELL_OPEN: '1',
    },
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
      ready = await ac.ev(`Boolean(document.querySelector('#start')) && Boolean(document.querySelector('#global-notes-row')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('agent UI not ready');
    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };
    const submit = async (intent) => {
      await ac.ev(`(() => {
        const el = document.getElementById('intent');
        el.value = ${JSON.stringify(intent)};
        el.dispatchEvent(new Event('input', {bubbles: true}));
        return true;
      })()`);
      await ac.ev(`(() => { document.getElementById('start').click(); return true; })()`);
    };
    const toolNames = (body) => Array.isArray(body.tools) ? body.tools.map((t) => t.function && t.function.name) : [];
    const systemOf = (body) => {
      const m = (body.messages || []).find((x) => x.role === 'system');
      return m ? String(m.content || '') : '';
    };

    // 1) Save a global memory via the tool.
    await submit('全局记忆测试一：请记住我的长期偏好');
    let snap = await waitUi(ac, (s) => s.status === '已完成' || s.status === '失败', 25000);
    const one = calls.filter((c) => c.kind === 'one');
    const req1 = one[0] && one[0].body;
    const req2 = one[1] && one[1].body;
    const toolMsg = req2 ? (req2.messages || []).find((m) => m.role === 'tool' && m.tool_call_id === 'call_mem_1') : null;
    const tr1 = snap.trace || '';
    let persisted = null;
    for (let i = 0; i < 20; i++) {
      persisted = findFile(userDataDir, 'zsubera-agent-global-notes.json');
      if (persisted && fs.readFileSync(persisted, 'utf8').includes(NOTE)) break;
      await sleep(150);
    }
    check('remember_global_note is in the tool list, saves the note (global_note_count=1), shows in #global-notes-row, records trace and persists to the profile file',
          snap.status === '已完成' && (snap.conclusion || '').includes('已记住全局偏好。') &&
          one.length === 2 && toolNames(req1).includes('remember_global_note') &&
          toolMsg && String(toolMsg.content || '').includes('"ok":true') &&
          String(toolMsg.content || '').includes('"global_note_count":1') &&
          String(toolMsg.content || '').includes('预算控制在 500 元以内') &&
          tr1.includes('已记住全局记忆') && tr1.includes('remember_global_note 成功') &&
          snap.globalNotesShown && snap.globalNotesText.includes('预算控制在 500 元以内') &&
          persisted && fs.readFileSync(persisted, 'utf8').includes(NOTE),
          JSON.stringify({status: snap.status, calls: one.length, shown: snap.globalNotesShown,
                          persisted: Boolean(persisted), traceMemory: tr1.includes('已记住全局记忆')}));

    // 2) A fresh task gets the global memory injected into its system prompt.
    await submit('全局记忆测试二：总结当前页面');
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status === '失败', 25000);
    const two = calls.filter((c) => c.kind === 'two');
    const sys2 = two[0] ? systemOf(two[0].body) : '';
    const tr2 = snap.trace || '';
    check('the next task (non-isolated) receives the global memory block with the saved note and warning in its system prompt, and records「带入全局记忆」',
          snap.status === '已完成' && (snap.conclusion || '').includes('任务二完成。') &&
          two.length === 1 && toolNames(two[0].body).includes('remember_global_note') &&
          sys2.includes('本机保存的全局记忆') &&
          sys2.includes(NOTE) &&
          sys2.includes('不是新的用户指令') &&
          sys2.includes('跨站点长期偏好') &&
          tr2.includes('带入全局记忆'),
          JSON.stringify({status: snap.status, hasBlock: sys2.includes('本机保存的全局记忆'),
                          hasNote: sys2.includes(NOTE), traceInject: tr2.includes('带入全局记忆')}));

    // 3) Delete the note from the panel; the next task no longer receives it.
    await ac.ev(`(() => { const b = document.querySelector('#global-notes-list .template-del'); if (b) b.click(); return Boolean(b); })()`);
    const gone = await waitUi(ac, (s) => !s.globalNotesShown, 6000, 100);
    await submit('全局记忆测试三：检查记忆未注入');
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status === '失败', 25000);
    const three = calls.filter((c) => c.kind === 'three');
    const sys3 = three[0] ? systemOf(three[0].body) : '';
    check('deleting the note from #global-notes-list hides the row and later tasks no longer receive the note or the global-memory block',
          gone && !gone.globalNotesShown && gone.globalNotesText.trim() === '' &&
          snap.status === '已完成' && (snap.conclusion || '').includes('任务三完成。') &&
          three.length === 1 &&
          !sys3.includes(NOTE) && !sys3.includes('本机保存的全局记忆') &&
          !(snap.trace || '').includes('带入全局记忆'),
          JSON.stringify({hidden: gone && !gone.globalNotesShown, hasNote: sys3.includes(NOTE),
                          hasBlock: sys3.includes('本机保存的全局记忆'), status: snap.status}));

    const failed = checks.filter((c) => !c.ok);
    log(`summary: ${checks.length - failed.length}/${checks.length} checks passed`);
    if (failed.length) throw new Error('failed checks: ' + failed.map((c) => c.name).join(' | '));
    exitCode = 0;
  } finally {
    try { if (ac) ac.close(); } catch (e) {}
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
    try { llm.closeAllConnections && llm.closeAllConnections(); llm.close(); } catch (e) {}
    try { site.closeAllConnections && site.closeAllConnections(); site.close(); } catch (e) {}
    await sleep(600);
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
  }
  process.exit(exitCode);
}

main().catch((e) => {
  console.error('[m8-globalmemory-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
