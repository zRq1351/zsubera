#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Mid-task site-memory injection (0.17.0) E2E:
//   - task 1 saves a note for origin B (localhost) by opening B and calling
//     remember_site_note;
//   - task 2 starts on origin A (127.0.0.1, no notes): the first model request
//     contains no site-memory block for origin B;
//   - task 2 calls open_url to origin B; the very next model request's system
//     message now carries B's note block (origin B + 补充注入 marker), so the
//     model can use it in the same task;
//   - the injection happens once per origin: a later request in the same task
//     still contains the note exactly once;
//   - the panel trace shows 「带入站点记忆（页面导航后）」 with origin B / 1 条,
//     and the final conclusion uses the note text.
//
// Usage: node scripts/m8_sitenav_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_sitenav_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18986;
const LLM_PORT = 18987;
const DEBUG_PORT = 19618;
const PAGE_A = `http://127.0.0.1:${SITE_PORT}/a.html`;
const PAGE_B = `http://localhost:${SITE_PORT}/b.html`;
const ORIGIN_B = `http://localhost:${SITE_PORT}`;
const NOTE_B = 'LOCALB-88 是本店老客优惠码';
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m8-sitenav-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PAGE_A_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>起点站点A</title></head>
<body><h1>起点站点A</h1><p>这是起点页面。</p></body></html>`;
const PAGE_B_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>目标站点B</title></head>
<body><h1>目标站点B</h1><p>这是目标站点页面，结账时可使用老客优惠码。</p></body></html>`;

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
        const allUser = messages.filter((m) => m.role === 'user')
            .map((m) => String(m.content || '')).join('\n');
        const tools = messages.filter((m) => m.role === 'tool');
        const reply = (msg) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-sitenav', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop',
                                             message: msg}]}));
        };
        if (allUser.includes('创建站点B记忆')) {
          if (tools.length === 0) {
            reply({role: 'assistant', content: '', tool_calls: [{
              id: 'tk-mk-open-b', type: 'function',
              function: {name: 'open_url', arguments: JSON.stringify({url: PAGE_B})},
            }]});
            return;
          }
          if (tools.length === 1) {
            reply({role: 'assistant', content: '', tool_calls: [{
              id: 'tk-mk-note', type: 'function',
              function: {name: 'remember_site_note', arguments: JSON.stringify({note: NOTE_B})},
            }]});
            return;
          }
          reply({role: 'assistant', content: '已记住 B 站点优惠码。'});
          return;
        }
        if (tools.length === 0) {
          reply({role: 'assistant', content: '', tool_calls: [{
            id: 'tk-open-b', type: 'function',
            function: {name: 'open_url', arguments: JSON.stringify({url: PAGE_B})},
          }]});
          return;
        }
        if (tools.length === 1) {
          reply({role: 'assistant', content: '', tool_calls: [{
            id: 'tk-read-b', type: 'function',
            function: {name: 'read_page', arguments: '{}'},
          }]});
          return;
        }
        const seen = (system.match(/LOCALB-88/g) || []).length;
        reply({role: 'assistant',
               content: '到达 B 后使用优惠码：' + (system.includes(NOTE_B) ? 'LOCALB-88' : '没有站点记忆') +
                        '（出现 ' + seen + ' 次）'});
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
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    error: txt('#error'),
    trace: txt('#trace'),
    notes: txt('#site-notes-list'),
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

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const calls = [];
  const llm = await startLlm(calls);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-sitenav-'));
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-sitenav',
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

    // 1) Task 1: save a note for origin B (open B, then remember_site_note).
    await submit('创建站点B记忆：打开 B 站并记住优惠码');
    let snap = await waitUi(ac, (s) => (s.conclusion || '').includes('已记住 B 站点优惠码') &&
        s.status === '已完成', 25000);
    const noteSaved = (snap.notes || '').includes('localhost:' + SITE_PORT) &&
        (snap.trace || '').includes('已记住站点记忆');

    // Put every normal page tab back on origin A, so task 2 starts on A.
    const targets = await (await fetch(`${D}/json/list`)).json();
    for (const t of targets) {
      if (t.type !== 'page' || (t.url || '').startsWith('chrome://')) continue;
      const pc = new Cdp(t.webSocketDebuggerUrl);
      await pc.open();
      await pc.send('Page.navigate', {url: PAGE_A});
      pc.close();
    }
    await sleep(900);
    const callsBeforeTask2 = calls.length;
    const sys = (i) => String(((calls[i] || {}).messages || []).find((m) => m.role === 'system')?.content || '');
    const countIn = (s, sub) => (s.split(sub).length - 1);

    // 2) Task 2 starts on origin A (no notes).
    await submit('跨站优惠任务：先打开目标站点 B 的页面，再读出结账优惠码。');
    snap = await waitUi(ac, (s) => (s.conclusion || '').includes('到达 B 后使用优惠码') &&
        s.status === '已完成', 25000);
    const t2 = calls.slice(callsBeforeTask2);

    check('task 1 saved a note for origin B (chip + trace 已记住站点记忆)',
          noteSaved, JSON.stringify({notes: (snap.notes || '').slice(0, 50)}));
    check('task 2 starts on origin A — the first model request carries no site-memory block for origin B',
          t2.length >= 3 && !sys(callsBeforeTask2).includes(NOTE_B) &&
          !sys(callsBeforeTask2).includes('补充注入'),
          JSON.stringify({calls: t2.length, firstHasNote: sys(callsBeforeTask2).includes(NOTE_B)}));
    check('after the task navigates to origin B, the very next model request injects B\'s saved note into the system prompt',
          sys(callsBeforeTask2 + 1).includes('浏览器按当前页面来源 ' + ORIGIN_B) &&
          sys(callsBeforeTask2 + 1).includes(NOTE_B) && sys(callsBeforeTask2 + 1).includes('补充注入') &&
          countIn(sys(callsBeforeTask2 + 1), 'LOCALB-88') === 1,
          JSON.stringify({hasOrigin: sys(callsBeforeTask2 + 1).includes('浏览器按当前页面来源 ' + ORIGIN_B),
                          hasNote: sys(callsBeforeTask2 + 1).includes(NOTE_B),
                          once: countIn(sys(callsBeforeTask2 + 1), 'LOCALB-88')}));
    check('the note is injected only once per origin — later requests in the same task still contain it exactly once',
          t2.length >= 3 && sys(callsBeforeTask2 + 2).includes(NOTE_B) &&
          sys(callsBeforeTask2 + 2).includes('补充注入') &&
          countIn(sys(callsBeforeTask2 + 2), 'LOCALB-88') === 1,
          JSON.stringify({count: countIn(sys(callsBeforeTask2 + 2), 'LOCALB-88')}));
    check('the panel trace records 「带入站点记忆（页面导航后）」 with origin B / 1 条 and the conclusion uses the note',
          (snap.trace || '').includes('带入站点记忆（页面导航后）') &&
          (snap.trace || '').includes(ORIGIN_B) &&
          (snap.trace || '').includes('1 条本机站点记忆') &&
          (snap.conclusion || '').includes('LOCALB-88') &&
          !(snap.error || ''),
          JSON.stringify({conclusion: (snap.conclusion || '').slice(0, 60),
                          traceOk: (snap.trace || '').includes('带入站点记忆（页面导航后）')}));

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
  console.error('[m8-sitenav-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
