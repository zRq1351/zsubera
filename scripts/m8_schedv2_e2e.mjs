#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Scheduled tasks v2 (0.10.0) E2E:
//   - 「仅当结果与上次不同时才提醒」: the first run alerts; a second run with the
//     same conclusion records the run but raises NO new alert; after the page
//     content changes (new conclusion) a new alert appears;
//   - 「每天固定时刻」: a daily watch stores schedule_mode=daily + daily_time,
//     computes next_run_ms at the next local HH:MM, shows 「每天 HH:MM」 on the
//     card, and keeps that daily slot after 立即运行;
//   - malformed daily_time is rejected with a clear error and no card;
//   - 「就结果追问」 on a finished task schedule switches to the task view and
//     pre-fills the composer with the schedule's conclusion.
//
// Usage: node scripts/m8_schedv2_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_schedv2_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18952;
const LLM_PORT = 18953;
const DEBUG_PORT = 19597;
const STOCK_URL = `http://127.0.0.1:${SITE_PORT}/stock.html`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m8-schedv2-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const stock = {text: '状态A：仓库库存充足'};

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>库存页</title></head>
<body><h1>库存页</h1><p id="state">${stock.text}</p></body></html>`);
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
          res.end(JSON.stringify({id: 'cmpl-schedv2', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop',
                                             message: msg}]}));
        };
        if (tools.length === 0) {
          reply({role: 'assistant', content: '', tool_calls: [{
            id: 'tk-read-' + messages.length, type: 'function',
            function: {name: 'read_page', arguments: '{}'},
          }]});
          return;
        }
        reply({role: 'assistant',
               content: '库存报告：' + (lastTool.includes('状态A') ? '库存正常，无需补货' : '库存告急，建议立即补货')});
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
    pill: ((li.querySelector('.sched-pill') || {}).textContent || '').trim(),
    meta: ((li.querySelector('.sched-meta') || {}).textContent || '').trim(),
    last: ((li.querySelector('.sched-last') || {}).textContent || '').trim(),
    hasFollow: Boolean(li.querySelector('.sched-follow')),
  }));
  const alerts = Array.from(document.querySelectorAll('#sched-alerts li')).map((li) => ({
    title: ((li.querySelector('strong') || {}).textContent || '').trim(),
    detail: ((li.querySelector('.sched-alert-detail') || {}).textContent || '').trim(),
  }));
  return {
    cards,
    alerts,
    schedStatus: txt('#sched-status'),
    taskViewHidden: document.querySelector('#view-task').hidden,
    intent: document.getElementById('intent') ? document.getElementById('intent').value : '',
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-schedv2-'));
  const schedFile = path.join(userDataDir, 'Default', 'zsubera-agent-schedules.json');
  const readSched = (name) => {
    try {
      const j = JSON.parse(fs.readFileSync(schedFile, 'utf8'));
      return (j.schedules || []).find((s) => s.name === name) || null;
    } catch (e) { return null; }
  };
  const waitSchedFile = async (pred, timeoutMs = 20000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const j = (() => { try { return JSON.parse(fs.readFileSync(schedFile, 'utf8')); } catch (e) { return null; } })();
      if (j) {
        try { if (pred(j)) return j; } catch (e) {}
      }
      await sleep(150);
    }
    try { return JSON.parse(fs.readFileSync(schedFile, 'utf8')); } catch (e) { return null; }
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-schedv2',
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
    const fillForm = async (fields) => ac.ev(`(() => {
      const set = (id, value) => {
        const el = document.getElementById(id);
        if (!el) return;
        if (el.type === 'checkbox') {
          el.checked = Boolean(value);
        } else {
          el.value = value;
        }
        el.dispatchEvent(new Event('input', {bubbles: true}));
        el.dispatchEvent(new Event('change', {bubbles: true}));
      };
      const f = ${JSON.stringify(fields)};
      set('sched-kind', f.kind || 'task');
      set('sched-mode', f.mode || 'interval');
      set('sched-name', f.name || '');
      set('sched-url', f.url || '');
      set('sched-intent', f.intent || '');
      set('sched-condition', f.condition || 'changed');
      set('sched-keyword', f.keyword || '');
      set('sched-interval', String(f.minutes || 60));
      set('sched-daily-time', f.dailyTime || '09:00');
      set('sched-only-change', Boolean(f.onlyChange));
      return true;
    })()`);
    const clickCardButton = async (name, cls) => {
      const ok = await ac.ev(`(() => {
        const card = Array.from(document.querySelectorAll('#sched-list .sched-card'))
            .find((li) => ((li.querySelector('.sched-name') || {}).textContent || '').trim() === ${JSON.stringify(name)});
        if (!card) return false;
        const btn = card.querySelector(${JSON.stringify('.' + cls)});
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      if (!ok) throw new Error('card button not found: ' + name + ' .' + cls);
    };

    // 1) Task schedule with 仅当结果变化时提醒.
    await fillForm({kind: 'task', mode: 'interval', name: '仅变化提醒', url: STOCK_URL,
                    intent: '库存检查任务：读取页面并报告库存状态', minutes: 60, onlyChange: true});
    await ac.ev(`(() => { document.querySelector('#sched-add').click(); return true; })()`);
    let snap = await waitUi(ac, (s) => !!cardNamed(s, '仅变化提醒'));
    const onlyCard = cardNamed(snap, '仅变化提醒');
    check('task schedule with 「仅变化时提醒」 created (pill/meta/flag persisted)',
          !!onlyCard && onlyCard.pill === '定时任务' &&
          onlyCard.meta.includes('仅变化时提醒') && onlyCard.meta.includes('每 1 小时'),
          JSON.stringify({meta: onlyCard && onlyCard.meta}));

    // 2) First run -> alert.
    await clickCardButton('仅变化提醒', 'sched-run');
    snap = await waitUi(ac, (s) => {
      const c = cardNamed(s, '仅变化提醒');
      return !!c && c.meta.includes('已完成') && c.last.includes('库存正常');
    }, 30000);
    await waitUi(ac, (s) => s.alerts.length === 1);
    const run1 = await ac.ev(READ);
    check('first run completes and raises one completion alert',
          !!cardNamed(run1, '仅变化提醒') &&
          cardNamed(run1, '仅变化提醒').last.includes('库存正常，无需补货') &&
          run1.alerts.length === 1 && run1.alerts[0].title.includes('定时任务完成：仅变化提醒'),
          JSON.stringify({alerts: run1.alerts.length, last: cardNamed(run1, '仅变化提醒').last}));

    // 3) Second run with the same conclusion -> no new alert, run recorded.
    await clickCardButton('仅变化提醒', 'sched-run');
    const afterRun2 = await waitSchedFile((j) => {
      const s = (j.schedules || []).find((x) => x.name === '仅变化提醒');
      return s && (s.runs || []).length >= 2 && s.last_status === '已完成';
    }, 30000);
    await sleep(500);
    const run2 = await ac.ev(READ);
    const run2Sched = afterRun2 ? (afterRun2.schedules || []).find((x) => x.name === '仅变化提醒') : null;
    check('identical conclusion on the second run records the run but raises no new alert',
          !!run2Sched && (run2Sched.runs || []).length >= 2 &&
          run2.alerts.length === 1 &&
          run2.alerts[0].title.includes('定时任务完成：仅变化提醒') &&
          run2Sched.last_conclusion.includes('库存正常'),
          JSON.stringify({runs: run2Sched && run2Sched.runs.length, alerts: run2.alerts.length}));

    // 4) Content changes -> new conclusion -> new alert.
    stock.text = '状态B：仓库即将缺货';
    await clickCardButton('仅变化提醒', 'sched-run');
    const afterRun3 = await waitSchedFile((j) => {
      const s = (j.schedules || []).find((x) => x.name === '仅变化提醒');
      return s && (s.runs || []).length >= 3 && s.last_status === '已完成' &&
             (s.last_conclusion || '').includes('库存告急');
    }, 30000);
    snap = await waitUi(ac, (s) => s.alerts.length === 2 && s.alerts[0].detail.includes('库存告急'), 8000);
    const run3Sched = afterRun3 ? (afterRun3.schedules || []).find((x) => x.name === '仅变化提醒') : null;
    check('changed conclusion raises a new alert (库存告急) and updates the card',
          !!run3Sched && (run3Sched.runs || []).length >= 3 &&
          snap.alerts.length === 2 && snap.alerts[0].detail.includes('库存告急') &&
          cardNamed(snap, '仅变化提醒').last.includes('库存告急'),
          JSON.stringify({runs: run3Sched && run3Sched.runs.length, alerts: snap.alerts.length}));

    // 5) Daily fixed time schedule.
    const now = new Date();
    const target = new Date(now.getTime() + 2 * 60000);
    const pad = (n) => String(n).padStart(2, '0');
    const hhmm = pad(target.getHours()) + ':' + pad(target.getMinutes());
    const localMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const expectedNext = localMidnight + target.getHours() * 3600000 + target.getMinutes() * 60000;
    await fillForm({kind: 'watch', mode: 'daily', name: '每日检查', url: STOCK_URL,
                    condition: 'changed', dailyTime: hhmm});
    await ac.ev(`(() => { document.querySelector('#sched-add').click(); return true; })()`);
    snap = await waitUi(ac, (s) => !!cardNamed(s, '每日检查'));
    const dailyFile = await waitSchedFile((j) => {
      const s = (j.schedules || []).find((x) => x.name === '每日检查');
      return s && s.schedule_mode === 'daily';
    }, 8000);
    const dailySched = dailyFile ? (dailyFile.schedules || []).find((x) => x.name === '每日检查') : null;
    const dailyCard = cardNamed(snap, '每日检查');
    const metaDaily = !!dailyCard && dailyCard.meta.includes(`每天 ${hhmm}`);
    const nextOk = !!dailySched && dailySched.daily_time === hhmm &&
        Math.abs(dailySched.next_run_ms - expectedNext) < 2000;
    await clickCardButton('每日检查', 'sched-run');
    const dailyAfterRun = await waitSchedFile((j) => {
      const s = (j.schedules || []).find((x) => x.name === '每日检查');
      return s && s.last_status === '已建立基线';
    }, 20000);
    const dailyAfter = dailyAfterRun ? (dailyAfterRun.schedules || []).find((x) => x.name === '每日检查') : null;
    snap = await ac.ev(READ);
    check('daily fixed-time schedule: 每天 HH:MM on card, next_run_ms at the local slot, kept after running now',
          metaDaily && nextOk && !!dailySched &&
          Math.abs((dailyAfter ? dailyAfter.next_run_ms : 0) - expectedNext) < 2000 &&
          cardNamed(snap, '每日检查').meta.includes(`每天 ${hhmm}`),
          JSON.stringify({hhmm, meta: dailyCard && dailyCard.meta,
                          nextDelta: dailySched ? dailySched.next_run_ms - expectedNext : null,
                          afterNextDelta: dailyAfter ? dailyAfter.next_run_ms - expectedNext : null}));

    // 6) Malformed daily_time is rejected.
    await ac.ev(`(() => {
      chrome.send('addSchedule', [{
        kind: 'watch', name: '非法时刻', url: ${JSON.stringify(STOCK_URL)},
        condition: 'changed', schedule_mode: 'daily', daily_time: '25:99',
      }]);
      return true;
    })()`);
    snap = await waitUi(ac, (s) => s.schedStatus.includes('HH:MM'), 6000);
    const badCard = cardNamed(snap, '非法时刻');
    check('malformed daily_time is rejected with an HH:MM hint and no card is created',
          snap.schedStatus.includes('HH:MM') && !badCard,
          JSON.stringify({status: snap.schedStatus.slice(0, 40), badCard: !!badCard}));

    // 7) 「就结果追问」 on a finished task schedule fills the composer.
    await ac.ev(`(() => { document.querySelector('#tab-schedules').click(); return true; })()`);
    await sleep(300);
    await clickCardButton('仅变化提醒', 'sched-follow');
    snap = await waitUi(ac, (s) => !s.taskViewHidden && s.intent.includes('基于定时任务'), 6000);
    check('「就结果追问」 switches to the task view and pre-fills the composer with the conclusion',
          !snap.taskViewHidden &&
          snap.intent.includes('基于定时任务「仅变化提醒」上次的结论继续追问') &&
          snap.intent.includes('库存告急'),
          JSON.stringify({intent: snap.intent.slice(0, 80)}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m8-schedv2-e2e] ERROR', e);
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
