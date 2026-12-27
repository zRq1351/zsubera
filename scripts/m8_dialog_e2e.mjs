#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// JavaScript dialog handling E2E:
//   - clicking a button that opens confirm() auto-dismisses it (never
//     auto-accepted) and the click result reports `dialog`
//   - clicking a button that opens alert() dismisses it and page JS continues
//   - the UI trace records 「页面弹窗已自动关闭」 entries
//
// Usage: node scripts/m8_dialog_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_dialog_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18896;
const LLM_PORT = 18897;
const DEBUG_PORT = 19571;
const START_URL = `http://127.0.0.1:${SITE_PORT}/dialogs.html`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m8-dialog-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>弹窗测试页</title></head>
<body><h1>弹窗测试页</h1>
<button id="confirmBtn" onclick="if(confirm('确认删除？')){document.getElementById('out').textContent='已删除'}else{document.getElementById('out').textContent='已取消'}">删除</button>
<button id="alertBtn" onclick="alert('低库存提醒');document.getElementById('alertOut').textContent='alert后继续'">提醒</button>
<div id="out">初始</div><div id="alertOut">未触发</div>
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
          res.end(JSON.stringify({id: 'cmpl-dialog', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop', message: msg}]}));
        };
        const callClick = (id, selector) => ({
          role: 'assistant', content: '',
          tool_calls: [{id, type: 'function',
                        function: {name: 'click', arguments: JSON.stringify({selector})}}],
        });
        if (toolMsgs.length === 0) return reply(callClick('c_alert', '#alertBtn'));
        if (toolMsgs.length === 1) return reply(callClick('c_confirm', '#confirmBtn'));
        reply({role: 'assistant', content: '弹窗测试完成：confirm 已取消，alert 已关闭。'});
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
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    startDisabled: !!document.querySelector('#start').disabled,
    dialogs: Array.from(document.querySelectorAll('#trace li'))
        .filter((li) => li.querySelector('.kind-dialog'))
        .map((li) => (li.textContent || '').trim()),
  };
})()`;

async function waitFor(cdp, pred, timeoutMs = 20000, stepMs = 150) {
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-dialog-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  log('launching chrome with profile', userDataDir);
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

    const INTENT = '弹窗任务：点击删除并确认，再点击提醒';
    await ac.ev(`(() => {
      const el = document.querySelector('#intent');
      el.value = ${JSON.stringify(INTENT)};
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#start').click();
      return true;
    })()`);
    const snap = await waitFor(ac, (s) => s.status === '已完成' && s.startDisabled === false);
    check('task using alert/confirm buttons completes normally',
          snap.status === '已完成' && snap.conclusion.includes('弹窗测试完成'),
          JSON.stringify({status: snap.status, conclusion: snap.conclusion.slice(0, 40)}));

    const out = await page.ev(`document.querySelector('#out').textContent`);
    const alertOut = await page.ev(`document.querySelector('#alertOut').textContent`);
    check('confirm() is auto-dismissed (action NOT confirmed) and alert() unblocks page JS',
          out === '已取消' && alertOut === 'alert后继续',
          JSON.stringify({out, alertOut}));

    const toolTexts = [];
    const lastCall = calls.length ? calls[calls.length - 1] : {messages: []};
    for (const m of (lastCall.messages || [])) {
      if (m.role === 'tool') toolTexts.push(String(m.content || ''));
    }
    log('calls: ' + JSON.stringify(calls.map((c) => ({
      tools: (c.messages || []).filter((m) => m.role === 'tool').length,
      lastAssistant: ((c.messages || []).filter((m) => m.role === 'assistant').slice(-1)[0] || {}).tool_calls || [],
    }))));
    log('tool results: ' + JSON.stringify(toolTexts));
    const confirmResult = toolTexts.find((t) => t.includes('"confirm"') && t.includes('确认删除？')) || '';
    const alertResult = toolTexts.find((t) => t.includes('"alert"') && t.includes('低库存提醒')) || '';
    check('click results report dialog type/message and dismissed=true',
          confirmResult.includes('"dialog"') && confirmResult.includes('"dismissed":true') &&
          alertResult.includes('"dialog"') && alertResult.includes('"message":"低库存提醒"'),
          JSON.stringify({confirm: confirmResult.includes('"dismissed":true'), alert: !!alertResult}));

    const dialogTraces = snap.dialogs || [];
    check('UI trace records 「页面弹窗已自动关闭」 entries for confirm and alert',
          dialogTraces.length >= 2 && dialogTraces.some((t) => t.includes('页面弹窗已自动关闭') && t.includes('confirm') && t.includes('确认删除？')) &&
          dialogTraces.some((t) => t.includes('页面弹窗已自动关闭') && t.includes('alert') && t.includes('低库存提醒')),
          JSON.stringify(dialogTraces));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m8-dialog-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    for (const c of cds) { try { c.close(); } catch (e) {} }
    try { chrome.kill(); } catch (e) {}
    site.close();
    llm.close();
    await sleep(600);
    try { fs.rmSync(userDataDir, {recursive: true, force: true, maxRetries: 3}); } catch (e) {}
  }
  process.exit(exitCode);
}

main();
