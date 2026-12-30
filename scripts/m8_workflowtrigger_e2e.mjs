#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Scheduled workflow triggers (Unreleased, 0.27) E2E:
//   - the schedule form's kind select gains 自动化流程: choosing it hides
//     URL/intent fields and shows #sched-workflow-field with a workflow
//     select populated from saved workflows; saving persists a schedule with
//     kind="workflow", workflow_id and empty url, rendered as
//     "自动化流程 · 定时" with 流程：<name>;
//   - 「立即运行」 on that schedule runs the bound workflow on a background
//     tab (two sequential fake-LLM calls with {{prev}} replaced), updates the
//     workflow card and the schedule (last_status 已完成, re-armed next_run_ms,
//     runs[0].ok=true), raises "定时流程完成：<schedule name>" and closes the
//     background tab;
//   - a failing scheduled workflow (fake LLM HTTP 400) stops, records
//     last_status 失败 / HTTP 400 on the schedule + workflow, raises
//     "定时流程失败：<schedule name>", re-arms next_run_ms and closes its tab;
//   - invalid bindings are rejected: empty workflow_id client-side
//     (请先选择一个自动化流程), nonexistent workflow_id server-side
//     (请选择一个存在的自动化流程...), leaving saved schedules unchanged.
//
// Usage: node scripts/m8_workflowtrigger_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_workflowtrigger_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19184;
const LLM_PORT = 19185;
const DEBUG_PORT = 19685;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>定时流程测试页</title></head>
<body><h1>定时流程测试页</h1><p>定时流程使用的测试页面。</p></body></html>`;

const log = (...args) => console.log('[m8-workflowtrigger-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
      req.on('end', async () => {
        let parsed = {};
        try { parsed = JSON.parse(body); } catch (e) {}
        const msgs = parsed.messages || [];
        const users = msgs.filter((m) => m.role === 'user');
        const lastUser = String(((users[users.length - 1]) || {}).content || '');
        calls.push({lastUser});
        await sleep(40);
        const json = (obj, status = 200) => {
          res.writeHead(status, {'Content-Type': 'application/json'});
          res.end(JSON.stringify(obj));
        };
        if (lastUser.includes('失败步骤')) {
          json({error: {message: 'scheduled workflow step failed', type: 'invalid_request_error'}}, 400);
          return;
        }
        let conclusion = '未分类结论';
        if (lastUser.includes('定时第二步')) {
          conclusion = '定时第二步结论-收到23';
        } else if (lastUser.includes('定时第一步')) {
          conclusion = '定时第一步结论-23';
        }
        json({
          id: 'cmpl-wftrigger-' + calls.length,
          object: 'chat.completion',
          choices: [{index: 0, finish_reason: 'stop',
                     message: {role: 'assistant', content: conclusion}}],
          usage: {prompt_tokens: 60, completion_tokens: 12, total_tokens: 72},
        });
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
      for (const {reject} of this.pending.values()) reject(new Error('CDP closed'));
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
  close() { try { this.ws.close(); } catch (e) {} }
}

async function waitDebug() {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${D}/json/version`)).ok) return; } catch (e) {}
    await sleep(500);
  }
  throw new Error('DevTools endpoint did not come up');
}

async function pageTargets() {
  const list = await (await fetch(`${D}/json/list`)).json();
  return list.filter((t) => t.type === 'page' && t.url.startsWith(`http://127.0.0.1:${SITE_PORT}/`));
}

const READ = `(() => {
  const q = (s) => document.querySelector(s);
  const qa = (s) => Array.from(document.querySelectorAll(s));
  const txt = (s) => (q(s) || {}).textContent || '';
  const card = (name) => qa('#sched-list .sched-card').find((c) => (c.textContent || '').includes(name));
  const wfCard = (name) => qa('#workflow-list .sched-card').find((c) => (c.textContent || '').includes(name));
  return {
    schedStatus: txt('#sched-status'),
    workflowStatus: txt('#workflow-status'),
    scheduleCards: qa('#sched-list .sched-card').map((c) => c.textContent || ''),
    scheduleOne: card('每日定时流程') ? (card('每日定时流程').textContent || '') : '',
    scheduleFail: card('失败定时流程') ? (card('失败定时流程').textContent || '') : '',
    wfOne: wfCard('定时双步流程') ? (wfCard('定时双步流程').textContent || '') : '',
    wfFail: wfCard('定时失败流程') ? (wfCard('定时失败流程').textContent || '') : '',
    alerts: qa('#sched-alerts li').map((li) => li.textContent || ''),
    workflowFieldHidden: q('#sched-workflow-field') ? q('#sched-workflow-field').hidden : true,
    urlFieldHidden: q('#sched-url-field') ? q('#sched-url-field').hidden : true,
    intentFieldHidden: q('#sched-intent-field') ? q('#sched-intent-field').hidden : true,
    workflowOptions: qa('#sched-workflow-id option').map((o) => ({v: o.value, t: o.textContent || ''})),
    onboardingShown: q('#onboarding-overlay') ? !q('#onboarding-overlay').hidden : false,
  };
})()`;

