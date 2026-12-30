#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Watch-to-workflow (Unreleased, 0.27 batch #3) E2E:
//   - the watch form exposes #sched-action-workflow-id; choosing a workflow
//     clears #sched-action-intent and saving persists action_workflow_id with an
//     empty action_intent; the card shows 命中后运行流程 / 命中后自动流程;
//   - 立即运行 on a "contains 有货" watch fires the workflow on a background
//     tab starting at the WATCH url (not the workflow's own url): step 1
//     calls read_page and sees the watch page, step 2 receives step 1's
//     conclusion through {{prev}}; the outcome lands in last_action_* /
//     action_runs and the workflow's last_steps/runs, while the watch's own
//     last_status / runs stay intact; alerts contain both the watch hit and
//     页面盯梢自动流程完成;
//   - a failing workflow (HTTP 400 on step 1) records last_action_status=失败
//     with the error, ok=false run, raises 页面盯梢自动流程失败 and still keeps
//     the watch's own hit state;
//   - a watch bound to a nonexistent workflow is rejected by the service and
//     leaves saved schedules unchanged.
//
// Usage: node scripts/m8_workflowwatch_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_workflowwatch_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19190;
const LLM_PORT = 19191;
const DEBUG_PORT = 19690;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const WATCH_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const FLOW_URL = `http://127.0.0.1:${SITE_PORT}/flow-start.html`;
const STEP1 = '第一步：读取当前盯梢页面并总结到货状态';
const STEP2 = '第二步：基于上一步给出结论：{{prev}}';
const OLD_INTENT = '旧的自动任务意图';
const FINAL = '盯梢流程完成：有货可下单。';

