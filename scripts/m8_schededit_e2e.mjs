#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Schedule editing (0.23.0) E2E:
//   - clicking 编辑 on a card fills the form (kind/mode/name/url/intent/time/
//     weekdays) and switches the submit button to 保存修改 with 取消编辑;
//   - saving turns the daily task 每日摘要 into a weekly task 每日摘要改
//     (weekdays [2,4,6], 07:45): same id/created_at, recomputed next_run on an
//     allowed weekday at 07:45, card 「每周二、四、六 07:45」;
//   - after one 「立即运行」 (run history + last conclusion), editing again
//     (time → 06:30) preserves runs/last_status/last_conclusion and recomputes
//     next_run to 06:30 on an allowed weekday after the last run;
//   - editing a weekly watch (周五盯梢) to condition=contains / keyword=有货 /
//     weekdays [1..5] / 11:15 keeps its id, updates file + card;
//   - an invalid edit (empty task intent) shows the validation error and stays
//     in edit mode; 取消编辑 exits edit mode without changing the schedule;
//   - editing a non-existent id returns 「要编辑的计划不存在」 and creates
//     nothing.
//
// Usage: node scripts/m8_schededit_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_schededit_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19002;
const LLM_PORT = 19003;
const DEBUG_PORT = 19637;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;

const log = (...args) => console.log('[m8-schededit-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>计划编辑测试页</title></head>
<body><h1>计划编辑测试页</h1><p>页面内容正常。</p></body></html>`;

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
        const content = allUser.includes('每日摘要') ? '每日摘要完成：今日要闻 3 条。' : '默认完成。';
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({id: 'cmpl-schededit', object: 'chat.completion',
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
  const val = (id) => { const el = document.getElementById(id); return el ? el.value : ''; };
  const cards = Array.from(document.querySelectorAll('#sched-list .sched-card')).map((li) => ({
    name: ((li.querySelector('.sched-name') || {}).textContent || '').trim(),
    pill: ((li.querySelector('.sched-pill') || {}).textContent || '').trim(),
    meta: ((li.querySelector('.sched-meta') || {}).textContent || '').trim(),
    last: ((li.querySelector('.sched-last') || {}).textContent || '').trim(),
    hasEdit: Boolean(li.querySelector('.sched-edit')),
  }));
  return {
    cards, schedStatus: txt('#sched-status'),
    form: {
      kind: val('sched-kind'), mode: val('sched-mode'), name: val('sched-name'),
      url: val('sched-url'), intent: val('sched-intent'), time: val('sched-daily-time'),
      condition: val('sched-condition'), keyword: val('sched-keyword'),
      addText: txt('#sched-add'),
      cancelHidden: document.getElementById('sched-cancel-edit').hidden,
      days: Array.from(document.querySelectorAll('.sched-weekday')).filter((el) => el.checked).map((el) => Number(el.value)),
    },
  };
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
const isoWeekday = (ms) => { const d = new Date(ms).getDay(); return d === 0 ? 7 : d; };

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const llm = await startLlm();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-schededit-'));
  const schedFile = path.join(userDataDir, 'Default', 'zsubera-agent-schedules.json');
  const readAll = () => { try { return JSON.parse(fs.readFileSync(schedFile, 'utf8')); } catch (e) { return null; } };
  const findSched = (name) => {
    const j = readAll();
    return j ? ((j.schedules || []).find((s) => s.name === name) || null) : null;
  };
  const waitSched = async (pred, timeoutMs = 20000) => {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      last = readAll();
      if (last && (() => { try { return pred(last); } catch (e) { return false; } })()) return last;
      await sleep(150);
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-schededit',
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
    const fillForm = async (fields) => ac.ev(`(() => {
      const set = (id, value, evt) => {
        const el = document.getElementById(id);
        if (!el) return;
        if (el.type === 'checkbox') { el.checked = Boolean(value); }
        else { el.value = value; }
        el.dispatchEvent(new Event('input', {bubbles: true}));
        el.dispatchEvent(new Event(evt || 'change', {bubbles: true}));
      };
      const f = ${JSON.stringify(fields)};
      set('sched-kind', f.kind || 'task', 'change');
      set('sched-mode', f.mode || 'interval', 'change');
      set('sched-name', f.name || '');
      set('sched-url', f.url || '');
      set('sched-intent', f.intent || '');
      set('sched-condition', f.condition || 'changed', 'change');
      set('sched-keyword', f.keyword || '');
      set('sched-interval', String(f.minutes || 60));
      set('sched-daily-time', f.time || '09:00');
      set('sched-only-change', Boolean(f.onlyChange));
      for (const el of document.querySelectorAll('.sched-weekday')) {
        el.checked = (f.days || []).includes(Number(el.value));
        el.dispatchEvent(new Event('change', {bubbles: true}));
      }
      return true;
    })()`);
    const clickAdd = async () => ac.ev(`(() => { document.querySelector('#sched-add').click(); return true; })()`);

    await ac.ev(`(() => { document.querySelector('#tab-schedules').click(); return true; })()`);
    await sleep(300);

    // Seed: daily task + weekly watch.
    await fillForm({kind: 'task', mode: 'daily', name: '每日摘要', url: PAGE_URL,
                    intent: '每日摘要任务：总结今天的要闻', time: '09:00'});
    await clickAdd();
    await waitUi(ac, (s) => !!cardNamed(s, '每日摘要'));
    await waitSched((j) => (j.schedules || []).some((s) => s.name === '每日摘要' && s.schedule_mode === 'daily'), 8000);
    const seed1 = findSched('每日摘要');
    await fillForm({kind: 'watch', mode: 'weekly', name: '周五盯梢', url: PAGE_URL,
                    condition: 'changed', keyword: '', time: '10:00', days: [5]});
    await clickAdd();
    await waitUi(ac, (s) => !!cardNamed(s, '周五盯梢'));
    await waitSched((j) => (j.schedules || []).some((s) => s.name === '周五盯梢' && Array.isArray(s.weekdays)), 8000);
    const seed2 = findSched('周五盯梢');

    // 1) Edit prefill from card.
    await clickCardButton('每日摘要', 'sched-edit');
    let snap = await waitUi(ac, (s) => s.form.addText === '保存修改' && s.form.cancelHidden === false &&
        s.schedStatus.includes('正在编辑计划：每日摘要'), 5000);
    check('clicking 编辑 fills the form from the card (kind/mode/name/url/intent/time) and switches to 保存修改 / 取消编辑',
          snap.form.addText === '保存修改' && snap.form.cancelHidden === false &&
          snap.form.kind === 'task' && snap.form.mode === 'daily' && snap.form.name === '每日摘要' &&
          snap.form.url === PAGE_URL && snap.form.intent === '每日摘要任务：总结今天的要闻' &&
          snap.form.time === '09:00' && snap.schedStatus.includes('正在编辑计划：每日摘要'),
          JSON.stringify({form: snap.form, status: snap.schedStatus.slice(0, 30)}));

    // 2) Save edit: daily task → weekly task 每日摘要改 [2,4,6] 07:45.
    await fillForm({kind: 'task', mode: 'weekly', name: '每日摘要改', url: PAGE_URL,
                    intent: '每日摘要改任务：总结今天的要闻', time: '07:45', days: [2, 4, 6]});
    await clickAdd();
    snap = await waitUi(ac, (s) => s.schedStatus.includes('已保存修改') && !!cardNamed(s, '每日摘要改') &&
        !cardNamed(s, '每日摘要') && s.form.addText === '添加' && s.form.cancelHidden === true, 8000);
    const j1 = await waitSched((j) => {
      const s = (j.schedules || []).find((x) => x.name === '每日摘要改');
      return Boolean(s && s.schedule_mode === 'weekly' && Array.isArray(s.weekdays));
    }, 8000);
    const s1 = j1 ? (j1.schedules || []).find((x) => x.name === '每日摘要改') : null;
    const n1 = s1 ? new Date(Number(s1.next_run_ms)) : null;
    check('saving turns 每日摘要 into weekly 每日摘要改 [2,4,6] 07:45 keeping id/created_at; next_run is on Tue/Thu/Sat 07:45; card shows 每周二、四、六 07:45',
          Boolean(seed1 && s1) && s1.id === seed1.id && s1.created_at === seed1.created_at &&
          s1.schedule_mode === 'weekly' && JSON.stringify(s1.weekdays) === '[2,4,6]' &&
          s1.daily_time === '07:45' && s1.enabled === true &&
          s1.intent === '每日摘要改任务：总结今天的要闻' &&
          [2, 4, 6].includes(isoWeekday(Number(s1.next_run_ms))) &&
          n1.getHours() === 7 && n1.getMinutes() === 45 && Number(s1.next_run_ms) > Date.now() &&
          snap.form.addText === '添加' && snap.form.cancelHidden === true &&
          cardNamed(snap, '每日摘要改').meta.includes('每周二、四、六 07:45') && !cardNamed(snap, '每日摘要'),
          JSON.stringify({sameId: Boolean(s1 && seed1 && s1.id === seed1.id),
                          weekdays: s1 && s1.weekdays, meta: cardNamed(snap, '每日摘要改') && cardNamed(snap, '每日摘要改').meta.slice(0, 50)}));

    // 3) Run once, then edit time only: runs/last preserved, next_run recomputed.
    await clickCardButton('每日摘要改', 'sched-run');
    const afterRun = await waitSched((j) => {
      const s = (j.schedules || []).find((x) => x.name === '每日摘要改');
      return Boolean(s && s.last_status === '已完成' && (s.runs || []).length >= 1);
    }, 30000);
    const s1r = afterRun ? (afterRun.schedules || []).find((x) => x.name === '每日摘要改') : null;
    await clickCardButton('每日摘要改', 'sched-edit');
    snap = await waitUi(ac, (s) => s.form.addText === '保存修改' && s.form.mode === 'weekly' &&
        s.form.time === '07:45' && JSON.stringify(s.form.days) === '[2,4,6]', 5000);
    const prefillWeekly = snap.form.mode === 'weekly' && snap.form.time === '07:45' &&
        JSON.stringify(snap.form.days) === '[2,4,6]';
    await ac.ev(`(() => { document.getElementById('sched-daily-time').value = '06:30';
      document.getElementById('sched-daily-time').dispatchEvent(new Event('change', {bubbles: true})); return true; })()`);
    await clickAdd();
    snap = await waitUi(ac, (s) => s.schedStatus.includes('已保存修改') && cardNamed(s, '每日摘要改') &&
        cardNamed(s, '每日摘要改').meta.includes('每周二、四、六 06:30'), 8000);
    const j2 = await waitSched((j) => {
      const s = (j.schedules || []).find((x) => x.name === '每日摘要改');
      return Boolean(s && s.daily_time === '06:30');
    }, 8000);
    const s2 = j2 ? (j2.schedules || []).find((x) => x.name === '每日摘要改') : null;
    const n2 = s2 ? new Date(Number(s2.next_run_ms)) : null;
    check('editing again (time → 06:30) preserves id/runs/last_status/last_conclusion and recomputes next_run to Tue/Thu/Sat 06:30 after the last run',
          prefillWeekly && Boolean(s2 && s1r) && s2.id === s1r.id &&
          (s2.runs || []).length === (s1r.runs || []).length && (s2.runs || []).length >= 1 &&
          s2.last_status === '已完成' && String(s2.last_conclusion || '').includes('每日摘要完成') &&
          s2.daily_time === '06:30' && Number(s2.next_run_ms) > Number(s2.last_run_ms) &&
          Number(s2.next_run_ms) > Date.now() - 1000 &&
          [2, 4, 6].includes(isoWeekday(Number(s2.next_run_ms))) &&
          n2.getHours() === 6 && n2.getMinutes() === 30,
          JSON.stringify({prefillWeekly, runs: s2 && s2.runs && s2.runs.length,
                          lastStatus: s2 && s2.last_status, nextDay: isoWeekday(Number(s2 && s2.next_run_ms))}));

    // 4) Edit weekly watch → workdays 11:15, contains 有货.
    await clickCardButton('周五盯梢', 'sched-edit');
    snap = await waitUi(ac, (s) => s.form.addText === '保存修改' && s.form.kind === 'watch' &&
        s.form.mode === 'weekly' && s.form.time === '10:00' && JSON.stringify(s.form.days) === '[5]', 5000);
    const watchPrefill = snap.form.kind === 'watch' && snap.form.condition === 'changed' &&
        snap.form.mode === 'weekly' && JSON.stringify(snap.form.days) === '[5]';
    await fillForm({kind: 'watch', mode: 'weekly', name: '周五盯梢', url: PAGE_URL,
                    condition: 'contains', keyword: '有货', time: '11:15', days: [1, 2, 3, 4, 5]});
    await clickAdd();
    snap = await waitUi(ac, (s) => s.schedStatus.includes('已保存修改') &&
        cardNamed(s, '周五盯梢') && cardNamed(s, '周五盯梢').meta.includes('每周一、二、三、四、五 11:15'), 8000);
    const j3 = await waitSched((j) => {
      const s = (j.schedules || []).find((x) => x.name === '周五盯梢');
      return Boolean(s && s.daily_time === '11:15');
    }, 8000);
    const s3 = j3 ? (j3.schedules || []).find((x) => x.name === '周五盯梢') : null;
    const c3 = cardNamed(snap, '周五盯梢');
    check('editing a weekly watch keeps its id, updates condition=contains / keyword=有货 / weekdays [1..5] / 11:15 and the card meta',
          watchPrefill && Boolean(s3 && seed2) && s3.id === seed2.id && s3.kind === 'watch' &&
          s3.condition === 'contains' && s3.keyword === '有货' &&
          s3.schedule_mode === 'weekly' && JSON.stringify(s3.weekdays) === '[1,2,3,4,5]' &&
          s3.daily_time === '11:15' && s3.enabled === true &&
          Boolean(c3) && c3.pill === '盯梢 · 出现关键词「有货」' && c3.meta.includes('每周一、二、三、四、五 11:15'),
          JSON.stringify({prefill: watchPrefill, cond: s3 && s3.condition, kw: s3 && s3.keyword,
                          meta: c3 && c3.meta.slice(0, 60)}));

    // 5) Invalid edit keeps edit mode; 取消编辑 exits without changing data.
    await clickCardButton('每日摘要改', 'sched-edit');
    await waitUi(ac, (s) => s.form.addText === '保存修改', 5000);
    await ac.ev(`(() => { const el = document.getElementById('sched-intent'); el.value = '';
      el.dispatchEvent(new Event('input', {bubbles: true})); return true; })()`);
    await clickAdd();
    snap = await waitUi(ac, (s) => s.schedStatus.includes('必须填写任务意图'), 5000);
    const errSnap = await ac.ev(READ);
    const unchanged = findSched('每日摘要改');
    await ac.ev(`(() => { document.getElementById('sched-cancel-edit').click(); return true; })()`);
    const cancelSnap = await waitUi(ac, (s) => s.form.addText === '添加' && s.form.cancelHidden === true &&
        s.schedStatus.includes('已取消编辑'), 5000);
    check('an invalid edit shows the validation error and stays in edit mode; 取消编辑 exits edit mode and the stored schedule is unchanged',
          snap.schedStatus.includes('必须填写任务意图') &&
          errSnap.form.addText === '保存修改' && errSnap.form.cancelHidden === false &&
          Boolean(unchanged) && unchanged.intent === '每日摘要改任务：总结今天的要闻' &&
          unchanged.daily_time === '06:30' &&
          cancelSnap.form.addText === '添加' && cancelSnap.form.cancelHidden === true &&
          cancelSnap.schedStatus.includes('已取消编辑'),
          JSON.stringify({err: snap.schedStatus.slice(0, 26), stayEdit: errSnap.form.addText,
                          storedIntent: unchanged && unchanged.intent.slice(0, 14)}));

    // 6) Editing a non-existent id.
    const before6 = (await ac.ev(READ)).cards.length;
    await ac.ev(`(() => { chrome.send('addSchedule', [{id: 'sched-does-not-exist', kind: 'task', intent: 'x'}]); return true; })()`);
    snap = await waitUi(ac, (s) => s.schedStatus.includes('要编辑的计划不存在'), 5000);
    const after6 = await ac.ev(READ);
    check('editing a non-existent id returns 「要编辑的计划不存在」 and creates nothing',
          snap.schedStatus.includes('要编辑的计划不存在') && after6.cards.length === before6,
          JSON.stringify({status: snap.schedStatus.slice(0, 24), cards: after6.cards.length}));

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
  console.error('[m8-schededit-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
