#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Workflow step retry (Unreleased, 0.27 batch #5) E2E:
//   - workflow form exposes #workflow-retries (0-3); saves `retries` and the
//     card shows 失败重试 N 次;
//   - with retries=2 a step that fails (HTTP 400) on its first attempt is
//     retried with the exact same expanded prompt (including {{input}} /
//     {{prev}}); the successful step records attempts=2, step 2 receives step
//     1's conclusion and records attempts=1;
//   - with retries=1 a step failing every time is attempted twice total, then
//     the workflow fails with ok=false step (attempts=2) and one failure alert;
//   - a kind=workflow schedule whose step fails once then succeeds records the
//     schedule as 已完成 with one run and one 定时流程完成 alert (no failure
//     alert, no premature schedule finalization);
//   - retries=0 fails after exactly one attempt.
//
// Usage: node scripts/m8_workflowretry_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_workflowretry_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19194;
const LLM_PORT = 19195;
const DEBUG_PORT = 19694;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const DEFAULT_INPUT = '重试参数-27Q';
const STEP1 = '第一步：重试测试读取 {{input}}';
const STEP2 = '第二步：重试测试汇总 {{prev}}';
const STEP1_OK = '第一步重试结论：重试后读取成功。';
const STEP2_OK = '第二步重试结论：流程完成。';

