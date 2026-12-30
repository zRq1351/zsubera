#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Automation workflows (Unreleased, 0.27) E2E:
//   - creating a workflow from the 定时 / 盯梢 view (name, optional start URL,
//     one step per line) saves it into zsubera-agent-schedules.json under
//     "workflows" and renders a card showing "自动化流程 · 2 步";
//   - running the workflow executes the steps sequentially on one background
//     tab: step 1 reaches the fake LLM with the first intent, step 2 receives
//     the previous conclusion substituted for {{prev}} (no literal {{prev}}),
//     the workflow finishes with last_status 已完成, two last_steps, a run
//     entry, a 自动化流程完成 alert and closes its background tab;
//   - a workflow whose first step fails (HTTP 400 from the fake LLM) stops
//     immediately: last_status 失败, last_error contains the provider error,
//     the second step is never sent, alert 自动化流程失败, no leftover tab;
//   - empty/too-many-step input is rejected client-side (请至少填写一个步骤 /
//     最多 8 个步骤) and an over-2000-byte step is rejected by the service
//     (第 1 步超过 2000 字节上限), leaving the saved workflows unchanged.
//
// Usage: node scripts/m8_workflow_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_workflow_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19182;
const LLM_PORT = 19183;
const DEBUG_PORT = 19684;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>流程测试页</title></head>
<body><h1>流程测试页</h1><p>流程步骤使用的测试页面。</p></body></html>`;

const log = (...args) => console.log('[m8-workflow-e2e]', ...args);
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
        calls.push({model: parsed.model || '', lastUser, body: body.slice(0, 600)});
        await sleep(40);
        const json = (obj, status = 200) => {
          res.writeHead(status, {'Content-Type': 'application/json'});
          res.end(JSON.stringify(obj));
        };
        if (lastUser.includes('失败步骤')) {
          json({error: {message: 'workflow step failed', type: 'invalid_request_error'}}, 400);
          return;
        }
        let conclusion = '未分类结论';
        if (lastUser.includes('流程第一步')) {
          conclusion = '第一步结论-17';
        } else if (lastUser.includes('流程第二步')) {
          conclusion = '第二步结论-已收到17';
        } else if (lastUser.includes('不应执行的第二步')) {
          conclusion = '不应执行';
        }
        json({
          id: 'cmpl-workflow-' + calls.length,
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
  const card = (name) => qa('#workflow-list .sched-card').find((c) => (c.textContent || '').includes(name));
  const fireText = (name) => { const c = card(name); return c ? (c.textContent || '') : ''; };
  return {
    workflowStatus: txt('#workflow-status'),
    workflowCards: qa('#workflow-list .sched-card').map((c) => (c.textContent || '')),
    workflowOne: fireText('测试双步流程'),
    workflowFail: fireText('失败流程'),
    workflowAlerts: qa('#sched-alerts li').map((li) => (li.textContent || '')),
    saveVisible: Boolean(q('#workflow-save')) && Boolean(q('#workflow-steps')) && Boolean(q('#workflow-list')),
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

async function addWorkflowFromUi(cdp, name, url, steps) {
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
      s.workflowCards.some((c) => c.includes(name)), 8000);
}

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const calls = [];
  const llm = await startLlm(calls);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-workflow-'));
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
      ZSUBERA_LLM_API_KEY: 'workflow-test-key',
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
      ready = await ac.ev(`Boolean(document.querySelector('#workflow-save')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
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
    snap = await waitUi(ac, (s) => s.saveVisible, 6000);
    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    // 1) Save workflow from UI -> persisted + card rendered.
    const steps1 = '流程第一步：读取页面并记住数字 17\n流程第二步：基于上一步结论回答：{{prev}}';
    snap = await addWorkflowFromUi(ac, '测试双步流程', PAGE_URL, steps1);
    let file = null;
    let saved = null;
    for (let i = 0; i < 100; i++) {
      file = readSchedules(userDataDir);
      saved = file && Array.isArray(file.workflows) ?
          file.workflows.find((w) => w.name === '测试双步流程') : null;
      if (saved) break;
      await sleep(150);
    }
    check('saving a two-step workflow from the UI persists it under workflows in zsubera-agent-schedules.json and renders a 自动化流程 · 2 步 card with both steps',
          snap.saveVisible && snap.workflowCards.some((c) => c.includes('测试双步流程') &&
              c.includes('自动化流程 · 2 步') && c.includes('流程第一步') && c.includes('{{prev}}')) &&
          Boolean(saved) && saved.url === PAGE_URL &&
          Array.isArray(saved.steps) && saved.steps.length === 2 &&
          saved.steps[0].includes('流程第一步') && saved.steps[1].includes('{{prev}}') &&
          saved.last_steps.length === 0,
          JSON.stringify({cards: snap.workflowCards.map((c) => c.slice(0, 80)),
                          saved: saved ? {id: saved.id, url: saved.url, steps: saved.steps} : null}));

    // 2) Run workflow: sequential steps, {{prev}} substituted, alert + file updated, tab closed.
    const beforeCalls = calls.length;
    await ac.ev(`(() => {
      const card = Array.from(document.querySelectorAll('#workflow-list .sched-card'))
          .find((c) => (c.textContent || '').includes('测试双步流程'));
      card.querySelector('.sched-run').click();
      return true;
    })()`);
    snap = await waitUi(ac, (s) => s.workflowStatus.includes('已开始运行流程') ||
        s.workflowOne.includes('已完成'), 5000);
    snap = await waitUi(ac, (s) => s.workflowOne.includes('已完成') &&
        s.workflowOne.includes('执行记录：第 1 步 完成；第 2 步 完成') &&
        s.workflowOne.includes('第二步结论-已收到17') &&
        s.workflowAlerts.some((a) => a.includes('自动化流程完成：测试双步流程')), 25000);
    await sleep(500);
    let after = null;
    for (let i = 0; i < 30; i++) {
      after = readSchedules(userDataDir);
      const wf = after && after.workflows ?
          after.workflows.find((w) => w.name === '测试双步流程') : null;
      if (wf && wf.last_status === '已完成' && (wf.runs || []).length === 1) break;
      await sleep(150);
    }
    const wf1 = after && after.workflows ?
        after.workflows.find((w) => w.name === '测试双步流程') : null;
    const wfCalls = calls.slice(beforeCalls);
    const step1Call = wfCalls.find((c) => c.lastUser.includes('流程第一步'));
    const step2Call = wfCalls.find((c) => c.lastUser.includes('流程第二步'));
    const openTabs = await pageTargets();
    check('running the workflow executes step 1 then step 2 on one background tab with {{prev}} replaced by 第一步结论-17, completes with alert + run history, and closes the tab',
          Boolean(step1Call) && Boolean(step2Call) &&
          step2Call.lastUser.includes('第一步结论-17') &&
          !step2Call.lastUser.includes('{{prev}}') &&
          cn(wfCalls) === 2 &&
          snap.workflowOne.includes('已完成') &&
          snap.workflowAlerts.some((a) => a.includes('自动化流程完成：测试双步流程')) &&
          Boolean(wf1) && wf1.last_status === '已完成' &&
          (wf1.last_steps || []).length === 2 &&
          wf1.last_steps[0].ok === true && wf1.last_steps[1].ok === true &&
          (wf1.runs || []).length === 1 && wf1.runs[0].ok === true && wf1.runs[0].steps === 2 &&
          wf1.last_conclusion.includes('第二步结论-已收到17') &&
          openTabs.length === 1,
          JSON.stringify({calls: wfCalls.map((c) => c.lastUser.slice(0, 80)),
                          lastStatus: wf1 && wf1.last_status,
                          lastSteps: wf1 && wf1.last_steps,
                          openSiteTabs: openTabs.length,
                          alerts: snap.workflowAlerts.slice(0, 3)}));

    // 3) Failure stops the chain (step 2 is never sent).
    const stepsFail = '失败步骤：马上返回 400\n不应执行的第二步：{{prev}}';
    snap = await addWorkflowFromUi(ac, '失败流程', PAGE_URL, stepsFail);
    const beforeFailCalls = calls.length;
    await ac.ev(`(() => {
      const card = Array.from(document.querySelectorAll('#workflow-list .sched-card'))
          .find((c) => (c.textContent || '').includes('失败流程'));
      card.querySelector('.sched-run').click();
      return true;
    })()`);
    snap = await waitUi(ac, (s) => s.workflowFail.includes('失败') &&
        s.workflowAlerts.some((a) => a.includes('自动化流程失败：失败流程')), 20000);
    await sleep(500);
    let afterFail = null;
    let wfFail = null;
    for (let i = 0; i < 30; i++) {
      afterFail = readSchedules(userDataDir);
      wfFail = afterFail && afterFail.workflows ?
          afterFail.workflows.find((w) => w.name === '失败流程') : null;
      if (wfFail && wfFail.last_status === '失败') break;
      await sleep(150);
    }
    const failCalls = calls.slice(beforeFailCalls);
    const failOpened = await pageTargets();
    check('when step 1 fails (HTTP 400) the workflow stops with last_status 失败, records the provider error + failure alert, never sends step 2, and closes its tab',
          failCalls.length === 1 &&
          failCalls[0].lastUser.includes('失败步骤') &&
          !calls.some((c) => c.lastUser.includes('不应执行的第二步')) &&
          Boolean(wfFail) && wfFail.last_status === '失败' &&
          (wfFail.last_error || '').includes('HTTP 400') &&
          !(wfFail.last_conclusion || '').includes('不应执行') &&
          (wfFail.last_steps || []).length === 1 && wfFail.last_steps[0].ok === false &&
          snap.workflowAlerts.some((a) => a.includes('自动化流程失败：失败流程')) &&
          failOpened.length === 1,
          JSON.stringify({calls: failCalls.map((c) => c.lastUser.slice(0, 60)),
                          lastStatus: wfFail && wfFail.last_status,
                          lastError: wfFail && wfFail.last_error,
                          openSiteTabs: failOpened.length}));

    // 4) Validation: empty / too-many steps client-side, >2000 bytes service-side.
    await ac.ev(`(() => {
      const set = (id, v) => {
        const el = document.getElementById(id);
        el.value = v;
        el.dispatchEvent(new Event('input', {bubbles: true}));
      };
      set('workflow-name', '无效流程');
      set('workflow-url', '');
      set('workflow-steps', '   \\n  \\n');
      document.getElementById('workflow-save').click();
      return true;
    })()`);
    snap = await waitUi(ac, (s) => s.workflowStatus.includes('请至少填写一个步骤'), 3000);
    const emptyRejected = snap.workflowStatus.includes('请至少填写一个步骤');
    await ac.ev(`(() => {
      const lines = Array.from({length: 9}, (_, i) => '步骤' + (i + 1));
      const el = document.getElementById('workflow-steps');
      el.value = lines.join('\\n');
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.getElementById('workflow-save').click();
      return true;
    })()`);
    snap = await waitUi(ac, (s) => s.workflowStatus.includes('最多 8 个步骤'), 3000);
    const tooManyRejected = snap.workflowStatus.includes('最多 8 个步骤');
    await ac.ev(`(() => {
      chrome.send('addWorkflow', [{name: '超长步骤', url: '', steps: ['a'.repeat(2001)]}]);
      return true;
    })()`);
    snap = await waitUi(ac, (s) => s.workflowStatus.includes('超过 2000 字节上限'), 4000);
    const tooLongRejected = snap.workflowStatus.includes('第 1 步超过 2000 字节上限');
    const fileAfter = readSchedules(userDataDir);
    check('invalid workflows are rejected: empty steps (请至少填写一个步骤), more than 8 steps (最多 8 个步骤) and a >2000-byte step (第 1 步超过 2000 字节上限) leave saved workflows unchanged',
          emptyRejected && tooManyRejected && tooLongRejected &&
          fileAfter && Array.isArray(fileAfter.workflows) && fileAfter.workflows.length === 2,
          JSON.stringify({emptyRejected, tooManyRejected, tooLongRejected,
                          status: snap.workflowStatus,
                          workflows: fileAfter && fileAfter.workflows.length}));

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

function cn(calls) { return calls.length; }

main().catch((e) => {
  console.error('[m8-workflow-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
