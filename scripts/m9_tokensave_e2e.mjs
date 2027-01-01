#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Token-saving E2E (0.31.2):
//   - read_page dedup: an identical full-page read right after the previous one
//     returns a tiny {unchanged:true} stub (no page marker, note mentions
//     force=true) instead of re-sending the whole snapshot;
//   - read_page force:true bypasses dedup and returns the full snapshot again;
//   - context compaction now produces a structured short summary (title=/url=
//     prefix + JSON with elements_count/text preview) instead of cutting raw
//     JSON at 240 bytes, and the compressed old result no longer carries the
//     page tail marker while the latest result stays full.
//
// Usage: node scripts/m9_tokensave_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m9_tokensave_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19062;
const LLM_PORT = 19063;
const DEBUG_PORT = 19832;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/big.html`;
const COMPACT_MARK = '较早的工具结果已压缩';
const TOKEN_MARK = 'TOKEN_SAVE_PAGE_TAIL_MARKER';

const log = (...args) => console.log('[m9-tokensave-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const BIG_TEXT = '这是用于节省上下文测试的长文本内容。'.repeat(220);
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>节省Token测试页</title></head>
<body><h1>节省Token测试页</h1><p id="big">${BIG_TEXT}${TOKEN_MARK}</p><p id="tail">页面尾部</p></body></html>`;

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
        const tools = messages.filter((m) => m.role === 'tool');
        const reply = (msg) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-tokensave', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop',
                                             message: msg}]}));
        };
        const callRead = (args) => reply({role: 'assistant', content: '', tool_calls: [{
          id: 'tk-read-' + (tools.length + 1), type: 'function',
          function: {name: 'read_page', arguments: JSON.stringify(args)},
        }]});
        if (tools.length === 0) { callRead({}); return; }
        if (tools.length === 1) { callRead({}); return; }              // identical -> dedup
        if (tools.length === 2) { callRead({force: true}); return; }   // bypass dedup
        if (tools.length === 3) { callRead({max_chars: 5000}); return; }  // different args -> full
        reply({role: 'assistant', content: '节省Token测试完成。'});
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m9-tokensave-'));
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-tokensave',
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
      el.value = ${JSON.stringify('节省Token测试：反复读取当前页面')};
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.getElementById('start').click();
      return true;
    })()`);
    const snap = await waitUi(ac, (s) => s.status === '已完成' || s.status.includes('失败'));
    const toolsOf = (i) => ((calls[i] || {}).messages || []).filter((m) => m.role === 'tool');
    const toolText = (m) => String(m.content || '');
    const lastToolOf = (i) => {
      const list = toolsOf(i);
      return list.length ? toolText(list[list.length - 1]) : '';
    };

    const first = lastToolOf(1);
    check('first read_page returns the full snapshot',
          calls.length >= 5 && first.includes(TOKEN_MARK) && first.length > 1500 &&
          !first.includes(COMPACT_MARK),
          JSON.stringify({bytes: first.length}));

    const second = lastToolOf(2);
    const compressedFirst = toolsOf(2).length ? toolText(toolsOf(2)[0]) : '';
    check('identical read_page returns a tiny unchanged stub (no page marker, points to force=true)',
          second.includes('"unchanged":true') && second.length < 700 &&
          !second.includes(TOKEN_MARK) && second.includes('force=true') &&
          second.includes('since_step'),
          JSON.stringify({bytes: second.length, sample: second.slice(0, 180)}));
    check('older oversized tool result is compacted into a structured summary (title=/url= + elements_count) without the tail marker',
          compressedFirst.includes(COMPACT_MARK) &&
          compressedFirst.includes('title=') &&
          compressedFirst.includes('elements_count') &&
          !compressedFirst.includes(TOKEN_MARK) &&
          compressedFirst.length < 800,
          JSON.stringify({bytes: compressedFirst.length, sample: compressedFirst.slice(0, 220)}));

    const forced = lastToolOf(3);
    check('read_page force:true bypasses dedup and returns the full snapshot again',
          forced.includes(TOKEN_MARK) && forced.length > 1500 &&
          !forced.includes('"unchanged":true'),
          JSON.stringify({bytes: forced.length}));

    const lastCall = calls.length - 1;
    const finalLast = lastToolOf(lastCall);
    check('different max_chars also bypasses dedup, task finishes normally and trace records compaction',
          snap.status === '已完成' && snap.conclusion.includes('节省Token测试完成。') &&
          finalLast.includes(TOKEN_MARK) && finalLast.length > 1500 &&
          snap.trace.includes('上下文已压缩') && snap.trace.includes('已压到约'),
          JSON.stringify({status: snap.status, bytes: finalLast.length,
                          conclusion: snap.conclusion}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m9-tokensave-e2e] ERROR', e && e.stack ? e.stack : e);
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
