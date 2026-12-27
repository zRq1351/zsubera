#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// M3 intent-bar end-to-end test:
//   - the New Tab Page shows the floating Zsubera intent bar (shadow DOM)
//   - submitting an intent opens the agent side panel and starts a task on the
//     New Tab tab, which the agent navigates to the target page
//   - checking "先审阅计划" passes plan_first and the plan review card shows up
//     in the agent side panel; approving it completes the task
//
// Usage: node scripts/m3_intent_bar_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m3_intent_bar_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18799;
const LLM_PORT = 18800;
const DEBUG_PORT = 19536;
const START_URL = `http://127.0.0.1:${SITE_PORT}/start.html`;

const log = (...args) => console.log('[m3-intent-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const START_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>意图栏测试目标页</title></head>
<body><h1>意图栏测试目标页</h1><p>从新标签页意图栏发起的任务已导航到此页面。</p></body></html>`;

function startSiteServer() {
  const stats = {hits: 0};
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const pathname = new URL(req.url, 'http://x').pathname;
      if (pathname === '/start.html' || pathname === '/') {
        stats.hits += 1;
        res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
        res.end(START_HTML);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    server.listen(SITE_PORT, '127.0.0.1', () => resolve({server, stats}));
  });
}

const PLAN_TEXT = '## 执行计划\n1. 打开目标页面\n2. 读取页面内容\n3. 给出结论';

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
            id: 'chatcmpl-m3-intent',
            object: 'chat.completion',
            choices: [{index: 0, message, finish_reason: finishReason}],
          }));
        };
        if (!Array.isArray(parsed.tools)) {
          respond({role: 'assistant', content: PLAN_TEXT}, 'stop');
          return;
        }
        if (toolMsgs.length === 0) {
          respond(
              {
                role: 'assistant',
                content: '',
                tool_calls: [{
                  id: 'call_open',
                  type: 'function',
                  function: {
                    name: 'open_url',
                    arguments: JSON.stringify({url: START_URL}),
                  },
                }],
              },
              'tool_calls');
          return;
        }
        respond({role: 'assistant', content: '意图栏任务完成'}, 'stop');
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

async function listTargets() {
  return await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
}

async function waitForTarget(predicate, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const list = await listTargets();
    const found = list.find(predicate);
    if (found) {
      return found;
    }
    await sleep(250);
  }
  return null;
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
    try {
      this.ws.close();
    } catch (e) {}
  }
}

async function connectWithRetry(wsUrl) {
  let lastError = null;
  for (let i = 0; i < 20; i++) {
    const conn = new CdpConnection(wsUrl);
    try {
      await conn.open();
      return conn;
    } catch (e) {
      lastError = e;
      conn.close();
      await sleep(400);
    }
  }
  throw lastError || new Error('failed to connect CDP target');
}

const BAR_STATE = `(() => {
  const host = document.getElementById('zsubera-intent-bar');
  if (!host || !host.shadowRoot) return {present: false};
  const sh = host.shadowRoot;
  const input = sh.getElementById('zsubera-intent-input');
  const go = sh.getElementById('zsubera-intent-go');
  const review = sh.getElementById('zsubera-intent-review');
  return {
    present: true,
    hasInput: Boolean(input),
    hasButton: Boolean(go),
    hasReview: Boolean(review),
    placeholder: input ? input.placeholder : '',
    buttonText: go ? go.textContent : '',
  };
})()`;

const AGENT_STATE = `(() => {
  const q = (s) => document.querySelector(s);
  return {
    status: (q('#status') || {}).textContent || '',
    conclusion: (q('#conclusion') || {}).textContent || '',
    planShown: q('#plan-card') ? !q('#plan-card').hidden : false,
    intent: q('#intent') ? q('#intent').value : '',
    traceTitles: Array.from(document.querySelectorAll('#trace li')).map((li) => {
      const summary = li.querySelector('summary span:last-child');
      return summary ? summary.textContent : (li.textContent || '');
    }),
  };
})()`;

async function waitAgent(cdp, predicate, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  let ui = null;
  while (Date.now() < deadline) {
    try {
      ui = await cdp.evaluate(AGENT_STATE);
    } catch (e) {
      await sleep(300);
      continue;
    }
    if (ui && predicate(ui)) {
      return ui;
    }
    await sleep(250);
  }
  return ui;
}

async function submitFromBar(cdp, intent, review) {
  return await cdp.evaluate(`(() => {
    const sh = document.getElementById('zsubera-intent-bar').shadowRoot;
    const input = sh.getElementById('zsubera-intent-input');
    const review = sh.getElementById('zsubera-intent-review');
    input.value = ${JSON.stringify(intent)};
    input.dispatchEvent(new Event('input', {bubbles: true}));
    review.checked = ${review ? 'true' : 'false'};
    sh.getElementById('zsubera-intent-go').click();
    return true;
  })()`);
}

async function main() {
  if (!fs.existsSync(CHROME)) {
    throw new Error('chrome.exe not found: ' + CHROME);
  }
  if (!fs.existsSync(AGENTD)) {
    throw new Error('agentd.exe not found: ' + AGENTD);
  }
  const {server: siteServer, stats} = await startSiteServer();
  const {server: llmServer, calls: llmCalls} = await startFakeLlm();
  const userDataDir = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m3-intent-')); process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} }); return d; })();

  log('launching chrome with profile', userDataDir);
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`,
    'chrome://newtab/',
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
  let ntpCdp = null;
  let agentCdp = null;
  try {
    await waitForDebugger();
    const ntpTarget = await waitForTarget(
        (t) => t.type === 'page' && t.url.startsWith('chrome://newtab'));
    if (!ntpTarget) {
      throw new Error('New Tab Page target not found');
    }
    ntpCdp = await connectWithRetry(ntpTarget.webSocketDebuggerUrl);
    let bar = null;
    const barDeadline = Date.now() + 15000;
    while (Date.now() < barDeadline) {
      await sleep(400);
      try {
        bar = await ntpCdp.evaluate(BAR_STATE);
      } catch (e) {
        continue;
      }
      if (bar && bar.present && bar.hasInput && bar.hasButton) {
        break;
      }
    }
    log('bar state =', JSON.stringify(bar));

    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok), extra});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    // ---- 1) Intent bar is present on the New Tab Page ----
    check('New Tab Page shows the floating Zsubera intent bar',
          Boolean(bar) && bar.present && bar.hasInput && bar.hasButton &&
          bar.hasReview && /告诉 Zsubera/.test(bar.placeholder || '') &&
          bar.buttonText === '执行',
          JSON.stringify(bar));

    // ---- 2) Submit an intent: side panel opens and the tab is navigated ----
    const INTENT1 = '意图栏任务：打开目标页面并总结';
    await submitFromBar(ntpCdp, INTENT1, false);
    const agentTarget = await waitForTarget(
        (t) => t.url === 'chrome://agent/' && t.type !== 'service_worker',
        10000);
    check('side panel agent WebUI opens after submitting', Boolean(agentTarget),
          agentTarget ? agentTarget.type : 'no chrome://agent target');
    if (agentTarget) {
      agentCdp = await connectWithRetry(agentTarget.webSocketDebuggerUrl);
    }
    let agentUi = null;
    if (agentCdp) {
      agentUi = await waitAgent(
          agentCdp,
          (u) => u.status === '已完成' && /意图栏任务完成/.test(u.conclusion),
          25000);
    }
    log('agent ui after intent1 =', JSON.stringify(
        agentUi ? {status: agentUi.status, conclusion: agentUi.conclusion,
                   trace: agentUi.traceTitles} : null));
    const firstUser = (((llmCalls[0] || {}).messages || [])
        .find((m) => m.role === 'user') || {}).content || '';
    check('intent is passed to the agent task unchanged',
          firstUser === INTENT1, `firstUser=${firstUser}`);
    check('task started from the intent bar completes',
          Boolean(agentUi) && agentUi.status === '已完成' &&
          /意图栏任务完成/.test(agentUi.conclusion || '') &&
          agentUi.traceTitles.includes('open_url'),
          agentUi ? agentUi.status : 'no agent ui');
    const navigatedTarget = await waitForTarget(
        (t) => t.type === 'page' && t.url.startsWith(START_URL), 8000);
    check('the New Tab tab itself is navigated to the target page',
          Boolean(navigatedTarget) && stats.hits >= 1,
          `hits=${stats.hits} url=${navigatedTarget ? navigatedTarget.url : 'none'}`);

    // ---- 3) New tab + "先审阅计划" -> plan review card in the side panel ----
    const ntp2Res = await fetch(
        `http://127.0.0.1:${DEBUG_PORT}/json/new?` +
        encodeURIComponent('chrome://newtab/'),
        {method: 'PUT'});
    const ntp2Target = await ntp2Res.json();
    const ntp2Cdp = await connectWithRetry(ntp2Target.webSocketDebuggerUrl);
    let bar2 = null;
    for (let i = 0; i < 40; i++) {
      await sleep(300);
      try {
        bar2 = await ntp2Cdp.evaluate(BAR_STATE);
      } catch (e) {
        continue;
      }
      if (bar2 && bar2.present && bar2.hasInput) {
        break;
      }
    }
    check('intent bar is present on every New Tab Page instance',
          Boolean(bar2) && bar2.present && bar2.hasInput);
    const callsBefore = llmCalls.length;
    await submitFromBar(ntp2Cdp, '计划任务：先审阅再执行', true);
    // The side panel WebUI may be recreated; re-resolve its target.
    if (agentCdp) {
      agentCdp.close();
      agentCdp = null;
    }
    const agentTarget2 = await waitForTarget(
        (t) => t.url === 'chrome://agent/' && t.type !== 'service_worker',
        10000);
    if (agentTarget2) {
      agentCdp = await connectWithRetry(agentTarget2.webSocketDebuggerUrl);
    }
    let planUi = null;
    if (agentCdp) {
      planUi = await waitAgent(
          agentCdp,
          (u) => u.planShown && u.status === '等待计划确认',
          20000);
    }
    const planCall = llmCalls[callsBefore] || {};
    check('“先审阅计划” starts with a tool-free planning turn',
          planCall.tools === undefined && planCall.messages &&
          planCall.messages.some((m) => m.role === 'user' &&
              /先审阅再执行/.test(m.content || '')),
          `tools=${JSON.stringify(planCall.tools)}`);
    check('plan review card is shown in the side panel',
          Boolean(planUi) && planUi.planShown &&
          planUi.status === '等待计划确认',
          planUi ? `${planUi.status} planShown=${planUi.planShown}` : 'no plan ui');
    if (agentCdp && planUi && planUi.planShown) {
      await agentCdp.evaluate(
          `(() => { document.querySelector('#plan-approve').click(); return true; })()`);
    }
    const doneUi = agentCdp ?
        await waitAgent(
            agentCdp,
            (u) => u.status === '已完成' && /意图栏任务完成/.test(u.conclusion),
            25000) :
        null;
    check('approving the plan completes the intent-bar task',
          Boolean(doneUi) && doneUi.status === '已完成' &&
          !doneUi.planShown &&
          doneUi.traceTitles.includes('用户已批准执行计划'),
          doneUi ? `${doneUi.status} trace=${doneUi.traceTitles.slice(-4).join('|')}` : 'no ui');
    const statsAfter = stats.hits;
    check('planned intent-bar task navigated its own New Tab tab',
          statsAfter >= 2, `hits=${statsAfter}`);
    ntp2Cdp.close();

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m3-intent-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    try {
      if (ntpCdp) {
        ntpCdp.close();
      }
    } catch (e) {}
    try {
      if (agentCdp) {
        agentCdp.close();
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
