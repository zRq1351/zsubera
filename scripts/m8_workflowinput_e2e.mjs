#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Workflow parameter (Unreleased, 0.27 batch #4) E2E:
//   - workflow form exposes #workflow-input, saves `input` default, shows the
//     parameter + per-run input on the workflow card; workflow schedule form
//     exposes #sched-workflow-input, persists workflow_input override and
//     prefills it on 编辑;
//   - manual run with a per-run override expands {{input}} in every step and
//     {{prev}} in step 2, without mutating the saved default input;
//   - manual run with an empty override falls back to the saved default input;
//   - a kind=workflow schedule runs with its workflow_input override;
//   - oversized (>2000 bytes) workflow default input, schedule override and
//     manual run override are rejected service-side without changing data.
//
// Usage: node scripts/m8_workflowinput_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_workflowinput_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19192;
const LLM_PORT = 19193;
const DEBUG_PORT = 19692;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const WF_NAME = '带参数流程';
const SCHED_NAME = '定时参数计划';
const DEFAULT_INPUT = '默认商品：星视 27Q';
const RUN_OVERRIDE = '手动参数-27Q Max';
const SCHED_OVERRIDE = '定时覆盖参数-27Q Ultra';
const STEP1 = '第一步：读取商品 {{input}}';
const STEP2 = '第二步：汇总参数 {{input}}；上一步：{{prev}}';
const STEP1_CONCLUSION = '第一步结论：已读取。';
const STEP2_CONCLUSION = '第二步结论：已汇总。';

