#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Watch-to-action (Unreleased) E2E:
//   - the watch form exposes #sched-action-intent and persists action_intent;
//     the card shows 命中后自动执行任务 + the action intent;
//   - 立即运行 on a "contains 有货" watch whose page contains 有货 fires the
//     watch alert, then automatically runs a real Agent task (fake LLM) with the
//     action intent on a background tab: last_action_status=已完成,
//     last_action_conclusion includes 到货自动任务完成。, action_runs has 1 entry,
//     an alert「页面盯梢自动任务完成：…」is created, while the watch's own
//     last_status / runs / next_run_ms stay intact (not overwritten by action);
//   - running the same watch again while still hit does NOT start another
//     action (no new LLM call, action_runs stays 1, last_action_at unchanged,
//     watch status becomes 仍包含关键词「有货」).
//
// Usage: node scripts/m8_watchaction_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_watchaction_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19070;
const LLM_PORT = 19071;
const DEBUG_PORT = 19655;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const ACTION_INTENT = '根据当前页面总结到货信息';

const log = (...args) => console.log('[m8-watchaction-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>到货盯梢测试页</title></head>
<body><h1>星视 27Q 显示器</h1><p>到货状态：有货</p><p>价格：¥2399</p></body></html>`;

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
        await sleep(60);
        let content = '默认完成。';
        const userText = (parsed.messages || []).filter((m) => m.role === 'user')
            .map((m) => typeof m.content === 'string' ? m.content : '').join('\n');
        if (userText.includes(ACTION_INTENT)) {
          content = '到货自动任务完成。';
        }
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({id: 'cmpl-watchaction', object: 'chat.completion',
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
  const val = (s) => { const el = document.querySelector(s); return el ? el.value : ''; };
  return {
    cards: Array.from(document.querySelectorAll('#sched-list .sched-card')).map((li) => ({
      name: ((li.querySelector('.sched-name') || {}).textContent || '').trim(),
      meta: ((li.querySelector('.sched-meta') || {}).textContent || '').trim(),
      action: ((li.querySelector('.sched-action') || {}).textContent || '').trim(),
      detail: ((li.querySelector('.sched-last:not(.sched-action)') || {}).textContent || '').trim(),
    })),
    alerts: Array.from(document.querySelectorAll('#sched-alerts .sched-alert'))
        .map((li) => (li.textContent || '').replace(/\\s+/g, ' ').trim()),
    addText: txt('#sched-add'),
    actionIntentValue: val('#sched-action-intent'),
    schedStatus: txt('#sched-status'),
    onboardingShown: document.querySelector('#onboarding-overlay') ?
        !document.querySelector('#onboarding-overlay').hidden : false,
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-watchaction-'));
  const schedPath = path.join(userDataDir, 'Default', 'zsubera-agent-schedules.json');
  const readSched = () => {
    try { return JSON.parse(fs.readFileSync(schedPath, 'utf8')); } catch (e) { return null; }
  };
  const entryOf = () => {
    const j = readSched();
    return j ? ((j.schedules || []).find((s) => s.name === '到货自动盯梢') || null) : null;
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-watchaction',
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
    await sleep(300);
    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    // Create the watch through the UI with an action intent.
    await ac.ev(`(() => {
      const set = (id, v) => { const el = document.getElementById(id); el.value = v;
        el.dispatchEvent(new Event('input', {bubbles: true})); el.dispatchEvent(new Event('change', {bubbles: true})); };
      set('sched-kind', 'watch');
      set('sched-name', '到货自动盯梢');
      set('sched-url', ${JSON.stringify(PAGE_URL)});
      set('sched-condition', 'contains');
      set('sched-keyword', '有货');
      set('sched-action-intent', ${JSON.stringify(ACTION_INTENT)});
      set('sched-interval', '1');
      document.getElementById('sched-add').click();
      return true;
    })()`);
    snap = await waitUi(ac, (s) => s.cards.some((c) => c.name === '到货自动盯梢'), 8000);
    let entry = await waitEntry((e) => Boolean(e && e.id), 5000);
    const card0 = snap.cards.find((c) => c.name === '到货自动盯梢');
    check('the watch form saves action_intent and the card shows 命中后自动执行任务 + the action intent',
          Boolean(entry) && entry.kind === 'watch' &&
          entry.action_intent === ACTION_INTENT &&
          entry.condition === 'contains' && entry.keyword === '有货' &&
          Boolean(card0) && card0.meta.includes('命中后自动执行任务') &&
          card0.action.includes('命中后自动任务：' + ACTION_INTENT),
          JSON.stringify({action: entry && entry.action_intent, meta: card0 && card0.meta}));

    // Edit roundtrip: 编辑 fills #sched-action-intent, cancel keeps it.
    await ac.ev(`(() => {
      const card = Array.from(document.querySelectorAll('#sched-list .sched-card'))
          .find((li) => ((li.querySelector('.sched-name') || {}).textContent || '').trim() === '到货自动盯梢');
      if (!card) return false; card.querySelector('.sched-edit').click(); return true;
    })()`);
    snap = await waitUi(ac, (s) => s.addText === '保存修改', 5000);
    const editFilled = snap.actionIntentValue === ACTION_INTENT;
    await ac.ev(`(() => { document.getElementById('sched-cancel-edit').click(); return true; })()`);
    await sleep(200);
    snap = await waitUi(ac, (s) => s.addText === '添加', 3000);
    check('editing the watch prefills #sched-action-intent and 取消编辑 restores the form without changing the saved entry',
          editFilled && snap.actionIntentValue === '' &&
          entryOf() && entryOf().action_intent === ACTION_INTENT,
          JSON.stringify({editFilled, afterCancel: snap.actionIntentValue}));

    // 立即运行: watch hit → alert → automatic action task.
    await ac.ev(`(() => {
      const card = Array.from(document.querySelectorAll('#sched-list .sched-card'))
          .find((li) => ((li.querySelector('.sched-name') || {}).textContent || '').trim() === '到货自动盯梢');
      if (!card) return false; card.querySelector('.sched-run').click(); return true;
    })()`);
    entry = await waitEntry((e) => Number(e.last_action_at || 0) > 0 &&
        Boolean(e.last_action_status), 35000);
    await sleep(400);
    const afterAction = entryOf();
    const firstActionAt = Number(afterAction && afterAction.last_action_at || 0);
    const actionUserCalls = calls.filter((c) => (c.messages || []).some((m) =>
        m.role === 'user' && typeof m.content === 'string' &&
        m.content.includes(ACTION_INTENT)));
    check('a watch hit automatically runs the action intent as an unattended task and records the result separately',
          Boolean(afterAction) &&
          afterAction.last_action_status === '已完成' &&
          String(afterAction.last_action_conclusion || '').includes('到货自动任务完成。') &&
          !afterAction.last_action_error &&
          Array.isArray(afterAction.action_runs) && afterAction.action_runs.length === 1 &&
          afterAction.action_runs[0].ok === true &&
          String(afterAction.action_runs[0].detail || '').includes('到货自动任务完成。') &&
          actionUserCalls.length === 1 &&
          afterAction.last_status === '命中关键词「有货」' &&
          afterAction.last_hit === true &&
          Array.isArray(afterAction.runs) && afterAction.runs.length === 1 &&
          String(afterAction.last_excerpt || '').includes('有货') &&
          Number(afterAction.last_action_at) >= Number(afterAction.last_run_ms) &&
          Number(afterAction.next_run_ms) <= Number(afterAction.last_run_ms) + 60000 + 5000,
          JSON.stringify({actionStatus: afterAction && afterAction.last_action_status,
                          conclusion: String(afterAction && afterAction.last_action_conclusion || '').slice(0, 30),
                          actionRuns: afterAction && (afterAction.action_runs || []).length,
                          calls: calls.length, watchStatus: afterAction && afterAction.last_status,
                          nextDelta: afterAction && (Number(afterAction.next_run_ms) - Number(afterAction.last_run_ms))}));
    snap = await waitUi(ac, (s) => s.cards.some((c) => c.name === '到货自动盯梢' &&
        String(c.action || '').includes('上次自动任务：已完成')), 6000);
    const cardAfter = snap.cards.find((c) => c.name === '到货自动盯梢');
    check('the card shows the automatic action result and the alerts contain both the watch hit and 页面盯梢自动任务完成',
          Boolean(cardAfter) && cardAfter.action.includes('命中后自动任务：' + ACTION_INTENT) &&
          cardAfter.action.includes('上次自动任务：已完成') &&
          cardAfter.action.includes('到货自动任务完成。') &&
          snap.alerts.some((a) => a.includes('页面盯梢：到货自动盯梢') && a.includes('命中关键词「有货」')) &&
          snap.alerts.some((a) => a.includes('页面盯梢自动任务完成：到货自动盯梢') && a.includes('到货自动任务完成。')),
          JSON.stringify({action: cardAfter && cardAfter.action.slice(0, 80), alerts: snap.alerts.length}));

    // Running the watch again while still hit must not re-run the action.
    const firstRun = Number(afterAction.last_run_ms || 0);
    await ac.ev(`(() => {
      const card = Array.from(document.querySelectorAll('#sched-list .sched-card'))
          .find((li) => ((li.querySelector('.sched-name') || {}).textContent || '').trim() === '到货自动盯梢');
      if (!card) return false; card.querySelector('.sched-run').click(); return true;
    })()`);
    entry = await waitEntry((e) => Number(e.last_run_ms || 0) > firstRun, 15000);
    await sleep(1200);
    const afterRepeat = entryOf();
    const cardRepeat = (await ac.ev(READ)).cards.find((c) => c.name === '到货自动盯梢');
    check('re-running the same watch while the condition is still hit only records the watch observation and does not start another action',
          Boolean(afterRepeat) &&
          Number(afterRepeat.last_run_ms) > firstRun &&
          afterRepeat.last_status === '仍包含关键词「有货」' &&
          Array.isArray(afterRepeat.action_runs) && afterRepeat.action_runs.length === 1 &&
          Number(afterRepeat.last_action_at) === firstActionAt &&
          calls.filter((c) => (c.messages || []).some((m) =>
              m.role === 'user' && typeof m.content === 'string' &&
              m.content.includes(ACTION_INTENT))).length === 1 &&
          Boolean(cardRepeat) && cardRepeat.meta.includes('仍包含关键词「有货」'),
          JSON.stringify({watchStatus: afterRepeat && afterRepeat.last_status,
                          actionRuns: afterRepeat && (afterRepeat.action_runs || []).length,
                          sameActionAt: Number(afterRepeat && afterRepeat.last_action_at) === firstActionAt,
                          calls: calls.length}));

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
  console.error('[m8-watchaction-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
