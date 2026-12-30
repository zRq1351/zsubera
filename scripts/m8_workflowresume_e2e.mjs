#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Workflow interruption recovery (Unreleased, 0.27 batch #7) E2E:
//   - startup normalization turns workflows left last_status=正在运行 into
//     已中断; a stale one without a valid resume checkpoint gets no 继续运行
//     button and ResumeWorkflow rejects it;
//   - a real 2-step workflow is started, step 1 completes and the second step
//     is waiting on the fake LLM; the browser is then killed mid-step 2;
//     after relaunching with the same profile the workflow shows 已中断 at step
//     2/2 with a 继续运行 button, the checkpoint (next_step=1, prev, input,
//     start_url) and preserved last_steps are intact, and no model call runs
//     before clicking resume;
//   - clicking 继续运行 runs ONLY step 2 with {{input}} and {{prev}} restored
//     from the checkpoint, completes the workflow with both steps in
//     last_steps, clears the resume checkpoint, closes the background tab and
//     raises 自动化流程完成;
//   - ResumeWorkflow on an already completed workflow is rejected
//     (只有已中断的流程才能继续运行) without any model call.
//
// Usage: node scripts/m8_workflowresume_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_workflowresume_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19198;
const LLM_PORT = 19199;
const DEBUG_PORT1 = 19698;
const DEBUG_PORT2 = 19699;
const D1 = `http://127.0.0.1:${DEBUG_PORT1}`;
const D2 = `http://127.0.0.1:${DEBUG_PORT2}`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const WF_MAIN_ID = 'wf-main-resume-1';
const WF_STALE_ID = 'wf-stale-resume-1';
const STEP1 = '第一步：真实中断测试读取 {{input}}';
const STEP2 = '第二步：续跑测试汇总 {{input}} 与 {{prev}}';
const INPUT = '断点参数-27Q';
const STEP1_OK = '第一步结论-真实断点。';
const STEP2_OK = '第二步结论-恢复成功。';

const log = (...args) => console.log('[m8-workflowresume-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>流程中断恢复测试页</title></head>
<body><h1>星视 27Q 中断恢复测试页</h1><p>价格：¥2399</p></body></html>`;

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
        let content = '默认完成。';
        if (lastUser.includes('第一步：真实中断测试读取')) {
          attempts.step1 = (attempts.step1 || 0) + 1;
          await sleep(40);
          content = STEP1_OK;
        } else if (lastUser.includes('第二步：续跑测试汇总')) {
          attempts.step2 = (attempts.step2 || 0) + 1;
          if (attempts.step2 === 1) {
            // Keep the first browser's step 2 in flight while the test kills it.
            await sleep(4500);
          } else {
            await sleep(40);
            content = STEP2_OK;
          }
        } else {
          await sleep(40);
        }
        try {
          if (!res.destroyed && !res.writableEnded) {
            res.writeHead(200, {'Content-Type': 'application/json'});
            res.end(JSON.stringify({id: 'cmpl-wfresume-' + calls.length,
                object: 'chat.completion',
                choices: [{index: 0, finish_reason: 'stop',
                           message: {role: 'assistant', content}}],
                usage: {prompt_tokens: 60, completion_tokens: 12, total_tokens: 72}}));
          }
        } catch (e) {}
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

async function waitDebug(D) {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${D}/json/version`)).ok) return; } catch (e) {}
    await sleep(500);
  }
  throw new Error('DevTools endpoint did not come up: ' + D);
}

