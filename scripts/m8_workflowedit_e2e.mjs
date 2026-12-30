#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Workflow editing (Unreleased, 0.27 batch #6) E2E:
//   - workflow cards expose a 编辑 button that prefills the form (name/url/
//     input/retries/steps) and turns 保存流程 into 保存修改; 取消编辑 restores
//     the blank form without changing the saved workflow;
//   - saving an edit updates the existing workflow in place: same id,
//     created_at, last_run_ms, last_status, last_steps and runs are preserved,
//     while name/url/input/retries/steps are replaced and the card updates;
//   - a kind=workflow schedule bound to that workflow keeps its workflow_id and
//     runs the edited steps + new default input (card shows the new name);
//   - editing a nonexistent workflow id is rejected service-side
//     (要编辑的自动化流程不存在…);
//   - editing the workflow that is currently running is rejected
//     (自动化流程正在运行，暂时不能编辑) and its definition stays unchanged.
//
// Usage: node scripts/m8_workflowedit_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_workflowedit_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19196;
const LLM_PORT = 19197;
const DEBUG_PORT = 19696;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const OLD_INPUT = '参数-A';
const NEW_INPUT = '新参数-B';
const OLD_STEP1 = '旧第一步：读取 {{input}}';
const OLD_STEP2 = '旧第二步：基于 {{prev}}';
const NEW_STEP1 = '新第一步：读取 {{input}}';
const NEW_STEP2 = '新第二步：基于 {{prev}}';
const NEW1_OK = '新第一步结论：新参数已读取。';
const NEW2_OK = '新第二步结论：基于旧结论完成。';

