#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Transient model error retry (Unreleased) E2E:
//   - chrome runs with ZSUBERA_LLM_MAX_RETRIES=2, ZSUBERA_LLM_RETRY_DELAY_MS=80;
//   - 重试恢复测试: the fake endpoint returns HTTP 500 then HTTP 429, then 200
//     「重试恢复完成。」 → the task completes; the model receives the exact same
//     messages on all 3 attempts (no duplicated budget warning / steer / step),
//     the trace shows 「模型请求失败，准备重试」 for 第 1/2 and 第 2/2 次 with
//     HTTP 500 / HTTP 429, the conclusion is recorded at 第 1 步 (retries do not
//     consume model steps: no 第 2 步);
//   - 重试耗尽测试: always HTTP 500 → exactly 3 attempts (1 + 2 retries), then
//     the task fails with a 模型调用失败 … HTTP 500 error and no 3/2 retry;
//   - 不可重试错误测试: HTTP 401 → exactly 1 attempt, no retry trace, task fails.
//
// Usage: node scripts/m8_llmretry_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_llmretry_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19010;
const LLM_PORT = 19011;
const DEBUG_PORT = 19643;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;

const log = (...args) => console.log('[m8-llmretry-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>重试测试页</title></head>
<body><h1>重试测试页</h1><p>一个小页面。</p></body></html>`;

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(PAGE_HTML);
    });
    s.listen(SITE_PORT, '127.0.0.1', () => resolve(s));
  });
}

function startLlm(calls, counts) {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) {
        res.writeHead(404); res.end(); return;
      }
      const chunks = [];
      req.on('data', (c) => { chunks.push(c); });
      req.on('end', async () => {
        const body = Buffer.concat(chunks).toString('utf8');
        let parsed = {};
        try { parsed = JSON.parse(body); } catch (e) {}
        const messages = parsed.messages || [];
        const allUser = messages.filter((m) => m.role === 'user')
            .map((m) => String(m.content || '')).join('\n');
        const isPlan = parsed.tools === undefined &&
            allUser.includes('请先只输出本次任务的执行计划');
        let kind = 'other';
        if (allUser.includes('计划重试测试')) kind = 'planretry';
        else if (allUser.includes('重试恢复测试')) kind = 'recover';
        else if (allUser.includes('重试耗尽测试')) kind = 'exhaust';
        else if (allUser.includes('不可重试错误测试')) kind = 'auth';
        calls.push({kind, isPlan, body: parsed});
        counts[kind] = (counts[kind] || 0) + 1;
        const fail = (code) => {
          res.writeHead(code, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({error: {message: 'mock error ' + code, type: 'mock_error'}}));
        };
        const ok = (content) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-llmretry', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: 'stop',
                                             message: {role: 'assistant', content}}]}));
        };
        await sleep(50);
        if (kind === 'recover') {
          if (counts[kind] === 1) { fail(500); return; }
          if (counts[kind] === 2) { fail(429); return; }
          ok('重试恢复完成。');
          return;
        }
        if (kind === 'exhaust') { fail(500); return; }
        if (kind === 'auth') { fail(401); return; }
        if (kind === 'planretry') {
          if (!isPlan) { ok('计划重试完成。'); return; }
          counts.plan = (counts.plan || 0) + 1;
          if (counts.plan === 1) { fail(500); return; }
          if (counts.plan === 2) { fail(429); return; }
          ok('- [ ] 打开测试页面\n- [ ] 总结页面\n- [ ] 输出结论');
          return;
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
      for (const {reject} of this.pending.values()) reject(new Error('CDP websocket closed'));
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
  const txt = (s) => (document.querySelector(s) || {}).textContent || '';
  const q = (s) => document.querySelector(s);
  return {status: txt('#status'), conclusion: txt('#conclusion'), error: txt('#error'), trace: txt('#trace'),
          planShown: q('#plan-card') ? !q('#plan-card').hidden : false,
          planText: txt('#plan-content')};
})()`;

async function waitUi(cdp, pred, timeoutMs = 25000, stepMs = 100) {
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
  const counts = {};
  const llm = await startLlm(calls, counts);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-llmretry-'));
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-llmretry',
      ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
      ZSUBERA_NO_SHELL_OPEN: '1',
      ZSUBERA_LLM_MAX_RETRIES: '2',
      ZSUBERA_LLM_RETRY_DELAY_MS: '80',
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
      ready = await ac.ev(`Boolean(document.querySelector('#start')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('agent UI not ready');
    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };
    const submit = async (intent) => {
      await ac.ev(`(() => {
        const el = document.getElementById('intent');
        el.value = ${JSON.stringify(intent)};
        el.dispatchEvent(new Event('input', {bubbles: true}));
        return true;
      })()`);
      await ac.ev(`(() => { document.getElementById('start').click(); return true; })()`);
    };
    const callsOfKind = (kind) => calls.filter((c) => c.kind === kind);
    const countIn = (s, sub) => (s.split(sub).length - 1);

    // 1) HTTP 500 then 429 then success.
    await submit('重试恢复测试：模拟两次失败后成功');
    let snap = await waitUi(ac, (s) => s.status === '已完成' || s.status === '失败', 25000);
    const rec = callsOfKind('recover');
    const sameMessages = rec.length === 3 &&
        JSON.stringify(rec[1].body.messages) === JSON.stringify(rec[0].body.messages) &&
        JSON.stringify(rec[2].body.messages) === JSON.stringify(rec[0].body.messages);
    const tr = snap.trace || '';
    check('HTTP 500 then 429 are retried (3 attempts) and the task still completes with the model conclusion',
          snap.status === '已完成' && (snap.conclusion || '').includes('重试恢复完成。') &&
          rec.length === 3 && !(snap.error || ''),
          JSON.stringify({status: snap.status, calls: rec.length, conclusion: (snap.conclusion || '').slice(0, 20)}));
    check('retries reuse the exact same messages (no duplicated step / budget warning) and the conclusion stays at 第 1 步 — retries do not consume model steps',
          sameMessages && tr.includes('模型请求失败，准备重试') &&
          countIn(tr, '次重试（') === 2 &&
          tr.includes('第 1/2 次重试') && tr.includes('第 2/2 次重试') &&
          tr.includes('HTTP 500') && tr.includes('HTTP 429') &&
          tr.includes('模型结论（第 1 步）') && !tr.includes('第 2 步') &&
          !tr.includes('第 3/2'),
          JSON.stringify({sameMessages, retryCount: countIn(tr, '次重试（'),
                          step2: tr.includes('第 2 步')}));

    // 2) Always 500 → exhausts the 2 retries then fails.
    await submit('重试耗尽测试：永远 500');
    snap = await waitUi(ac, (s) => s.status === '失败', 25000);
    const ex = callsOfKind('exhaust');
    const tr2 = snap.trace || '';
    check('a persistent HTTP 500 is attempted exactly 3 times (1 + 2 retries), then the task fails with HTTP 500 and no further retry',
          snap.status === '失败' && ex.length === 3 &&
          tr2.includes('第 1/2 次重试') && tr2.includes('第 2/2 次重试') &&
          !tr2.includes('第 3/2 次重试') && countIn(tr2, '次重试（') === 2 &&
          tr2.includes('模型调用失败') && tr2.includes('HTTP 500'),
          JSON.stringify({status: snap.status, calls: ex.length, retries: countIn(tr2, '次重试（')}));

    // 2b) Planning turn: plan generation retries transient errors, stays
    // tool-free, then waits for approval and executes normally.
    await ac.ev(`(() => { const el = document.getElementById('plan-mode'); el.checked = true; el.dispatchEvent(new Event('change', {bubbles: true})); return true; })()`);
    await submit('计划重试测试：先生成计划再执行');
    let planSnap = await waitUi(ac, (s) => s.status === '等待计划确认' || s.status === '失败', 25000);
    const planCalls = calls.filter((c) => c.kind === 'planretry' && c.isPlan);
    const planTrace = planSnap.trace || '';
    check('plan generation retries HTTP 500 then 429 (3 tool-free plan attempts) and presents the plan for approval',
          planSnap.status === '等待计划确认' && planSnap.planShown &&
          (planSnap.planText || '').includes('打开测试页面') &&
          planCalls.length === 3 && planCalls.every((c) => c.body.tools === undefined) &&
          planTrace.includes('第 1/2 次重试') && planTrace.includes('第 2/2 次重试') &&
          planTrace.includes('HTTP 500') && planTrace.includes('HTTP 429') &&
          planTrace.includes('生成执行计划（等待用户审阅）'),
          JSON.stringify({status: planSnap.status, planShown: planSnap.planShown, planCalls: planCalls.length}));
    await ac.ev(`(() => { document.getElementById('plan-approve').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status === '失败', 25000);
    const execCalls = calls.filter((c) => c.kind === 'planretry' && !c.isPlan);
    check('after approving the retried plan the task completes normally without extra retries',
          snap.status === '已完成' && (snap.conclusion || '').includes('计划重试完成。') &&
          execCalls.length === 1,
          JSON.stringify({status: snap.status, conclusion: (snap.conclusion || '').slice(0, 30), execCalls: execCalls.length}));
    await ac.ev(`(() => { const el = document.getElementById('plan-mode'); el.checked = false; el.dispatchEvent(new Event('change', {bubbles: true})); return true; })()`);

    // 3) HTTP 401 → fail fast with a single attempt.
    await submit('不可重试错误测试：401');
    snap = await waitUi(ac, (s) => s.status === '失败', 15000);
    const auth = callsOfKind('auth');
    const tr3 = snap.trace || '';
    check('a non-retryable HTTP 401 fails immediately with exactly 1 attempt and no retry trace',
          snap.status === '失败' && auth.length === 1 &&
          !tr3.includes('准备重试') && !tr3.includes('次重试（') &&
          tr3.includes('模型调用失败') && tr3.includes('HTTP 401'),
          JSON.stringify({status: snap.status, calls: auth.length, retryTrace: tr3.includes('准备重试')}));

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
  console.error('[m8-llmretry-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
