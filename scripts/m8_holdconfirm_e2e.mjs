#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Scheduled task "挂起等我处理" confirmation mode (0.12.0) E2E:
//   - the schedule form offers 「遇需确认的操作时挂起等我处理」 for task
//     schedules; the card shows 「需确认时挂起」 and the flag persists;
//   - running the schedule lands on a cross-site click that needs human
//     confirmation: instead of auto-rejecting, the task HOLDS — the pending
//     confirmation card is visible, the status mentions 挂起, and an alert
//     「定时任务挂起等待确认」 is raised;
//   - the hold survives (still pending, still running, no completion alert
//     after 2.5 s — the old unattended path auto-denied within ~1 s);
//   - clicking 「允许执行」 in the panel releases the hold: the click executes,
//     the task continues to completion (结论 + 「定时任务完成」 alert, card
//     已完成, run recorded).
//
// Usage: node scripts/m8_holdconfirm_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_holdconfirm_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18964;
const LLM_PORT = 18965;
const DEBUG_PORT = 19605;
const TASK_URL = `http://127.0.0.1:${SITE_PORT}/task.html`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m8-holdconfirm-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const TASK_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>挂起确认页</title></head>
<body><h1>挂起确认页</h1>
<p>页面正文：星云台灯 Pro 售价 199 元。</p>
<p><a id="cross" href="http://localhost:${SITE_PORT}/landing.html">跨站链接（需要确认）</a></p></body></html>`;

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      if (req.url.startsWith('/landing.html')) {
        res.end('<!doctype html><html><head><title>landing</title></head><body><h1>landing</h1></body></html>');
        return;
      }
      res.end(TASK_HTML);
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
      req.on('end', () => {
        let parsed = {};
        try { parsed = JSON.parse(body); } catch (e) {}
        calls.push(parsed);
        const messages = parsed.messages || [];
        const tools = messages.filter((m) => m.role === 'tool');
        const lastTool = tools.length ? String(tools[tools.length - 1].content || '') : '';
        const reply = (msg) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-holdconfirm', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop',
                                             message: msg}]}));
        };
        if (tools.length === 0) {
          reply({role: 'assistant', content: '', tool_calls: [{
            id: 'tk-cross-' + messages.length, type: 'function',
            function: {name: 'click', arguments: JSON.stringify({selector: '#cross'})},
          }]});
          return;
        }
        if (lastTool.includes('人工确认未通过') || lastTool.includes('操作未执行')) {
          reply({role: 'assistant', content: '挂起确认被拒绝或未执行：' + lastTool.slice(0, 80)});
          return;
        }
        reply({role: 'assistant', content: '挂起确认完成：跨站点击已获批准并执行。'});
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
  close() { this.ws.close(); }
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
  const cards = Array.from(document.querySelectorAll('#sched-list .sched-card')).map((li) => ({
    name: ((li.querySelector('.sched-name') || {}).textContent || '').trim(),
    meta: ((li.querySelector('.sched-meta') || {}).textContent || '').trim(),
    last: ((li.querySelector('.sched-last') || {}).textContent || '').trim(),
  }));
  const alerts = Array.from(document.querySelectorAll('#sched-alerts li')).map((li) => ({
    title: ((li.querySelector('strong') || {}).textContent || '').trim(),
    detail: ((li.querySelector('.sched-alert-detail') || {}).textContent || '').trim(),
  }));
  return {
    status: txt('#status'),
    confirmVisible: !document.querySelector('#confirm-card').hidden,
    confirmSummary: txt('#confirm-summary'),
    cancelHidden: document.querySelector('#cancel').hidden,
    cards,
    alerts,
    schedStatus: txt('#sched-status'),
  };
})()`;

