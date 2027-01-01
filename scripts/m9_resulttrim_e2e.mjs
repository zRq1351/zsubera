#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Tool result trimming E2E (0.31.4):
//   - read_page omits optional empty/false fields (has_more_text /
//     next_text_offset / elements_truncated / elements_total / iframes);
//   - read_page returns at most 20 elements by default with
//     elements_truncated:true + elements_total, and max_elements:80 returns
//     all of them (no truncation fields);
//   - fill on verified success echoes only a 240-char preview (+ *_truncated)
//     for value / editor_text, while a mismatch keeps the full readback;
//   - read_element still returns the full 400-char value (escape hatch).
//
// Usage: node scripts/m9_resulttrim_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m9_resulttrim_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19102;
const LLM_PORT = 19103;
const DEBUG_PORT = 19872;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const LONG_VALUE = 'L'.repeat(400);
const BAD_VALUE = '被页面重置_'.repeat(60);   // 360 chars

const log = (...args) => console.log('[m9-resulttrim-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const buttons = Array.from({length: 30}, (_, i) =>
    `<button id="b${i + 1}">按钮${i + 1}</button>`).join('');
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>结果精简测试页</title></head>
<body><h1>结果精简测试页</h1>
<input id="longf"><input id="stubborn">
${buttons}
<p>短文本页面，没有 iframe，没有更多分页。</p>
<script>
var bad = ${JSON.stringify(BAD_VALUE)};
document.getElementById('stubborn').addEventListener('input', function() {
  this.value = bad;
});
</script>
</body></html>`;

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
          res.end(JSON.stringify({id: 'cmpl-resulttrim', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop',
                                             message: msg}]}));
        };
        const call = (name, args) => reply({role: 'assistant', content: '', tool_calls: [{
          id: 'tk-' + tools.length + '-' + name, type: 'function',
          function: {name, arguments: JSON.stringify(args)},
        }]});
        switch (tools.length) {
          case 0: call('read_page', {max_chars: 5000}); return;
          case 1: call('read_page', {max_chars: 5000, max_elements: 80}); return;
          case 2: call('fill', {selector: '#longf', value: LONG_VALUE}); return;
          case 3: call('read_element', {selector: '#longf'}); return;
          case 4: call('fill', {selector: '#stubborn', value: '新值'}); return;
          default: reply({role: 'assistant', content: '结果精简测试完成。'});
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
  return {status: txt('#status'), conclusion: txt('#conclusion')};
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

function toolJsonList(calls) {
  const contents = calls.flatMap((c) => (c.messages || []))
      .filter((m) => m.role === 'tool')
      .map((m) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content));
  const out = [];
  for (const text of contents) {
    const i = text.indexOf('{');
    if (i < 0) continue;
    try { out.push(JSON.parse(text.slice(i))); } catch (e) {}
  }
  return out;
}

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const calls = [];
  const llm = await startLlm(calls);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m9-resulttrim-'));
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-resulttrim',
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

    await ac.ev(`(() => {
      const el = document.getElementById('intent');
      el.value = ${JSON.stringify('结果精简测试：读取页面、填写长文本并回读')};
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.getElementById('start').click();
      return true;
    })()`);
    const snap = await waitUi(ac, (s) => s.status === '已完成' || s.status.includes('失败'));
    const list = toolJsonList(calls);

    const readDefault = list.find((r) => r && Array.isArray(r.elements) &&
        r.elements.length === 20 && r.elements_truncated === true);
    const readAll = list.find((r) => r && Array.isArray(r.elements) &&
        r.elements.length >= 30);
    check('read_page omits optional false/empty fields (has_more_text/next_text_offset/elements_truncated/iframes)',
          !!readAll && !('has_more_text' in readAll) && !('next_text_offset' in readAll) &&
          !('elements_truncated' in readAll) && !('iframes' in readAll) &&
          typeof readAll.text === 'string' && readAll.hasOwnProperty('elements'),
          JSON.stringify({keys: readAll ? Object.keys(readAll) : []}));

    check('read_page defaults to 20 elements with elements_truncated/elements_total, max_elements=80 returns all',
          !!readDefault && readDefault.elements.length === 20 &&
          Number(readDefault.elements_total) >= 30 &&
          !!readAll && readAll.elements.length >= 30 &&
          !('elements_truncated' in readAll) && !('elements_total' in readAll),
          JSON.stringify({defaultCount: readDefault && readDefault.elements.length,
                          total: readDefault && readDefault.elements_total,
                          all: readAll && readAll.elements.length}));

    const fillOk = list.find((r) => r && r.filled === true && r.verified === true &&
        r.selector === '#longf');
    check('fill verified success echoes a 240-char preview (+ value_truncated) with full value_chars',
          !!fillOk && fillOk.match === 'exact' &&
          fillOk.value === LONG_VALUE.slice(0, 240) + '…' &&
          fillOk.value.length === 241 && fillOk.value_truncated === true &&
          fillOk.value_chars === LONG_VALUE.length &&
          !('editor_text' in fillOk),
          JSON.stringify({match: fillOk && fillOk.match, len: fillOk && fillOk.value && fillOk.value.length,
                          chars: fillOk && fillOk.value_chars, truncated: fillOk && fillOk.value_truncated}));

    const fillBad = list.find((r) => r && r.filled === true && r.verified === false &&
        r.selector === '#stubborn');
    check('fill mismatch keeps the full readback for debugging',
          !!fillBad && fillBad.match === 'mismatch' &&
          fillBad.value === BAD_VALUE && fillBad.value.length > 300 &&
          !fillBad.value_truncated,
          JSON.stringify({match: fillBad && fillBad.match,
                          len: fillBad && fillBad.value && fillBad.value.length}));

    const readElem = list.find((r) => r && !r.filled &&
        typeof r.value === 'string' && r.value_chars === LONG_VALUE.length &&
        r.selector === '#longf');
    check('read_element still returns the full 400-char value on demand',
          !!readElem && readElem.value === LONG_VALUE &&
          readElem.value_chars === LONG_VALUE.length,
          JSON.stringify({len: readElem && readElem.value && readElem.value.length}));

    const allOk = checks.every((c) => c.ok) && snap.status === '已完成' &&
        snap.conclusion.includes('结果精简测试完成。');
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m9-resulttrim-e2e] ERROR', e && e.stack ? e.stack : e);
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
