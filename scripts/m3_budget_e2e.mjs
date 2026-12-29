#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Task execution budget & progress end-to-end test:
//   - settings view has an 执行预算 panel (default 14, range 4-30, clamps)
//   - live progress pill shows 模型步数 step/max · 工具调用 N 次 · 用时
//   - on the final allowed model step a budget warning asking for a final
//     conclusion (no more tools) is injected into the model conversation
//   - a task that keeps calling tools beyond the budget fails with
//     「超过单任务最大模型步数限制（N 步）」
//   - a normal task finishes within budget and shows its final counters
//
// Usage: node scripts/m3_budget_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m3_budget_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18813;
const LLM_PORT = 18814;
const DEBUG_PORT = 19543;
const START_URL = `http://127.0.0.1:${SITE_PORT}/start.html`;

const log = (...args) => console.log('[m3-budget-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const START_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>M3 预算测试页</title></head>
<body><h1>M3 预算测试页</h1><p>用于验证执行预算与进度显示。</p></body></html>`;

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
        const userText = messages.filter((m) => m.role === 'user')
                             .map((m) => String(m.content || '')).join('\n');
        const respond = (message, finishReason) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-m3-budget',
            object: 'chat.completion',
            choices: [{index: 0, message, finish_reason: finishReason}],
          }));
        };
        const callReadPage = () => respond(
            {
              role: 'assistant',
              content: '',
              tool_calls: [{
                id: 'call_read_' + toolMsgs.length,
                type: 'function',
                function: {name: 'read_page', arguments: '{}'},
              }],
            },
            'tool_calls');

        if (userText.includes('简单任务')) {
          if (toolMsgs.length === 0) {
            callReadPage();
            return;
          }
          respond({role: 'assistant', content: '预算测试完成'}, 'stop');
          return;
        }
        // Exhaustion task: ignore the budget warning and keep calling tools.
        // Hold the 2nd model turn briefly so the test can observe the live
        // progress pill while the task is still running.
        if (toolMsgs.length === 1) {
          setTimeout(callReadPage, 800);
          return;
        }
        callReadPage();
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
  const status = (document.querySelector('#status') || {}).textContent || '';
  const conclusion = (document.querySelector('#conclusion') || {}).textContent || '';
  const error = (document.querySelector('#error-line') || {}).textContent || '';
  const budgetRow = document.querySelector('#budget-row');
  const traceItems = Array.from(document.querySelectorAll('#trace li')).map(li => ({
    kind: (li.querySelector('.kind') || {}).textContent || '',
    title: (li.querySelector('summary span:last-child') || {}).textContent || '',
    detail: ((li.querySelector('pre') || {}).textContent || '').slice(0, 400),
  }));
  const errorItems = Array.from(document.querySelectorAll('#trace li.error')).map(li => li.textContent || '');
  return {
    status, conclusion, error,
    errorItems,
    traceItems,
    budget: {
      shown: budgetRow ? !budgetRow.hidden : false,
      text: (document.querySelector('#budget-text') || {}).textContent || '',
    },
    settings: {
      maxSteps: (document.querySelector('#budget-max-steps') || {}).value || '',
      status: (document.querySelector('#budget-status') || {}).textContent || '',
    },
  };
})()`;

async function saveBudget(cdp, value) {
  await cdp.evaluate(`(() => {
    document.querySelector('#tab-settings').click();
    const el = document.querySelector('#budget-max-steps');
    el.value = ${JSON.stringify(String(value))};
    el.dispatchEvent(new Event('input', {bubbles: true}));
    document.querySelector('#budget-save').click();
    return true;
  })()`);
  let snap = null;
  for (let i = 0; i < 40; i++) {
    await sleep(200);
    snap = await cdp.evaluate(READ_STATE);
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
  let snap = null;
  let budgetWhileRunning = null;
  for (let i = 0; i < 240; i++) {
    await sleep(200);
    snap = await cdp.evaluate(READ_STATE);
    if (snap.budget.shown && snap.budget.text && !budgetWhileRunning &&
        snap.status !== '已完成' && snap.status !== '失败' &&
        snap.status !== '已取消') {
      budgetWhileRunning = snap.budget.text;
    }
    if (snap.status === '已完成' || snap.status === '失败' ||
        snap.status === '已取消') {
      await sleep(600);
      snap = await cdp.evaluate(READ_STATE);
      break;
    }
  }
  log(`status=${snap.status} budget=${snap.budget.text}`);
  log(`trace=${snap.traceItems.map((t) => `${t.kind}:${t.title}`).join(' | ')}`);
  return {snap, budgetWhileRunning};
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
  const userDataDir = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m3-budget-')); process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} }); return d; })();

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
          `Boolean(document.querySelector('#budget-max-steps')) && ` +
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

    // ---- 1) Settings: budget panel defaults ----
    await cdp.evaluate(
        `(() => { document.querySelector('#tab-settings').click(); return true; })()`);
    await sleep(600);
    const defaults = (await cdp.evaluate(READ_STATE)).settings;
    check('settings view shows the 执行预算 panel with default 14 steps',
          defaults.maxSteps === '14',
          JSON.stringify(defaults));

    // ---- 2) Saving a smaller budget ----
    const saved4 = await saveBudget(cdp, 4);
    check('saving a 4-step budget persists and refreshes the field',
          saved4.status === '预算已保存' && saved4.maxSteps === '4',
          JSON.stringify(saved4));

    // ---- 3) Exhaustion task: fails at the budget with a soft warning first ----
    const callsBefore = calls.length;
    const t1 = await runTask(cdp, '预算耗尽测试：一直读取页面直到被预算限制');
    const t1Calls = calls.slice(callsBefore);
    const firstFour = t1Calls.slice(0, 4);
    const warningSeen = (msgs) => msgs.some(
        (m) => m.role === 'user' && /最后一步/.test(String(m.content || '')) &&
            /不要再调用任何工具/.test(String(m.content || '')));
    check('exhaustion task fails once the 4-step budget is used up',
          t1.snap.status === '失败' &&
          t1.snap.errorItems.some(
              (t) => /超过单任务最大模型步数限制（4 步）/.test(t)) &&
          t1Calls.length === 4 &&
          t1.snap.traceItems.filter(
              (t) => t.kind === 'model' && /模型决策/.test(t.title)).length ===
              4 &&
          t1.snap.traceItems.filter(
              (t) => t.kind === 'action' && t.title === 'read_page').length ===
              4,
          JSON.stringify({status: t1.snap.status, llmCalls: t1Calls.length,
                          errors: t1.snap.errorItems}));
    check('the final allowed step injects a wrap-up warning into the model request',
          firstFour.length === 4 &&
          !warningSeen(firstFour[0].messages || []) &&
          warningSeen(firstFour[3].messages || []) &&
          t1.snap.traceItems.some(
              (t) => t.kind === 'budget' &&
                  /已达最后一步预算/.test(t.title)),
          JSON.stringify({
            len: firstFour.length,
            seen: firstFour.map((c) => warningSeen(c.messages || [])),
            lastUser: firstFour[3] ? (firstFour[3].messages || [])
                .filter((m) => m.role === 'user')
                .map((m) => String(m.content || '')).join(' | ').slice(-160) : '',
            budgetTraces: t1.snap.traceItems.filter((t) => t.kind === 'budget')
                .map((t) => t.title),
          }));

    // ---- 4) Progress pill shows the final counters ----
    check('progress pill shows 4/4 steps, 4 tool calls and elapsed time',
          t1.snap.budget.shown &&
          /模型步数 4\/4/.test(t1.snap.budget.text) &&
          /工具调用 4 次/.test(t1.snap.budget.text) &&
          /用时 \d+ 秒/.test(t1.snap.budget.text) &&
          Boolean(t1.budgetWhileRunning),
          JSON.stringify({final: t1.snap.budget.text,
                          during: t1.budgetWhileRunning}));

    // ---- 5) Normal task within budget shows its own counters ----
    const t2 = await runTask(cdp, '简单任务：读取当前页面并给出结论');
    check('normal task finishes within budget and shows 2/4 steps · 1 tool call',
          t2.snap.status === '已完成' &&
          /预算测试完成/.test(t2.snap.conclusion) &&
          t2.snap.budget.shown &&
          /模型步数 2\/4/.test(t2.snap.budget.text) &&
          /工具调用 1 次/.test(t2.snap.budget.text) &&
          !t2.snap.traceItems.some((t) => t.kind === 'budget'),
          JSON.stringify({status: t2.snap.status,
                          budget: t2.snap.budget.text}));

    // ---- 6) Out-of-range budget is clamped to 4..30 ----
    const saved99 = await saveBudget(cdp, 99);
    check('out-of-range budget is clamped to 30',
          saved99.status === '预算已保存' && saved99.maxSteps === '30',
          JSON.stringify(saved99));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m3-budget-e2e] ERROR', e);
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