async function openAgentUi(D) {
  const tab = await (await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'})).json();
  await sleep(800);
  const cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.open();
  let ready = false;
  for (let i = 0; i < 60; i++) {
    ready = await cdp.ev(`Boolean(document.querySelector('#tab-schedules')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
    if (ready) break;
    await sleep(300);
  }
  if (!ready) throw new Error('agent UI not ready');
  return cdp;
}

async function pageTargets(D) {
  const list = await (await fetch(`${D}/json/list`)).json();
  return list.filter((t) => t.type === 'page' && t.url.startsWith(`http://127.0.0.1:${SITE_PORT}/`));
}

const READ = `(() => {
  const q = (s) => document.querySelector(s);
  const qa = (s) => Array.from(document.querySelectorAll(s));
  const txt = (s) => ((q(s) || {}).textContent || '').trim();
  return {
    workflowCards: qa('#workflow-list .sched-card').map((li) => ({
      id: li.dataset['id'] || '',
      name: ((li.querySelector('.sched-name') || {}).textContent || '').trim(),
      meta: ((li.querySelector('.sched-meta') || {}).textContent || '').trim(),
      hint: ((li.querySelector('.workflow-resume-hint') || {}).textContent || '').trim(),
      text: (li.textContent || '').replace(/\\s+/g, ' ').trim(),
      hasEdit: Boolean(li.querySelector('.sched-edit')),
      hasRun: Boolean(li.querySelector('.sched-run')),
      hasResume: Boolean(li.querySelector('.sched-resume')),
      resumeText: ((li.querySelector('.sched-resume') || {}).textContent || '').trim(),
      resumeTitle: (li.querySelector('.sched-resume') || {}).title || '',
    })),
    alerts: qa('#sched-alerts .sched-alert')
        .map((li) => (li.textContent || '').replace(/\\s+/g, ' ').trim()),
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
  const attempts = {};
  const llm = await startLlm(calls, attempts);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-workflowresume-'));
  const defaultDir = path.join(userDataDir, 'Default');
  fs.mkdirSync(defaultDir, {recursive: true});
  const schedPath = path.join(defaultDir, 'zsubera-agent-schedules.json');
  const now = Date.now();
  const seed = {
    schedules: [],
    alerts: [],
    workflows: [
      {
        id: WF_STALE_ID,
        name: '无断点中断流程',
        url: PAGE_URL,
        input: '',
        retries: 0,
        steps: ['旧步骤：没有断点检查点'],
        created_at: now - 100000,
        last_run_ms: now - 50000,
        last_status: '正在运行',
        last_conclusion: '',
        last_error: '',
        last_steps: [],
        runs: [],
      },
      {
        id: WF_MAIN_ID,
        name: '真实中断恢复流程',
        url: PAGE_URL,
        input: INPUT,
        retries: 1,
        steps: [STEP1, STEP2],
        created_at: now - 90000,
        last_run_ms: 0,
        last_status: '',
        last_conclusion: '',
        last_error: '',
        last_steps: [],
        runs: [],
      },
    ],
  };
  fs.writeFileSync(schedPath, JSON.stringify(seed, null, 2));
  const readSched = () => {
    try { return JSON.parse(fs.readFileSync(schedPath, 'utf8')); } catch (e) { return null; }
  };
  const workflowById = (id) => {
    const j = readSched();
    return j ? ((j.workflows || []).find((w) => w.id === id) || null) : null;
  };
  const waitWorkflow = async (id, pred, timeoutMs = 25000) => {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      last = workflowById(id);
      if (last && (() => { try { return pred(last); } catch (e) { return false; } })()) return last;
      await sleep(200);
    }
    return last;
  };
  const envBase = {...process.env};
  delete envBase.ZSUBERA_EXPORT_DIR;
  const launchEnv = {
    ...envBase,
    ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
    ZSUBERA_LLM_API_KEY: 'sk-e2e-workflowresume',
    ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
    ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
    ZSUBERA_VAULT_TARGET: VAULT_TARGET,
    ZSUBERA_NO_SHELL_OPEN: '1',
  };
  const launch = (port) => spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${port}`, PAGE_URL,
  ], {env: launchEnv, stdio: 'ignore'});
  let chrome1 = launch(DEBUG_PORT1);
  let chrome2 = null;
  let ac1 = null;
  let ac2 = null;
  let exitCode = 1;
  try {
    await waitDebug(D1);
    await sleep(700);
    ac1 = await openAgentUi(D1);
    let snap = await ac1.ev(READ);
    if (snap.onboardingShown) {
      await ac1.ev(`(() => { const b = document.querySelector('#ob-skip'); if (b) b.click(); return true; })()`);
      await waitUi(ac1, (s) => !s.onboardingShown, 5000);
    }
    await ac1.ev(`(() => { document.querySelector('#tab-schedules').click(); return true; })()`);
    await sleep(300);
    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    // 1) Startup normalization: stale running workflow with no resume.
    await waitUi(ac1, (s) => s.workflowCards.some((c) => c.id === WF_STALE_ID), 8000);
    let stale = null;
    for (let i = 0; i < 30; i++) {
      stale = workflowById(WF_STALE_ID);
      if (stale && stale.last_status === '已中断') break;
      await sleep(150);
    }
    snap = await ac1.ev(READ);
    const staleCard = snap.workflowCards.find((c) => c.id === WF_STALE_ID);
    await ac1.ev(`(() => { chrome.send('resumeWorkflow', [${JSON.stringify(WF_STALE_ID)}]); return true; })()`);
    const staleReject = await waitUi(ac1, (s) => s.workflowStatus.includes('该流程没有可恢复的断点'), 5000);
    check('a workflow left 正在运行 without a checkpoint is normalized to 已中断 at startup (error explains no resumable step), has no 继续运行 button and ResumeWorkflow rejects it (该流程没有可恢复的断点，请重新运行流程)',
          Boolean(stale) && stale.last_status === '已中断' &&
          !stale.resume &&
          String(stale.last_error || '').includes('没有可恢复的步骤') &&
          Boolean(staleCard) && staleCard.meta.includes('已中断') &&
          !staleCard.hasResume &&
          staleCard.hint.includes('没有可恢复的断点') &&
          staleCard.hasRun && staleCard.hasEdit &&
          staleReject.workflowStatus.includes('该流程没有可恢复的断点，请重新运行流程') &&
          calls.length === 0,
          JSON.stringify({staleStatus: stale && stale.last_status, staleError: stale && stale.last_error,
                          hasResume: staleCard && staleCard.hasResume,
                          hint: staleCard && staleCard.hint,
                          reject: staleReject.workflowStatus, calls: calls.length}));

    // Start the real 2-step workflow; step 2 blocks on the fake LLM.
    await ac1.ev(`(() => {
      const card = Array.from(document.querySelectorAll('#workflow-list .sched-card'))
          .find((li) => li.dataset['id'] === ${JSON.stringify(WF_MAIN_ID)});
      if (!card) return false; card.querySelector('.sched-run').click(); return true;
    })()`);
    // Wait until the fake LLM sees step 2 (means step 1 completed and the
    // checkpoint must have been written before step 2 started).
    const deadline2 = Date.now() + 25000;
    while ((attempts.step2 || 0) < 1 && Date.now() < deadline2) {
      await sleep(100);
    }
    const during = await waitWorkflow(WF_MAIN_ID,
        (w) => w.last_status === '正在运行' && w.resume && w.resume.next_step === 1 &&
            Array.isArray(w.last_steps) && w.last_steps.length === 1, 4000);
    const midStatus = workflowById(WF_MAIN_ID);
    const killedAt = Date.now();
    try { spawnSync('taskkill', ['/PID', String(chrome1.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
    try { if (ac1) ac1.close(); } catch (e) {}
    ac1 = null;
    await sleep(900);

    // Relaunch with the same profile on a fresh debug port.
    chrome2 = launch(DEBUG_PORT2);
    await waitDebug(D2);
    await sleep(800);
    ac2 = await openAgentUi(D2);
    snap = await ac2.ev(READ);
    if (snap.onboardingShown) {
      await ac2.ev(`(() => { const b = document.querySelector('#ob-skip'); if (b) b.click(); return true; })()`);
      await waitUi(ac2, (s) => !s.onboardingShown, 5000);
    }
    await ac2.ev(`(() => { document.querySelector('#tab-schedules').click(); return true; })()`);
    await sleep(300);
    const interrupted = await waitWorkflow(WF_MAIN_ID,
        (w) => w.last_status === '已中断' && w.resume && w.resume.next_step === 1, 10000);
    snap = await waitUi(ac2, (s) => s.workflowCards.some((c) => c.id === WF_MAIN_ID &&
        c.hasResume && c.hint.includes('第 2/2 步')), 8000);
    const mainCard2 = snap.workflowCards.find((c) => c.id === WF_MAIN_ID);
    check('killing the browser mid-step leaves the workflow 已中断 at step 2/2 after relaunch with 继续运行, preserved step 1 history and checkpoint (next_step=1, prev, input, start_url); no model call runs before clicking resume',
          Boolean(during) && Boolean(midStatus) && midStatus.resume.next_step === 1 &&
          Boolean(interrupted) &&
          interrupted.resume.next_step === 1 &&
          String(interrupted.resume.prev || '') === STEP1_OK &&
          interrupted.resume.input === INPUT &&
          interrupted.resume.start_url === PAGE_URL &&
          String(interrupted.last_error || '').includes('可点击「继续运行」') &&
          Array.isArray(interrupted.last_steps) && interrupted.last_steps.length === 1 &&
          interrupted.last_steps[0].step === 1 && interrupted.last_steps[0].ok === true &&
          String(interrupted.last_steps[0].detail || '') === STEP1_OK &&
          Boolean(mainCard2) && mainCard2.meta.includes('已中断') &&
          mainCard2.hasResume && mainCard2.resumeText === '继续运行' &&
          mainCard2.resumeTitle.includes('从第 2 步继续执行') &&
          mainCard2.hint.includes('已中断于第 2/2 步') &&
          attempts.step1 === 1 && attempts.step2 === 1 &&
          calls.length === 2,
          JSON.stringify({during: Boolean(during), midResume: midStatus && midStatus.resume,
                          interrupted: interrupted && {status: interrupted.last_status,
                              resume: interrupted.resume, error: interrupted.last_error,
                              steps: interrupted.last_steps},
                          card: mainCard2, attempts: {...attempts}, calls: calls.length,
                          killToRelaunchMs: Date.now() - killedAt}));

    // 3) Click 继续运行: only step 2 runs, with checkpoint input + prev.
    const mark = calls.length;
    await ac2.ev(`(() => {
      const card = Array.from(document.querySelectorAll('#workflow-list .sched-card'))
          .find((li) => li.dataset['id'] === ${JSON.stringify(WF_MAIN_ID)});
      if (!card) return false;
      const b = card.querySelector('.sched-resume');
      if (!b) return false; b.click(); return true;
    })()`);
    const resumed = await waitWorkflow(WF_MAIN_ID,
        (w) => Number(w.last_run_ms || 0) > 0 && w.last_status === '已完成', 30000);
    await sleep(500);
    const callsAfterResume = calls.slice(mark).map((c) => c.lastUser);
    const step1CallsAfter = callsAfterResume.filter((u) => u.includes('第一步：真实中断测试读取'));
    const step2CallsAfter = callsAfterResume.filter((u) => u.includes('第二步：续跑测试汇总'));
    snap = await waitUi(ac2, (s) => s.alerts.some((a) => a.includes('自动化流程完成：真实中断恢复流程')), 8000);
    const completedCard = snap.workflowCards.find((c) => c.id === WF_MAIN_ID);
    const openSiteTabs = (await pageTargets(D2)).length;
    check('clicking 继续运行 runs only step 2 with the checkpoint input and {{prev}}, completes the workflow with both steps preserved, clears resume, closes the tab and raises 自动化流程完成',
          Boolean(resumed) && resumed.last_status === '已完成' &&
          String(resumed.last_conclusion || '') === STEP2_OK &&
          !resumed.resume &&
          Array.isArray(resumed.last_steps) && resumed.last_steps.length === 2 &&
          resumed.last_steps[0].step === 1 && resumed.last_steps[0].ok === true &&
          String(resumed.last_steps[0].detail || '') === STEP1_OK &&
          resumed.last_steps[1].step === 2 && resumed.last_steps[1].ok === true &&
          String(resumed.last_steps[1].detail || '') === STEP2_OK &&
          Array.isArray(resumed.runs) && resumed.runs.length === 1 &&
          resumed.runs[0].ok === true && resumed.runs[0].steps === 2 &&
          step1CallsAfter.length === 0 &&
          step2CallsAfter.length === 1 &&
          step2CallsAfter[0] === '第二步：续跑测试汇总 ' + INPUT + ' 与 ' + STEP1_OK &&
          !step2CallsAfter[0].includes('{{input}}') && !step2CallsAfter[0].includes('{{prev}}') &&
          attempts.step1 === 1 && attempts.step2 === 2 &&
          snap.alerts.some((a) => a.includes('自动化流程完成：真实中断恢复流程') && a.includes(STEP2_OK)) &&
          Boolean(completedCard) && completedCard.meta.includes('已完成') &&
          !completedCard.hasResume &&
          completedCard.hint === '' &&
          openSiteTabs === 1,
          JSON.stringify({status: resumed && resumed.last_status,
                          conclusion: resumed && resumed.last_conclusion,
                          resume: resumed && resumed.resume,
                          steps: resumed && resumed.last_steps,
                          runs: resumed && resumed.runs,
                          step1CallsAfter, step2CallsAfter,
                          attempts: {...attempts}, alerts: snap.alerts,
                          card: completedCard, openSiteTabs}));

    // 4) Resume on a completed workflow is rejected without model calls.
    const callsBeforeReject = calls.length;
    await ac2.ev(`(() => { chrome.send('resumeWorkflow', [${JSON.stringify(WF_MAIN_ID)}]); return true; })()`);
    const rejectDone = await waitUi(ac2, (s) => s.workflowStatus.includes('只有已中断的流程才能继续运行'), 5000);
    await sleep(600);
    const finalWf = workflowById(WF_MAIN_ID);
    check('ResumeWorkflow on an already completed workflow is rejected (只有已中断的流程才能继续运行) with no extra model call or state change',
          rejectDone.workflowStatus.includes('只有已中断的流程才能继续运行') &&
          Boolean(finalWf) && finalWf.last_status === '已完成' &&
          !finalWf.resume &&
          calls.length === callsBeforeReject,
          JSON.stringify({status: rejectDone.workflowStatus, wfStatus: finalWf && finalWf.last_status,
                          callsBeforeReject, callsAfterReject: calls.length}));

    const failed = checks.filter((c) => !c.ok);
    log(`summary: ${checks.length - failed.length}/${checks.length} checks passed`);
    if (failed.length) throw new Error('failed checks: ' + failed.map((c) => c.name).join(' | '));
    exitCode = 0;
  } finally {
    try { if (ac1) ac1.close(); } catch (e) {}
    try { if (ac2) ac2.close(); } catch (e) {}
    for (const p of [chrome1, chrome2]) {
      if (p && p.pid) {
        try { spawnSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
      }
    }
    try { llm.closeAllConnections && llm.closeAllConnections(); llm.close(); } catch (e) {}
    try { site.closeAllConnections && site.closeAllConnections(); site.close(); } catch (e) {}
    await sleep(800);
  }
  process.exit(exitCode);
}

main().catch((e) => {
  console.error('[m8-workflowresume-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