const log = (...args) => console.log('[m8-workflowwatch-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const WATCH_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>到货盯梢流程测试页</title></head>
<body><h1>星视 27Q 显示器</h1><p>到货状态：有货</p><p>价格：¥2399</p></body></html>`;
const FLOW_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>流程固定起始页</title></head>
<body><h1>流程固定起始页（不应被盯梢触发使用）</h1></body></html>`;

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(req.url.includes('flow-start') ? FLOW_HTML : WATCH_HTML);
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
        const tools = msgs.filter((m) => m.role === 'tool');
        const toolText = String(((tools[tools.length - 1]) || {}).content || '');
        calls.push({lastUser, toolText});
        await sleep(50);
        const json = (obj, status = 200) => {
          res.writeHead(status, {'Content-Type': 'application/json'});
          res.end(JSON.stringify(obj));
        };
        const usage = {prompt_tokens: 60, completion_tokens: 12, total_tokens: 72};
        if (lastUser.includes('失败步骤')) {
          json({error: {message: 'watch workflow step failed', type: 'invalid_request_error'}}, 400);
          return;
        }
        if (lastUser.includes('第一步：读取当前盯梢页面')) {
          if (!toolText) {
            json({
              id: 'cmpl-watchwf-tool-' + calls.length,
              object: 'chat.completion',
              choices: [{index: 0, finish_reason: 'tool_calls',
                         message: {role: 'assistant', content: '',
                                   tool_calls: [{id: 'call_read_watch_page',
                                                 type: 'function',
                                                 function: {name: 'read_page', arguments: '{}'}}]}}],
              usage,
            });
            return;
          }
          json({
            id: 'cmpl-watchwf-' + calls.length,
            object: 'chat.completion',
            choices: [{index: 0, finish_reason: 'stop',
                       message: {role: 'assistant',
                                 content: '第一步结论：页面显示有货。'}}],
            usage,
          });
          return;
        }
        let content = '默认完成。';
        if (lastUser.includes('第二步：基于上一步')) {
          content = FINAL;
        }
        json({
          id: 'cmpl-watchwf-' + calls.length,
          object: 'chat.completion',
          choices: [{index: 0, finish_reason: 'stop',
                     message: {role: 'assistant', content}}],
          usage,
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
  const txt = (s) => ((q(s) || {}).textContent || '').trim();
  const val = (s) => { const el = q(s); return el ? el.value : ''; };
  return {
    cards: qa('#sched-list .sched-card').map((li) => ({
      name: ((li.querySelector('.sched-name') || {}).textContent || '').trim(),
      meta: ((li.querySelector('.sched-meta') || {}).textContent || '').trim(),
      action: ((li.querySelector('.sched-action') || {}).textContent || '').trim(),
    })),
    workflowCards: qa('#workflow-list .sched-card').map((li) => (li.textContent || '')),
    alerts: qa('#sched-alerts .sched-alert')
        .map((li) => (li.textContent || '').replace(/\\s+/g, ' ').trim()),
    addText: txt('#sched-add'),
    actionIntentValue: val('#sched-action-intent'),
    actionWorkflowValue: val('#sched-action-workflow-id'),
    actionWorkflowOptions: qa('#sched-action-workflow-id option').map((o) => o.value),
    actionWorkflowFieldHidden: q('#sched-action-workflow-field') ?
        q('#sched-action-workflow-field').hidden : true,
    watchFieldsHidden: q('#sched-watch-fields') ? q('#sched-watch-fields').hidden : true,
    schedStatus: txt('#sched-status'),
    workflowStatus: txt('#workflow-status'),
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-workflowwatch-'));
  const schedPath = path.join(userDataDir, 'Default', 'zsubera-agent-schedules.json');
  const readSched = () => {
    try { return JSON.parse(fs.readFileSync(schedPath, 'utf8')); } catch (e) { return null; }
  };
  const entryOf = (name) => {
    const j = readSched();
    return j ? ((j.schedules || []).find((s) => s.name === name) || null) : null;
  };
  const workflowOf = (name) => {
    const j = readSched();
    return j ? ((j.workflows || []).find((w) => w.name === name) || null) : null;
  };
  const waitEntry = async (name, pred, timeoutMs = 35000) => {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      last = entryOf(name);
      if (last && (() => { try { return pred(last); } catch (e) { return false; } })()) return last;
      await sleep(200);
    }
    return last;
  };
  const clickCardButton = async (cdp, name, cls) => {
    return cdp.ev(`(() => {
      const card = Array.from(document.querySelectorAll('#sched-list .sched-card'))
          .find((li) => ((li.querySelector('.sched-name') || {}).textContent || '').trim() === ${JSON.stringify(name)});
      if (!card) return false;
      const b = card.querySelector(${JSON.stringify('.' + cls)});
      if (!b) return false;
      b.click();
      return true;
    })()`);
  };
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, WATCH_URL,
  ], {
    env: {
      ...env,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'sk-e2e-workflowwatch',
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
      ready = await ac.ev(`Boolean(document.querySelector('#tab-schedules')) && Boolean(document.querySelector('#sched-action-workflow-id')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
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

    // Create the good workflow (two steps, own start url that must be overridden
    // by the watch page when triggered by a watch hit).
    await ac.ev(`(() => {
      const set = (id, v) => { const el = document.getElementById(id); el.value = v;
        el.dispatchEvent(new Event('input', {bubbles: true})); el.dispatchEvent(new Event('change', {bubbles: true})); };
      set('workflow-name', '到货两段流程');
      set('workflow-url', ${JSON.stringify(FLOW_URL)});
      set('workflow-steps', ${JSON.stringify(STEP1 + '\n' + STEP2)});
      document.getElementById('workflow-save').click();
      return true;
    })()`);
    let wf = null;
    for (let i = 0; i < 50; i++) {
      wf = workflowOf('到货两段流程');
      if (wf && wf.id) break;
      await sleep(150);
    }
    await waitUi(ac, (s) => s.actionWorkflowOptions.includes((wf && wf.id) || '@none'), 8000);
    // Create the watch form: choose workflow selector after typing an old intent;
    // mutual exclusion must clear the intent.
    const chosen = await ac.ev(`(() => {
      const set = (id, v) => { const el = document.getElementById(id); el.value = v;
        el.dispatchEvent(new Event('input', {bubbles: true})); el.dispatchEvent(new Event('change', {bubbles: true})); };
      set('sched-kind', 'watch');
      set('sched-name', '到货流程盯梢');
      set('sched-url', ${JSON.stringify(WATCH_URL)});
      set('sched-condition', 'contains');
      set('sched-keyword', '有货');
      set('sched-action-intent', ${JSON.stringify(OLD_INTENT)});
      set('sched-action-workflow-id', ${JSON.stringify((wf && wf.id) || '')});
      set('sched-interval', '1');
      const clearedIntent = document.getElementById('sched-action-intent').value === '';
      const selected = document.getElementById('sched-action-workflow-id').value;
      document.getElementById('sched-add').click();
      return {clearedIntent, selected};
    })()`);
    snap = await waitUi(ac, (s) => s.cards.some((c) => c.name === '到货流程盯梢'), 8000);
    let entry = await waitEntry('到货流程盯梢', (e) => Boolean(e && e.id), 5000);
    const card0 = snap.cards.find((c) => c.name === '到货流程盯梢');
    check('watch form offers #sched-action-workflow-id; choosing a flow clears #sched-action-intent, saves action_workflow_id with empty action_intent, and the card shows the bound flow',
          chosen.clearedIntent && chosen.selected === (wf && wf.id) &&
          Boolean(entry) && entry.kind === 'watch' &&
          entry.action_workflow_id === (wf && wf.id) && entry.action_intent === '' &&
          !snap.actionWorkflowFieldHidden && !snap.watchFieldsHidden &&
          Boolean(card0) && card0.meta.includes('命中后运行流程：到货两段流程') &&
          card0.action.includes('命中后自动流程：到货两段流程'),
          JSON.stringify({chosen, entryActionWorkflow: entry && entry.action_workflow_id, meta: card0 && card0.meta, action: card0 && card0.action}));

    // Edit roundtrip prefills the workflow selector.
    await clickCardButton(ac, '到货流程盯梢', 'sched-edit');
    snap = await waitUi(ac, (s) => s.addText === '保存修改', 5000);
    const editFlowFilled = snap.actionWorkflowValue === (wf && wf.id) && snap.actionIntentValue === '';
    await ac.ev(`(() => { document.getElementById('sched-cancel-edit').click(); return true; })()`);
    await sleep(200);
    await waitUi(ac, (s) => s.addText === '添加', 3000);

    // 立即运行: watch hit → two-step workflow on the watch page.
    await clickCardButton(ac, '到货流程盯梢', 'sched-run');
    entry = await waitEntry('到货流程盯梢', (e) => Number(e.last_action_at || 0) > 0 &&
        Boolean(e.last_action_status), 45000);
    await sleep(500);
    const afterAction = entryOf('到货流程盯梢');
    const wfAfter = workflowOf('到货两段流程');
    const step1Calls = calls.filter((c) => c.lastUser.includes('第一步：读取当前盯梢页面'));
    const step2Calls = calls.filter((c) => c.lastUser.includes('第二步：基于上一步'));
    const readSawWatch = step1Calls.some((c) => c.toolText.includes('到货状态：有货') &&
        !c.toolText.includes('流程固定起始页'));
    const step2GotPrev = step2Calls.length === 1 &&
        step2Calls[0].lastUser.includes('第一步结论：页面显示有货。');
    const schedAfter = await waitUi(ac, (s) => s.cards.some((c) => c.name === '到货流程盯梢' &&
        String(c.action || '').includes('上次自动流程：已完成')), 8000);
    const cardAfter = schedAfter.cards.find((c) => c.name === '到货流程盯梢');
    const wfText = (schedAfter.workflowCards.find((t) => t.includes('到货两段流程')) || '');
    const openSiteTabs = (await pageTargets()).length;
    check('a watch hit runs the bound workflow on a background tab starting at the watch url: read_page sees the watch page, step 2 gets {{prev}}, action + workflow records and alerts are written separately from the watch state',
          Boolean(afterAction) && editFlowFilled &&
          afterAction.last_action_status === '已完成' &&
          String(afterAction.last_action_conclusion || '').includes(FINAL) &&
          !afterAction.last_action_error &&
          Array.isArray(afterAction.action_runs) && afterAction.action_runs.length === 1 &&
          afterAction.action_runs[0].ok === true &&
          String(afterAction.action_runs[0].detail || '').includes(FINAL) &&
          String(afterAction.last_status || '') === '命中关键词「有货」' &&
          afterAction.last_hit === true &&
          Array.isArray(afterAction.runs) && afterAction.runs.length === 1 &&
          Number(afterAction.last_action_at) >= Number(afterAction.last_run_ms) &&
          Boolean(wfAfter) && wfAfter.last_status === '已完成' &&
          String(wfAfter.last_conclusion || '').includes(FINAL) &&
          Array.isArray(wfAfter.last_steps) && wfAfter.last_steps.length === 2 &&
          wfAfter.last_steps.every((s) => s.ok === true) &&
          String(wfAfter.last_steps[0].detail || '').includes('第一步结论：页面显示有货。') &&
          String(wfAfter.last_steps[1].detail || '').includes(FINAL) &&
          wfAfter.runs[0].steps === 2 &&
          readSawWatch && step2GotPrev &&
          Boolean(cardAfter) && cardAfter.meta.includes('命中后运行流程：到货两段流程') &&
          cardAfter.action.includes('命中后自动流程：到货两段流程') &&
          cardAfter.action.includes('上次自动流程：已完成') &&
          cardAfter.action.includes(FINAL) &&
          wfText.includes('已完成') && wfText.includes(FINAL) &&
          schedAfter.alerts.some((a) => a.includes('页面盯梢：到货流程盯梢') && a.includes('命中关键词「有货」')) &&
          schedAfter.alerts.some((a) => a.includes('页面盯梢自动流程完成：到货流程盯梢') && a.includes(FINAL)) &&
          openSiteTabs === 1,
          JSON.stringify({actionStatus: afterAction && afterAction.last_action_status,
                          conclusion: String(afterAction && afterAction.last_action_conclusion || '').slice(0, 40),
                          actionRuns: afterAction && (afterAction.action_runs || []).length,
                          watchStatus: afterAction && afterAction.last_status,
                          wfStatus: wfAfter && wfAfter.last_status,
                          steps: wfAfter && wfAfter.last_steps,
                          readSawWatch, step2GotPrev, openSiteTabs,
                          calls: calls.length, editFlowFilled,
                          card: cardAfter && cardAfter.action.slice(0, 120)}));

    // Create a failure workflow + watch and run it: last_action_status=失败.
    await ac.ev(`(() => {
      const set = (id, v) => { const el = document.getElementById(id); el.value = v;
        el.dispatchEvent(new Event('input', {bubbles: true})); el.dispatchEvent(new Event('change', {bubbles: true})); };
      set('workflow-name', '失败流程盯梢');
      set('workflow-url', '');
      set('workflow-steps', '失败步骤：必定失败');
      document.getElementById('workflow-save').click();
      return true;
    })()`);
    let failWf = null;
    for (let i = 0; i < 50; i++) {
      failWf = workflowOf('失败流程盯梢');
      if (failWf && failWf.id) break;
      await sleep(150);
    }
    await waitUi(ac, (s) => s.actionWorkflowOptions.includes((failWf && failWf.id) || '@none'), 8000);
    await ac.ev(`(() => {
      const set = (id, v) => { const el = document.getElementById(id); el.value = v;
        el.dispatchEvent(new Event('input', {bubbles: true})); el.dispatchEvent(new Event('change', {bubbles: true})); };
      set('sched-kind', 'watch');
      set('sched-name', '失败流程盯梢计划');
      set('sched-url', ${JSON.stringify(WATCH_URL)});
      set('sched-condition', 'contains');
      set('sched-keyword', '有货');
      set('sched-action-workflow-id', ${JSON.stringify((failWf && failWf.id) || '')});
      set('sched-interval', '1');
      document.getElementById('sched-add').click();
      return true;
    })()`);
    const failEntry0 = await waitEntry('失败流程盯梢计划', (e) => Boolean(e && e.id), 6000);
    await waitUi(ac, (s) => s.cards.some((c) => c.name === '失败流程盯梢计划'), 8000);
    await clickCardButton(ac, '失败流程盯梢计划', 'sched-run');
    const failAfter = await waitEntry('失败流程盯梢计划', (e) => Number(e.last_action_at || 0) > 0 &&
        Boolean(e.last_action_status), 40000);
    const failWfAfter = workflowOf('失败流程盯梢');
    const failSnap = await waitUi(ac, (s) => s.cards.some((c) => c.name === '失败流程盯梢计划' &&
        String(c.action || '').includes('上次自动流程：失败')), 8000);
    const failCard = failSnap.cards.find((c) => c.name === '失败流程盯梢计划');
    check('a failing watch-triggered workflow records last_action_status=失败/HTTP 400 with ok=false action_runs, raises 页面盯梢自动流程失败 and keeps the watch hit state',
          Boolean(failEntry0) && Boolean(failAfter) &&
          failAfter.last_action_status === '失败' &&
          !failAfter.last_action_conclusion &&
          String(failAfter.last_action_error || '').includes('HTTP 400') &&
          Array.isArray(failAfter.action_runs) && failAfter.action_runs.length === 1 &&
          failAfter.action_runs[0].ok === false &&
          failAfter.action_runs[0].status === '失败' &&
          String(failAfter.action_runs[0].detail || '').includes('HTTP 400') &&
          failAfter.last_status === '命中关键词「有货」' &&
          Array.isArray(failAfter.runs) && failAfter.runs.length === 1 &&
          Boolean(failWfAfter) && failWfAfter.last_status === '失败' &&
          String(failWfAfter.last_error || '').includes('HTTP 400') &&
          failSnap.alerts.some((a) => a.includes('页面盯梢自动流程失败：失败流程盯梢计划') && a.includes('HTTP 400')) &&
          Boolean(failCard) && failCard.action.includes('上次自动流程：失败') &&
          failCard.action.includes('HTTP 400'),
          JSON.stringify({actionStatus: failAfter && failAfter.last_action_status,
                          actionError: String(failAfter && failAfter.last_action_error || '').slice(0, 70),
                          watchStatus: failAfter && failAfter.last_status,
                          wfStatus: failWfAfter && failWfAfter.last_status,
                          actionRuns: failAfter && (failAfter.action_runs || []).length}));

    // Non-existent action_workflow_id rejected by the service, no schedule saved.
    const beforeCount = ((readSched() || {}).schedules || []).length;
    await ac.ev(`(() => {
      chrome.send('addSchedule', [{
        kind: 'watch', name: '无效流程盯梢', url: ${JSON.stringify(WATCH_URL)},
        condition: 'contains', keyword: '有货', interval_ms: 60000,
        action_workflow_id: 'wf-does-not-exist',
      }]);
      return true;
    })()`);
    const rejectSnap = await waitUi(ac, (s) => s.schedStatus.includes('请选择一个存在的自动化流程'), 5000);
    const afterCount = ((readSched() || {}).schedules || []).length;
    check('a watch bound to a nonexistent workflow is rejected service-side (请选择一个存在的自动化流程) and leaves saved schedules unchanged',
          rejectSnap.schedStatus.includes('请选择一个存在的自动化流程（可在下方「自动化流程」中创建）') &&
          afterCount === beforeCount && !entryOf('无效流程盯梢'),
          JSON.stringify({status: rejectSnap.schedStatus, beforeCount, afterCount}));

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
  console.error('[m8-workflowwatch-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
