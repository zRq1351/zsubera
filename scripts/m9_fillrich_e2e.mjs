#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Rich-editor fill E2E (0.30.10):
//   - A CodeMirror-style editor keeps its document outside the hidden
//     textarea proxy (`role=textbox`), so el.select() does not select the
//     document and a bare Input.insertText appends instead of replacing
//     (the LeetCode 70-step duplication loop). fill must send a real Ctrl+A
//     key event before inserting text so the editor's keymap selects all.
//   - Asserts on a simulated editor that the document is exactly replaced
//     (no duplicated class, no leftover template), that the editor observed
//     Ctrl+A, and that the printed textarea proxy was synced.
//   - Also checks plain <input> and contenteditable replacement still work.
//
// Usage: node scripts/m9_fillrich_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m9_fillrich_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18992;
const LLM_PORT = 18993;
const DEBUG_PORT = 19762;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m9-fillrich-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Single-line on purpose: CDP Input.insertText splits multiline text into
// several input events, which a toy editor mock cannot replay faithfully.
const CODE = 'class Solution { public int answer() { return 42; } }';

const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>富文本编辑器填充测试</title></head>
<body>
<h1>富文本编辑器填充测试</h1>
<input id="plain" value="旧内容">
<div id="cm-wrap"><textarea id="cm-input" role="textbox" aria-label="代码编辑器" spellcheck="false"></textarea></div>
<div id="ce" contenteditable="true">旧文本</div>
<pre id="doc-out"></pre>
<script>
(function() {
  var doc = 'class Solution {\\n    public int secondHighest(String s) {\\n        return -1;\\n    }\\n}';
  var ta = document.getElementById('cm-input');
  var selectingAll = false;
  var ctrlASeen = 0;
  // Hidden textarea proxy: mirrors only a fragment of the document, like
  // CodeMirror 5's input proxy (it never holds the full document state).
  function syncProxy() {
    ta.value = selectingAll ? doc : doc.slice(0, 24);
  }
  syncProxy();
  // Simulates a code editor keymap: trusted Ctrl+A selects all in the editor
  // document and mirrors that selection into the hidden textarea.
  document.addEventListener('keydown', function(e) {
    if (e.ctrlKey && (e.key === 'a' || e.key === 'A') &&
        (e.target === ta || (e.target && e.target.id === 'cm-input'))) {
      selectingAll = true;
      ctrlASeen++;
      e.preventDefault();
      syncProxy();
      try { ta.select(); } catch (err) {}
    }
  }, true);
  ta.addEventListener('input', function() {
    if (selectingAll) {
      doc = ta.value;
      selectingAll = false;
    } else {
      // No full selection: inserts at cursor, leaving old doc text behind.
      doc = doc + ta.value;
    }
    syncProxy();
    document.getElementById('doc-out').textContent = doc;
  });
  document.getElementById('doc-out').textContent = doc;
  window.__cmState = function() {
    return {doc: doc, proxy: ta.value, ctrlA: ctrlASeen};
  };
})();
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
        const allUserText = messages.filter((m) => m.role === 'user')
            .map((m) => String(m.content || '')).join('\n');
        const tools = messages.filter((m) => m.role === 'tool');
        const finish = (text) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-m9-fillrich',
            object: 'chat.completion',
            choices: [{
              index: 0,
              message: {role: 'assistant', content: text},
              finish_reason: 'stop',
            }],
          }));
        };
        const toolCall = (name, args, id) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-m9-fillrich',
            object: 'chat.completion',
            choices: [{
              index: 0,
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{
                  id: id, type: 'function',
                  function: {name: name, arguments: JSON.stringify(args)},
                }],
              },
              finish_reason: 'tool_calls',
            }],
          }));
        };
        if (allUserText.includes('富文本编辑器填充任务')) {
          if (tools.length === 0) {
            toolCall('fill', {selector: '#cm-input', value: CODE}, 'call_fill_cm');
          } else {
            finish('富文本填充完成。');
          }
          return;
        }
        if (allUserText.includes('普通输入框填充任务')) {
          if (tools.length < 1) {
            toolCall('fill', {selector: '#plain', value: '新内容'}, 'call_fill_plain');
          } else {
            finish('普通填充完成。');
          }
          return;
        }
        if (allUserText.includes('可编辑区域填充任务')) {
          if (tools.length < 1) {
            toolCall('fill', {selector: '#ce', value: '替换文本'}, 'call_fill_ce');
          } else {
            finish('可编辑填充完成。');
          }
          return;
        }
        finish('未知任务。');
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
      for (const {reject} of this.pending.values()) {
        reject(new Error('CDP websocket closed (browser exited or crashed)'));
      }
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
  close() { this.ws.close(); }
}

