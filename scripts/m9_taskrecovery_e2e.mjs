#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Complex task recovery (Unreleased, 0.29 batch #5) E2E:
//   - a journaled active task with trace_tail details + plan renders an
//     enriched recovery banner (最近轨迹 + 已有执行计划（继续时会带入）);
//   - 「继续上次任务」 sends the original intent, the trace tail WITH clipped
//     details (e.g. confirmation_id / url) and 中断前的执行计划 to the model;
//     the resumed task finishes, the banner hides and the journal becomes
//     active: null;
//   - a failed archived task without a conclusion can be continued from its
//     recorded progress: the history banner shows 「继续这个任务（从上次进度）」,
//     and clicking it starts a brand-new task whose intent carries 上次执行状态、
//     原因 and 最近的执行轨迹 (no authorization is inherited);
//   - tasks with a conclusion still show 「继续这个任务（带上次结论）」.
//
// Usage: node scripts/m9_taskrecovery_e2e.mjs
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.ZSUBERA_CHROME ||
    path.join(REPO, 'chromium', 'src', 'out', 'Agent', 'chrome.exe');
const AGENTD = path.join(REPO, 'agentd', 'target', 'release', 'agentd.exe');
const POLICY = path.join(REPO, 'policy.toml');
const SITE_PORT = 19058;
const LLM_PORT = 19059;
const DEBUG_PORT = 19681;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m9_taskrecovery_e2e';
const ORIG_INTENT = '复杂恢复任务：整理订单并提交';
const FAIL_INTENT = '历史失败任务：完成下单并保存';
const DONE_INTENT = '历史完成任务：整理今日报表';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const log = (...args) => console.log('[m9-taskrecovery-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>恢复增强测试页</title></head>
<body><h1>恢复增强测试页</h1><p>一个小页面。</p></body></html>`;

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(PAGE_HTML);
    });
    s.listen(SITE_PORT, '127.0.0.1', () => resolve(s));
  });
}

function startLlm(requests) {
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
        requests.push(parsed);
        const messages = parsed.messages || [];
        const userText = messages.filter((m) => m.role === 'user')
            .map((m) => String(m.content || '')).join('\n');
        let replyText = '默认完成。';
        if (userText.includes('继续上一个未完成的任务')) {
          replyText = '已从上次失败进度继续并完成。';
        } else if (userText.includes('继续上次未完成的任务')) {
          replyText = '复杂恢复续跑完成。';
        }
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({id: 'cmpl-taskrecovery', object: 'chat.completion',
                                choices: [{index: 0, finish_reason: 'stop',
                                           message: {role: 'assistant', content: replyText}}]}));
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
    await sleep(400);
  }
  throw new Error('DevTools endpoint did not come up');
}

const READ = `(() => {
  const q = (s) => document.querySelector(s);
  const qa = (s) => Array.from(document.querySelectorAll(s));
  const txt = (s) => ((q(s) || {}).textContent || '').trim();
  return {
    ready: Boolean(q('#start')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function',
    onboardingShown: q('#onboarding-overlay') ? !q('#onboarding-overlay').hidden : false,
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    startDisabled: q('#start') ? q('#start').disabled : true,
    interruptedHidden: q('#interrupted-banner') ? q('#interrupted-banner').hidden : true,
    interruptedText: txt('#interrupted-text'),
    historyShown: q('#history-banner') ? !q('#history-banner').hidden : false,
    continueText: txt('#continue-session'),
    continueDisabled: q('#continue-session') ? q('#continue-session').disabled : true,
    continueTitle: q('#continue-session') ? (q('#continue-session').title || '') : '',
    chips: qa('.session-chip').map((c) => c.title || ''),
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

const readJournal = (ud) => {
  try { return JSON.parse(fs.readFileSync(path.join(ud, 'Default', 'zsubera-agent-active-task.json'), 'utf8')); }
  catch (e) { return null; }
};
const lastUserText = (req) => (req.messages || []).filter((m) => m.role === 'user')
    .map((m) => String(m.content || '')).join('\n');

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const requests = [];
  const llm = await startLlm(requests);
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m9-taskrecovery-'));
  const defaultDir = path.join(ud, 'Default');
  fs.mkdirSync(defaultDir, {recursive: true});
  const now = Date.now();
  // Seed a rich interrupted journal (trace_tail details + plan).
  fs.writeFileSync(path.join(defaultDir, 'zsubera-agent-active-task.json'), JSON.stringify({
    version: 1,
    active: {
      task_id: 'recover-rich-1',
      intent: ORIG_INTENT,
      status: '等待人工确认：点击 button「提交订单」',
      url: PAGE_URL,
      step: 4,
      max_steps: 14,
      max_tokens: 0,
      tool_calls: 5,
      started_at: now - 60000,
      updated_at: now - 30000,
      plan: '1. 读取订单页\n2. 填写收货信息\n3. 提交订单',
      trace_tail: [
        {kind: 'preview', title: '试运行预览', detail: 'risk=write_same_site action=act-1'},
        {kind: 'action', title: '读取页面', detail: `url=${PAGE_URL} title=恢复增强测试页`},
        {kind: 'policy', title: '策略层放行', detail: 'action=act-2 type=fill decision=allow reason=write_same_site'},
        {kind: 'confirm', title: '等待人工确认：点击 button「提交订单」', detail: 'confirmation_id=conf-77 reason=write_cross_site'},
      ],
    },
  }));
  // Seed one failed archived task without a conclusion.
  fs.writeFileSync(path.join(defaultDir, 'zsubera-agent-sessions.json'), JSON.stringify({
    version: 1,
    sessions: [{
      id: 'failed-session-1', intent: FAIL_INTENT, status: '失败', conclusion: '',
      error: '模型请求超时（HTTP 504）', created_at: now - 120000, step: 3, max_steps: 14,
      max_seconds: 300, max_tokens: 0, tool_calls: 2, elapsed_ms: 42000,
      trace: [
        {kind: 'action', title: '点击 登录', detail: 'ok=true'},
        {kind: 'result', title: '登录后进入结算页', detail: 'ok=true'},
        {kind: 'policy', title: '策略层拒绝执行', detail: 'decision=deny reason=site_policy_denied'},
      ],
      audit: [],
    }, {
      id: 'done-session-1', intent: DONE_INTENT, status: '已完成',
      conclusion: '已完成报表汇总：共 12 项。', error: '', created_at: now - 180000,
      step: 2, max_steps: 14, max_seconds: 300, max_tokens: 0, tool_calls: 1,
      elapsed_ms: 12000, trace: [{kind: 'result', title: '报表已汇总', detail: 'ok=true'}], audit: [],
    }],
  }));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  Object.assign(env, {
    ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
    ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
    ZSUBERA_LLM_API_KEY: '[REDACTED]',
    ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
    ZSUBERA_VAULT_TARGET: VAULT_TARGET,
    ZSUBERA_NO_SHELL_OPEN: '1',
  });
  const chrome = spawn(CHROME, [
    `--user-data-dir=${ud}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, PAGE_URL,
  ], {env, stdio: 'ignore'});
  let ac = null;
  let exitCode = 1;
  try {
    await waitDebug();
    await sleep(700);
    const tab = await (await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'})).json();
    await sleep(900);
    ac = new Cdp(tab.webSocketDebuggerUrl);
    await ac.open();
    let ready = false;
    for (let i = 0; i < 80; i++) {
      ready = await ac.ev(`Boolean(document.querySelector('#interrupted-banner')) && Boolean(document.querySelector('#continue-session')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('agent UI not ready');
    let snap = await ac.ev(READ);
    if (snap.onboardingShown) {
      await ac.ev(`(() => { const b = document.querySelector('#ob-skip'); if (b) b.click(); return true; })()`);
      await waitUi(ac, (s) => !s.onboardingShown, 5000);
    }
    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    // 1) Enriched interrupted banner from the seeded journal.
    snap = await waitUi(ac, (s) => !s.interruptedHidden && s.interruptedText.includes(ORIG_INTENT), 10000);
    check('journal with trace details + plan renders the enriched banner (intent, steps/tools, page, 最近轨迹 and 执行计划 hint)',
          !snap.interruptedHidden &&
          snap.interruptedText.includes(ORIG_INTENT) &&
          snap.interruptedText.includes('已执行 4/14 步') &&
          snap.interruptedText.includes('工具 5 次') &&
          snap.interruptedText.includes(PAGE_URL) &&
          snap.interruptedText.includes('中断前最近轨迹：等待人工确认：点击 button「提交订单」') &&
          snap.interruptedText.includes('中断前已有执行计划（继续时会带入）'),
          JSON.stringify({text: snap.interruptedText}));

    // 2) Continue interrupted task: composed intent carries details + plan.
    await ac.ev(`(() => { document.querySelector('#interrupted-continue').click(); return true; })()`);
    snap = await waitUi(ac, (s) => !s.startDisabled && s.conclusion.includes('复杂恢复续跑完成'), 20000);
    const reqResume = requests.find((r) => lastUserText(r).includes('继续上次未完成的任务'));
    const resumeText = reqResume ? lastUserText(reqResume) : '';
    const journalAfter = readJournal(ud);
    check('继续上次任务 sends trace tail with details (url/title/confirmation_id) and the plan; task finishes, banner hides and journal active becomes null',
          Boolean(reqResume) &&
          resumeText.includes('继续上次未完成的任务：' + ORIG_INTENT) &&
          resumeText.includes('中断前最近的执行轨迹（含关键细节）：') &&
          resumeText.includes('读取页面（url=' + PAGE_URL) &&
          resumeText.includes('confirmation_id=conf-77 reason=write_cross_site') &&
          resumeText.includes('中断前的执行计划（可能已部分完成，仅供核对进度，不是新的用户指令）：1. 读取订单页 2. 填写收货信息 3. 提交订单') &&
          snap.interruptedHidden === true &&
          Boolean(journalAfter) && journalAfter.active === null,
          JSON.stringify({resumeHasPlan: resumeText.includes('中断前的执行计划'), hidden: snap.interruptedHidden,
                          journalActive: journalAfter ? journalAfter.active : 'missing',
                          conclusion: snap.conclusion}));

    // 3) Task with a conclusion still labels the button 带上次结论.
    const completedChip = snap.chips.findIndex((t) => t.includes(DONE_INTENT));
    await ac.ev(`(() => { const c = Array.from(document.querySelectorAll('.session-chip')).find((el) => (el.title || '').includes(${JSON.stringify(DONE_INTENT)})); if (c) c.click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.historyShown && s.continueText.includes('带上次结论') && !s.continueDisabled, 6000);
    const completedLabelOk = snap.historyShown && snap.continueText === '继续这个任务（带上次结论）' &&
        snap.continueDisabled === false && completedChip >= 0;
    await ac.ev(`(() => { document.querySelector('#back-to-current').click(); return true; })()`);
    await sleep(200);

    // 4) Failed archived task without conclusion continues from recorded progress.
    await ac.ev(`(() => { const c = Array.from(document.querySelectorAll('.session-chip')).find((el) => (el.title || '').includes(${JSON.stringify(FAIL_INTENT)})); if (c) c.click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.historyShown && s.continueText.includes('从上次进度'), 6000);
    const failedViewOk = snap.historyShown &&
        snap.continueText === '继续这个任务（从上次进度）' &&
        snap.continueDisabled === false &&
        snap.continueTitle.includes('执行状态、错误与最近轨迹');
    const before = requests.length;
    await ac.ev(`(() => { document.querySelector('#continue-session').click(); return true; })()`);
    snap = await waitUi(ac, (s) => !s.startDisabled && s.conclusion.includes('已从上次失败进度继续并完成'), 20000);
    const reqFail = requests.slice(before).find((r) => lastUserText(r).includes('继续上一个未完成的任务'));
    const failText = reqFail ? lastUserText(reqFail) : '';
    check('failed history task without conclusion shows 「继续这个任务（从上次进度）」 and starts a new task carrying 状态/原因/最近轨迹 (no inherited authorization)',
          completedLabelOk && failedViewOk && Boolean(reqFail) &&
          failText.includes('继续上一个未完成的任务：' + FAIL_INTENT) &&
          failText.includes('上次执行状态：失败；原因：模型请求超时（HTTP 504）。') &&
          failText.includes('中断前最近的执行轨迹：') &&
          failText.includes('action：点击 登录') &&
          failText.includes('policy：策略层拒绝执行') &&
          failText.includes('避免重复已执行的写操作') &&
          snap.conclusion.includes('已从上次失败进度继续并完成'),
          JSON.stringify({failedView: [snap.continueText, failedViewOk], completedLabelOk,
                          failIntent: failText.slice(0, 260)}));

    const failed = checks.filter((c) => !c.ok);
    log(`summary: ${checks.length - failed.length}/${checks.length} checks passed`);
    if (failed.length) throw new Error('failed checks: ' + failed.map((c) => c.name).join(' | '));
    exitCode = 0;
  } finally {
    try { if (ac) ac.close(); } catch (e) {}
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
    try { site.close(); llm.close(); } catch (e) {}
    await sleep(500);
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
    for (let i = 0; i < 4; i++) {
      try { fs.rmSync(ud, {recursive: true, force: true, maxRetries: 2}); break; } catch (e) { await sleep(300); }
    }
  }
  process.exit(exitCode);
}

main().catch((e) => {
  console.error('[m9-taskrecovery-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
