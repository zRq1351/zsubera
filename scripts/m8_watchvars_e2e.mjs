#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Watch action placeholders (Unreleased) E2E:
//   - a watch schedule ("变量盯梢测试", contains 有货, interval 1 min) has
//     action_intent "告警：{{name}}|{{keyword}}|{{status}}|{{url}}|{{excerpt}}|{{unknown}}";
//   - 立即运行: the watch hits, StartWatchAction substitutes the placeholders
//     before running the task: fake LLM receives the action task whose user
//     message is "告警：变量盯梢测试|有货|命中关键词「有货」|<page url>|<excerpt>|{{unknown}}"
//     where <excerpt> contains the hit page text (有货 / 限量礼盒) and the
//     unknown placeholder {{unknown}} is preserved verbatim;
//   - the action result is recorded (last_action_status=已完成, conclusion
//     变量替换完成., action_runs length 1) while the watch's own last_status
//     stays 命中关键词「有货」.
//
// Usage: node scripts/m8_watchvars_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_watchvars_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19180;
const LLM_PORT = 19181;
const DEBUG_PORT = 19677;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const ACTION_TEMPLATE = '告警：{{name}}|{{keyword}}|{{status}}|{{url}}|{{excerpt}}|{{unknown}}';

const log = (...args) => console.log('[m8-watchvars-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>变量盯梢测试页</title></head>
<body><h1>变量盯梢测试页</h1><p>到货状态：有货 · 限量礼盒</p></body></html>`;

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
        calls.push(parsed);
        await sleep(50);
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({id: 'cmpl-watchvars', object: 'chat.completion',
            choices: [{index: 0, finish_reason: 'stop',
                       message: {role: 'assistant', content: '变量替换完成。'}}],
            usage: {prompt_tokens: 50, completion_tokens: 10, total_tokens: 60}}));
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
  return {
    cards: Array.from(document.querySelectorAll('#sched-list .sched-card')).map((li) => ({
      name: ((li.querySelector('.sched-name') || {}).textContent || '').trim(),
      meta: ((li.querySelector('.sched-meta') || {}).textContent || '').trim(),
      action: ((li.querySelector('.sched-action') || {}).textContent || '').trim(),
    })),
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-watchvars-'));
  const schedPath = path.join(userDataDir, 'Default', 'zsubera-agent-schedules.json');
  const entryOf = () => {
    try {
      const j = JSON.parse(fs.readFileSync(schedPath, 'utf8'));
      return (j.schedules || []).find((s) => s.name === '变量盯梢测试') || null;
    } catch (e) { return null; }
  };
  const waitEntry = async (pred, timeoutMs = 30000) => {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      last = entryOf();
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-watchvars',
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
      ready = await ac.ev(`Boolean(document.querySelector('#tab-schedules')) && Boolean(document.querySelector('#sched-action-intent')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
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
    await sleep(250);
    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    await ac.ev(`(() => {
      const set = (id, v) => { const el = document.getElementById(id); el.value = v;
        el.dispatchEvent(new Event('input', {bubbles: true})); el.dispatchEvent(new Event('change', {bubbles: true})); };
      set('sched-kind', 'watch');
      set('sched-name', '变量盯梢测试');
      set('sched-url', ${JSON.stringify(PAGE_URL)});
      set('sched-condition', 'contains');
      set('sched-keyword', '有货');
      set('sched-action-intent', ${JSON.stringify(ACTION_TEMPLATE)});
      set('sched-interval', '1');
      document.getElementById('sched-add').click();
      return true;
    })()`);
    snap = await waitUi(ac, (s) => s.cards.some((c) => c.name === '变量盯梢测试'), 8000);
    let entry = await waitEntry((e) => Boolean(e && e.id), 5000);
    await ac.ev(`(() => {
      const card = Array.from(document.querySelectorAll('#sched-list .sched-card'))
          .find((li) => ((li.querySelector('.sched-name') || {}).textContent || '').trim() === '变量盯梢测试');
      if (!card) return false; card.querySelector('.sched-run').click(); return true;
    })()`);
    entry = await waitEntry((e) => Number(e.last_action_at || 0) > 0 && Boolean(e.last_action_status), 35000);
    await sleep(400);
    const after = entryOf();
    const userTexts = calls.flatMap((c) => (c.messages || [])
        .filter((m) => m.role === 'user' && typeof m.content === 'string')
        .map((m) => m.content))
        .filter((t) => t.includes('告警：'));
    const userText = userTexts.find((t) => t.includes('变量盯梢测试')) || userTexts[0] || '';
    const m = userText.match(/告警：([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|(\{\{[^}]*\}\})/);
    check('watch action_intent placeholders are substituted before the task runs: {{name}}, {{keyword}}, {{status}}, {{url}}, {{excerpt}} filled and {{unknown}} preserved',
          Boolean(m) &&
          m[1] === '变量盯梢测试' && m[2] === '有货' && m[3] === '命中关键词「有货」' &&
          m[4] === PAGE_URL && m[5].includes('限量礼盒') && m[6] === '{{unknown}}',
          JSON.stringify({userText: userText.slice(0, 220), match: m ? m.slice(1) : null}));

    check('the substituted watch action completes and records its result separately while the watch keeps 命中关键词「有货」',
          Boolean(after) && after.last_action_status === '已完成' &&
          String(after.last_action_conclusion || '').includes('变量替换完成。') &&
          Array.isArray(after.action_runs) && after.action_runs.length === 1 &&
          after.last_status === '命中关键词「有货」' &&
          after.last_hit === true,
          JSON.stringify({actionStatus: after && after.last_action_status,
                          conclusion: String(after && after.last_action_conclusion || '').slice(0, 30),
                          watchStatus: after && after.last_status}));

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
  console.error('[m8-watchvars-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
