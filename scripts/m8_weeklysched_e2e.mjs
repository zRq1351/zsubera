#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Weekly schedule mode (0.22.0) E2E:
//   - creating a weekly task schedule via the 定时任务 form (周一/三/五 09:30)
//     persists schedule_mode=weekly, sorted weekdays [1,3,5], daily_time and a
//     next_run_ms equal to the next local Monday/Wednesday/Friday 09:30; the
//     card shows 「每周一、三、五 09:30」;
//   - the UI rejects a weekly schedule with no weekday selected (and adds
//     nothing); the service rejects weekdays outside 1..7 and empty weekdays
//     with clear errors via schedule-result;
//   - 「立即运行」 executes the task and re-arms next_run_ms to the next
//     weekly slot (allowed weekday at 09:30, after the last run, within 7d);
//   - a 周一至周五 (workdays) weekly watch stores [1,2,3,4,5] and renders
//     「每周一、二、三、四、五 …」.
//
// Usage: node scripts/m8_weeklysched_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_weeklysched_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18998;
const LLM_PORT = 18999;
const DEBUG_PORT = 19635;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;

const log = (...args) => console.log('[m8-weeklysched-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>每周定时测试页</title></head>
<body><h1>每周定时测试页</h1><p>页面内容正常。</p></body></html>`;

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(PAGE_HTML);
    });
    s.listen(SITE_PORT, '127.0.0.1', () => resolve(s));
  });
}

function startLlm() {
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
        const messages = parsed.messages || [];
        const allUser = messages.filter((m) => m.role === 'user')
            .map((m) => String(m.content || '')).join('\n');
        await sleep(120);
        const content = allUser.includes('每周盘点') ? '每周任务完成：页面内容正常。' : '默认完成。';
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({id: 'cmpl-weekly', object: 'chat.completion',
                                choices: [{index: 0, finish_reason: 'stop',
                                           message: {role: 'assistant', content}}]}));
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
  const cards = Array.from(document.querySelectorAll('#sched-list .sched-card')).map((li) => ({
    name: ((li.querySelector('.sched-name') || {}).textContent || '').trim(),
    pill: ((li.querySelector('.sched-pill') || {}).textContent || '').trim(),
    meta: ((li.querySelector('.sched-meta') || {}).textContent || '').trim(),
    last: ((li.querySelector('.sched-last') || {}).textContent || '').trim(),
  }));
  return {cards, schedStatus: txt('#sched-status')};
})()`;

async function waitUi(cdp, pred, timeoutMs = 20000, stepMs = 120) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await cdp.ev(READ);
    if (pred(last)) return last;
    await sleep(stepMs);
  }
  return last;
}

function isoWeekday(ms) {
  const d = new Date(ms).getDay();
  return d === 0 ? 7 : d;
}

