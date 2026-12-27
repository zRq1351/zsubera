#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Task wall-clock timeout end-to-end test:
//   - 执行预算 has a second field 单任务最长运行时间（秒）: default 300,
//     clamped to 10..1800; both fields are saved together
//   - a task that stalls inside a long tool call (wait_for 15s) with a 10s
//     budget fails at ~10s with 「超过单任务最长运行时间（10 秒）」, keeps
//     its trace (no wait_for result), and the budget pill shows 用时 …/上限 10 秒
//   - after a timeout the service is reusable: a normal task completes
//   - out-of-range values are clamped (seconds 1→10, 9999→1800; steps 99→30)
//
// Usage: node scripts/m3_timeout_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m3_timeout_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18821;
const LLM_PORT = 18822;
const DEBUG_PORT = 19547;
const START_URL = `http://127.0.0.1:${SITE_PORT}/start.html`;

const log = (...args) => console.log('[m3-timeout-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const START_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>M3 超时测试页</title></head>
<body><h1>M3 超时测试页</h1><p>用于验证任务墙钟超时。</p></body></html>`;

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
        const intent = String((messages.find((m) => m.role === 'user') || {})
                                  .content || '');
        const respond = (message, finishReason) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-m3-timeout',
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

        if (intent.includes('简单任务')) {
          if (toolMsgs.length === 0) {
            callTool('read_page', {});
            return;
          }
          respond({role: 'assistant', content: '超时后仍可运行'}, 'stop');
          return;
        }
        // Timeout task: stall inside a 15s wait_for while the budget is 10s.
        if (toolMsgs.length === 0) {
          callTool('wait_for', {selector: '#never-appears', timeout_ms: 15000});
          return;
        }
        respond({role: 'assistant', content: '不应到达这里'}, 'stop');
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
  }));
  const errorItems = Array.from(document.querySelectorAll('#trace li.error')).map(li => li.textContent || '');
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    errorItems,
    traceItems,
    budget: {shown: budgetRow ? !budgetRow.hidden : false, text: txt('#budget-text')},
    settings: {
      steps: (document.querySelector('#budget-max-steps') || {}).value || '',
      seconds: (document.querySelector('#budget-max-seconds') || {}).value || '',
      status: txt('#budget-status'),
    },
  };
})()`;

async function saveBudget(cdp, steps, seconds) {
  await cdp.evaluate(`(() => {
    document.querySelector('#tab-settings').click();
    const s = document.querySelector('#budget-max-steps');
    s.value = ${JSON.stringify(String(steps))};
    s.dispatchEvent(new Event('input', {bubbles: true}));
    const t = document.querySelector('#budget-max-seconds');
    t.value = ${JSON.stringify(String(seconds))};
    t.dispatchEvent(new Event('input', {bubbles: true}));
    document.querySelector('#budget-save').click();
    return true;
  })()`);
  for (let i = 0; i < 40; i++) {
    await sleep(200);
    const snap = await cdp.evaluate(READ_STATE);
    if (snap.settings.status === '预算已保存') {
      break;
    }
  }
  await sleep(400);
  return (await cdp.evaluate(READ_STATE)).settings;
}

async function runTask(cdp, intent) {
  await cdp.evaluate(`(() => {
    document.querySelector('#tab-task').click();
    const el = document.querySelector('#intent');
    el.value = ${JSON.stringify(intent)};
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
      const elapsed = Date.now() - t0;
      await sleep(600);
      snap = await cdp.evaluate(READ_STATE);
      return {snap, elapsed};
    }
  }
  return {snap, elapsed: Date.now() - t0};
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
  const userDataDir = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m3-timeout-')); process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} }); return d; })();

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

    // ---- 1) Defaults ----
    await cdp.evaluate(
        `(() => { document.querySelector('#tab-settings').click(); return true; })()`);
    await sleep(600);
    const defaults = (await cdp.evaluate(READ_STATE)).settings;
    check('执行预算 shows both fields with defaults 14 steps / 300 seconds',
          defaults.steps === '14' && defaults.seconds === '300',
          JSON.stringify(defaults));

    // ---- 2) Save 6 steps / 10 seconds ----
    const saved = await saveBudget(cdp, 6, 10);
    check('saving 6 steps and 10 seconds persists and refreshes both fields',
          saved.status === '预算已保存' && saved.steps === '6' &&
          saved.seconds === '10', JSON.stringify(saved));

    // ---- 3) Timeout task: stalls in wait_for 15s, budget 10s ----
    const t1 = await runTask(cdp, '超时测试：一直等待一个不会出现的元素');
    log(`timeout task: elapsed=${t1.elapsed}ms status=${t1.snap.status} ` +
        `budget=${t1.snap.budget.text}`);
    log(`trace=${t1.snap.traceItems.map((t) => `${t.kind}:${t.title}`).join(' | ')}`);
    const hasWaitResult = t1.snap.traceItems.some(
        (t) => t.kind === 'result' && t.title === 'wait_for');
    check('task fails around the 10s wall-clock budget with a clear error',
          t1.snap.status === '失败' &&
          t1.snap.errorItems.some(
              (t) => /超过单任务最长运行时间（10 秒）/.test(t)) &&
          t1.elapsed >= 9500 && t1.elapsed < 14000 &&
          t1.snap.traceItems.some(
              (t) => t.kind === 'action' && t.title === 'wait_for') &&
          !hasWaitResult &&
          calls.length === 1,
          JSON.stringify({elapsedMs: t1.elapsed, status: t1.snap.status,
                          errors: t1.snap.errorItems,
                          hasWaitResult, llmCalls: calls.length}));
    check('progress pill shows the timeout budget (1/6 steps · 上限 10 秒)',
          t1.snap.budget.shown &&
          /模型步数 1\/6/.test(t1.snap.budget.text) &&
          /工具调用 1 次/.test(t1.snap.budget.text) &&
          /用时 \d+ 秒 \/ 上限 10 秒/.test(t1.snap.budget.text),
          JSON.stringify(t1.snap.budget.text));

    // ---- 4) Service reusable after a timeout: normal task completes ----
    const t2 = await runTask(cdp, '简单任务：超时之后仍能正常运行');
    log(`follow-up task: status=${t2.snap.status} conclusion=${t2.snap.conclusion}`);
    check('a normal task completes right after a timeout (timer cleared, service reusable)',
          t2.snap.status === '已完成' &&
          /超时后仍可运行/.test(t2.snap.conclusion) &&
          t2.snap.budget.shown &&
          /模型步数 2\/6/.test(t2.snap.budget.text) &&
          /上限 10 秒/.test(t2.snap.budget.text) &&
          t2.elapsed < 8000,
          JSON.stringify({status: t2.snap.status, elapsedMs: t2.elapsed,
                          conclusion: t2.snap.conclusion}));

    // ---- 5) Clamping ----
    const low = await saveBudget(cdp, 6, 1);
    check('out-of-range seconds are clamped to 10',
          low.status === '预算已保存' && low.seconds === '10' &&
          low.steps === '6', JSON.stringify(low));
    const high = await saveBudget(cdp, 99, 9999);
    check('out-of-range budget is clamped to 30 steps / 1800 seconds',
          high.status === '预算已保存' && high.steps === '30' &&
          high.seconds === '1800', JSON.stringify(high));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m3-timeout-e2e] ERROR', e);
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
