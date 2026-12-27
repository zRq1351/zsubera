#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// M3 plan-review end-to-end test:
//   - "执行前先审阅计划" option makes the model produce a tool-free plan first
//   - the plan card renders the plan (Markdown) and blocks execution until the
//     user approves it; approving continues the task with the plan in context
//   - rejecting the plan cancels the task without executing any action
//   - "清空历史" clears the session strip and the persisted sessions file
//
// Usage: node scripts/m3_plan_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m3_plan_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18795;
const LLM_PORT = 18796;
const DEBUG_PORT = 19534;
const START_URL = `http://127.0.0.1:${SITE_PORT}/start.html`;

const log = (...args) => console.log('[m3-plan-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const START_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>M3 计划审阅测试页</title></head>
<body><h1>计划审阅测试页</h1><p>用于验证「执行前先审阅计划」的本地页面。</p></body></html>`;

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

const PLAN_TEXT =
    '## 执行计划\n1. 打开测试页面\n2. 读取页面内容\n3. 用一句话给出结论';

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
            id: 'chatcmpl-m3-plan',
            object: 'chat.completion',
            choices: [{index: 0, message, finish_reason: finishReason}],
          }));
        };
        if (!Array.isArray(parsed.tools)) {
          // Planning turn: no tools are exposed.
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
        respond({role: 'assistant', content: '结论：计划任务已执行'}, 'stop');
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

const UI_STATE = `(() => {
  const q = (s) => document.querySelector(s);
  const chips = Array.from(document.querySelectorAll('#session-strip .session-chip'))
      .map((c) => ({
        label: (c.querySelector('.chip-label') || {}).textContent || '',
        title: c.title || '',
        active: c.classList.contains('active'),
        cls: c.className,
      }));
  return {
    status: (q('#status') || {}).textContent || '',
    conclusion: (q('#conclusion') || {}).textContent || '',
    conclusionShown: q('#conclusion-card') ? !q('#conclusion-card').hidden : false,
    planShown: q('#plan-card') ? !q('#plan-card').hidden : false,
    planText: (q('#plan-content') || {}).textContent || '',
    planEditValue: q('#plan-edit') ? q('#plan-edit').value : '',
    planEditVisible: q('#plan-edit') ? !q('#plan-edit').hidden : false,
    planContentVisible: q('#plan-content') ? !q('#plan-content').hidden : true,
    planEditToggleText: (q('#plan-edit-toggle') || {}).textContent || '',
    planListItems: document.querySelectorAll('#plan-content li').length,
    planHeadings: document.querySelectorAll('#plan-content h3, #plan-content h4').length,
    planApproveDisabled: q('#plan-approve') ? q('#plan-approve').disabled : true,
    planRejectDisabled: q('#plan-reject') ? q('#plan-reject').disabled : true,
    planModeChecked: q('#plan-mode') ? q('#plan-mode').checked : false,
    clearSessionsShown: q('#clear-sessions') ? !q('#clear-sessions').hidden : false,
    traceTitles: Array.from(document.querySelectorAll('#trace li')).map((li) => {
      const summary = li.querySelector('summary span:last-child');
      return summary ? summary.textContent : (li.textContent || '');
    }),
    traceErrors: Array.from(document.querySelectorAll('#trace li.error'))
        .map((li) => li.textContent || ''),
    chips,
  };
})()`;

async function readUi(cdp) {
  return await cdp.evaluate(UI_STATE);
}

async function waitUi(cdp, predicate, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  let ui = null;
  while (Date.now() < deadline) {
    ui = await readUi(cdp);
    if (predicate(ui)) {
      return ui;
    }
    await sleep(200);
  }
  return ui;
}

async function startTask(cdp, intent) {
  await cdp.evaluate(`(() => {
    const el = document.querySelector('#intent');
    el.value = ${JSON.stringify(intent)};
    el.dispatchEvent(new Event('input', {bubbles: true}));
    document.querySelector('#start').click();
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
  const userDataDir = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m3-plan-')); process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} }); return d; })();
  const sessionsFile =
      path.join(userDataDir, 'Default', 'zsubera-agent-sessions.json');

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
          `Boolean(document.querySelector('#plan-mode')) && ` +
          `Boolean(document.querySelector('#plan-card')) && ` +
          `Boolean(document.querySelector('#clear-sessions')) && ` +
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

    const initial = await readUi(cdp);
    check('plan review is opt-in (checkbox present, unchecked by default, card hidden)',
          initial.planModeChecked === false && initial.planShown === false);

    // ---- 1) Plan first: model produces a plan, execution waits ----
    await cdp.evaluate(`(() => {
      const el = document.querySelector('#plan-mode');
      el.checked = true;
      el.dispatchEvent(new Event('change', {bubbles: true}));
      return true;
    })()`);
    const hitsBefore = stats.hits;
    const callsBefore = llmCalls.length;
    await startTask(cdp, '计划任务：读取页面并总结');
    const planUi = await waitUi(
        cdp,
        (u) => u.planShown &&
            (u.status === '等待计划确认' || u.status === '失败'),
        20000);
    log('plan ui =', JSON.stringify({
      status: planUi.status, planShown: planUi.planShown,
      listItems: planUi.planListItems, headings: planUi.planHeadings,
      trace: planUi.traceTitles,
    }));
    check('plan card shown and task waits for review',
          planUi.planShown && planUi.status === '等待计划确认' &&
          planUi.planListItems >= 3 && planUi.planHeadings >= 1 &&
          /打开测试页面/.test(planUi.planText) &&
          planUi.planApproveDisabled === false &&
          planUi.planRejectDisabled === false,
          `status=${planUi.status} items=${planUi.planListItems}`);
    const planCall = llmCalls[callsBefore] || {};
    check('planning turn is tool-free (no tools exposed, no action executed)',
          planCall.tools === undefined &&
          !planUi.traceTitles.includes('open_url'),
          `tools=${JSON.stringify(planCall.tools)} trace=${planUi.traceTitles.join('|')}`);
    check('no page navigation happened while waiting for plan approval',
          stats.hits === hitsBefore, `hits=${stats.hits} before=${hitsBefore}`);

    // ---- 2) Edit the plan card, then approve: edited plan is used ----
    await cdp.evaluate(`(() => {
      document.querySelector('#plan-edit-toggle').click();
      return true;
    })()`);
    await sleep(200);
    const editingUi = await readUi(cdp);
    check('edit toggle switches the plan card to a prefilled textarea',
          editingUi.planEditVisible && !editingUi.planContentVisible &&
          editingUi.planEditToggleText === '预览计划' &&
          editingUi.planEditValue.includes('打开测试页面'),
          `visible=${editingUi.planEditVisible} toggle=${editingUi.planEditToggleText}`);
    const EDITED_MARK = '4. 额外步骤：在结论中追加已编辑标记';
    await cdp.evaluate(`(() => {
      const ta = document.querySelector('#plan-edit');
      ta.value = ta.value + '\\n${EDITED_MARK}';
      ta.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#plan-approve').click();
      return true;
    })()`);
    const approvedUi = await waitUi(
        cdp,
        (u) => u.status === '已完成' && u.conclusion.includes('计划任务已执行'),
        25000);
    const approvalCall = llmCalls[llmCalls.length - 1] || {};
    const approvalMsgs = approvalCall.messages || [];
    const hasPlan = approvalMsgs.some(
        (m) => m.role === 'assistant' && /执行计划/.test(m.content || ''));
    const hasApproval = approvalMsgs.some(
        (m) => m.role === 'user' && /已审阅并批准上述计划/.test(m.content || ''));
    const hasEditedPlan = approvalMsgs.some(
        (m) => m.role === 'assistant' && /额外步骤：在结论中追加已编辑标记/.test(m.content || ''));
    check('approving the plan continues and completes the task',
          approvedUi.status === '已完成' &&
          approvedUi.conclusion.includes('计划任务已执行') &&
          approvedUi.conclusionShown && !approvedUi.planShown &&
          approvedUi.traceTitles.includes('用户已批准执行计划') &&
          approvedUi.traceTitles.includes('open_url'),
          `status=${approvedUi.status} trace=${approvedUi.traceTitles.slice(-6).join('|')}`);
    check('edited plan is what the model receives and follows',
          hasPlan && hasApproval && hasEditedPlan,
          `hasPlan=${hasPlan} hasApproval=${hasApproval} hasEdited=${hasEditedPlan}`);
    check('task archived as a done session chip',
          approvedUi.chips.length === 1 && approvedUi.chips[0].active &&
          approvedUi.chips[0].cls.includes('chip-done') &&
          approvedUi.clearSessionsShown === true);

    // ---- 3) Reject: task cancels without executing anything ----
    const hitsBeforeReject = stats.hits;
    await startTask(cdp, '计划任务：取消示例');
    const planUi2 = await waitUi(
        cdp, (u) => u.planShown && u.status === '等待计划确认', 20000);
    check('second task reaches plan review again',
          planUi2.planShown && planUi2.status === '等待计划确认');
    await cdp.evaluate(`(() => {
      document.querySelector('#plan-reject').click();
      return true;
    })()`);
    const rejectedUi = await waitUi(
        cdp, (u) => u.status === '已取消' && !u.planShown, 10000);
    check('rejecting the plan cancels the task without executing actions',
          rejectedUi.status === '已取消' && !rejectedUi.planShown &&
          stats.hits === hitsBeforeReject &&
          !rejectedUi.traceTitles.includes('open_url') &&
          rejectedUi.traceTitles.includes('用户未批准计划，任务未执行') &&
          rejectedUi.traceErrors.some((t) => /用户未批准执行计划/.test(t)),
          `status=${rejectedUi.status} hits=${stats.hits} trace=${rejectedUi.traceTitles.join('|')}`);
    check('rejected task archived as 已取消 chip',
          rejectedUi.chips.length === 2 && rejectedUi.chips[0].active &&
          rejectedUi.chips[0].cls.includes('chip-cancel') &&
          /已取消/.test(rejectedUi.chips[0].title || '') &&
          /取消示例/.test(rejectedUi.chips[0].label) &&
          rejectedUi.chips[1].cls.includes('chip-done'),
          JSON.stringify(rejectedUi.chips.map((c) => [c.title, c.cls])));

    // ---- 4) Clear history: strip collapses, persisted file emptied ----
    await cdp.evaluate(`(() => {
      document.querySelector('#clear-sessions').click();
      return true;
    })()`);
    let clearedFile = false;
    for (let i = 0; i < 20; i++) {
      await sleep(150);
      if (fs.existsSync(sessionsFile)) {
        try {
          const data = JSON.parse(fs.readFileSync(sessionsFile, 'utf8'));
          if (Array.isArray(data.sessions) && data.sessions.length === 0) {
            clearedFile = true;
            break;
          }
        } catch (e) {}
      }
    }
    const clearedUi = await waitUi(
        cdp, (u) => u.clearSessionsShown === false && u.chips.length === 1, 5000);
    check('clear history removes archived sessions (UI + persisted file)',
          clearedUi.clearSessionsShown === false &&
          clearedUi.chips.length === 1 &&
          !clearedUi.chips[0].cls.includes('chip-done') &&
          clearedFile,
          `chips=${clearedUi.chips.length} fileCleared=${clearedFile}`);

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m3-plan-e2e] ERROR', e);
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
