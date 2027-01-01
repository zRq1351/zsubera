#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Context budget compaction (Unreleased) E2E:
//   - chrome is launched with ZSUBERA_CONTEXT_CHAR_LIMIT=20000 and a page
//     whose read_page result is ~14 KB with CTX_BIG_PAGE_MARKER at the end;
//   - the fake model calls read_page four times; before each model request the
//     service compacts earlier tool results when the conversation exceeds the
//     limit, so:
//       * the 2nd request (1 tool result, still latest) carries it in full;
//       * the 3rd request (2 tool results) has the earliest tool result
//         replaced by a short summary (「较早的工具结果已压缩」) without the
//         page marker, its role is still tool and its tool_call_id is kept,
//         while the latest tool result is untouched and still has the marker;
//       * the final request (4 tool results) has at least 2 compressed old
//         results, the latest one still full, the system prompt carries the
//         context note exactly once and the intent is intact;
//     the model confirms 「上下文压缩完成：压缩N条/最新完整true」 and the trace
//     contains 「上下文已压缩」 with the threshold in its detail.
//
// Usage: node scripts/m8_contextpack_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_contextpack_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19006;
const LLM_PORT = 19007;
const DEBUG_PORT = 19640;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/big.html`;
const COMPACT_MARK = '较早的工具结果已压缩';

const log = (...args) => console.log('[m8-contextpack-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const BIG_TEXT = '这是用于上下文压缩测试的长文本内容。'.repeat(220);
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>上下文压缩测试页</title></head>
<body><h1>上下文压缩测试页</h1><p id="big">${BIG_TEXT}</p><p id="tail">页面尾部</p></body></html>`;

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
      req.on('end', async () => {
        let parsed = {};
        try { parsed = JSON.parse(body); } catch (e) {}
        calls.push(parsed);
        const messages = parsed.messages || [];
        const system = String((messages.find((m) => m.role === 'system') || {}).content || '');
        const tools = messages.filter((m) => m.role === 'tool');
        const toolText = (m) => String(m.content || '');
        const reply = (msg) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-contextpack', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop',
                                             message: msg}]}));
        };
        await sleep(100);
        if (tools.length < 4) {
          reply({role: 'assistant', content: '', tool_calls: [{
            id: 'tk-read-' + (tools.length + 1), type: 'function',
            // force:true bypasses read_page "unchanged" dedup so this test can
            // exercise context compaction with four identical full snapshots.
            function: {name: 'read_page', arguments: JSON.stringify({force: true})},
          }]});
          return;
        }
        const latest = toolText(tools[tools.length - 1]);
        const compressed = tools.filter((m) => toolText(m).includes(COMPACT_MARK)).length;
        const noteCount = (system.split('（上下文管理：').length - 1);
        const latestFull = !latest.includes(COMPACT_MARK) && latest.length > 1500;
        const userText = messages.filter((m) => m.role === 'user')
            .map((m) => String(m.content || '')).join('\n');
        const ok = compressed >= 2 && latestFull && noteCount === 1 &&
            userText.includes('上下文压缩测试');
        reply({role: 'assistant', content: ok
            ? `上下文压缩完成：压缩${compressed}条/最新完整true`
            : `上下文压缩异常：压缩${compressed}条/最新完整${latestFull}/备注${noteCount}`});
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

async function waitUi(cdp, pred, timeoutMs = 25000, stepMs = 120) {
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-contextpack-'));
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-contextpack',
      ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
      ZSUBERA_NO_SHELL_OPEN: '1',
      ZSUBERA_CONTEXT_CHAR_LIMIT: '20000',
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

    await ac.ev(`(() => {
      const el = document.getElementById('intent');
      el.value = ${JSON.stringify('上下文压缩测试：反复读取页面并汇报')};
      el.dispatchEvent(new Event('input', {bubbles: true}));
      return true;
    })()`);
    await ac.ev(`(() => { document.getElementById('start').click(); return true; })()`);
    const snap = await waitUi(ac, (s) => s.status === '已完成' || s.status === '失败', 30000);

    const toolsOf = (i) => ((calls[i] || {}).messages || []).filter((m) => m.role === 'tool');
    const toolText = (m) => String(m.content || '');
    const systemOf = (i) => String(((calls[i] || {}).messages || []).find((m) => m.role === 'system')?.content || '');
    const r1 = toolsOf(1);
    check('the latest tool result is always sent in full (large snapshot kept, no compaction marker) before the limit forces older ones out',
          calls.length >= 5 && r1.length === 1 &&
          toolText(r1[0]).length > 1500 && !toolText(r1[0]).includes(COMPACT_MARK),
          JSON.stringify({calls: calls.length, r1Tools: r1.length,
                          bytes: r1[0] ? toolText(r1[0]).length : 0}));

    const r2 = toolsOf(2);
    const r2First = r2[0] ? toolText(r2[0]) : '';
    const r2Last = r2[1] ? toolText(r2[1]) : '';
    check('once over the limit the earliest tool result is replaced by a short structured summary (title/url + JSON fields, tool_call_id kept) while the latest one stays full',
          r2.length === 2 && r2First.includes(COMPACT_MARK) && r2First.includes('如需精确内容请重新读取页面') &&
          r2First.length < 800 && r2First.includes('title=') &&
          r2First.includes('elements_count') &&
          Boolean(r2[0].tool_call_id) && String(r2[0].role) === 'tool' &&
          r2Last.length > 1500 && !r2Last.includes(COMPACT_MARK),
          JSON.stringify({firstCompressed: r2First.includes(COMPACT_MARK), firstBytes: r2First.length,
                          structured: r2First.includes('elements_count'),
                          lastBytes: r2Last.length, callId: r2[0] && r2[0].tool_call_id}));

    const last = calls.length - 1;
    const rf = toolsOf(last);
    const compressed = rf.filter((m) => toolText(m).includes(COMPACT_MARK)).length;
    const latestText = rf.length ? toolText(rf[rf.length - 1]) : '';
    const sys = systemOf(last);
    const noteCount = sys.split('（上下文管理：').length - 1;
    const finalUser = ((calls[last] || {}).messages || [])
        .filter((m) => m.role === 'user').map((m) => String(m.content || '')).join('\n');
    check('at the final request at least 2 old tool results are compressed, the latest stays full, and the system prompt has the context note exactly once with the intent intact',
          compressed >= 2 && latestText.length > 1500 && !latestText.includes(COMPACT_MARK) &&
          noteCount === 1 && finalUser.includes('上下文压缩测试') &&
          rf.slice(0, -1).every((m) => toolText(m).includes(COMPACT_MARK)),
          JSON.stringify({tools: rf.length, compressed, noteCount,
                          latestBytes: latestText.length, latestFull: !latestText.includes(COMPACT_MARK)}));

    check('the model answers 「上下文压缩完成：压缩N条/最新完整true」 and the trace records 「上下文已压缩」 with 节省…字节 and 超过上下文阈值',
          snap.status === '已完成' && !(snap.error || '') &&
          /上下文压缩完成：压缩\d+条\/最新完整true/.test(snap.conclusion || '') &&
          (snap.trace || '').includes('上下文已压缩') &&
          (snap.trace || '').includes('节省约') && (snap.trace || '').includes('超过上下文阈值'),
          JSON.stringify({conclusion: (snap.conclusion || '').slice(0, 50), error: (snap.error || '').slice(0, 60),
                          trace: (snap.trace || '').includes('上下文已压缩')}));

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
  console.error('[m8-contextpack-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
