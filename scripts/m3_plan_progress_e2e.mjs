#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Plan-review execution progress (update_plan / active plan card) E2E test:
//   - plan review mode: model proposes a plan, user approves it
//   - the approved plan becomes the live "执行计划（执行中，模型可更新）" card
//   - during execution the model calls update_plan(plan) to tick off steps;
//     the card re-renders with the updated Markdown checklist each time
//   - a completion indicator (已完成 X / Y 步（Z%）+ progress bar) is derived
//     from the Markdown task-list items and updates 0/3 → 1/2 → 2/2
//   - every update is traced (plan · 模型更新执行计划) and audited as a
//     read-only read_page allow record; no confirmation card appears
//   - after the task finishes the live card is hidden again
//
// Usage: node scripts/m3_plan_progress_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m3_plan_progress_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18827;
const LLM_PORT = 18828;
const DEBUG_PORT = 19550;
const START_URL = `http://127.0.0.1:${SITE_PORT}/start.html`;

const PLAN_TEXT =
    '- [ ] 1. 读取页面正文\n- [ ] 2. 更新进度并给出结论\n- [ ] 3. 汇总结果';
const PLAN_1 =
    '- [x] 1. 读取页面正文（已完成）\n- [ ] 2. 更新进度并给出结论（进行中）';
const PLAN_2 =
    '- [x] 1. 读取页面正文（已完成）\n- [x] 2. 更新进度并给出结论（已完成）';