async function waitUi(cdp, pred, timeoutMs = 15000, stepMs = 120) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await cdp.ev(READ);
    if (pred(last)) return last;
    await sleep(stepMs);
  }
  return last;
}

function readSchedules(userDataDir) {
  try {
    return JSON.parse(fs.readFileSync(
        path.join(userDataDir, 'Default', 'zsubera-agent-schedules.json'), 'utf8'));
  } catch (e) { return null; }
}

async function waitFile(userDataDir, pred, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = readSchedules(userDataDir);
    if (last && pred(last)) return last;
    await sleep(150);
  }
  return last;
}

async function createWorkflowUi(cdp, name, url, steps) {
  await cdp.ev(`(() => {
    const set = (id, v) => {
      const el = document.getElementById(id);
      el.value = v;
      el.dispatchEvent(new Event('input', {bubbles: true}));
    };
    set('workflow-name', ${JSON.stringify(name)});
    set('workflow-url', ${JSON.stringify(url)});
    set('workflow-steps', ${JSON.stringify(steps)});
    document.getElementById('workflow-save').click();
    return true;
  })()`);
  return waitUi(cdp, (s) => s.workflowStatus.includes('已保存流程') &&
      s.workflowOptions.some((o) => o.t.includes(name)), 8000);
}

async function createWorkflowScheduleUi(cdp, scheduleName, workflowName) {
  await cdp.ev(`(() => {
    const kind = document.getElementById('sched-kind');
    kind.value = 'workflow';
    kind.dispatchEvent(new Event('change', {bubbles: true}));
    const sel = document.getElementById('sched-workflow-id');
    const opt = Array.from(sel.options).find((o) => (o.textContent || '').includes(${JSON.stringify(workflowName)}));
    sel.value = opt ? opt.value : '';
    const set = (id, v) => {
      const el = document.getElementById(id);
      el.value = v;
      el.dispatchEvent(new Event('input', {bubbles: true}));
    };
    set('sched-name', ${JSON.stringify(scheduleName)});
    set('sched-interval', '60');
    document.getElementById('sched-add').click();
    return true;
  })()`);
  return waitUi(cdp, (s) => s.schedStatus.includes('已添加') &&
      s.scheduleCards.some((c) => c.includes(scheduleName)), 8000);
}