async function waitUi(cdp, pred, timeoutMs = 25000, stepMs = 150) {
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-holdconfirm-'));
  const schedFile = path.join(userDataDir, 'Default', 'zsubera-agent-schedules.json');
  const readSched = () => {
    try {
      const j = JSON.parse(fs.readFileSync(schedFile, 'utf8'));
      return (j.schedules || []).find((s) => s.name === '挂起确认计划') || null;
    } catch (e) { return null; }
  };
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, 'about:blank',
  ], {
    env: {
      ...env,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'sk-e2e-holdconfirm',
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
      ready = await ac.ev(`Boolean(document.querySelector('#sched-add')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('agent UI not ready');

    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };
    const cardNamed = (snap, name) => (snap.cards || []).find((c) => c.name === name) || null;

    await ac.ev(`(() => { document.querySelector('#tab-schedules').click(); return true; })()`);
    await sleep(300);
    // 1) Create the task schedule with hold-for-confirmation checked.
    await ac.ev(`(() => {
      const set = (id, value) => {
        const el = document.getElementById(id);
        if (!el) return;
        if (el.type === 'checkbox') { el.checked = Boolean(value); }
        else { el.value = value; }
        el.dispatchEvent(new Event('input', {bubbles: true}));
        el.dispatchEvent(new Event('change', {bubbles: true}));
      };
      set('sched-kind', 'task');
      set('sched-mode', 'interval');
      set('sched-name', '挂起确认计划');
      set('sched-url', ${JSON.stringify(TASK_URL)});
      set('sched-intent', '挂起确认任务：点击页面上的跨站链接');
      set('sched-interval', '60');
      set('sched-only-change', false);
      set('sched-hold-confirm', true);
      return true;
    })()`);
    await ac.ev(`(() => { document.querySelector('#sched-add').click(); return true; })()`);
    let snap = await waitUi(ac, (s) => !!cardNamed(s, '挂起确认计划'));
    let persisted = null;
    for (let i = 0; i < 40 && !persisted; i++) {
      const sc = readSched();
      if (sc && sc.hold_confirm === true) persisted = sc;
      else await sleep(150);
    }
    const holdCard = cardNamed(snap, '挂起确认计划');
    check('form creates a task schedule with 「遇需确认的操作时挂起等我处理」(meta + persisted)',
          !!holdCard && holdCard.meta.includes('需确认时挂起') &&
          !!persisted && persisted.hold_confirm === true,
          JSON.stringify({meta: holdCard && holdCard.meta, persisted: !!persisted}));

    // 2) Run it: the cross-site click needs confirmation -> the run holds.
    await ac.ev(`(() => {
      const card = Array.from(document.querySelectorAll('#sched-list .sched-card'))
          .find((li) => ((li.querySelector('.sched-name') || {}).textContent || '').trim() === '挂起确认计划');
      card.querySelector('.sched-run').click();
      return true;
    })()`);
    snap = await waitUi(ac, (s) => s.confirmVisible && s.status.includes('挂起等待你确认'), 20000);
    const held = await waitUi(ac, (s) => s.alerts.some((a) => a.title.includes('定时任务挂起等待确认：挂起确认计划')), 5000);
    check('scheduled run holds instead of auto-rejecting (pending card + 挂起 status + hold alert)',
          held.confirmVisible && held.confirmSummary.length > 0 &&
          held.status.includes('定时任务挂起等待你确认') &&
          !held.cancelHidden &&
          held.alerts.some((a) => a.title.includes('定时任务挂起等待确认：挂起确认计划')) &&
          !held.alerts.some((a) => a.title.includes('定时任务完成：挂起确认计划')),
          JSON.stringify({status: held.status.slice(0, 40), alerts: held.alerts.map((a) => a.title.slice(0, 18))}));

    // 3) The hold persists (no auto-deny after 2.5 s).
    await sleep(2500);
    const stillHeld = await ac.ev(READ);
    check('the hold persists (still pending and running after 2.5 s, no completion alert)',
          stillHeld.confirmVisible && !stillHeld.cancelHidden &&
          stillHeld.status.includes('挂起等待你确认') &&
          !stillHeld.alerts.some((a) => a.title.includes('定时任务完成：挂起确认计划')) &&
          !stillHeld.alerts.some((a) => a.title.includes('定时任务失败：挂起确认计划')),
          JSON.stringify({confirm: stillHeld.confirmVisible, status: stillHeld.status.slice(0, 30),
                          alerts: stillHeld.alerts.map((a) => a.title.slice(0, 14))}));

    // 4) Approving in the panel releases the hold and the task finishes.
    await ac.ev(`(() => { document.querySelector('#confirm-approve').click(); return true; })()`);
    snap = await waitUi(ac, (s) => {
      const c = cardNamed(s, '挂起确认计划');
      return !!c && c.meta.includes('已完成') && s.alerts.some((a) => a.title.includes('定时任务完成：挂起确认计划'));
    }, 25000);
    const doneCard = cardNamed(snap, '挂起确认计划');
    let sc = readSched();
    for (let i = 0; i < 30; i++) {
      if (sc && (sc.runs || []).length >= 1 &&
          (sc.last_conclusion || '').includes('挂起确认完成')) break;
      await sleep(150);
      sc = readSched();
    }
    check('approving the held confirmation executes the click and the scheduled task completes',
          !!doneCard && doneCard.meta.includes('已完成') &&
          doneCard.last.includes('挂起确认完成：跨站点击已获批准并执行') &&
          !snap.confirmVisible && snap.cancelHidden &&
          !!sc && (sc.runs || []).length >= 1 &&
          (sc.last_conclusion || '').includes('挂起确认完成'),
          JSON.stringify({meta: doneCard && doneCard.meta, last: (doneCard && doneCard.last || '').slice(0, 40),
                          runs: sc ? (sc.runs || []).length : -1}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m8-holdconfirm-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    if (ac) { try { ac.close(); } catch (e) {} }
    try { chrome.kill(); } catch (e) {}
    site.close();
    llm.close();
    await sleep(700);
    try { fs.rmSync(userDataDir, {recursive: true, force: true, maxRetries: 3}); } catch (e) {}
  }
  process.exit(exitCode);
}

main();