function expectedWeeklyNext(hour, minute, weekdays) {
  const now = new Date();
  const base = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0).getTime();
  for (let add = 0; add <= 7; add++) {
    const cand = base + add * 86400000;
    if (weekdays.includes(isoWeekday(cand)) && cand > Date.now()) {
      return cand;
    }
  }
  return null;
}

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const llm = await startLlm();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-weeklysched-'));
  const schedFile = path.join(userDataDir, 'Default', 'zsubera-agent-schedules.json');
  const readSched = (name) => {
    try {
      const j = JSON.parse(fs.readFileSync(schedFile, 'utf8'));
      return (j.schedules || []).find((s) => s.name === name) || null;
    } catch (e) { return null; }
  };
  const waitSchedFile = async (pred, timeoutMs = 25000) => {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      last = readSchedAll();
      if (last && (() => { try { return pred(last); } catch (e) { return false; } })()) return last;
      await sleep(150);
    }
    return last;
  };
  const readSchedAll = () => {
    try { return JSON.parse(fs.readFileSync(schedFile, 'utf8')); } catch (e) { return null; }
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-weeklysched',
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
    const fillWeekly = async (fields) => ac.ev(`(() => {
      const set = (id, value) => {
        const el = document.getElementById(id);
        if (!el) return;
        if (el.type === 'checkbox') { el.checked = Boolean(value); }
        else { el.value = value; }
        el.dispatchEvent(new Event('input', {bubbles: true}));
        el.dispatchEvent(new Event('change', {bubbles: true}));
      };
      const f = ${JSON.stringify(fields)};
      set('sched-kind', f.kind || 'task');
      set('sched-mode', 'weekly');
      set('sched-name', f.name || '');
      set('sched-url', f.url || '');
      set('sched-intent', f.intent || '');
      set('sched-condition', f.condition || 'changed');
      set('sched-keyword', f.keyword || '');
      set('sched-daily-time', f.time || '09:00');
      for (const el of document.querySelectorAll('.sched-weekday')) {
        el.checked = (f.days || []).includes(Number(el.value));
        el.dispatchEvent(new Event('change', {bubbles: true}));
      }
      return true;
    })()`);

    await ac.ev(`(() => { document.querySelector('#tab-schedules').click(); return true; })()`);
    await sleep(300);

    // 1) Weekly task schedule 周一/三/五 09:30 (days deliberately unsorted).
    await fillWeekly({name: '每周盘点', url: PAGE_URL, intent: '每周盘点任务：检查页面并报告',
                      time: '09:30', days: [5, 1, 3]});
    await ac.ev(`(() => { document.querySelector('#sched-add').click(); return true; })()`);
    let snap = await waitUi(ac, (s) => !!cardNamed(s, '每周盘点'));
    const card1 = cardNamed(snap, '每周盘点');
    const j1 = await waitSchedFile((j) => {
      const s = (j.schedules || []).find((x) => x.name === '每周盘点');
      return Boolean(s && s.schedule_mode === 'weekly' && Array.isArray(s.weekdays));
    }, 6000);
    const s1 = j1 ? (j1.schedules || []).find((x) => x.name === '每周盘点') : null;
    const expectNext1 = expectedWeeklyNext(9, 30, [1, 3, 5]);
    check('weekly schedule created via the form persists sorted weekdays [1,3,5], daily_time 09:30 and next_run_ms on the next Mon/Wed/Fri 09:30; the card shows 每周一、三、五 09:30',
          Boolean(s1) && s1.schedule_mode === 'weekly' &&
          JSON.stringify(s1.weekdays) === '[1,3,5]' && s1.daily_time === '09:30' &&
          s1.enabled === true && Math.abs(Number(s1.next_run_ms) - expectNext1) <= 1500 &&
          isoWeekday(Number(s1.next_run_ms)) === isoWeekday(expectNext1) &&
          Boolean(card1) && card1.meta.includes('每周一、三、五 09:30'),
          JSON.stringify({weekdays: s1 && s1.weekdays, time: s1 && s1.daily_time,
                          nextDelta: s1 ? Number(s1.next_run_ms) - expectNext1 : null,
                          meta: card1 && card1.meta.slice(0, 60)}));

    // 2) UI validation: no weekday selected.
    const beforeCards = (await ac.ev(READ)).cards.length;
    await fillWeekly({name: '每周空选', url: PAGE_URL, intent: '不应创建', time: '09:30', days: []});
    await ac.ev(`(() => { document.querySelector('#sched-add').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.schedStatus.includes('每周定时至少选择一天'), 5000);
    await sleep(300);
    const afterSnap = await ac.ev(READ);
    check('the UI rejects a weekly schedule with no weekday selected and adds nothing',
          snap.schedStatus.includes('每周定时至少选择一天') &&
          !cardNamed(afterSnap, '每周空选') && afterSnap.cards.length === beforeCards &&
          !readSched('每周空选'),
          JSON.stringify({status: snap.schedStatus.slice(0, 30), cards: afterSnap.cards.length}));

    // 3) Service validation: weekdays outside 1..7 and empty list.
    await ac.ev(`(() => { chrome.send('addSchedule', [{kind: 'task', name: '无效周范围', intent: 'x', schedule_mode: 'weekly', daily_time: '09:00', weekdays: [0, 8]}]); return true; })()`);
    let badSnap = await waitUi(ac, (s) => s.schedStatus.includes('weekdays 只能包含'), 5000);
    await ac.ev(`(() => { chrome.send('addSchedule', [{kind: 'task', name: '无效周空', intent: 'x', schedule_mode: 'weekly', daily_time: '09:00', weekdays: []}]); return true; })()`);
    let emptySnap = await waitUi(ac, (s) => s.schedStatus.includes('每周定时至少选择一天'), 5000);
    const endSnap = await ac.ev(READ);
    check('the service rejects weekdays outside 1–7 and an empty weekday list with clear errors (nothing created)',
          badSnap.schedStatus.includes('weekdays 只能包含 1–7') &&
          emptySnap.schedStatus.includes('每周定时至少选择一天') &&
          !cardNamed(endSnap, '无效周范围') && !cardNamed(endSnap, '无效周空'),
          JSON.stringify({bad: badSnap.schedStatus.slice(0, 26), empty: emptySnap.schedStatus.slice(0, 20)}));

    // 4) Run now executes and re-arms to the next weekly slot.
    await clickCardButton('每周盘点', 'sched-run');
    const afterRun = await waitSchedFile((j) => {
      const s = (j.schedules || []).find((x) => x.name === '每周盘点');
      return Boolean(s && s.last_status === '已完成' && (s.runs || []).length >= 1);
    }, 35000);
    const s1b = afterRun ? (afterRun.schedules || []).find((x) => x.name === '每周盘点') : null;
    const nextAfter = s1b ? Number(s1b.next_run_ms) : 0;
    const lastRun = s1b ? Number(s1b.last_run_ms) : 0;
    const nowMs = Date.now();
    check('「立即运行」 executes the weekly task (last conclusion 每周任务完成) and re-arms next_run_ms to the next allowed weekday at 09:30 (after the run, within 7 days)',
          Boolean(s1b) && s1b.last_status === '已完成' &&
          String(s1b.last_conclusion || '').includes('每周任务完成') &&
          lastRun > 0 && nextAfter > lastRun && nextAfter > nowMs - 1000 &&
          nextAfter <= nowMs + 7 * 86400000 + 60000 &&
          [1, 3, 5].includes(isoWeekday(nextAfter)) &&
          new Date(nextAfter).getHours() === 9 && new Date(nextAfter).getMinutes() === 30,
          JSON.stringify({lastStatus: s1b && s1b.last_status, nextWeekday: isoWeekday(nextAfter),
                          nextInHours: Math.round((nextAfter - nowMs) / 3600000)}));

    // 5) Workdays (周一至周五) weekly watch renders and stores [1,2,3,4,5].
    await fillWeekly({kind: 'watch', name: '工作日盯梢', url: PAGE_URL, condition: 'changed',
                      time: '08:15', days: [1, 2, 3, 4, 5]});
    await ac.ev(`(() => { document.querySelector('#sched-add').click(); return true; })()`);
    snap = await waitUi(ac, (s) => !!cardNamed(s, '工作日盯梢'));
    const j2 = await waitSchedFile((j) => {
      const s = (j.schedules || []).find((x) => x.name === '工作日盯梢');
      return Boolean(s && s.schedule_mode === 'weekly' && Array.isArray(s.weekdays));
    }, 6000);
    const s2 = j2 ? (j2.schedules || []).find((x) => x.name === '工作日盯梢') : null;
    const card2 = cardNamed(snap, '工作日盯梢');
    check('a 周一至周五 weekly watch stores weekdays [1,2,3,4,5], daily_time 08:15 and renders 每周一、二、三、四、五 08:15',
          Boolean(s2) && s2.kind === 'watch' && s2.schedule_mode === 'weekly' &&
          JSON.stringify(s2.weekdays) === '[1,2,3,4,5]' && s2.daily_time === '08:15' &&
          Boolean(card2) && card2.meta.includes('每周一、二、三、四、五 08:15'),
          JSON.stringify({weekdays: s2 && s2.weekdays, meta: card2 && card2.meta.slice(0, 70)}));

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
  console.error('[m8-weeklysched-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
