#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Token usage statistics (Unreleased) E2E:
//   - Task 1: streamed SSE response ends with an empty-choices `usage` chunk
//     (prompt 120 / completion 30 / total 150). The request asks for
//     stream_options.include_usage=true. Panel shows 本次/会话 usage = 120/30.
//   - Task 2: two plain-JSON chat completions (fake endpoint ignores stream):
//     first returns a tool_call open_url + usage 100/20/120, second returns the
//     final answer + usage 80/10/90. Task usage accumulates to 180/30/210 while
//     session usage accumulates to 300/60/360.
//
// Usage: node scripts/m8_usagetokens_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_usagetokens_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19030;
const LLM_PORT = 19031;
const DEBUG_PORT = 19645;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;

const log = (...args) => console.log('[m8-usagetokens-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>用量测试页</title></head>
<body><h1>用量测试页</h1><p>一个小页面。</p></body></html>`;

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(PAGE_HTML);
    });
    s.listen(SITE_PORT, '127.0.0.1', () => resolve(s));
  });
}

function startLlm(calls, counts) {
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
        const messages = parsed.messages || [];
        const allUser = messages.filter((m) => m.role === 'user')
            .map((m) => String(m.content || '')).join('\n');
        let kind = 'other';
        if (allUser.includes('用量统计测试一')) kind = 'one';
        else if (allUser.includes('用量统计测试二')) kind = 'two';
        calls.push({kind, body: parsed});
        counts[kind] = (counts[kind] || 0) + 1;
        await sleep(60);
        const json = (obj) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify(obj));
        };
        if (kind === 'one') {
          // Streaming SSE with a trailing empty-choices usage chunk.
          res.writeHead(200, {'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache'});
          res.write('data: ' + JSON.stringify({id: 'cmpl-usage-1', object: 'chat.completion.chunk',
              choices: [{index: 0, delta: {content: '用量统计完成。'}, finish_reason: null}]}) + '\n\n');
          res.write('data: ' + JSON.stringify({id: 'cmpl-usage-1', object: 'chat.completion.chunk',
              choices: [{index: 0, delta: {}, finish_reason: 'stop'}]}) + '\n\n');
          res.write('data: ' + JSON.stringify({id: 'cmpl-usage-1', object: 'chat.completion.chunk',
              choices: [], usage: {prompt_tokens: 120, completion_tokens: 30, total_tokens: 150}}) + '\n\n');
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        if (kind === 'two') {
          if (counts[kind] === 1) {
            // Plain JSON (non-SSE) tool call + usage.
            json({id: 'cmpl-usage-2a', object: 'chat.completion',
                  choices: [{index: 0, finish_reason: 'tool_calls', message: {role: 'assistant', content: '',
                      tool_calls: [{id: 'call_usage_1', type: 'function', function: {
                          name: 'open_url', arguments: JSON.stringify({url: PAGE_URL})}}]}}],
                  usage: {prompt_tokens: 100, completion_tokens: 20, total_tokens: 120}});
            return;
          }
          json({id: 'cmpl-usage-2b', object: 'chat.completion',
                choices: [{index: 0, finish_reason: 'stop', message: {role: 'assistant', content: '用量累计完成。'}}],
                usage: {prompt_tokens: 80, completion_tokens: 10, total_tokens: 90}});
          return;
        }
        json({id: 'cmpl-usage-other', object: 'chat.completion',
              choices: [{index: 0, finish_reason: 'stop', message: {role: 'assistant', content: '默认完成。'}}]});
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
  return {status: txt('#status'), conclusion: txt('#conclusion'), error: txt('#error'),
          budgetText: txt('#budget-text'), usageText: txt('#usage-text'),
          usageHidden: q('#usage-text') ? q('#usage-text').hidden : true};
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

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const calls = [];
  const counts = {};
  const llm = await startLlm(calls, counts);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-usagetokens-'));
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-usagetokens',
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
      ready = await ac.ev(`Boolean(document.querySelector('#start')) && Boolean(document.querySelector('#usage-text')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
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

    // 1) SSE trailing usage chunk.
    await submit('用量统计测试一：流式响应返回用量');
    let snap = await waitUi(ac, (s) => s.status === '已完成' || s.status === '失败', 25000);
    const oneCalls = calls.filter((c) => c.kind === 'one');
    const streamOpt = oneCalls[0] && oneCalls[0].body.stream_options;
    check('streaming request asks for stream_options.include_usage and the trailing empty-choices usage chunk is parsed and displayed',
          snap.status === '已完成' && (snap.conclusion || '').includes('用量统计完成。') &&
          oneCalls.length === 1 && streamOpt && streamOpt.include_usage === true &&
          snap.usageHidden === false &&
          snap.usageText.includes('模型用量：本次 输入 120 / 输出 30 tokens（共 150）') &&
          snap.usageText.includes('会话累计 输入 120 / 输出 30 tokens（共 150）'),
          JSON.stringify({status: snap.status, streamOpt, usage: snap.usageText}));

    // 2) Two plain JSON completions on the streaming endpoint (non-SSE fallback)
    // with tool_call then final answer; per-task and session accumulation.
    await submit('用量统计测试二：工具调用后再总结');
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status === '失败', 25000);
    const twoCalls = calls.filter((c) => c.kind === 'two');
    check('non-SSE JSON usage is accumulated across a tool call (task 180/30/210, session 300/60/360) and shown in the budget row',
          snap.status === '已完成' && (snap.conclusion || '').includes('用量累计完成。') &&
          twoCalls.length === 2 &&
          snap.usageHidden === false &&
          snap.usageText.includes('本次 输入 180 / 输出 30 tokens（共 210）') &&
          snap.usageText.includes('会话累计 输入 300 / 输出 60 tokens（共 360）'),
          JSON.stringify({status: snap.status, calls: twoCalls.length, usage: snap.usageText}));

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
  console.error('[m8-usagetokens-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
