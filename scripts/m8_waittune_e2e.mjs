#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// wait_for / step-budget tuning (0.9.0) E2E:
//   - wait_for schema advertises the new 2500 ms default and diagnostics;
//   - waiting for an element that exists but is hidden times out with a
//     "存在但当前不可见" hint instead of a bare timeout;
//   - repeating the SAME wait condition right after a timeout is flagged as a
//     repeated retry ("立即停止重试该条件") and logged in the trace budget;
//   - waiting for a selector that matches nothing reports the missing-element
//     hint ("没有匹配选择器") and still returns the classic 等待超时 error;
//   - the task finishes with a conclusion; every wait_for stays read-only.
//
// Usage: node scripts/m8_waittune_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_waittune_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18944;
const LLM_PORT = 18945;
const DEBUG_PORT = 19593;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/wait.html`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m8-waittune-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>等待调优页</title></head>
<body>
<h1>等待调优页</h1>
<div id="hidden-box" style="display:none">隐藏区域里的内容</div>
<p id="present">页面已有正文，可以读取。</p>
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
        const lastTool = tools.length ? String(tools[tools.length - 1].content || '') : '';
        const reply = (msg) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-waittune', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop',
                                             message: msg}]}));
        };
        const wait = (selector, timeout_ms) => reply({
          role: 'assistant', content: '',
          tool_calls: [{id: 'tk-wait-' + messages.length, type: 'function',
                        function: {name: 'wait_for',
                                   arguments: JSON.stringify({selector, timeout_ms})}}],
        });
        // 1) hidden element timeout -> 2) same condition again (repeat) ->
        // 3) nonexistent selector -> 4) same nonexistent selector again ->
        // 5) conclusion.
        if (tools.length === 0) return wait('#hidden-box', 350);
        if (tools.length === 1) {
          if (/等待超时/.test(lastTool) && /存在但当前不可见/.test(lastTool)) {
            return wait('#hidden-box', 300);
          }
          reply({role: 'assistant', content: '第一次超时诊断缺失：' + lastTool.slice(0, 120)});
          return;
        }
        if (tools.length === 2) {
          if (/重复重试/.test(lastTool) && /立即停止重试该条件/.test(lastTool)) {
            return wait('#ghost-element', 300);
          }
          reply({role: 'assistant', content: '重复超时未被拦截：' + lastTool.slice(0, 120)});
          return;
        }
        if (tools.length === 3) {
          if (/等待超时/.test(lastTool) && /没有匹配选择器/.test(lastTool)) {
            return wait('#ghost-element', 300);
          }
          reply({role: 'assistant', content: '缺失元素诊断缺失：' + lastTool.slice(0, 120)});
          return;
        }
        if (/重复重试/.test(lastTool) && /立即停止重试该条件/.test(lastTool)) {
          reply({role: 'assistant', content: '等待诊断完成：隐藏、重复、缺失三类超时均按预期提示'});
          return;
        }
        reply({role: 'assistant', content: '缺少第二次重复拦截：' + lastTool.slice(0, 120)});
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

const READ = `(() => {
  const txt = (s) => (document.querySelector(s) || {}).textContent || '';
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    traceText: txt('#trace'),
  };
})()`;

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const calls = [];
  const llm = await startLlm(calls);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-waittune-'));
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-waittune',
      ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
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
    await sleep(600);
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

    await ac.ev(`(() => {
      const el = document.getElementById('intent');
      el.value = '等待调优任务：验证 wait_for 超时诊断与重复超时提示';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.getElementById('start').click();
      return true;
    })()`);
    let finalSnap = null;
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const snap = await ac.ev(READ);
      if (snap.status === '已完成' || snap.status.includes('失败')) {
        finalSnap = snap;
        break;
      }
      await sleep(200);
    }

    const first = calls[0] || {};
    const waitSchema = ((first.tools || []).find((t) => t.function && t.function.name === 'wait_for') || {}).function || {};
    const timeoutDesc = (((waitSchema.parameters || {}).properties || {}).timeout_ms || {}).description || '';
    check('wait_for schema advertises the 2500 ms default and timeout diagnostics',
          timeoutDesc.includes('2500') && waitSchema.description.includes('hint'),
          JSON.stringify({timeoutDesc: timeoutDesc.slice(0, 80)}));

    // Tool results as the model saw them (one per wait_for call, in order).
    const lastCall = calls[calls.length - 1] || {};
    const toolMsgs = (lastCall.messages || []).filter((m) => m.role === 'tool').map((m) => String(m.content || ''));
    const waitResults = toolMsgs.filter((t) => t.startsWith('ERROR: 等待超时'));
    check('hidden element timeout reports "存在但当前不可见" with guidance',
          waitResults.length === 4 &&
          waitResults[0].includes('元素 #hidden-box 存在但当前不可见') &&
          waitResults[0].includes('不要原样重复 wait_for') &&
          !waitResults[0].includes('重复重试'),
          JSON.stringify({n: waitResults.length, first: (waitResults[0] || '').slice(0, 150)}));
    check('repeating the same wait after a timeout is flagged as repeated retry + trace note',
          waitResults.length === 4 &&
          waitResults[1].includes('重复重试') &&
          waitResults[1].includes('立即停止重试该条件') &&
          (finalSnap.traceText || '').includes('wait_for 相同条件重复超时'),
          JSON.stringify({second: (waitResults[1] || '').slice(0, 170)}));
    check('missing selector timeout reports "没有匹配选择器" and is repeat-blocked as well',
          waitResults.length === 4 &&
          waitResults[2].includes('页面中没有匹配选择器 #ghost-element') &&
          waitResults[2].includes('不要原样重试') &&
          !waitResults[2].includes('重复重试') &&
          waitResults[3].includes('重复重试'),
          JSON.stringify({third: (waitResults[2] || '').slice(0, 150),
                          fourth: (waitResults[3] || '').slice(0, 150)}));
    check('task finishes with its conclusion after the wait diagnostics',
          !!finalSnap && finalSnap.status === '已完成' &&
          finalSnap.conclusion.includes('等待诊断完成'),
          JSON.stringify({status: finalSnap && finalSnap.status,
                          conclusion: finalSnap && finalSnap.conclusion.slice(0, 60)}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m8-waittune-e2e] ERROR', e);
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