const log = (...args) => console.log('[m3-plan-progress-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const START_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>计划进度测试页</title></head>
<body><h1>计划进度测试页</h1><p>用于验证执行计划进度卡片。</p></body></html>`;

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
            id: 'chatcmpl-m3-plan-progress',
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

        // Planning turn: no tools are exposed.
        if (!Array.isArray(parsed.tools) || parsed.tools.length === 0) {
          respond({role: 'assistant', content: PLAN_TEXT}, 'stop');
          return;
        }
        if (toolMsgs.length === 0) {
          // Hold briefly so the test can observe the approved plan (0/3) and
          // its completion indicator before the first update_plan arrives.
          setTimeout(() => callTool('update_plan', {plan: PLAN_1}), 500);
          return;
        }
        if (toolMsgs.length === 1) {
          callTool('read_page', {});
          return;
        }
        if (toolMsgs.length === 2) {
          // Hold briefly so the test can observe the PLAN_1 progress card.
          setTimeout(() => callTool('update_plan', {plan: PLAN_2}), 700);
          return;
        }
        if (toolMsgs.length === 3) {
          // Hold briefly so the test can observe the PLAN_2 progress card.
          setTimeout(
              () => respond({role: 'assistant', content: '计划进度已全部完成'}, 'stop'),
              700);
          return;
        }
        respond({role: 'assistant', content: '计划进度已全部完成'}, 'stop');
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
  const planCard = document.querySelector('#plan-card');
  const activePlanCard = document.querySelector('#active-plan-card');
  const confirmCard = document.querySelector('#confirm-card');
  const traceItems = Array.from(document.querySelectorAll('#trace li')).map(li => ({
    kind: (li.querySelector('.kind') || {}).textContent || '',
    title: (li.querySelector('summary span:last-child') || {}).textContent || '',
    detail: ((li.querySelector('pre') || {}).textContent || '').slice(0, 400),
  }));
  const auditItems = Array.from(document.querySelectorAll('#audit > li')).map(li => ({
    summary: (li.querySelector('summary') || {}).textContent || '',
    body: (li.querySelector('pre') || {}).textContent || '',
  }));
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    pending: confirmCard ? !confirmCard.hidden : false,
    plan: {shown: planCard ? !planCard.hidden : false, text: txt('#plan-content')},
    activePlan: {
      shown: activePlanCard ? !activePlanCard.hidden : false,
      title: txt('#active-plan-title'),
      text: txt('#active-plan-content'),
      progress: txt('#active-plan-progress'),
      barShown: !(document.querySelector('#active-plan-bar') ||
          {hidden: true}).hidden,
      fillWidth: ((document.querySelector('#active-plan-fill') || {}).style ||
          {}).width || '',
    },
    traceItems, auditItems,
  };
})()`;

async function main() {
  if (!fs.existsSync(CHROME)) {
    throw new Error('chrome.exe not found: ' + CHROME);
  }
  if (!fs.existsSync(AGENTD)) {
    throw new Error('agentd.exe not found: ' + AGENTD);
  }
  const siteServer = await startSiteServer();
  const {server: llmServer, calls} = await startFakeLlm();
  const userDataDir = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m3-plan-progress-')); process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} }); return d; })();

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
          `Boolean(document.querySelector('#active-plan-card')) && ` +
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

    // ---- Start in plan-review mode ----
    await cdp.evaluate(`(() => {
      document.querySelector('#tab-task').click();
      const pm = document.querySelector('#plan-mode');
      pm.checked = true;
      pm.dispatchEvent(new Event('change', {bubbles: true}));
      const el = document.querySelector('#intent');
      el.value = '计划进度测试：读取页面并汇报';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#start').click();
      return true;
    })()`);

    // Wait for the plan card, then approve it.
    let snap = null;
    let planSeen = false;
    let planText = '';
    for (let i = 0; i < 100; i++) {
      await sleep(150);
      snap = await cdp.evaluate(READ_STATE);
      if (snap.plan.shown && snap.plan.text.trim()) {
        planSeen = true;
        planText = snap.plan.text;
        break;
      }
    }
    await cdp.evaluate(
        `(() => { document.querySelector('#plan-approve').click(); return true; })()`);

    // Observe the live active-plan card while the task runs.
    const seen = {
      runningTitle: false, plan1: false, plan2: false, texts: [],
      progress: [],
    };
    for (let i = 0; i < 200; i++) {
      await sleep(60);
      snap = await cdp.evaluate(READ_STATE);
      if (snap.activePlan.shown) {
        const p = `${snap.activePlan.progress}|${snap.activePlan.fillWidth}|` +
            `${snap.activePlan.barShown}`;
        if (seen.progress[seen.progress.length - 1] !== p) {
          seen.progress.push(p);
        }
        const t = snap.activePlan.text;
        if (snap.status.includes('模型') || snap.status.includes('正在') ||
            snap.status.includes('策略') || snap.status.includes('执行')) {
          if (/执行中/.test(snap.activePlan.title)) {
            seen.runningTitle = true;
          }
        }
        if (t.includes('1. 读取页面正文（已完成）') &&
            t.includes('更新进度并给出结论（进行中）')) {
          seen.plan1 = true;
        }
        if (t.includes('1. 读取页面正文（已完成）') &&
            t.includes('更新进度并给出结论（已完成）')) {
          seen.plan2 = true;
        }
        if (seen.texts[seen.texts.length - 1] !== t) {
          seen.texts.push(t);
        }
      }
      if (snap.status === '已完成' || snap.status === '失败' ||
          snap.status === '已取消') {
        break;
      }
    }
    await sleep(700);
    snap = await cdp.evaluate(READ_STATE);
    log(`status=${snap.status} conclusion=${(snap.conclusion || '').slice(0, 40)}`);
    log(`trace=${snap.traceItems.map((t) => `${t.kind}:${t.title}`).join(' | ')}`);
    log(`audit=${snap.auditItems.map((a) => a.summary).join(' | ')}`);
    log('seen active plan texts: ' + JSON.stringify(seen.texts));

    // ---- Checks ----
    check('plan card shows the proposed checklist and is approved',
          planSeen && /读取页面正文/.test(planText) &&
          /汇总结果/.test(planText) &&
          snap.traceItems.some(
              (t) => t.kind === 'plan' && /用户已批准执行计划/.test(t.title)),
          JSON.stringify({planText: planText.slice(0, 80)}));
    check('live active-plan card is shown while running with 执行中 title and first update',
          seen.runningTitle && seen.plan1,
          JSON.stringify(seen));
    check('active-plan card re-renders with the second update (all steps done)',
          seen.plan2, JSON.stringify(seen.texts));
    const expectedProgress = [
      '已完成 0 / 3 步（0%）|0%|true',
      '已完成 1 / 2 步（50%）|50%|true',
      '已完成 2 / 2 步（100%）|100%|true',
    ];
    check('completion indicator tracks 0/3 → 1/2 (50%) → 2/2 (100%) from task-list items',
          expectedProgress.every((e) => seen.progress.includes(e)),
          JSON.stringify(seen.progress));
    const plan1Timed = seen.texts.find(
        (t) => t.includes('读取页面正文（已完成）') &&
            t.includes('更新进度并给出结论（进行中）')) || '';
    const plan2Timed = [...seen.texts].reverse().find(
        (t) => t.includes('读取页面正文（已完成）') &&
            t.includes('更新进度并给出结论（已完成）')) || '';
    check('completed plan items show 用时 and the current item shows 进行中',
          /读取页面正文（已完成）[\s\S]{0,20}?用时 \d+ 秒/.test(plan1Timed) &&
          /更新进度并给出结论（进行中）[\s\S]{0,20}?进行中 \d+ 秒/.test(plan1Timed),
          JSON.stringify(plan1Timed.slice(0, 260)));
    check('after the second update both finished items show 用时 and 进行中 is gone',
          /读取页面正文（已完成）[\s\S]{0,20}?用时 \d+ 秒/.test(plan2Timed) &&
          /更新进度并给出结论（已完成）[\s\S]{0,20}?用时 \d+ 秒/.test(plan2Timed) &&
          !/进行中 \d+ 秒/.test(plan2Timed),
          JSON.stringify(plan2Timed.slice(0, 260)));
    check('task completes and the live plan card is hidden again afterwards',
          snap.status === '已完成' && !snap.pending &&
          /计划进度已全部完成/.test(snap.conclusion) &&
          !snap.activePlan.shown,
          JSON.stringify({status: snap.status,
                          activePlanShown: snap.activePlan.shown}));

    // ---- Trace & audit ----
    const planTraces = snap.traceItems.filter((t) => t.kind === 'plan');
    const updates = planTraces.filter((t) => /模型更新执行计划/.test(t.title));
    const actions = snap.traceItems.filter(
        (t) => t.kind === 'action').map((t) => t.title);
    check('trace records both update_plan calls with the updated plans',
          updates.length === 2 &&
          /更新进度并给出结论（进行中）/.test(updates[0].detail || '') &&
          /更新进度并给出结论（已完成）/.test(updates[1].detail || '') &&
          actions.join(',') === 'update_plan,read_page,update_plan' &&
          planTraces.some((t) => /生成执行计划/.test(t.title)),
          JSON.stringify({planTraces: planTraces.map((t) => t.title),
                          actions}));
    const audit = snap.auditItems.map((a) => JSON.parse(a.body));
    check('update_plan and read_page are audited as read-only read_page allows (3)',
          audit.length === 3 &&
          audit.every((r) => r.type === 'read_page' && r.risk === 'read' &&
              r.decision === 'allow'),
          JSON.stringify(audit.map((r) => [r.type, r.risk, r.decision])));

    // ---- Schema & approval instruction ----
    const execCall = calls.find(
        (c) => Array.isArray(c.tools) && c.tools.length > 0);
    const execTools = ((execCall || {}).tools || []).map(
        (t) => t.function && t.function.name);
    const approvalMsgs = ((execCall || {}).messages || []).filter(
        (m) => m.role === 'user');
    const approvalText = String(
        (approvalMsgs[approvalMsgs.length - 1] || {}).content || '');
    check('schema exposes update_plan and approval tells the model to keep it updated',
          execTools.includes('update_plan') && execTools.length >= 13 &&
          /update_plan\(plan\)/.test(approvalText) &&
          /任务清单/.test(approvalText),
          JSON.stringify({toolCount: execTools.length,
                          approvalText: approvalText.slice(0, 120)}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m3-plan-progress-e2e] ERROR', e);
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