async function runScheduleCard(cdp, name) {
  await cdp.ev(`(() => {
    const card = Array.from(document.querySelectorAll('#sched-list .sched-card'))
        .find((c) => (c.textContent || '').includes(${JSON.stringify(name)}));
    card.querySelector('.sched-run').click();
    return true;
  })()`);
}

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const calls = [];
  const llm = await startLlm(calls);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-workflowtrigger-'));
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
      ZSUBERA_LLM_API_KEY: 'workflow-trigger-key',
      ZSUBERA_LLM_MODEL: 'workflow-model',
      ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
      ZSUBERA_NO_SHELL_OPEN: '1',
    },
    stdio: 'ignore',
  });
  let ac = null;
  let exitCode = 1;
  try {
    await waitDebug();
    await sleep(700);
    const tab = await (await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'})).json();
    await sleep(800);
    ac = new Cdp(tab.webSocketDebuggerUrl);
    await ac.open();
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await ac.ev(`Boolean(document.querySelector('#workflow-save')) && Boolean(document.querySelector('#sched-workflow-id')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('agent UI not ready');
    let snap = await ac.ev(READ);
    if (snap.onboardingShown) {
      await ac.ev(`(() => { const b = document.querySelector('#ob-skip'); if (b) b.click(); return true; })()`);
      await waitUi(ac, (s) => !s.onboardingShown, 5000);
    }
    await ac.ev(`(() => { document.querySelector('#tab-zh') && true; document.querySelector('#tab-schedules').click(); return true; })()`);
    snap = await waitUi(ac, (s) => Boolean(s.workflowOptions), 6000);
    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    // 1) Create workflow + schedule kind=workflow from UI.
    await createWorkflowUi(ac, '定时双步流程', PAGE_URL,
                           '定时第一步：输出数字 23\n定时第二步：带上上一步：{{prev}}');
    snap = await createWorkflowScheduleUi(ac, '每日定时流程', '定时双步流程');
    let file = await waitFile(userDataDir,
        (j) => (j.schedules || []).some((s) => s.name === '每日定时流程' && s.workflow_id));
    const wf1 = file && (file.workflows || []).find((w) => w.name === '定时双步流程');
    const sched1 = file && (file.schedules || []).find((s) => s.name === '每日定时流程');
    check('schedule form offers kind 自动化流程, hides URL/intent fields and shows the workflow selector; saving persists kind=workflow with workflow_id + empty url and renders 自动化流程 · 定时 + 流程：定时双步流程',
          snap.scheduleOne.includes('每日定时流程') &&
          snap.scheduleOne.includes('自动化流程 · 定时') &&
          snap.scheduleOne.includes('流程：定时双步流程') &&
          Boolean(wf1) && Boolean(sched1) &&
          sched1.kind === 'workflow' && sched1.workflow_id === wf1.id &&
          sched1.url === '' && sched1.intent === '' &&
          snap.workflowOptions.some((o) => o.v === wf1.id && o.t.includes('定时双步流程')),
          JSON.stringify({scheduleOne: snap.scheduleOne.slice(0, 180),
                          kind: sched1 && sched1.kind, workflow_id: sched1 && sched1.workflow_id,
                          url: sched1 && sched1.url}));

    // 2) Run schedule now -> workflow executes sequentially with {{prev}}, updates schedule + workflow + alert.
    const beforeCalls = calls.length;
    await runScheduleCard(ac, '每日定时流程');
    snap = await waitUi(ac, (s) => s.scheduleOne.includes('已完成') &&
        s.wfOne.includes('执行记录：第 1 步 完成；第 2 步 完成') &&
        s.wfOne.includes('定时第二步结论-收到23') &&
        s.alerts.some((a) => a.includes('定时流程完成：每日定时流程')), 25000);
    await sleep(500);
    file = await waitFile(userDataDir, (j) => {
      const s = (j.schedules || []).find((x) => x.name === '每日定时流程');
      return s && s.last_status === '已完成' && (s.runs || []).length === 1;
    }, 8000);
    const s1After = file && (file.schedules || []).find((s) => s.name === '每日定时流程');
    const wf1After = file && (file.workflows || []).find((w) => w.name === '定时双步流程');
    const triggerCalls = calls.slice(beforeCalls);
    const step2 = triggerCalls.find((c) => c.lastUser.includes('定时第二步'));
    const openTabs = await pageTargets();
    const nowMs = Date.now();
    check('「立即运行」 on a scheduled workflow runs the two steps sequentially with {{prev}} replaced, marks workflow + schedule 已完成 with re-armed next_run_ms, raises 定时流程完成 and closes the background tab',
          triggerCalls.length === 2 &&
          Boolean(step2) && step2.lastUser.includes('定时第一步结论-23') &&
          !step2.lastUser.includes('{{prev}}') &&
          snap.wfOne.includes('定时第二步结论-收到23') &&
          snap.alerts.some((a) => a.includes('定时流程完成：每日定时流程')) &&
          Boolean(s1After) && s1After.last_status === '已完成' &&
          (s1After.last_conclusion || '').includes('定时第二步结论-收到23') &&
          Number(s1After.next_run_ms || 0) > Number(s1After.last_run_ms || 0) &&
          Number(s1After.next_run_ms || 0) > nowMs - 5000 &&
          (s1After.runs || []).length === 1 && s1After.runs[0].ok === true &&
          Boolean(wf1After) && wf1After.last_status === '已完成' &&
          (wf1After.last_steps || []).length === 2 &&
          openTabs.length === 1,
          JSON.stringify({calls: triggerCalls.map((c) => c.lastUser.slice(0, 70)),
                          schedStatus: s1After && s1After.last_status,
                          nextInMs: s1After && (s1After.next_run_ms - s1After.last_run_ms),
                          runs: s1After && s1After.runs,
                          alerts: snap.alerts.slice(0, 3), openTabs: openTabs.length}));

    // 3) Scheduled workflow failure: stops, records error + 定时流程失败 alert, re-arms next run.
    await createWorkflowUi(ac, '定时失败流程', PAGE_URL, '失败步骤：定时流程立即失败');
    await createWorkflowScheduleUi(ac, '失败定时流程', '定时失败流程');
    const beforeFailCalls = calls.length;
    await runScheduleCard(ac, '失败定时流程');
    snap = await waitUi(ac, (s) => s.scheduleFail.includes('失败') &&
        s.wfFail.includes('失败') &&
        s.alerts.some((a) => a.includes('定时流程失败：失败定时流程')), 20000);
    await sleep(500);
    file = await waitFile(userDataDir, (j) => {
      const s = (j.schedules || []).find((x) => x.name === '失败定时流程');
      return s && s.last_status === '失败';
    }, 8000);
    const schedFail = file && (file.schedules || []).find((s) => s.name === '失败定时流程');
    const wfFail = file && (file.workflows || []).find((w) => w.name === '定时失败流程');
    const failCalls = calls.slice(beforeFailCalls);
    const failTabs = await pageTargets();
    check('a failing scheduled workflow stops with schedule/workflow last_status 失败 + HTTP 400 error, raises 定时流程失败, re-arms next_run_ms and closes its tab',
          failCalls.length === 1 && failCalls[0].lastUser.includes('失败步骤') &&
          Boolean(schedFail) && schedFail.last_status === '失败' &&
          (schedFail.last_error || '').includes('HTTP 400') &&
          Number(schedFail.next_run_ms || 0) > Number(schedFail.last_run_ms || 0) &&
          (schedFail.runs || []).length === 1 && schedFail.runs[0].ok === false &&
          Boolean(wfFail) && wfFail.last_status === '失败' &&
          snap.alerts.some((a) => a.includes('定时流程失败：失败定时流程')) &&
          failTabs.length === 1,
          JSON.stringify({calls: failCalls.map((c) => c.lastUser.slice(0, 60)),
                          lastStatus: schedFail && schedFail.last_status,
                          lastError: schedFail && schedFail.last_error,
                          alerts: snap.alerts.slice(0, 3), openTabs: failTabs.length}));

    // 4) Invalid workflow bindings rejected.
    await ac.ev(`(() => {
      const kind = document.getElementById('sched-kind');
      kind.value = 'workflow';
      kind.dispatchEvent(new Event('change', {bubbles: true}));
      const sel = document.getElementById('sched-workflow-id');
      sel.value = '';
      document.getElementById('sched-add').click();
      return true;
    })()`);
    snap = await waitUi(ac, (s) => s.schedStatus.includes('请先选择一个自动化流程'), 3000);
    const emptyBinding = snap.schedStatus.includes('请先选择一个自动化流程');
    await ac.ev(`(() => {
      chrome.send('addSchedule', [{kind: 'workflow', name: '无效绑定流程',
          workflow_id: 'wf-does-not-exist', interval_ms: 60000}]);
      return true;
    })()`);
    snap = await waitUi(ac, (s) => s.schedStatus.includes('请选择一个存在的自动化流程'), 4000);
    const missingBinding = snap.schedStatus.includes('请选择一个存在的自动化流程');
    const fileAfter = readSchedules(userDataDir);
    const schedCount = fileAfter && Array.isArray(fileAfter.schedules) ? fileAfter.schedules.length : -1;
    check('workflow schedules reject empty workflow_id client-side (请先选择一个自动化流程) and nonexistent workflow_id service-side (请选择一个存在的自动化流程…), leaving saved schedules unchanged',
          emptyBinding && missingBinding && schedCount === 2,
          JSON.stringify({emptyBinding, missingBinding, status: snap.schedStatus, schedules: schedCount}));

    const failed = checks.filter((c) => !c.ok);
    log(`summary: ${checks.length - failed.length}/${checks.length} checks passed`);
    if (failed.length) throw new Error('failed checks: ' + failed.map((c) => c.name).join(' | '));
    exitCode = 0;
  } finally {
    try { if (ac) ac.close(); } catch (e) {}
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
    try { llm.close(); site.close(); } catch (e) {}
    await sleep(500);
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
    try { fs.rmSync(userDataDir, {recursive: true, force: true, maxRetries: 5, retryDelay: 200}); } catch (e) {}
  }
  process.exit(exitCode);
}

main().catch((e) => {
  console.error('[m8-workflowtrigger-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
