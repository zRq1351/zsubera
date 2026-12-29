#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Site-memory incremental injection within a task (0.20.0) E2E:
//   - a task on origin A starts with no notes: the first model request's
//     system prompt has no site-memory block;
//   - the model calls remember_site_note("优先黑色款"): the VERY NEXT model
//     request of the same task already carries that new note (incremental
//     block 「新保存的站点记忆，补充注入」), exactly once;
//   - a second remember_site_note("只看现货") in the same task: the next
//     request carries both notes once each (the earlier one is not duplicated)
//     and the trace records 「带入站点记忆（任务内新增）」 twice with origin / 1 条;
//   - a following task on A starts with both notes injected once via the
//     normal start-of-task block (no 补充注入 marker / no 任务内新增 trace) and
//     the model answers using them.
//
// Usage: node scripts/m8_sitenoteadd_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_sitenoteadd_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18994;
const LLM_PORT = 18995;
const DEBUG_PORT = 19629;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const ORIGIN = `http://127.0.0.1:${SITE_PORT}`;
// Unique note texts (not present in the static system-prompt examples).
const NOTE1 = '常买深色款 ALPHA-88';
const NOTE2 = '只买当季新品 BETA-77';
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m8-sitenoteadd-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>新增记忆测试页</title></head>
<body><h1>新增记忆测试页</h1><p>一个小页面。</p></body></html>`;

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
        const allUser = messages.filter((m) => m.role === 'user')
            .map((m) => String(m.content || '')).join('\n');
        const tools = messages.filter((m) => m.role === 'tool');
        const reply = (msg) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-sitenoteadd', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop',
                                             message: msg}]}));
        };
        const remember = (id, note) => reply({role: 'assistant', content: '', tool_calls: [{
          id, type: 'function',
          function: {name: 'remember_site_note', arguments: JSON.stringify({note})},
        }]});
        if (allUser.includes('任务内新增记忆')) {
          if (tools.length === 0) { remember('tk-remember-1', NOTE1); return; }
          if (tools.length === 1) { remember('tk-remember-2', NOTE2); return; }
          reply({role: 'assistant', content: '任务内两条记忆均已带入。'});
          return;
        }
        if (allUser.includes('使用任务内记忆')) {
          reply({role: 'assistant', content: (system.includes(NOTE1) && system.includes(NOTE2) &&
              !system.includes('补充注入'))
              ? '已有记忆生效：黑色款现货。' : '未生效：' + system.slice(-120)});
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

async function waitDebug() {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${D}/json/version`)).ok) return; } catch (e) {}
    await sleep(500);
  }
  throw new Error('DevTools endpoint did not come up');
}

const READ = `(() => {
  const txt = (s) => (document.querySelector(s) || {}).textContent || '';
  return {status: txt('#status'), conclusion: txt('#conclusion'), trace: txt('#trace'), error: txt('#error')};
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

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const calls = [];
  const llm = await startLlm(calls);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-sitenoteadd-'));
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-sitenoteadd',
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
    const submit = async (intent) => {
      await ac.ev(`(() => {
        const el = document.getElementById('intent');
        el.value = ${JSON.stringify(intent)};
        el.dispatchEvent(new Event('input', {bubbles: true}));
        return true;
      })()`);
      await ac.ev(`(() => { document.getElementById('start').click(); return true; })()`);
    };
    const sys = (i) => String(((calls[i] || {}).messages || []).find((m) => m.role === 'system')?.content || '');
    const countIn = (s, sub) => (s.split(sub).length - 1);

    // Task 1: two notes saved mid-task.
    await submit('任务内新增记忆：记住我的两个偏好');
    let snap = await waitUi(ac, (s) => s.status === '已完成' && (s.conclusion || '').includes('任务内两条记忆均已带入'), 25000);
    check('task 1 starts on origin A with no notes — its first model request has no site-memory block',
          calls.length >= 3 && !sys(0).includes(NOTE1) && !sys(0).includes(NOTE2) &&
          !sys(0).includes('补充注入'),
          JSON.stringify({calls: calls.length, firstHasNote: sys(0).includes(NOTE1)}));
    check('after the first remember_site_note, the very next request of the same task injects that new note once (新保存的站点记忆，补充注入)',
          sys(1).includes(NOTE1) && countIn(sys(1), NOTE1) === 1 &&
          !sys(1).includes(NOTE2) && sys(1).includes('新保存的站点记忆，补充注入') &&
          sys(1).includes('当前来源 ' + ORIGIN),
          JSON.stringify({note1: countIn(sys(1), NOTE1), note2: countIn(sys(1), NOTE2),
                          marker: sys(1).includes('新保存的站点记忆，补充注入')}));
    check('after the second remember_site_note, the next request carries both notes once each (earlier note not duplicated) and the final answer uses them',
          sys(2).includes(NOTE1) && sys(2).includes(NOTE2) &&
          countIn(sys(2), NOTE1) === 1 && countIn(sys(2), NOTE2) === 1 &&
          (snap.conclusion || '').includes('任务内两条记忆均已带入'),
          JSON.stringify({n1: countIn(sys(2), NOTE1), n2: countIn(sys(2), NOTE2),
                          conclusion: (snap.conclusion || '').slice(0, 30)}));
    check('the trace records 「带入站点记忆（任务内新增）」 with origin / 新保存了 1 条本机站点记忆 for both additions',
          (snap.trace || '').includes('带入站点记忆（任务内新增）') &&
          (snap.trace || '').includes(ORIGIN) &&
          (snap.trace || '').includes('新保存了 1 条本机站点记忆'),
          JSON.stringify({traceOk: (snap.trace || '').includes('带入站点记忆（任务内新增）')}));

    // Task 2: new task starts with both notes via the normal start block.
    const callsBeforeTask2 = calls.length;
    await submit('使用任务内记忆：给我推荐颜色');
    snap = await waitUi(ac, (s) => s.status === '已完成' && (s.conclusion || '').includes('已有记忆生效'), 25000);
    const s2 = sys(callsBeforeTask2);
    check('a following task on A starts with both saved notes once each via the normal block (no 补充注入 marker / no 任务内新增 trace) and answers using them',
          s2.includes(NOTE1) && s2.includes(NOTE2) &&
          countIn(s2, NOTE1) === 1 && countIn(s2, NOTE2) === 1 &&
          !s2.includes('补充注入') &&
          (snap.conclusion || '').includes('已有记忆生效：黑色款现货。') &&
          (snap.trace || '').includes('带入站点记忆') &&
          !(snap.trace || '').includes('带入站点记忆（任务内新增）'),
          JSON.stringify({n1: countIn(s2, NOTE1), n2: countIn(s2, NOTE2),
                          marker: s2.includes('补充注入'), conclusion: (snap.conclusion || '').slice(0, 30)}));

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
  console.error('[m8-sitenoteadd-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