const log = (...args) => console.log('[m8-workflowedit-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>流程编辑测试页</title></head>
<body><h1>星视 27Q 流程编辑测试页</h1><p>价格：¥2399</p></body></html>`;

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
        if (lastUser.includes('慢步骤')) {
          attempts.slow = (attempts.slow || 0) + 1;
          await sleep(2200);
        } else {
          await sleep(40);
        }
        let content = '默认完成。';
        if (lastUser.includes('慢步骤')) {
          content = '慢步骤完成。';
        } else if (lastUser.includes('旧第二步')) {
          content = '旧第二步结论。';
        } else if (lastUser.includes('旧第一步')) {
          content = '旧第一步结论。';
        } else if (lastUser.includes('新第二步')) {
          content = NEW2_OK;
        } else if (lastUser.includes('新第一步')) {
          content = NEW1_OK;
        }
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({id: 'cmpl-wfedit-' + calls.length,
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

const READ = `(() => {
  const q = (s) => document.querySelector(s);
  const qa = (s) => Array.from(document.querySelectorAll(s));
  const txt = (s) => ((q(s) || {}).textContent || '').trim();
  const val = (s) => { const el = q(s); return el ? el.value : ''; };
  return {
    workflowCards: qa('#workflow-list .sched-card').map((li) => ({
      id: li.dataset['id'] || '',
      name: ((li.querySelector('.sched-name') || {}).textContent || '').trim(),
      meta: ((li.querySelector('.sched-meta') || {}).textContent || '').trim(),
      param: ((li.querySelector('.workflow-param') || {}).textContent || '').trim(),
      text: (li.textContent || '').replace(/\\s+/g, ' ').trim(),
      hasEdit: Boolean(li.querySelector('.sched-edit')),
    })),
    schedCards: qa('#sched-list .sched-card').map((li) => ({
      name: ((li.querySelector('.sched-name') || {}).textContent || '').trim(),
      meta: ((li.querySelector('.sched-meta') || {}).textContent || '').trim(),
    })),
    alerts: qa('#sched-alerts .sched-alert')
        .map((li) => (li.textContent || '').replace(/\\s+/g, ' ').trim()),
    workflowSaveText: txt('#workflow-save'),
    workflowStatus: txt('#workflow-status'),
    workflowNameValue: val('#workflow-name'),
    workflowUrlValue: val('#workflow-url'),
    workflowInputValue: val('#workflow-input'),
    workflowRetriesValue: val('#workflow-retries'),
    workflowStepsValue: val('#workflow-steps'),
    workflowCancelHidden: q('#workflow-cancel-edit') ? q('#workflow-cancel-edit').hidden : true,
    workflowResetHidden: q('#workflow-reset-form') ? q('#workflow-reset-form').hidden : true,
    schedStatus: txt('#sched-status'),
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-workflowedit-'));
  const schedPath = path.join(userDataDir, 'Default', 'zsubera-agent-schedules.json');
  const readSched = () => {
    try { return JSON.parse(fs.readFileSync(schedPath, 'utf8')); } catch (e) { return null; }
  };
  const workflowOf = (name) => {
    const j = readSched();
    return j ? ((j.workflows || []).find((w) => w.name === name) || null) : null;
  };
  const workflowById = (id) => {
    const j = readSched();
    return j ? ((j.workflows || []).find((w) => w.id === id) || null) : null;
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-workflowedit',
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
      ready = await ac.ev(`Boolean(document.querySelector('#tab-schedules')) && Boolean(document.querySelector('#workflow-save')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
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
    const clickWorkflowCard = async (name, cls) => {
      return ac.ev(`(() => {
        const card = Array.from(document.querySelectorAll('#workflow-list .sched-card'))
            .find((li) => ((li.querySelector('.sched-name') || {}).textContent || '').trim() === ${JSON.stringify(name)});
        if (!card) return false;
        const b = card.querySelector(${JSON.stringify('.' + cls)});
        if (!b) return false; b.click(); return true;
      })()`);
    };
    const saveWorkflowForm = async (values, editing = false) => {
      await ac.ev(`(() => {
        const set = (id, v) => { const el = document.getElementById(id); el.value = v;
          el.dispatchEvent(new Event('input', {bubbles: true})); el.dispatchEvent(new Event('change', {bubbles: true})); };
        set('workflow-name', ${JSON.stringify(values.name)});
        set('workflow-url', ${JSON.stringify(values.url)});
        set('workflow-input', ${JSON.stringify(values.input)});
        set('workflow-retries', ${JSON.stringify(String(values.retries))});
        set('workflow-steps', ${JSON.stringify(values.steps)});
        document.getElementById('workflow-save').click();
        return ${editing};
      })()`);
    };

    // Create initial workflow + bound schedule, then run once to create history.
    await saveWorkflowForm({name: '原始流程', url: PAGE_URL, input: OLD_INPUT,
        retries: 1, steps: OLD_STEP1 + '\n' + OLD_STEP2});
    let wfBefore = await waitFor(() => workflowOf('原始流程'), (w) => Boolean(w && w.id), 8000);
    await waitUi(ac, (s) => s.workflowCards.some((c) => c.name === '原始流程' && c.hasEdit), 8000);
    await ac.ev(`(() => {
      const set = (id, v) => { const el = document.getElementById(id); el.value = v;
        el.dispatchEvent(new Event('input', {bubbles: true})); el.dispatchEvent(new Event('change', {bubbles: true})); };
      set('sched-kind', 'workflow');
      set('sched-name', '绑定编辑流程计划');
      set('sched-workflow-id', ${JSON.stringify((wfBefore && wfBefore.id) || '')});
      set('sched-interval', '1');
      document.getElementById('sched-add').click();
      return true;
    })()`);
    const sched0 = await waitFor(() => scheduleOf('绑定编辑流程计划'), (s) => Boolean(s && s.id), 8000);
    await clickWorkflowCard('原始流程', 'sched-run');
    wfBefore = await waitFor(() => workflowOf('原始流程'), (w) => Number(w.last_run_ms || 0) > 0 &&
        w.last_status === '已完成', 40000);
    await sleep(400);
    const before = JSON.parse(JSON.stringify(wfBefore));
    const wfCountBefore = ((readSched() || {}).workflows || []).length;

    // 1) 编辑 prefills the form; 取消编辑 keeps the saved workflow unchanged.
    await clickWorkflowCard('原始流程', 'sched-edit');
    snap = await waitUi(ac, (s) => s.workflowSaveText === '保存修改', 5000);
    const prefillOk = snap.workflowNameValue === '原始流程' &&
        snap.workflowUrlValue === PAGE_URL &&
        snap.workflowInputValue === OLD_INPUT &&
        snap.workflowRetriesValue === '1' &&
        snap.workflowStepsValue === OLD_STEP1 + '\n' + OLD_STEP2 &&
        !snap.workflowCancelHidden;
    await ac.ev(`(() => { document.getElementById('workflow-cancel-edit').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.workflowSaveText === '保存流程', 3000);
    const cancelOk = snap.workflowNameValue === '' && snap.workflowUrlValue === '' &&
        snap.workflowInputValue === '' && snap.workflowRetriesValue === '0' &&
        snap.workflowStepsValue === '' && snap.workflowCancelHidden && snap.workflowResetHidden;
    const unchanged = JSON.stringify(workflowOf('原始流程')) === JSON.stringify(before);
    check('workflow card 编辑 prefills name/url/input/retries/steps and shows 保存修改; 取消编辑 resets the form and leaves the saved workflow unchanged',
          Boolean(wfBefore) && prefillOk && cancelOk && unchanged,
          JSON.stringify({prefillOk, cancelOk, unchanged, saveText: snap.workflowSaveText}));

    // 2) Edit in place: same id/created_at/history preserved, new fields saved.
    await clickWorkflowCard('原始流程', 'sched-edit');
    await waitUi(ac, (s) => s.workflowSaveText === '保存修改', 5000);
    await saveWorkflowForm({name: '编辑后的流程', url: PAGE_URL, input: NEW_INPUT,
        retries: 2, steps: NEW_STEP1 + '\n' + NEW_STEP2}, true);
    snap = await waitUi(ac, (s) => s.workflowStatus === '已保存修改' &&
        s.workflowCards.some((c) => c.name === '编辑后的流程' && c.meta.includes('失败重试 2 次')), 8000);
    let wfAfterEdit = workflowOf('编辑后的流程');
    for (let i = 0; i < 40 && !wfAfterEdit; i++) {
      await sleep(150);
      wfAfterEdit = workflowOf('编辑后的流程');
    }
    const cardAfterEdit = snap.workflowCards.find((c) => c.name === '编辑后的流程');
    const wfCountAfter = ((readSched() || {}).workflows || []).length;
    const formCleared = snap.workflowSaveText === '保存流程' &&
        snap.workflowNameValue === '' && snap.workflowStepsValue === '' &&
        snap.workflowCancelHidden;
    check('saving an edit updates the workflow in place: same id/created_at/last_run/last_status/last_steps/runs, replaced name/url/input/retries/steps, updated card, no extra workflow',
          Boolean(wfAfterEdit) && wfAfterEdit.id === before.id &&
          wfAfterEdit.created_at === before.created_at &&
          wfAfterEdit.last_run_ms === before.last_run_ms &&
          wfAfterEdit.last_status === before.last_status &&
          wfAfterEdit.last_conclusion === before.last_conclusion &&
          JSON.stringify(wfAfterEdit.last_steps) === JSON.stringify(before.last_steps) &&
          JSON.stringify(wfAfterEdit.runs) === JSON.stringify(before.runs) &&
          wfAfterEdit.name === '编辑后的流程' &&
          wfAfterEdit.url === PAGE_URL &&
          wfAfterEdit.input === NEW_INPUT &&
          wfAfterEdit.retries === 2 &&
          Array.isArray(wfAfterEdit.steps) && wfAfterEdit.steps.length === 2 &&
          wfAfterEdit.steps[0] === NEW_STEP1 && wfAfterEdit.steps[1] === NEW_STEP2 &&
          wfCountAfter === wfCountBefore && wfCountAfter === 1 &&
          Boolean(cardAfterEdit) && cardAfterEdit.param === '参数：' + NEW_INPUT &&
          cardAfterEdit.meta.includes('失败重试 2 次') &&
          cardAfterEdit.text.includes(NEW_STEP1) && !cardAfterEdit.text.includes(OLD_STEP1) &&
          formCleared &&
          !workflowOf('原始流程'),
          JSON.stringify({sameId: wfAfterEdit && wfAfterEdit.id === before.id,
                          created: wfAfterEdit && wfAfterEdit.created_at === before.created_at,
                          lastRun: wfAfterEdit && wfAfterEdit.last_run_ms === before.last_run_ms,
                          runs: wfAfterEdit && (wfAfterEdit.runs || []).length,
                          newName: wfAfterEdit && wfAfterEdit.name,
                          input: wfAfterEdit && wfAfterEdit.input,
                          retries: wfAfterEdit && wfAfterEdit.retries,
                          wfCountBefore, wfCountAfter, formCleared,
                          meta: cardAfterEdit && cardAfterEdit.meta}));

    // 3) Schedule bound by id keeps working and uses the edited definition.
    const mark3 = calls.length;
    const prevSchedRun = Number((scheduleOf('绑定编辑流程计划') || {}).last_run_ms || 0);
    await ac.ev(`(() => {
      const card = Array.from(document.querySelectorAll('#sched-list .sched-card'))
          .find((li) => ((li.querySelector('.sched-name') || {}).textContent || '').trim() === '绑定编辑流程计划');
      if (!card) return false; card.querySelector('.sched-run').click(); return true;
    })()`);
    const schedAfter = await waitFor(() => scheduleOf('绑定编辑流程计划'), (s) => Number(s.last_run_ms || 0) > prevSchedRun &&
        s.last_status === '已完成', 45000);
    await sleep(500);
    const wfAfterSched = workflowOf('编辑后的流程');
    const calls3 = calls.slice(mark3).map((c) => c.lastUser);
    const s1 = calls3.find((u) => u.includes('新第一步'));
    const s2 = calls3.find((u) => u.includes('新第二步'));
    snap = await waitUi(ac, (s) =>
        s.schedCards.some((c) => c.name === '绑定编辑流程计划' && c.meta.includes('流程：编辑后的流程')) &&
        s.alerts.some((a) => a.includes('定时流程完成：绑定编辑流程计划')), 8000);
    const schedCard3 = snap.schedCards.find((c) => c.name === '绑定编辑流程计划');
    check('a schedule bound before the edit keeps the same workflow_id and runs the edited steps + new default input; schedule card shows the edited workflow name',
          Boolean(sched0) && Boolean(schedAfter) &&
          schedAfter.workflow_id === before.id &&
          schedAfter.last_status === '已完成' &&
          String(schedAfter.last_conclusion || '').includes(NEW2_OK) &&
          Boolean(wfAfterSched) && wfAfterSched.id === before.id &&
          wfAfterSched.last_status === '已完成' &&
          String(wfAfterSched.last_conclusion || '').includes(NEW2_OK) &&
          Boolean(s1) && s1 === '新第一步：读取 ' + NEW_INPUT &&
          Boolean(s2) && s2 === '新第二步：基于 ' + NEW1_OK &&
          !calls3.some((u) => u.includes('旧第一步') || u.includes('旧第二步')) &&
          Boolean(schedCard3) && schedCard3.meta.includes('流程：编辑后的流程') &&
          snap.alerts.some((a) => a.includes('定时流程完成：绑定编辑流程计划') && a.includes(NEW2_OK)),
          JSON.stringify({workflowId: schedAfter && schedAfter.workflow_id, same: schedAfter && schedAfter.workflow_id === before.id,
                          status: schedAfter && schedAfter.last_status,
                          schedConclusion: schedAfter && schedAfter.last_conclusion,
                          wfStatus: wfAfterSched && wfAfterSched.last_status,
                          wfConclusion: wfAfterSched && wfAfterSched.last_conclusion,
                          s1, s2, calls3, alerts: snap.alerts,
                          meta: schedCard3 && schedCard3.meta}));

    // 4) Editing a nonexistent id is rejected and creates nothing.
    const countBeforeBad = ((readSched() || {}).workflows || []).length;
    await ac.ev(`(() => {
      chrome.send('addWorkflow', [{id: 'wf-does-not-exist', name: '不存在的编辑',
        url: '', input: '', retries: 0, steps: ['不应保存的步骤']}]);
      return true;
    })()`);
    snap = await waitUi(ac, (s) => s.workflowStatus.includes('要编辑的自动化流程不存在'), 5000);
    const countAfterBad = ((readSched() || {}).workflows || []).length;
    check('editing a nonexistent workflow id is rejected service-side (要编辑的自动化流程不存在（可能已被删除）) and creates/saves nothing',
          snap.workflowStatus.includes('要编辑的自动化流程不存在（可能已被删除）') &&
          countAfterBad === countBeforeBad && !workflowOf('不存在的编辑'),
          JSON.stringify({status: snap.workflowStatus, countBeforeBad, countAfterBad}));

    // 5) Editing the currently running workflow is rejected; definition intact.
    await saveWorkflowForm({name: '运行中锁定流程', url: PAGE_URL, input: '',
        retries: 0, steps: '慢步骤：等待完成'});
    const wf2 = await waitFor(() => workflowOf('运行中锁定流程'), (w) => Boolean(w && w.id), 8000);
    await waitUi(ac, (s) => s.workflowCards.some((c) => c.name === '运行中锁定流程'), 8000);
    await clickWorkflowCard('运行中锁定流程', 'sched-run');
    const running = await waitFor(() => workflowOf('运行中锁定流程'),
        (w) => w.last_status === '正在运行', 6000);
    await ac.ev(`(() => {
      chrome.send('addWorkflow', [{id: ${JSON.stringify((wf2 && wf2.id) || '')},
        name: '不应保存的名称', url: '', input: '', retries: 0, steps: ['改写后的步骤']}]);
      return true;
    })()`);
    snap = await waitUi(ac, (s) => s.workflowStatus.includes('自动化流程正在运行，暂时不能编辑'), 4000);
    const wf2During = workflowOf('运行中锁定流程');
    const done = await waitFor(() => workflowOf('运行中锁定流程'),
        (w) => w.last_status === '已完成', 20000);
    check('editing the workflow that is currently running is rejected (自动化流程正在运行，暂时不能编辑) and its definition stays unchanged',
          Boolean(wf2) && Boolean(running) &&
          snap.workflowStatus.includes('自动化流程正在运行，暂时不能编辑') &&
          Boolean(wf2During) && wf2During.name === '运行中锁定流程' &&
          wf2During.steps.length === 1 && wf2During.steps[0] === '慢步骤：等待完成' &&
          Boolean(done) && done.last_status === '已完成' && attempts.slow === 1,
          JSON.stringify({status: snap.workflowStatus, duringName: wf2During && wf2During.name,
                          duringSteps: wf2During && wf2During.steps,
                          finalStatus: done && done.last_status, slowCalls: attempts.slow}));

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
  console.error('[m8-workflowedit-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
