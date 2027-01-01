#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// On-demand history memory E2E (0.31.3):
//   - Task A completes with a conclusion containing MEMO_MARK_A.
//   - Task B has an intent without reference/continuation words: its system
//     prompt must NOT contain the recent-task memory block or Task A's
//     conclusion, but must contain the short hint about search_history /
//     search_memory, and the trace records 「历史记忆按需注入」; the fake model
//     calls search_history and gets Task A's conclusion on demand.
//   - Task C contains 「刚才」: the recent-task memory is injected as before
//     (system prompt has 「最近任务上下文」 + MEMO_MARK_A, trace records
//     「带入最近任务上下文」).
//
// Usage: node scripts/m9_memoryondemand_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m9_memoryondemand_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19072;
const LLM_PORT = 19073;
const DEBUG_PORT = 19842;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const MEMO_MARK_A = 'MEMO_MARK_A_星云台灯_199';

const log = (...args) => console.log('[m9-memoryondemand-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>记忆按需测试页</title></head>
<body><h1>记忆按需测试页</h1><p>本页商品：星云台灯，售价 199 元。</p></body></html>`;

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
        const allUserText = messages.filter((m) => m.role === 'user')
            .map((m) => String(m.content || '')).join('\n');
        const tools = messages.filter((m) => m.role === 'tool');
        const toolText = tools.map((m) => String(m.content || '')).join('\n');
        const reply = (msg) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-memondemand', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop',
                                             message: msg}]}));
        };
        const callTool = (name, args, id) => reply({
          role: 'assistant', content: '',
          tool_calls: [{id, type: 'function',
                        function: {name, arguments: JSON.stringify(args)}}],
        });
        if (allUserText.includes('任务A')) {
          if (tools.length === 0) {
            callTool('read_page', {}, 'tk-a-read');
          } else {
            reply({role: 'assistant', content: `任务A结论：星云台灯售价 199 元。${MEMO_MARK_A}`});
          }
          return;
        }
        if (allUserText.includes('独立任务B')) {
          if (tools.length === 0) {
            if (system.includes('最近任务上下文')) {
              reply({role: 'assistant', content: '任务B异常：历史记忆被自动注入了。'});
              return;
            }
            callTool('search_history', {query: '星云台灯'}, 'tk-b-search');
            return;
          }
          reply({role: 'assistant', content: toolText.includes(MEMO_MARK_A)
              ? '任务B完成：按需检索到历史结论。'
              : '任务B异常：按需检索不到历史结论。'});
          return;
        }
        if (allUserText.includes('补充任务C')) {
          const hasMemory = system.includes('最近任务上下文') &&
              system.includes(MEMO_MARK_A);
          reply({role: 'assistant', content: hasMemory
              ? '任务C完成：刚才价格为 199 元。'
              : '任务C异常：未带入最近任务上下文。'});
          return;
        }
        reply({role: 'assistant', content: '未知任务。'});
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

async function waitDebug() {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${D}/json/version`)).ok) return; } catch (e) {}
    await sleep(500);
  }
  throw new Error('DevTools endpoint did not come up');
}

const READ = `(() => {
  const txt = (s) => (document.querySelector(s) || {}).textContent || '';
  return {status: txt('#status'), conclusion: txt('#conclusion'), trace: txt('#trace')};
})()`;

async function waitUi(cdp, pred, timeoutMs = 30000, stepMs = 120) {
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m9-memoryondemand-'));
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-memoryondemand',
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
    const startTask = async (intent) => {
      const before = calls.length;
      await ac.ev(`(() => {
        const el = document.getElementById('intent');
        el.value = ${JSON.stringify(intent)};
        el.dispatchEvent(new Event('input', {bubbles: true}));
        document.getElementById('start').click();
        return true;
      })()`);
      return before;
    };
    const callsFor = (from, marker) =>
        calls.slice(from).filter((c) => ((c.messages || []).find((m) => m.role === 'user') || {}).content
            .toString().includes(marker));
    const systemOf = (call) => String(((call || {}).messages || []).find((m) => m.role === 'system')?.content || '');

    // Task A: create history.
    let from = await startTask('任务A：读取当前页面并告诉我商品价格');
    let snap = await waitUi(ac, (s) => s.status === '已完成' || s.status.includes('失败'));
    const aOk = snap.status === '已完成' && snap.conclusion.includes(MEMO_MARK_A);
    check('Task A completes and becomes available history', aOk,
          JSON.stringify({status: snap.status, conclusion: snap.conclusion.slice(0, 80)}));

    // Task B: no reference words -> no auto memory, hint + on-demand search.
    from = await startTask('独立任务B：再次读取当前页面标题');
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status.includes('失败'));
    const bCalls = callsFor(from, '独立任务B');
    const bSys = systemOf(bCalls[0]);
    const bToolText = String((((bCalls[bCalls.length - 1] || {}).messages || [])
        .filter((m) => m.role === 'tool').pop() || {}).content || '');
    check('Task B system prompt omits the recent-task memory block and conclusion, but carries the on-demand hint',
          !!bSys && !bSys.includes('最近任务上下文') && !bSys.includes(MEMO_MARK_A) &&
          bSys.includes('历史任务记忆未自动带入') &&
          bSys.includes('search_history') && bSys.includes('search_memory'),
          JSON.stringify({hasHint: bSys.includes('历史任务记忆未自动带入'),
                          hasBlock: bSys.includes('最近任务上下文'),
                          hasMark: bSys.includes(MEMO_MARK_A)}));
    check('Task B retrieves the earlier conclusion on demand via search_history and finishes',
          snap.status === '已完成' && snap.conclusion.includes('任务B完成') &&
          bToolText.includes(MEMO_MARK_A),
          JSON.stringify({status: snap.status, conclusion: snap.conclusion.slice(0, 60)}));
    check('Task B trace records 「历史记忆按需注入」',
          snap.trace.includes('历史记忆按需注入'), '');

    // Task C: reference word 「刚才」 -> auto inject recent memory as before.
    from = await startTask('补充任务C：把刚才结论里的价格再说一遍');
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status.includes('失败'));
    const cCalls = callsFor(from, '补充任务C');
    const cSys = systemOf(cCalls[0]);
    check('Task C with 「刚才」 gets the recent-task memory injected and finishes',
          snap.status === '已完成' && snap.conclusion.includes('任务C完成') &&
          cSys.includes('最近任务上下文') && cSys.includes(MEMO_MARK_A) &&
          snap.trace.includes('带入最近任务上下文'),
          JSON.stringify({status: snap.status, hasBlock: cSys.includes('最近任务上下文'),
                          hasMark: cSys.includes(MEMO_MARK_A), conclusion: snap.conclusion.slice(0, 60)}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m9-memoryondemand-e2e] ERROR', e && e.stack ? e.stack : e);
    exitCode = 1;
  } finally {
    try { if (ac) ac.close(); } catch (e) {}
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
    try { llm.closeAllConnections && llm.closeAllConnections(); llm.close(); } catch (e) {}
    try { site.closeAllConnections && site.closeAllConnections(); site.close(); } catch (e) {}
    await sleep(600);
    if (!process.env.ZSUBERA_KEEP_TMP) {
      try { fs.rmSync(userDataDir, {recursive: true, force: true, maxRetries: 3}); } catch (e) {}
    }
  }
  process.exit(exitCode);
}

main();
