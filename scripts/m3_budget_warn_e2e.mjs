#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Soft wall-clock budget warning end-to-end test:
//   - with a 20s time budget, a task that has already used >= 80% of it gets a
//     one-time user message injected before the next model turn:
//     「预算提示：本任务已运行约 X 秒，最长运行时间为 20 秒（剩余约 Y 秒）…
//       避免开始耗时的新步骤…」
//   - the warning is NOT present in earlier model requests, only once (next
//     request does not repeat it), a 「budget · 已用时长接近上限，提示模型收尾」
//     trace item is recorded, and the task still finishes normally before the
//     hard timeout when the model wraps up.
//
// Usage: node scripts/m3_budget_warn_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m3_budget_warn_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18823;
const LLM_PORT = 18824;
const DEBUG_PORT = 19548;
const START_URL = `http://127.0.0.1:${SITE_PORT}/start.html`;
const WARNING_DELAY_MS = 16200;

const log = (...args) => console.log('[m3-budget-warn-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const START_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>M3 时间预警测试页</title></head>
<body><h1>M3 时间预警测试页</h1><p>用于验证时间预算软提示。</p></body></html>`;

function startSiteServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(START_HTML);
    });
    server.listen(SITE_PORT, '127.0.0.1', () => resolve(server));
  });
}

function startFakeLlm() {
  const calls = [];
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) {
        res.writeHead(404);
        res.end();
        return;
      }
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        let parsed = {};
        try {
          parsed = JSON.parse(body);
        } catch (e) {}
        calls.push(parsed);
        const messages = parsed.messages || [];
        const toolMsgs = messages.filter((m) => m.role === 'tool');
        const respond = (message, finishReason) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-m3-budget-warn',
            object: 'chat.completion',
            choices: [{index: 0, message, finish_reason: finishReason}],
          }));
        };
        const callTool = (name, args) => respond(
            {
              role: 'assistant',
              content: '',
              tool_calls: [{
                id: `call_${name}_${toolMsgs.length}`,
                type: 'function',
                function: {name, arguments: JSON.stringify(args || {})},
              }],
            },
            'tool_calls');

        if (toolMsgs.length === 0) {
          callTool('read_page', {});
          return;
        }
        if (toolMsgs.length === 1) {
          // Slow model turn (~16.2s) so the next turn starts after 80% of the
          // 20s budget has elapsed; then ask for one more read.
          setTimeout(() => callTool('read_page', {}), WARNING_DELAY_MS);
          return;
        }
        respond({role: 'assistant', content: '已按时间预警及时收尾'}, 'stop');
      });
    });
    server.listen(LLM_PORT, '127.0.0.1', () => resolve({server, calls}));
  });
}

async function waitForDebugger() {
  for (let i = 0; i < 80; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
      if (res.ok) {
        return;
      }
    } catch (e) {
      // not up yet
    }
    await sleep(500);
  }
  throw new Error('Chrome DevTools endpoint did not come up');
}

class CdpConnection {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
  }
  async open() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, {once: true});
      this.ws.addEventListener('error', () => reject(new Error('ws error')), {
        once: true,
      });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const {resolve, reject} = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) {
          reject(new Error(JSON.stringify(msg.error)));
        } else {
          resolve(msg.result);
        }
      }
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, {resolve, reject});
      this.ws.send(JSON.stringify({id, method, params}));
    });
  }
  async evaluate(expression) {
    const out = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (out.exceptionDetails) {
      throw new Error('evaluate failed: ' +
                      JSON.stringify(out.exceptionDetails).slice(0, 400));
    }
    return out.result ? out.result.value : undefined;
  }
  close() {
    this.ws.close();
  }
}

const READ_STATE = `(() => {
  const txt = (sel) => (document.querySelector(sel) || {}).textContent || '';
  const budgetRow = document.querySelector('#budget-row');
  const traceItems = Array.from(document.querySelectorAll('#trace li')).map(li => ({
    kind: (li.querySelector('.kind') || {}).textContent || '',
    title: (li.querySelector('summary span:last-child') || {}).textContent || '',
    detail: ((li.querySelector('pre') || {}).textContent || '').slice(0, 120),
  }));
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    errorItems: Array.from(document.querySelectorAll('#trace li.error')).map(li => li.textContent || ''),
    traceItems,
    budget: {shown: budgetRow ? !budgetRow.hidden : false, text: txt('#budget-text')},
    settings: {
      steps: (document.querySelector('#budget-max-steps') || {}).value || '',
      seconds: (document.querySelector('#budget-max-seconds') || {}).value || '',
      status: txt('#budget-status'),
    },
  };
})()`;

function warningUserMessages(messages) {
  return (messages || []).filter(
      (m) => m.role === 'user' &&
          /预算提示：本任务已运行约/.test(String(m.content || '')));
}

async function main() {
  if (!fs.existsSync(CHROME)) {
    throw new Error('chrome.exe not found: ' + CHROME);
  }
  if (!fs.existsSync(AGENTD)) {
    throw new Error('agentd.exe not found: ' + AGENTD);
  }
  const siteServer = await startSiteServer();
  const {server: llmServer, calls} = await startFakeLlm();
  const userDataDir = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m3-warn-')); process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} }); return d; })();

  log('launching chrome with profile', userDataDir);
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`,
    START_URL,
  ], {
    env: {
      ...process.env,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'e2e-test-key',
      ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: AGENTD,
      ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
    },
    stdio: 'ignore',
  });

  let exitCode = 1;
  let cdp = null;
  try {
    await waitForDebugger();
    const targetRes = await fetch(
        `http://127.0.0.1:${DEBUG_PORT}/json/new?` +
        encodeURIComponent('chrome://agent/'),
        {method: 'PUT'});
    if (!targetRes.ok) {
      throw new Error('failed to open chrome://agent tab: ' + targetRes.status);
    }
    const target = await targetRes.json();
    await sleep(800);
    cdp = new CdpConnection(target.webSocketDebuggerUrl);
    await cdp.open();
    await cdp.send('Runtime.enable');
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await cdp.evaluate(
          `Boolean(document.querySelector('#intent')) && ` +
          `Boolean(document.querySelector('#budget-max-seconds')) && ` +
          `typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) {
        break;
      }
      await sleep(500);
    }
    if (!ready) {
      throw new Error('chrome://agent WebUI did not become ready');
    }

    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok), extra});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    // ---- 1) Save 10 steps / 20 seconds ----
    await cdp.evaluate(`(() => {
      document.querySelector('#tab-settings').click();
      const s = document.querySelector('#budget-max-steps');
      s.value = '10';
      s.dispatchEvent(new Event('input', {bubbles: true}));
      const t = document.querySelector('#budget-max-seconds');
      t.value = '20';
      t.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#budget-save').click();
      return true;
    })()`);
    let settings = null;
    for (let i = 0; i < 40; i++) {
      await sleep(200);
      settings = (await cdp.evaluate(READ_STATE)).settings;
      if (settings.status === '预算已保存') {
        break;
      }
    }
    await sleep(400);
    settings = (await cdp.evaluate(READ_STATE)).settings;
    check('saving 10 steps / 20 seconds persists both budget fields',
          settings.status === '预算已保存' && settings.steps === '10' &&
          settings.seconds === '20', JSON.stringify(settings));

    // ---- 2) Run the slow task ----
    await cdp.evaluate(`(() => {
      document.querySelector('#tab-task').click();
      const el = document.querySelector('#intent');
      el.value = '时间预警测试：读取页面并在接近时限时收尾';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#start').click();
      return true;
    })()`);
    const t0 = Date.now();
    let snap = null;
    for (let i = 0; i < 400; i++) {
      await sleep(250);
      snap = await cdp.evaluate(READ_STATE);
      if (snap.status === '已完成' || snap.status === '失败' ||
          snap.status === '已取消') {
        break;
      }
    }
    const elapsed = Date.now() - t0;
    await sleep(600);
    snap = await cdp.evaluate(READ_STATE);
    log(`elapsed=${elapsed}ms status=${snap.status} budget=${snap.budget.text}`);
    log(`trace=${snap.traceItems.map((t) => `${t.kind}:${t.title}`).join(' | ')}`);

    check('task wraps up normally before the hard timeout once warned',
          snap.status === '已完成' && snap.errorItems.length === 0 &&
          /已按时间预警及时收尾/.test(snap.conclusion) &&
          elapsed >= 15500 && elapsed < 20000,
          JSON.stringify({elapsedMs: elapsed, status: snap.status,
                          conclusion: snap.conclusion}));

    // ---- 3) Warning injected exactly once, only on the late model request ----
    const warn0 = warningUserMessages((calls[0] || {}).messages);
    const warn1 = warningUserMessages((calls[1] || {}).messages);
    const warn2 = warningUserMessages((calls[2] || {}).messages);
    const text2 = warn2.map((m) => String(m.content || '')).join('\n');
    check('time warning is injected once before the late model turn (not earlier)',
          calls.length === 3 && warn0.length === 0 && warn1.length === 0 &&
          warn2.length === 1 &&
          /已运行约 1[5-9] 秒/.test(text2) &&
          /最长运行时间为 20 秒/.test(text2) &&
          /剩余约 [1-4] 秒/.test(text2) &&
          /避免开始耗时的新步骤/.test(text2) &&
          /请在结论中说明/.test(text2),
          JSON.stringify({calls: calls.length, warnCounts: [warn0.length, warn1.length, warn2.length],
                          text: text2.slice(0, 200)}));

    // ---- 4) Trace & progress pill ----
    const timeTrace = snap.traceItems.find(
        (t) => t.kind === 'budget' && /已用时长接近上限/.test(t.title));
    check('trace records the wall-clock warning and no step-limit warning fired',
          Boolean(timeTrace) && /^1[5-9]\/20 秒$/.test(timeTrace.detail) &&
          !snap.traceItems.some(
              (t) => t.kind === 'budget' && /已达最后一步预算/.test(t.title)) &&
          snap.traceItems.filter(
              (t) => t.kind === 'model' && /模型决策/.test(t.title)).length === 2 &&
          snap.traceItems.filter(
              (t) => t.kind === 'model' && /模型结论/.test(t.title)).length === 1,
          JSON.stringify({trace: timeTrace, budgetTrace: snap.traceItems.filter((t) => t.kind === 'budget')}));
    check('progress pill shows 3/10 steps and 用时 … / 上限 20 秒',
          snap.budget.shown &&
          /模型步数 3\/10/.test(snap.budget.text) &&
          /工具调用 2 次/.test(snap.budget.text) &&
          /用时 1[5-9] 秒 \/ 上限 20 秒/.test(snap.budget.text),
          JSON.stringify(snap.budget.text));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m3-budget-warn-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    try {
      if (cdp) {
        cdp.close();
      }
    } catch (e) {}
    try {
      chrome.kill();
    } catch (e) {}
    siteServer.close();
    llmServer.close();
    await sleep(500);
  }
  process.exit(exitCode);
}

main();
