#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Heavy / slow-resource page E2E:
//   A page whose DOM is ready quickly but which keeps a subresource pending
//   forever (so the browser's load event never fires) must still let
//   open_url() complete promptly once the main frame has DOMContentLoaded +
//   readable content, instead of waiting for the load event or timing out.
//
// Usage: node scripts/m8_slowload_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_slowload_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18920;
const LLM_PORT = 18921;
const DEBUG_PORT = 19581;
const SLOW_URL = `http://127.0.0.1:${SITE_PORT}/slow.html`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m8-slowload-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function startSite() {
  return new Promise((resolve) => {
    const sockets = new Set();
    const s = http.createServer((req, res) => {
      if (req.url.startsWith('/hang.png')) {
        // Keep the connection open forever: the load event never fires.
        sockets.add(res);
        return;
      }
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>慢加载测试页</title></head>
<body><h1>慢加载测试页</h1><p>页面正文已就绪：Zsubera 慢资源测试内容。</p>
<img src="/hang.png" alt="never-loads"></body></html>`);
    });
    s.on('connection', (sock) => {
      sockets.add(sock);
      sock.on('close', () => sockets.delete(sock));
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
        const toolMsgs = messages.filter((m) => m.role === 'tool');
        const reply = (msg) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-slowload', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop',
                                             message: msg}]}));
        };
        if (toolMsgs.length === 0) {
          return reply({
            role: 'assistant', content: '',
            tool_calls: [{id: 'slow-1', type: 'function',
                          function: {name: 'open_url',
                                     arguments: JSON.stringify({url: SLOW_URL})}}],
          });
        }
        const result = String(toolMsgs[toolMsgs.length - 1].content || '');
        if (result.includes('慢加载测试页') && result.includes('慢资源测试内容')) {
          reply({role: 'assistant',
                 content: '已成功读取慢加载测试页：页面标题为「慢加载测试页」，正文包含「Zsubera 慢资源测试内容」，尽管页面仍有资源未加载完成。'});
        } else {
          reply({role: 'assistant', content: '未能读取慢加载页面内容：' + result.slice(0, 120)});
        }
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
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    startDisabled: !!document.querySelector('#start').disabled,
    traces: Array.from(document.querySelectorAll('#trace li')).map((li) => (li.textContent || '').trim()),
  };
})()`;

async function waitUi(cdp, pred, timeoutMs = 20000, stepMs = 120) {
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-slowload-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, 'about:blank',
  ], {
    env: {
      ...env,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'e2e-test-key', ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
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
    const tabRes = await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'});
    const tab = await tabRes.json();
    await sleep(700);
    const ac = new Cdp(tab.webSocketDebuggerUrl);
    await ac.open();
    cds.push(ac);
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await ac.ev(`Boolean(document.querySelector('#intent')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('agent UI not ready');

    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    const t0 = Date.now();
    await ac.ev(`(() => {
      const el = document.querySelector('#intent');
      el.value = '慢加载任务：打开慢加载测试页并读取正文';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#start').click();
      return true;
    })()`);
    const snap = await waitUi(ac, (s) => s.status === '已完成' && s.startDisabled === false,
                              25000);
    const ms = Date.now() - t0;
    check('open_url completes on DOMContentLoaded even when load never fires',
          snap.status === '已完成' && snap.conclusion.includes('慢加载测试页') &&
          snap.conclusion.includes('慢资源测试内容'),
          JSON.stringify({ms, status: snap.status, conclusion: snap.conclusion.slice(0, 80)}));
    check('slow-load navigation finishes well before the 25s navigate timeout',
          ms < 12000, JSON.stringify({ms}));
    check('trace shows open_url succeeded without a navigation timeout error',
          snap.traces.some((t) => /open_url 成功/.test(t)) &&
          !snap.traces.some((t) => /navigation timed out/.test(t)),
          JSON.stringify(snap.traces.filter((t) => /open_url|navigation/.test(t)).slice(0, 3).map((t) => t.slice(0, 70))));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m8-slowload-e2e] ERROR', e);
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