const log = (...args) => console.log('[m8-workflowretry-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>流程重试测试页</title></head>
<body><h1>星视 27Q 重试测试页</h1><p>价格：¥2399</p></body></html>`;

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(PAGE_HTML);
    });
    s.listen(SITE_PORT, '127.0.0.1', () => resolve(s));
  });
}

function startLlm(calls, attempts) {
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
        const fail = () => json({error: {
          message: 'workflow retry test failure', type: 'invalid_request_error'}}, 400);
        const ok = (content) => json({id: 'cmpl-wfretry-' + calls.length,
            object: 'chat.completion',
            choices: [{index: 0, finish_reason: 'stop',
                       message: {role: 'assistant', content}}],
            usage: {prompt_tokens: 60, completion_tokens: 12, total_tokens: 72}});
        if (lastUser.includes('第一步：重试测试读取')) {
          attempts.step1 = (attempts.step1 || 0) + 1;
          if (attempts.step1 === 1) { fail(); return; }
          ok(STEP1_OK); return;
        }
        if (lastUser.includes('第二步：重试测试汇总')) {
          attempts.step2 = (attempts.step2 || 0) + 1;
          ok(STEP2_OK); return;
        }
        if (lastUser.includes('失败重试耗尽步骤')) {
          attempts.exhaust = (attempts.exhaust || 0) + 1;
          fail(); return;
        }
        if (lastUser.includes('调度重试步骤')) {
          attempts.sched = (attempts.sched || 0) + 1;
          if (attempts.sched === 1) { fail(); return; }
          ok('调度重试结论：重试后完成。'); return;
        }
        if (lastUser.includes('零重试失败步骤')) {
          attempts.zero = (attempts.zero || 0) + 1;
          fail(); return;
        }
        ok('默认完成。');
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
  const txt = (s) => ((q(s) || {}).textContent || '').trim();
  const val = (s) => { const el = q(s); return el ? el.value : ''; };
  return {
    workflowCards: qa('#workflow-list .sched-card').map((li) => ({
      name: ((li.querySelector('.sched-name') || {}).textContent || '').trim(),
      meta: ((li.querySelector('.sched-meta') || {}).textContent || '').trim(),
      text: (li.textContent || '').replace(/\\s+/g, ' ').trim(),
      inputValue: li.querySelector('.workflow-run-input') ?
          li.querySelector('.workflow-run-input').value : null,
    })),
    alerts: qa('#sched-alerts .sched-alert')
        .map((li) => (li.textContent || '').replace(/\\s+/g, ' ').trim()),
    workflowRetriesValue: val('#workflow-retries'),
    workflowStatus: txt('#workflow-status'),
    schedStatus: txt('#sched-status'),
    schedWorkflowOptions: qa('#sched-workflow-id option').map((o) => o.value),
    addText: txt('#sched-add'),
    onboardingShown: q('#onboarding-overlay') ? !q('#onboarding-overlay').hidden : false,
  };
})()`;

async function waitUi(cdp, pred, timeoutMs = 10000, stepMs = 100) {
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
  const attempts = {};
  const llm = await startLlm(calls, attempts);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-workflowretry-'));
  const schedPath = path.join(userDataDir, 'Default', 'zsubera-agent-schedules.json');
  const readSched = () => {
    try { return JSON.parse(fs.readFileSync(schedPath, 'utf8')); } catch (e) { return null; }
  };
  const workflowOf = (name) => {
    const j = readSched();
    return j ? ((j.workflows || []).find((w) => w.name === name) || null) : null;
  };
  const scheduleOf = (name) => {
    const j = readSched();
    return j ? ((j.schedules || []).find((s) => s.name === name) || null) : null;
  };
  const waitFor = async (getter, pred, timeoutMs = 35000) => {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      last = getter();
      if (last && (() => { try { return pred(last); } catch (e) { return false; } })()) return last;
      await sleep(200);
    }
    return last;
  };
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-workflowretry',
      ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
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
    await sleep(600);
    const tab = await (await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'})).json();
    await sleep(800);
    ac = new Cdp(tab.webSocketDebuggerUrl);
    await ac.open();
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await ac.ev(`Boolean(document.querySelector('#tab-schedules')) && Boolean(document.querySelector('#workflow-retries')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('agent UI not ready');
    let snap = await ac.ev(READ);
    if (snap.onboardingShown) {
      await ac.ev(`(() => { const b = document.querySelector('#ob-skip'); if (b) b.click(); return true; })()`);
      await waitUi(ac, (s) => !s.onboardingShown, 5000);
    }
    await ac.ev(`(() => { document.querySelector('#tab-schedules').click(); return true; })()`);
    await sleep(300);
    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };
    const saveWorkflow = async (name, steps, input, retries) => {
      await ac.ev(`(() => {
        const set = (id, v) => { const el = document.getElementById(id); el.value = v;
          el.dispatchEvent(new Event('input', {bubbles: true})); el.dispatchEvent(new Event('change', {bubbles: true})); };
        set('workflow-name', ${JSON.stringify(name)});
        set('workflow-url', ${JSON.stringify(PAGE_URL)});
        set('workflow-input', ${JSON.stringify(input)});
        set('workflow-retries', ${JSON.stringify(String(retries))});
        set('workflow-steps', ${JSON.stringify(steps)});
        document.getElementById('workflow-save').click();
        return true;
      })()`);
      return waitFor(() => workflowOf(name), (w) => Boolean(w && w.id), 8000);
    };
    const runWorkflowCard = async (name) => {
      return ac.ev(`(() => {
        const card = Array.from(document.querySelectorAll('#workflow-list .sched-card'))
            .find((li) => ((li.querySelector('.sched-name') || {}).textContent || '').trim() === ${JSON.stringify(name)});
        if (!card) return false;
        card.querySelector('.sched-run').click();
        return true;
      })()`);
    };

    // 1) Save workflow with retries=2 + input default; card shows 失败重试 2 次.
    let wf1 = await saveWorkflow('重试成功流程', STEP1 + '\n' + STEP2, DEFAULT_INPUT, 2);
    await waitUi(ac, (s) => s.workflowCards.some((c) => c.name === '重试成功流程' &&
        c.meta.includes('失败重试 2 次')), 8000);
    snap = await ac.ev(READ);
    const card1 = snap.workflowCards.find((c) => c.name === '重试成功流程');
    const formReset = snap.workflowRetriesValue === '0';
    check('workflow form exposes #workflow-retries; saving retries=2 persists it, the card shows 失败重试 2 次 and the form resets to 0',
          Boolean(wf1) && wf1.retries === 2 &&
          card1 && card1.meta.includes('失败重试 2 次') &&
          formReset,
          JSON.stringify({retries: wf1 && wf1.retries, meta: card1 && card1.meta, formReset}));

    // 2) Manual run: step 1 fails HTTP 400 once, retries with the same expanded
    //    prompt, succeeds (attempts=2); step 2 gets step 1's conclusion (attempts=1).
    const mark2 = calls.length;
    await runWorkflowCard('重试成功流程');
    wf1 = await waitFor(() => workflowOf('重试成功流程'), (w) => Number(w.last_run_ms || 0) > 0 &&
        w.last_status === '已完成', 45000);
    await sleep(500);
    const snap2 = await waitUi(ac, (s) => s.workflowCards.some((c) => c.name === '重试成功流程' &&
        c.text.includes('执行记录：第 1 步 完成（共 2 次）；第 2 步 完成')), 8000);
    const card2 = snap2.workflowCards.find((c) => c.name === '重试成功流程');
    const step1Calls2 = calls.slice(mark2).filter((c) => c.lastUser.includes('第一步：重试测试读取'))
        .map((c) => c.lastUser);
    const step2Calls2 = calls.slice(mark2).filter((c) => c.lastUser.includes('第二步：重试测试汇总'))
        .map((c) => c.lastUser);
    check('a failed step (HTTP 400) is retried with the same expanded prompt; after retry succeeds step 1 records attempts=2, step 2 gets {{prev}} and records attempts=1',
          Boolean(wf1) && wf1.last_status === '已完成' &&
          String(wf1.last_conclusion || '').includes(STEP2_OK) &&
          Array.isArray(wf1.last_steps) && wf1.last_steps.length === 2 &&
          wf1.last_steps[0].ok === true && wf1.last_steps[0].attempts === 2 &&
          String(wf1.last_steps[0].detail || '').includes(STEP1_OK) &&
          wf1.last_steps[1].ok === true && wf1.last_steps[1].attempts === 1 &&
          String(wf1.last_steps[1].detail || '').includes(STEP2_OK) &&
          attempts.step1 === 2 && attempts.step2 === 1 &&
          step1Calls2.length === 2 &&
          step1Calls2[0] === '第一步：重试测试读取 ' + DEFAULT_INPUT &&
          step1Calls2[1] === step1Calls2[0] &&
          step2Calls2.length === 1 &&
          step2Calls2[0] === '第二步：重试测试汇总 ' + STEP1_OK &&
          Boolean(card2) && card2.text.includes('执行记录：第 1 步 完成（共 2 次）；第 2 步 完成'),
          JSON.stringify({status: wf1 && wf1.last_status, steps: wf1 && wf1.last_steps,
                          attempts: {...attempts}, step1Calls2, step2Calls2,
                          cardText: card2 && card2.text.slice(-140)}));

    // 3) Retries exhausted: retries=1, always failing -> 2 attempts, failure alert once.
    const wf2 = await saveWorkflow('重试耗尽流程', '失败重试耗尽步骤', '', 1);
    await waitUi(ac, (s) => s.workflowCards.some((c) => c.name === '重试耗尽流程'), 8000);
    await runWorkflowCard('重试耗尽流程');
    const wf2After = await waitFor(() => workflowOf('重试耗尽流程'), (w) => Number(w.last_run_ms || 0) > 0 &&
        w.last_status === '失败', 40000);
    await sleep(500);
    snap = await ac.ev(READ);
    const exhaustAlerts = snap.alerts.filter((a) => a.includes('自动化流程失败：重试耗尽流程'));
    check('with retries=1 an always-failing step is attempted exactly twice, then fails with attempts=2 and raises a single 自动化流程失败 alert',
          Boolean(wf2) && wf2.retries === 1 &&
          Boolean(wf2After) && wf2After.last_status === '失败' &&
          String(wf2After.last_error || '').includes('HTTP 400') &&
          Array.isArray(wf2After.last_steps) && wf2After.last_steps.length === 1 &&
          wf2After.last_steps[0].ok === false && wf2After.last_steps[0].attempts === 2 &&
          attempts.exhaust === 2 &&
          exhaustAlerts.length === 1 && exhaustAlerts[0].includes('HTTP 400') &&
          Array.isArray(wf2After.runs) && wf2After.runs.length === 1 && wf2After.runs[0].ok === false,
          JSON.stringify({retries: wf2 && wf2.retries, status: wf2After && wf2After.last_status,
                          steps: wf2After && wf2After.last_steps,
                          attempts: {...attempts}, alerts: exhaustAlerts.length}));

    // 4) Scheduled workflow retry: fail once then succeed -> status 已完成, one run,
    //    only one 定时流程完成 alert (no failure alert).
    const wf3 = await saveWorkflow('调度重试流程', '调度重试步骤：先失败后成功', '', 1);
    await waitUi(ac, (s) => s.workflowCards.some((c) => c.name === '调度重试流程'), 8000);
    await waitUi(ac, (s) => s.schedWorkflowOptions.includes((wf3 && wf3.id) || '@none'), 8000);
    await ac.ev(`(() => {
      const set = (id, v) => { const el = document.getElementById(id); el.value = v;
        el.dispatchEvent(new Event('input', {bubbles: true})); el.dispatchEvent(new Event('change', {bubbles: true})); };
      set('sched-kind', 'workflow');
      set('sched-name', '调度重试计划');
      set('sched-workflow-id', ${JSON.stringify((wf3 && wf3.id) || '')});
      set('sched-interval', '1');
      document.getElementById('sched-add').click();
      return true;
    })()`);
    const sched0 = await waitFor(() => scheduleOf('调度重试计划'), (s) => Boolean(s && s.id), 8000);
    await waitUi(ac, (s) => s.workflowCards.some((c) => c.name === '调度重试流程'), 5000);
    await ac.ev(`(() => {
      const card = Array.from(document.querySelectorAll('#sched-list .sched-card'))
          .find((li) => ((li.querySelector('.sched-name') || {}).textContent || '').trim() === '调度重试计划');
      if (!card) return false; card.querySelector('.sched-run').click(); return true;
    })()`);
    const schedAfter = await waitFor(() => scheduleOf('调度重试计划'), (s) => Number(s.last_run_ms || 0) > 0 &&
        s.last_status === '已完成', 45000);
    await sleep(500);
    const wf3After = workflowOf('调度重试流程');
    snap = await ac.ev(READ);
    const schedAlerts4 = snap.alerts.filter((a) => a.includes('调度重试计划'));
    check('a scheduled workflow whose step fails once then succeeds is retried in place: schedule 已完成 with one run, workflow attempts=2, one 定时流程完成 alert and no failure alert',
          Boolean(sched0) && Boolean(schedAfter) &&
          schedAfter.last_status === '已完成' &&
          String(schedAfter.last_conclusion || '').includes('调度重试结论：重试后完成。') &&
          Array.isArray(schedAfter.runs) && schedAfter.runs.length === 1 &&
          schedAfter.runs[0].ok === true &&
          Number(schedAfter.next_run_ms) >= Number(schedAfter.last_run_ms) + 55000 &&
          Boolean(wf3After) && wf3After.last_status === '已完成' &&
          Array.isArray(wf3After.last_steps) && wf3After.last_steps.length === 1 &&
          wf3After.last_steps[0].ok === true && wf3After.last_steps[0].attempts === 2 &&
          attempts.sched === 2 &&
          schedAlerts4.length === 1 &&
          schedAlerts4[0].includes('定时流程完成：调度重试计划') &&
          !snap.alerts.some((a) => a.includes('定时流程失败：调度重试计划')),
          JSON.stringify({schedStatus: schedAfter && schedAfter.last_status,
                          runs: schedAfter && (schedAfter.runs || []).length,
                          steps: wf3After && wf3After.last_steps,
                          attempts: {...attempts}, alerts: schedAlerts4}));

    // 5) retries=0 -> exactly one attempt.
    const wf4 = await saveWorkflow('零重试流程', '零重试失败步骤', '', 0);
    await waitUi(ac, (s) => s.workflowCards.some((c) => c.name === '零重试流程'), 8000);
    await runWorkflowCard('零重试流程');
    const wf4After = await waitFor(() => workflowOf('零重试流程'), (w) => Number(w.last_run_ms || 0) > 0 &&
        w.last_status === '失败', 30000);
    await sleep(400);
    check('with retries=0 a failing step is attempted exactly once (no retry) and fails immediately',
          Boolean(wf4) && wf4.retries === 0 &&
          Boolean(wf4After) && wf4After.last_status === '失败' &&
          Array.isArray(wf4After.last_steps) && wf4After.last_steps.length === 1 &&
          wf4After.last_steps[0].ok === false && wf4After.last_steps[0].attempts === 1 &&
          attempts.zero === 1,
          JSON.stringify({retries: wf4 && wf4.retries, status: wf4After && wf4After.last_status,
                          steps: wf4After && wf4After.last_steps, attempts: {...attempts}}));

    const failed = checks.filter((c) => !c.ok);
    log(`summary: ${checks.length - failed.length}/${checks.length} checks passed`);
    if (failed.length) throw new Error('failed checks: ' + failed.map((c) => c.name).join(' | '));
    exitCode = 0;
  } finally {
    try { if (ac) ac.close(); } catch (e) {}
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
    try { llm.closeAllConnections && llm.closeAllConnections(); llm.close(); } catch (e) {}
    try { site.closeAllConnections && site.closeAllConnections(); site.close(); } catch (e) {}
    await sleep(600);
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
  }
  process.exit(exitCode);
}

main().catch((e) => {
  console.error('[m8-workflowretry-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
