#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// upload(selector, path) tool E2E:
//   - attaching a local file always raises a human confirmation card that
//     shows the file path/size and the target control
//   - approving attaches the file to <input type=file>; the page's change
//     handler sees the file name/size and can read its content
//   - the tool result reports uploaded/path/files and is traceable
//   - rejecting leaves the file input untouched
//
// Usage: node scripts/m8_upload_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_upload_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18910;
const LLM_PORT = 18911;
const DEBUG_PORT = 19578;
const START_URL = `http://127.0.0.1:${SITE_PORT}/upload.html`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const FILE_CONTENT = 'Zsubera upload sample content 2026';
const FILE_NAME = 'zsubera-upload-sample.txt';

const log = (...args) => console.log('[m8-upload-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>上传测试页</title></head>
<body><h1>上传测试页</h1>
<form id="form" onsubmit="return false">
  <input id="file" type="file" name="doc" accept=".txt">
</form>
<div id="picked">未选择</div>
<div id="content"></div>
<script>
document.getElementById('file').addEventListener('change', function() {
  var f = this.files && this.files[0];
  if (!f) { document.getElementById('picked').textContent = '未选择'; return; }
  document.getElementById('picked').textContent = f.name + '|' + f.size;
  var r = new FileReader();
  r.onload = function() { document.getElementById('content').textContent = String(r.result); };
  r.readAsText(f);
});
</script>
</body></html>`;

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(HTML);
    });
    s.listen(SITE_PORT, '127.0.0.1', () => resolve(s));
  });
}

function startLlm(calls, uploadPath) {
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
        const lastUser = [...messages].reverse().find((m) => m.role === 'user');
        const intent = lastUser ? String(lastUser.content || '') : '';
        const reply = (msg) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-upload', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop',
                                             message: msg}]}));
        };
        if (toolMsgs.length === 0) {
          return reply({
            role: 'assistant', content: '',
            tool_calls: [{id: 'up1', type: 'function',
                          function: {name: 'upload', arguments: JSON.stringify({selector: '#file', path: uploadPath})}}],
          });
        }
        const result = String(toolMsgs[toolMsgs.length - 1].content || '');
        if (intent.includes('拒绝')) {
          reply({role: 'assistant', content: '上传被拒绝，文件没有附加到页面。'});
        } else if (result.includes('"uploaded":true')) {
          reply({role: 'assistant', content: '上传测试完成：已通过确认并把本地文件附加到上传控件。'});
        } else {
          reply({role: 'assistant', content: '上传失败：' + result.slice(0, 100)});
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

const listTargets = async () => (await (await fetch(`${D}/json/list`)).json());
async function waitDebug() {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${D}/json/version`)).ok) return; } catch (e) {}
    await sleep(500);
  }
  throw new Error('DevTools endpoint did not come up');
}

const READ = `(() => {
  const txt = (s) => (document.querySelector(s) || {}).textContent || '';
  const card = document.querySelector('#confirm-card');
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    startDisabled: !!document.querySelector('#start').disabled,
    traces: Array.from(document.querySelectorAll('#trace li')).map((li) => (li.textContent || '').trim()),
    confirmVisible: !!(card && !card.hidden),
    confirmSummary: txt('#confirm-summary'),
    confirmFields: Array.from(document.querySelectorAll('#confirm-fields li')).map((li) => li.textContent || ''),
  };
})()`;