const log = (...args) => console.log('[m8-workflowinput-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>流程参数测试页</title></head>
<body><h1>星视 27Q 参数测试页</h1><p>价格：¥2399</p></body></html>`;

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
        await sleep(50);
        let content = '默认完成。';
        if (lastUser.includes('第一步：读取商品')) {
          content = STEP1_CONCLUSION;
        } else if (lastUser.includes('第二步：汇总参数')) {
          content = STEP2_CONCLUSION;
        }
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({id: 'cmpl-wfinput-' + calls.length,
            object: 'chat.completion',
            choices: [{index: 0, finish_reason: 'stop',
                       message: {role: 'assistant', content}}],
            usage: {prompt_tokens: 60, completion_tokens: 12, total_tokens: 72}}));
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
    schedCards: qa('#sched-list .sched-card').map((li) => ({
      name: ((li.querySelector('.sched-name') || {}).textContent || '').trim(),
      meta: ((li.querySelector('.sched-meta') || {}).textContent || '').trim(),
    })),
    workflowCards: qa('#workflow-list .sched-card').map((li) => ({
      name: ((li.querySelector('.sched-name') || {}).textContent || '').trim(),
      text: (li.textContent || '').replace(/\\s+/g, ' ').trim(),
      param: ((li.querySelector('.workflow-param') || {}).textContent || '').trim(),
      inputValue: li.querySelector('.workflow-run-input') ?
          li.querySelector('.workflow-run-input').value : null,
    })),
    alerts: qa('#sched-alerts .sched-alert')
        .map((li) => (li.textContent || '').replace(/\\s+/g, ' ').trim()),
    addText: txt('#sched-add'),
    workflowInputValue: val('#workflow-input'),
    workflowStatus: txt('#workflow-status'),
    schedStatus: txt('#sched-status'),
    schedWorkflowInputValue: val('#sched-workflow-input'),
    schedWorkflowIdValue: val('#sched-workflow-id'),
    schedWorkflowInputHidden: q('#sched-workflow-input-field') ?
        q('#sched-workflow-input-field').hidden : true,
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
  const llm = await startLlm(calls);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-workflowinput-'));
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-workflowinput',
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
      ready = await ac.ev(`Boolean(document.querySelector('#tab-schedules')) && Boolean(document.querySelector('#workflow-input')) && Boolean(document.querySelector('#sched-workflow-input')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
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

    // 1) Save workflow with default input + schedule with workflow_input override.
    await ac.ev(`(() => {
      const set = (id, v) => { const el = document.getElementById(id); el.value = v;
        el.dispatchEvent(new Event('input', {bubbles: true})); el.dispatchEvent(new Event('change', {bubbles: true})); };
      set('workflow-name', ${JSON.stringify(WF_NAME)});
      set('workflow-url', ${JSON.stringify(PAGE_URL)});
      set('workflow-input', ${JSON.stringify(DEFAULT_INPUT)});
      set('workflow-steps', ${JSON.stringify(STEP1 + '\n' + STEP2)});
      document.getElementById('workflow-save').click();
      return true;
    })()`);
    let wf = await waitFor(() => workflowOf(WF_NAME), (w) => Boolean(w && w.id), 8000);
    snap = await waitUi(ac, (s) => s.workflowCards.some((c) => c.name === WF_NAME &&
        c.inputValue === DEFAULT_INPUT), 8000);
    const card0 = snap.workflowCards.find((c) => c.name === WF_NAME);
    // Create a kind=workflow schedule with its own override param.
    await ac.ev(`(() => {
      const set = (id, v) => { const el = document.getElementById(id); el.value = v;
        el.dispatchEvent(new Event('input', {bubbles: true})); el.dispatchEvent(new Event('change', {bubbles: true})); };
      set('sched-kind', 'workflow');
      set('sched-name', ${JSON.stringify(SCHED_NAME)});
      set('sched-workflow-id', ${JSON.stringify((wf && wf.id) || '')});
      set('sched-workflow-input', ${JSON.stringify(SCHED_OVERRIDE)});
      set('sched-interval', '1');
      document.getElementById('sched-add').click();
      return true;
    })()`);
    let sched = await waitFor(() => scheduleOf(SCHED_NAME), (s) => Boolean(s && s.id), 8000);
    snap = await waitUi(ac, (s) => s.schedCards.some((c) => c.name === SCHED_NAME &&
        c.meta.includes('参数：' + SCHED_OVERRIDE)), 8000);
    const schedCard = snap.schedCards.find((c) => c.name === SCHED_NAME);
    // Edit roundtrip prefills workflow_input.
    await ac.ev(`(() => {
      const card = Array.from(document.querySelectorAll('#sched-list .sched-card'))
          .find((li) => ((li.querySelector('.sched-name') || {}).textContent || '').trim() === ${JSON.stringify(SCHED_NAME)});
      if (!card) return false; card.querySelector('.sched-edit').click(); return true;
    })()`);
    snap = await waitUi(ac, (s) => s.addText === '保存修改', 5000);
    const editPrefill = snap.schedWorkflowInputValue === SCHED_OVERRIDE &&
        snap.schedWorkflowIdValue === (wf && wf.id) && !snap.schedWorkflowInputHidden;
    await ac.ev(`(() => { document.getElementById('sched-cancel-edit').click(); return true; })()`);
    await sleep(200);
    check('workflow form saves default input; card shows 参数 and per-run input; workflow schedule exposes #sched-workflow-input, persists workflow_input override, shows 参数 on the card and prefills on 编辑',
          Boolean(wf) && wf.input === DEFAULT_INPUT &&
          Array.isArray(wf.steps) && wf.steps[0] === STEP1 && wf.steps[1] === STEP2 &&
          Boolean(card0) && card0.param === '参数：' + DEFAULT_INPUT &&
          card0.inputValue === DEFAULT_INPUT &&
          Boolean(sched) && sched.kind === 'workflow' &&
          sched.workflow_id === (wf && wf.id) &&
          sched.workflow_input === SCHED_OVERRIDE &&
          Boolean(schedCard) && schedCard.meta.includes('流程：' + WF_NAME) &&
          editPrefill,
          JSON.stringify({wfInput: wf && wf.input, wfSteps: wf && wf.steps,
                          param: card0 && card0.param, inputValue: card0 && card0.inputValue,
                          schedInput: sched && sched.workflow_input,
                          meta: schedCard && schedCard.meta, editPrefill}));

    // 2) Manual run with a per-run override.
    let callMark = calls.length;
    await ac.ev(`(() => {
      const card = Array.from(document.querySelectorAll('#workflow-list .sched-card'))
          .find((li) => ((li.querySelector('.sched-name') || {}).textContent || '').trim() === ${JSON.stringify(WF_NAME)});
      if (!card) return false;
      const input = card.querySelector('.workflow-run-input');
      if (!input) return false;
      input.value = ${JSON.stringify(RUN_OVERRIDE)};
      card.querySelector('.sched-run').click();
      return true;
    })()`);
    wf = await waitFor(() => workflowOf(WF_NAME), (w) => Number(w.last_run_ms || 0) > 0 &&
        w.last_status === '已完成', 40000);
    await sleep(500);
    const run1Calls = calls.slice(callMark).map((c) => c.lastUser);
    const run1Step1 = run1Calls.find((u) => u.includes('第一步：读取商品'));
    const run1Step2 = run1Calls.find((u) => u.includes('第二步：汇总参数'));
    const wfSaved1 = workflowOf(WF_NAME);
    const openTabs1 = (await pageTargets()).length;
    check('manual run with a per-run override expands {{input}} in both steps and {{prev}} in step 2, without mutating the saved default input',
          Boolean(wf) && wf.last_status === '已完成' &&
          String(wf.last_conclusion || '').includes(STEP2_CONCLUSION) &&
          Array.isArray(wf.last_steps) && wf.last_steps.length === 2 &&
          wf.last_steps.every((s) => s.ok) &&
          Boolean(run1Step1) && run1Step1.includes('第一步：读取商品 ' + RUN_OVERRIDE) &&
          !run1Step1.includes('{{input}}') && !run1Step1.includes(DEFAULT_INPUT) &&
          Boolean(run1Step2) && run1Step2.includes('第二步：汇总参数 ' + RUN_OVERRIDE + '；上一步：' + STEP1_CONCLUSION) &&
          !run1Step2.includes('{{input}}') && !run1Step2.includes('{{prev}}') &&
          Boolean(wfSaved1) && wfSaved1.input === DEFAULT_INPUT &&
          wfSaved1.steps[0] === STEP1 && wfSaved1.steps[1] === STEP2 &&
          openTabs1 === 1,
          JSON.stringify({status: wf && wf.last_status, steps: wf && wf.last_steps,
                          input: wfSaved1 && wfSaved1.input,
                          run1Step1, run1Step2, openTabs1}));

    // 3) Empty per-run override falls back to saved default input.
    callMark = calls.length;
    const prevRunMs = Number((workflowOf(WF_NAME) || {}).last_run_ms || 0);
    await ac.ev(`(() => {
      const card = Array.from(document.querySelectorAll('#workflow-list .sched-card'))
          .find((li) => ((li.querySelector('.sched-name') || {}).textContent || '').trim() === ${JSON.stringify(WF_NAME)});
      if (!card) return false;
      const input = card.querySelector('.workflow-run-input');
      if (!input) return false;
      input.value = '';
      card.querySelector('.sched-run').click();
      return true;
    })()`);
    wf = await waitFor(() => workflowOf(WF_NAME), (w) => Number(w.last_run_ms || 0) > prevRunMs &&
        w.last_status === '已完成', 40000);
    await sleep(500);
    const run2Calls = calls.slice(callMark).map((c) => c.lastUser);
    const run2Step1 = run2Calls.find((u) => u.includes('第一步：读取商品'));
    const run2Step2 = run2Calls.find((u) => u.includes('第二步：汇总参数'));
    check('manual run with an empty override falls back to the workflow default input for every step',
          Boolean(wf) && String(wf.last_conclusion || '').includes(STEP2_CONCLUSION) &&
          Boolean(run2Step1) && run2Step1.includes('第一步：读取商品 ' + DEFAULT_INPUT) &&
          !run2Step1.includes('{{input}}') && !run2Step1.includes(RUN_OVERRIDE) &&
          Boolean(run2Step2) && run2Step2.includes('第二步：汇总参数 ' + DEFAULT_INPUT + '；上一步：' + STEP1_CONCLUSION) &&
          !run2Step2.includes('{{input}}') && !run2Step2.includes('{{prev}}'),
          JSON.stringify({status: wf && wf.last_status, run2Step1, run2Step2, calls: run2Calls.length}));

    // 4) Scheduled workflow uses its workflow_input override.
    callMark = calls.length;
    const prevSchedRun = Number((scheduleOf(SCHED_NAME) || {}).last_run_ms || 0);
    await ac.ev(`(() => {
      const card = Array.from(document.querySelectorAll('#sched-list .sched-card'))
          .find((li) => ((li.querySelector('.sched-name') || {}).textContent || '').trim() === ${JSON.stringify(SCHED_NAME)});
      if (!card) return false; card.querySelector('.sched-run').click(); return true;
    })()`);
    sched = await waitFor(() => scheduleOf(SCHED_NAME), (s) => Number(s.last_run_ms || 0) > prevSchedRun &&
        s.last_status === '已完成', 45000);
    await sleep(500);
    const run3Calls = calls.slice(callMark).map((c) => c.lastUser);
    const run3Step1 = run3Calls.find((u) => u.includes('第一步：读取商品'));
    const run3Step2 = run3Calls.find((u) => u.includes('第二步：汇总参数'));
    const wfAfterSched = workflowOf(WF_NAME);
    const snapAfterSched = await waitUi(ac, (s) =>
        s.alerts.some((a) => a.includes('定时流程完成：' + SCHED_NAME)) &&
        s.workflowCards.some((c) => c.name === WF_NAME && c.text.includes(STEP2_CONCLUSION)), 8000);
    const openTabs3 = (await pageTargets()).length;
    check('a kind=workflow schedule runs with its workflow_input override (not the saved default), records schedule + workflow completion and 定时流程完成 alert',
          Boolean(sched) && sched.last_status === '已完成' &&
          String(sched.last_conclusion || '').includes(STEP2_CONCLUSION) &&
          Array.isArray(sched.runs) && sched.runs.length === 1 && sched.runs[0].ok === true &&
          Number(sched.next_run_ms) >= Number(sched.last_run_ms) + 55000 &&
          Boolean(run3Step1) && run3Step1.includes('第一步：读取商品 ' + SCHED_OVERRIDE) &&
          !run3Step1.includes('{{input}}') && !run3Step1.includes(DEFAULT_INPUT) &&
          Boolean(run3Step2) && run3Step2.includes('第二步：汇总参数 ' + SCHED_OVERRIDE + '；上一步：' + STEP1_CONCLUSION) &&
          !run3Step2.includes('{{input}}') && !run3Step2.includes('{{prev}}') &&
          Boolean(wfAfterSched) && wfAfterSched.last_status === '已完成' &&
          String(wfAfterSched.last_conclusion || '').includes(STEP2_CONCLUSION) &&
          wfAfterSched.input === DEFAULT_INPUT &&
          snapAfterSched.alerts.some((a) => a.includes('定时流程完成：' + SCHED_NAME) && a.includes(STEP2_CONCLUSION)) &&
          openTabs3 === 1,
          JSON.stringify({schedStatus: sched && sched.last_status,
                          conclusion: String(sched && sched.last_conclusion || '').slice(0, 40),
                          run3Step1, run3Step2, openTabs3,
                          workflowStatus: wfAfterSched && wfAfterSched.last_status}));

    // 5) Oversized inputs rejected service-side without changing data.
    const wfCount0 = ((readSched() || {}).workflows || []).length;
    const schedCount0 = ((readSched() || {}).schedules || []).length;
    const wfRunBeforeInvalid = Number((workflowOf(WF_NAME) || {}).last_run_ms || 0);
    const callsBeforeInvalid = calls.length;
    const big = 'x'.repeat(2001);
    await ac.ev(`(() => {
      chrome.send('addWorkflow', [{
        name: '超长参数流程', url: '', input: ${JSON.stringify(big)}, steps: ['测试参数上限'],
      }]);
      return true;
    })()`);
    let badWfSnap = await waitUi(ac, (s) => s.workflowStatus.includes('流程参数超过 2000 字节上限'), 5000);
    await ac.ev(`(() => {
      chrome.send('addSchedule', [{
        kind: 'workflow', name: '超长参数计划', interval_ms: 60000,
        workflow_id: ${JSON.stringify((wf && wf.id) || '')},
        workflow_input: ${JSON.stringify(big)},
      }]);
      return true;
    })()`);
    let badSchedSnap = await waitUi(ac, (s) => s.schedStatus.includes('流程参数超过 2000 字节上限'), 5000);
    await ac.ev(`(() => {
      chrome.send('runWorkflow', [${JSON.stringify((wf && wf.id) || '')}, ${JSON.stringify(big)}]);
      return true;
    })()`);
    let badRunSnap = await waitUi(ac, (s) => s.workflowStatus.includes('流程参数超过 2000 字节上限'), 5000);
    await sleep(800);
    const wfCount1 = ((readSched() || {}).workflows || []).length;
    const schedCount1 = ((readSched() || {}).schedules || []).length;
    const wfFinal = workflowOf(WF_NAME);
    check('oversized (>2000 bytes) workflow default input, schedule workflow_input and manual run override are rejected service-side (流程参数超过 2000 字节上限) with saved data and run state unchanged',
          badWfSnap.workflowStatus.includes('流程参数超过 2000 字节上限') &&
          badSchedSnap.schedStatus.includes('流程参数超过 2000 字节上限') &&
          badRunSnap.workflowStatus.includes('流程参数超过 2000 字节上限') &&
          wfCount1 === wfCount0 && schedCount1 === schedCount0 &&
          !workflowOf('超长参数流程') && !scheduleOf('超长参数计划') &&
          calls.length === callsBeforeInvalid &&
          Number(wfFinal && wfFinal.last_run_ms) === wfRunBeforeInvalid,
          JSON.stringify({wfErr: badWfSnap.workflowStatus, schedErr: badSchedSnap.schedStatus,
                          runErr: badRunSnap.workflowStatus, wfCount0, wfCount1,
                          schedCount0, schedCount1, callsDelta: calls.length - callsBeforeInvalid}));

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
  console.error('[m8-workflowinput-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
