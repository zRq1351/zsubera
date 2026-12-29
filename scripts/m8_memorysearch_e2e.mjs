#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Memory search tool search_memory (Unreleased) E2E:
//   - Task 1 saves a global note (remember_global_note) and a site note
//     (remember_site_note for the controlled page origin), then concludes with
//     a conclusion containing 27Q / 黑色款 / 预算 (archived to history);
//   - Task 2 calls search_memory twice (fake LLM):
//       query "27Q 黑色款" → matches the site note (type=site, origin, note) and
//         the archived history (type=history, conclusion), but not the global
//         note (global_count=0, site_count=1, history_count>=1);
//       query "预算" → matches the global note (type=global, note) and the
//         archived history, but not the site note (global_count=1, site_count=0,
//         history_count>=1);
//     both results include ok/query/count/matches/scanned counts;
//   - tools list and system prompt expose search_memory (23)).
//
// Usage: node scripts/m8_memorysearch_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_memorysearch_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19100;
const LLM_PORT = 19101;
const DEBUG_PORT = 19661;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const GLOBAL_NOTE = '长期偏好：回答先给一句话结论，预算 500 元';
const SITE_NOTE = '型号偏好：27Q 显示器只看黑色款';

const log = (...args) => console.log('[m8-memorysearch-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>记忆检索测试页</title></head>
<body><h1>记忆检索测试页</h1><p>一个普通测试页面。</p></body></html>`;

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
        if (allUser.includes('记住全局和站点偏好测试')) kind = 'seed';
        else if (allUser.includes('检索记忆测试')) kind = 'search';
        counters[kind] = (counters[kind] || 0) + 1;
        const n = counters[kind];
        calls.push({kind, n, body: parsed});
        await sleep(50);
        const reply = (message, finish = 'stop') => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: `cmpl-memsearch-${kind}-${n}`, object: 'chat.completion',
              choices: [{index: 0, finish_reason: finish, message}],
              usage: {prompt_tokens: 45, completion_tokens: 10, total_tokens: 55}}));
        };
        const toolCall = (id, name, argsObj) => reply({
          role: 'assistant', content: '',
          tool_calls: [{id, type: 'function',
              function: {name, arguments: JSON.stringify(argsObj)}}],
        }, 'tool_calls');
        if (kind === 'seed') {
          if (n === 1) { toolCall('call_g', 'remember_global_note', {note: GLOBAL_NOTE}); return; }
          if (n === 2) { toolCall('call_s', 'remember_site_note', {note: SITE_NOTE}); return; }
          reply({role: 'assistant', content: '已记录 27Q 显示器 预算 与 黑色款 偏好。'});
          return;
        }
        if (kind === 'search') {
          if (n === 1) { toolCall('call_ms_1', 'search_memory', {query: '27Q 黑色款'}); return; }
          if (n === 2) { toolCall('call_ms_2', 'search_memory', {query: '预算'}); return; }
          reply({role: 'assistant', content: '记忆检索完成。'});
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
  return {status: txt('#status'), conclusion: txt('#conclusion'), error: txt('#error'), trace: txt('#trace')};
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

function findToolResult(body, toolCallId) {
  const msgs = (body && body.messages) || [];
  const m = msgs.find((x) => x.role === 'tool' && x.tool_call_id === toolCallId);
  if (!m) return null;
  try { return JSON.parse(m.content); } catch (e) { return {raw: m.content}; }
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-memorysearch-'));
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-memorysearch',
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

    // Task 1: seed global note, site note and archived history.
    await submit('记住全局和站点偏好测试：请记住我的偏好');
    let snap = await waitUi(ac, (s) => s.status === '已完成' || s.status === '失败', 25000);
    const seed = calls.filter((c) => c.kind === 'seed');
    let globalFile = null, siteFile = null;
    for (let i = 0; i < 30; i++) {
      globalFile = findFile(userDataDir, 'zsubera-agent-global-notes.json');
      siteFile = findFile(userDataDir, 'zsubera-agent-site-notes.json');
      if (globalFile && siteFile &&
          fs.readFileSync(globalFile, 'utf8').includes(GLOBAL_NOTE) &&
          fs.readFileSync(siteFile, 'utf8').includes(SITE_NOTE)) break;
      await sleep(150);
    }
    check('Task 1 saves the global note (remember_global_note) and site note (remember_site_note) and archives the conclusion',
          snap.status === '已完成' &&
          (snap.conclusion || '').includes('已记录 27Q 显示器 预算 与 黑色款 偏好。') &&
          seed.length === 3 &&
          globalFile && fs.readFileSync(globalFile, 'utf8').includes(GLOBAL_NOTE) &&
          siteFile && fs.readFileSync(siteFile, 'utf8').includes(SITE_NOTE),
          JSON.stringify({status: snap.status, calls: seed.length, globalFile: Boolean(globalFile), siteFile: Boolean(siteFile)}));

    // Task 2: two search_memory calls.
    await submit('检索记忆测试：我之前说过什么偏好？');
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status === '失败', 25000);
    const search = calls.filter((c) => c.kind === 'search');
    const req1 = search[0] && search[0].body;
    const tools = req1 && Array.isArray(req1.tools) ?
        req1.tools.map((t) => t.function && t.function.name) : [];
    const sys = req1 ? String(((req1.messages || []).find((m) => m.role === 'system') || {}).content || '') : '';
    const res1 = search[1] ? findToolResult(search[1].body, 'call_ms_1') : null;
    const res2 = search[2] ? findToolResult(search[2].body, 'call_ms_2') : null;
    const tr = snap.trace || '';
    const origin = `http://127.0.0.1:${SITE_PORT}`;
    const r1Site = res1 && (res1.matches || []).find((m) => m.type === 'site');
    const r1Hist = res1 && (res1.matches || []).find((m) => m.type === 'history');
    const r1Global = res1 && (res1.matches || []).find((m) => m.type === 'global');
    check('Task 2 exposes search_memory in tools + system prompt (23)) and query "27Q 黑色款" returns the site note + archived history but not the global note',
          snap.status === '已完成' && (snap.conclusion || '').includes('记忆检索完成。') &&
          search.length === 3 && tools.includes('search_memory') &&
          sys.includes('23) search_memory') &&
          tr.includes('搜索本机记忆：27Q 黑色款') &&
          res1 && res1.ok === true && res1.query === '27Q 黑色款' &&
          res1.site_count === 1 && res1.history_count >= 1 && res1.global_count === 0 &&
          res1.count === (res1.matches || []).length &&
          !r1Global && r1Site && r1Site.origin === origin &&
          String(r1Site.note || '').includes('27Q 显示器只看黑色款') &&
          r1Hist && String(r1Hist.conclusion || '').includes('黑色款') &&
          String(r1Hist.intent || '').includes('记住全局和站点偏好测试'),
          JSON.stringify({status: snap.status, calls: search.length, hasTool: tools.includes('search_memory'),
                          res1: res1 && {query: res1.query, count: res1.count, global: res1.global_count,
                                         site: res1.site_count, hist: res1.history_count}}));

    const r2Global = res2 && (res2.matches || []).find((m) => m.type === 'global');
    const r2Hist = res2 && (res2.matches || []).find((m) => m.type === 'history');
    const r2Site = res2 && (res2.matches || []).find((m) => m.type === 'site');
    check('query "预算" returns the global note + archived history but not the site note, with scanned counts for all three stores',
          res2 && res2.ok === true && res2.query === '预算' &&
          res2.global_count === 1 && res2.site_count === 0 && res2.history_count >= 1 &&
          res2.count === (res2.matches || []).length &&
          !r2Site && r2Global && String(r2Global.note || '').includes('预算 500 元') &&
          r2Hist && String(r2Hist.conclusion || '').includes('预算') &&
          res2.scanned && res2.scanned.global_notes === 1 &&
          res2.scanned.site_notes === 1 && res2.scanned.history >= 1 &&
          tr.includes('搜索本机记忆：预算') && tr.includes('search_memory 成功'),
          JSON.stringify({res2: res2 && {query: res2.query, count: res2.count, global: res2.global_count,
                                         site: res2.site_count, hist: res2.history_count, scanned: res2.scanned}}));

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
  console.error('[m8-memorysearch-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