async function waitFor(cdp, pred, timeoutMs = 20000, stepMs = 120) {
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
  const uploadPath = path.join(os.tmpdir(), FILE_NAME);
  fs.writeFileSync(uploadPath, FILE_CONTENT, 'utf8');
  const fileSize = Buffer.byteLength(FILE_CONTENT, 'utf8');
  const site = await startSite();
  const calls = [];
  const llm = await startLlm(calls, uploadPath);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-upload-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, START_URL,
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
  let exitCode = 1;
  const cds = [];
  try {
    await waitDebug();
    let pageTarget = null;
    for (let i = 0; i < 60; i++) {
      pageTarget = (await listTargets()).find((t) => t.url.startsWith(START_URL));
      if (pageTarget) break;
      await sleep(250);
    }
    if (!pageTarget) throw new Error('page target not found');
    const page = new Cdp(pageTarget.webSocketDebuggerUrl);
    await page.open();
    cds.push(page);
    for (let i = 0; i < 40; i++) {
      if (await page.ev('document.readyState === "complete"')) break;
      await sleep(150);
    }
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

    // ---- Task 1: upload -> confirm -> approve ----
    await ac.ev(`(() => {
      const el = document.querySelector('#intent');
      el.value = '上传任务：把本地报告附加到上传控件';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#start').click();
      return true;
    })()`);
    const card = await waitFor(ac, (s) => s.confirmVisible && s.confirmSummary.length > 0, 10000);
    check('upload always raises a confirmation card before attaching the file',
          card.confirmVisible && card.confirmSummary.includes('上传本地文件') &&
          card.confirmSummary.includes(FILE_NAME),
          JSON.stringify({summary: card.confirmSummary.slice(0, 80)}));
    const fieldsText = (card.confirmFields || []).join('\n');
    check('confirmation card shows the local file path/size and target control',
          fieldsText.includes(uploadPath) && fieldsText.includes(`${fileSize}`) &&
          fieldsText.includes('selector=#file') && fieldsText.includes('上传本地文件'),
          JSON.stringify({fields: (card.confirmFields || []).map((f) => f.slice(0, 60))}));
    await ac.ev(`(() => { document.querySelector('#confirm-approve').click(); return true; })()`);
    const snap = await waitFor(ac, (s) => s.status === '已完成' && s.startDisabled === false && s.traces.length > 0);
    const picked = await page.ev(`document.querySelector('#picked').textContent`);
    const content = await page.ev(`document.querySelector('#content').textContent`);
    check('approving attaches the file: the page change handler sees name/size and content',
          snap.status === '已完成' && snap.conclusion.includes('上传测试完成') &&
          picked === `${FILE_NAME}|${fileSize}` && content === FILE_CONTENT,
          JSON.stringify({status: snap.status, picked}));

    const lastCall = calls.length ? calls[calls.length - 1] : {messages: []};
    const tools = (lastCall.messages || []).filter((m) => m.role === 'tool').map((m) => String(m.content || ''));
    const uploadResult = tools.find((t) => t.includes('"uploaded"')) || '';
    check('tool result reports uploaded/path/files to the model',
          uploadResult.includes('"uploaded":true') &&
          uploadResult.includes(FILE_NAME) && uploadResult.includes('"path"'),
          JSON.stringify({result: uploadResult.slice(0, 200)}));
    check('trace records the upload action and approval',
          snap.traces.some((t) => /upload/.test(t) && t.includes(FILE_NAME)) &&
          snap.traces.some((t) => /用户已批准/.test(t)),
          JSON.stringify(snap.traces.filter((t) => /upload|批准/.test(t)).slice(0, 3).map((t) => t.slice(0, 70))));

    // ---- Task 2: upload -> confirm -> reject ----
    await ac.ev(`(() => {
      const el = document.querySelector('#intent');
      el.value = '上传任务：这次请拒绝上传';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#start').click();
      return true;
    })()`);
    const card2 = await waitFor(ac, (s) => s.confirmVisible && s.confirmSummary.includes('上传本地文件'), 10000);
    const hadCard2 = card2.confirmVisible;
    await ac.ev(`(() => { document.querySelector('#confirm-reject').click(); return true; })()`);
    const snap2 = await waitFor(ac, (s) => s.status === '已完成' && s.startDisabled === false && !s.confirmVisible);
    const picked2 = await page.ev(`document.querySelector('#picked').textContent`);
    check('rejecting the upload leaves the page file input untouched',
          hadCard2 && snap2.status === '已完成' && snap2.conclusion.includes('上传被拒绝') &&
          picked2 === `${FILE_NAME}|${fileSize}` &&
          snap2.traces.some((t) => /人工确认未通过|用户拒绝|用户已拒绝/.test(t)),
          JSON.stringify({status: snap2.status, picked2}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m8-upload-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    for (const c of cds) { try { c.close(); } catch (e) {} }
    try { chrome.kill(); } catch (e) {}
    site.close();
    llm.close();
    await sleep(600);
    try { fs.rmSync(userDataDir, {recursive: true, force: true, maxRetries: 3}); } catch (e) {}
    try { fs.rmSync(uploadPath, {force: true}); } catch (e) {}
  }
  process.exit(exitCode);
}

main();