async function waitDebug() {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${D}/json/version`)).ok) return; } catch (e) {}
    await sleep(500);
  }
  throw new Error('DevTools endpoint did not come up');
}

async function findPageTarget() {
  for (let i = 0; i < 40; i++) {
    try {
      const list = await (await fetch(`${D}/json/list`)).json();
      const t = list.find((x) => x.type === 'page' && String(x.url || '').startsWith(PAGE_URL));
      if (t) return t;
    } catch (e) {}
    await sleep(250);
  }
  throw new Error('test page target not found');
}

const READ = `(() => {
  const txt = (s) => (document.querySelector(s) || {}).textContent || '';
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    trace: Array.from(document.querySelectorAll('#trace li')).map((li) => ({
      kind: (li.querySelector('.kind') || {}).textContent || '',
      title: (li.querySelector('summary span:last-child') || {}).textContent || '',
      detail: (li.querySelector('pre') || {}).textContent || '',
    })),
  };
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m9-fillrich-'));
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-fillrich',
      ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
      ZSUBERA_NO_SHELL_OPEN: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const chromeLogPath = path.join(os.tmpdir(), 'm9_fillrich_chrome.log');
  const chromeLog = fs.createWriteStream(chromeLogPath);
  chrome.stdout.pipe(chromeLog);
  chrome.stderr.pipe(chromeLog);
  const cds = [];
  let exitCode = 1;
  try {
    await waitDebug();
    await sleep(600);
    const pageTarget = await findPageTarget();
    const pc = new Cdp(pageTarget.webSocketDebuggerUrl);
    await pc.open();
    cds.push(pc);
    const tab = await (await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'})).json();
    await sleep(800);
    const ac = new Cdp(tab.webSocketDebuggerUrl);
    await ac.open();
    cds.push(ac);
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
      await ac.ev(`(() => {
        const el = document.getElementById('intent');
        el.value = ${JSON.stringify(intent)};
        el.dispatchEvent(new Event('input', {bubbles: true}));
        document.getElementById('start').click();
        return true;
      })()`);
    };

    // 1) Simulated CodeMirror editor: hidden textarea proxy + document state.
    const callsBefore1 = calls.length;
    await startTask('富文本编辑器填充任务：把代码编辑器里的模板替换为干净的解答');
    let snap = await waitUi(ac, (s) => s.status === '已完成' || s.status.includes('失败'));
    const cmState = await pc.ev(`JSON.stringify(window.__cmState())`);
    const cm = JSON.parse(cmState || '{}');
    const firstTaskCalls = calls.slice(callsBefore1);
    const tailCall = firstTaskCalls[firstTaskCalls.length - 1] || {};
    const toolMsg = (tailCall.messages || []).filter((m) => m.role === 'tool').pop();
    const toolResultText = toolMsg ? String(toolMsg.content || '') : '';
    const fillTrace = (snap ? snap.trace : []).find((t) => t.kind === 'result' && t.title.includes('fill'));
    check('rich-editor fill replaces the document instead of appending (no duplicated class)',
          !!snap && snap.status === '已完成' &&
          cm.doc === CODE &&
          (cm.doc.match(/class Solution/g) || []).length === 1 &&
          !cm.doc.includes('secondHighest') &&
          String(cm.proxy || '').startsWith('class Solution {'),
          JSON.stringify({status: snap && snap.status, cm: {doc: cm.doc && cm.doc.slice(0, 120), proxy: cm.proxy && cm.proxy.slice(0, 60), ctrlA: cm.ctrlA}}));
    check('fill delivers a trusted Ctrl+A key event to the editor before inserting text',
          Number(cm.ctrlA) >= 1, JSON.stringify({ctrlA: cm.ctrlA}));
    check('fill tool succeeds and reports the trusted insert result',
          toolResultText.includes('"filled":true') &&
          toolResultText.includes('"ok":true') &&
          !!fillTrace && fillTrace.detail.includes('"filled":true'),
          JSON.stringify({trace: fillTrace && fillTrace.detail.slice(0, 120)}));

    // 2) Plain input still replaced exactly.
    await startTask('普通输入框填充任务：把普通输入框的内容替换为新内容');
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status.includes('失败'));
    const plainState = await pc.ev(`JSON.stringify({value: document.querySelector('#plain').value})`);
    const plain = JSON.parse(plainState || '{}');
    check('plain input fill still replaces the whole value with Ctrl+A',
          !!snap && snap.status === '已完成' && plain.value === '新内容',
          JSON.stringify({status: snap && snap.status, plain}));

    // 3) contenteditable still replaced exactly.
    await startTask('可编辑区域填充任务：把可编辑区域的文本替换为替换文本');
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status.includes('失败'));
    const ceState = await pc.ev(`JSON.stringify({text: document.querySelector('#ce').textContent, cmDoc: window.__cmState().doc})`);
    const ce = JSON.parse(ceState || '{}');
    check('contenteditable fill still replaces its contents',
          !!snap && snap.status === '已完成' && ce.text === '替换文本' &&
          ce.cmDoc === CODE,
          JSON.stringify({status: snap && snap.status, ce}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m9-fillrich-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    for (const c of cds) { try { c.close(); } catch (e) {} }
    try { chrome.kill(); } catch (e) {}
    site.close();
    llm.close();
    await sleep(700);
    if (process.env.ZSUBERA_KEEP_TMP) {
      log('kept profile:', userDataDir);
    } else {
      try { fs.rmSync(userDataDir, {recursive: true, force: true, maxRetries: 3}); } catch (e) {}
    }
  }
  process.exit(exitCode);
}

main();
