#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Scheduled tasks & page watch (0.8.0) E2E:
//   - The "定时 / 盯梢" tab creates page-watch and scheduled-task entries from
//     the form; entries persist to <profile>/zsubera-agent-schedules.json.
//   - Watch schedules evaluate the page deterministically (no model call):
//     first a negative result ("未出现关键词"), then the keyword appears and
//     "立即运行" raises an alert ("命中关键词「有货」").
//   - Task schedules run an ordinary Agent task in a background tab that is
//     closed again when the task ends; the schedule stores the last result and
//     an alert is raised.
//   - Unattended (scheduled) runs auto-reject operations that need human
//     confirmation (cross-site click -> confirm -> auto-denied), so the task
//     finishes without anybody clicking a confirmation card.
//   - The browser-process scheduler fires due schedules on its own timer
//     (interval_ms=1500 added programmatically): baseline, then content change
//     -> alert, without pressing 「立即运行」.
//   - Pause / delete / clear alerts work.
//
// Usage: node scripts/m8_scheduled_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_scheduled_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18940;
const LLM_PORT = 18941;
const DEBUG_PORT = 19591;
const TASK_URL = `http://127.0.0.1:${SITE_PORT}/task.html`;
const WATCH_URL = `http://127.0.0.1:${SITE_PORT}/watch.html`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m8-scheduled-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const watchState = {text: '库存状态：暂时缺货'};

const TASK_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>定时源页</title></head>
<body>
<h1>定时源页</h1>
<p id="lead">这是定时任务读取的测试页面，正文包含一句关键信息：今日头条是星云台灯发布。</p>
<p><a id="cross" href="http://localhost:${SITE_PORT}/landing.html">跨站链接（需要确认）</a></p>
</body></html>`;

const WATCH_HTML = () => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>盯梢测试页</title></head>
<body>
<h1>盯梢测试页</h1>
<p id="state">${watchState.text}</p>
</body></html>`;

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      if (req.url.startsWith('/task.html')) {
        res.end(TASK_HTML);
      } else if (req.url.startsWith('/watch.html')) {
        res.end(WATCH_HTML());
      } else {
        res.end('<!doctype html><html><head><title>landing</title></head><body><h1>landing</h1></body></html>');
      }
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
        const users = messages.filter((m) => m.role === 'user');
        const userText = String(users[users.length - 1]?.content || '');
        const tools = messages.filter((m) => m.role === 'tool');
        const lastTool = tools.length ? String(tools[tools.length - 1].content || '') : '';
        const allUserText = users.map((m) => String(m.content || '')).join('\n');
        const reply = (msg) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-sched', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop',
                                             message: msg}]}));
        };
        if (allUserText.includes('无人值守拒绝任务')) {
          if (tools.length === 0) {
            reply({role: 'assistant', content: '', tool_calls: [{
              id: 'tk-cross-' + messages.length, type: 'function',
              function: {name: 'click', arguments: JSON.stringify({selector: '#cross'})},
            }]});
            return;
          }
          reply({role: 'assistant',
                 content: '跨站写入在无人值守下被自动拒绝：' +
                     (lastTool.includes('无人值守任务不能进行人工确认') ||
                              lastTool.includes('人工确认未通过')
                          ? '已确认拒绝信息，任务结束。'
                          : '未看到拒绝信息：' + lastTool.slice(0, 80))});
          return;
        }
        if (allUserText.includes('定时摘要任务')) {
          reply({role: 'assistant',
                 content: '定时任务完成：页面标题为 定时源页，今日头条是星云台灯发布。'});
          return;
        }
        reply({role: 'assistant', content: '已完成：' + userText.slice(0, 40)});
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

const listTargets = async () => (await (await fetch(`${D}/json/list`)).json());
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
    id: li.dataset.id || '',
    name: ((li.querySelector('.sched-name') || {}).textContent || '').trim(),
    pill: ((li.querySelector('.sched-pill') || {}).textContent || '').trim(),
    meta: ((li.querySelector('.sched-meta') || {}).textContent || '').trim(),
    last: ((li.querySelector('.sched-last') || {}).textContent || '').trim(),
    paused: li.classList.contains('sched-paused'),
  }));
  const alerts = Array.from(document.querySelectorAll('#sched-alerts li')).map((li) => ({
    title: ((li.querySelector('strong') || {}).textContent || '').trim(),
    detail: ((li.querySelector('.sched-alert-detail') || {}).textContent || '').trim(),
    warn: li.classList.contains('sched-alert-warn'),
  }));
  return {
    schedulesHidden: document.querySelector('#view-schedules').hidden,
    tasksHidden: document.querySelector('#view-task').hidden,
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    running: !!document.querySelector('#cancel') && !document.querySelector('#cancel').hidden,
    confirmVisible: !document.querySelector('#confirm-card').hidden,
    schedStatus: txt('#sched-status'),
    schedEmptyHidden: document.querySelector('#sched-empty').hidden,
    alertsPanelHidden: document.querySelector('#sched-alerts-panel').hidden,
    cards,
    alerts,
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-sched-'));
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-scheduled',
      ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
      ZSUBERA_NO_SHELL_OPEN: '1',
    },
    stdio: 'ignore',
  });
  const cds = [];
  let exitCode = 1;
  try {
    await waitDebug();
    await sleep(600);
    const tab = await (await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'})).json();
    await sleep(800);
    const ac = new Cdp(tab.webSocketDebuggerUrl);
    await ac.open();
    cds.push(ac);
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
    const fillForm = async (fields) => {
      await ac.ev(`(() => {
        const set = (id, value) => {
          const el = document.getElementById(id);
          el.value = value;
          el.dispatchEvent(new Event('input', {bubbles: true}));
          el.dispatchEvent(new Event('change', {bubbles: true}));
        };
        const f = ${JSON.stringify(fields)};
        set('sched-kind', 'watch');
        if (f.kind === 'task') set('sched-kind', 'task');
        set('sched-name', f.name || '');
        set('sched-url', f.url || '');
        set('sched-intent', f.intent || '');
        set('sched-condition', f.condition || 'changed');
        set('sched-keyword', f.keyword || '');
        set('sched-interval', String(f.minutes || 60));
        return true;
      })()`);
    };

    // 1) Open the 定时 / 盯梢 tab and check the empty state.
    await ac.ev(`(() => { document.querySelector('#tab-schedules').click(); return true; })()`);
    let snap = await waitUi(ac, (s) => !s.schedulesHidden);
    check('定时 / 盯梢 tab shows its view (form + empty list)',
          !snap.schedulesHidden && snap.tasksHidden && snap.schedEmptyHidden === false &&
          snap.cards.length === 0,
          JSON.stringify({hidden: snap.schedulesHidden, emptyHidden: snap.schedEmptyHidden}));

    // 2) Create a page-watch schedule from the form (keyword appears).
    await fillForm({kind: 'watch', name: '盯梢测试', url: WATCH_URL,
                    condition: 'contains', keyword: '有货', minutes: 60});
    await ac.ev(`(() => { document.querySelector('#sched-add').click(); return true; })()`);
    snap = await waitUi(ac, (s) => !!cardNamed(s, '盯梢测试'));
    const watchCard = cardNamed(snap, '盯梢测试');
    check('form creates a watch schedule (card with kind/interval, status toast)',
          !!watchCard && watchCard.pill.includes('出现关键词「有货」') &&
          watchCard.meta.includes('每 1 小时') && snap.schedStatus.includes('已添加'),
          JSON.stringify({card: watchCard, toast: snap.schedStatus}));
    let schedFile = '';
    for (let i = 0; i < 30 && !schedFile; i++) {
      for (const p of [
        path.join(userDataDir, 'Default', 'zsubera-agent-schedules.json'),
        path.join(userDataDir, 'zsubera-agent-schedules.json'),
      ]) {
        if (fs.existsSync(p)) { schedFile = p; break; }
      }
      if (!schedFile) await sleep(150);
    }
    const persisted = schedFile ? fs.readFileSync(schedFile, 'utf8') : '';
    check('schedules persist to <profile>/zsubera-agent-schedules.json',
          persisted.includes('盯梢测试') && persisted.includes(WATCH_URL),
          schedFile ? `${path.relative(userDataDir, schedFile)} bytes=${persisted.length}`
                    : 'file missing; entries=' + JSON.stringify(fs.readdirSync(userDataDir)));

    // 3) Run the watch now: keyword absent -> "未出现关键词", no alert, no LLM call.
    const llmBeforeWatch = calls.length;
    await clickCardButton('盯梢测试', 'sched-run');
    snap = await waitUi(ac, (s) => {
      const c = cardNamed(s, '盯梢测试');
      return !!c && c.meta.includes('未出现关键词');
    });
    let wc = cardNamed(snap, '盯梢测试');
    const tabsAfterWatch = (await listTargets()).filter((t) => t.url && t.url.startsWith(WATCH_URL));
    check('watch check reads the page without a model call (keyword absent -> no alert)',
          !!wc && wc.meta.includes('上次') && wc.meta.includes('未出现关键词「有货」') &&
          wc.last.includes('暂时缺货') && snap.alertsPanelHidden && snap.alerts.length === 0 &&
          calls.length === llmBeforeWatch && tabsAfterWatch.length === 0,
          JSON.stringify({meta: wc && wc.meta, alerts: snap.alerts.length, llm: calls.length - llmBeforeWatch}));

    // 4) Keyword appears -> 立即运行 raises an alert.
    watchState.text = '库存状态：现在有货，可以下单';
    await clickCardButton('盯梢测试', 'sched-run');
    snap = await waitUi(ac, (s) => s.alerts.length > 0);
    wc = cardNamed(snap, '盯梢测试');
    const hitAlert = snap.alerts[0] || {};
    check('keyword appears -> watch alert shown (命中关键词 + excerpt)',
          !snap.alertsPanelHidden && snap.alerts.length >= 1 &&
          hitAlert.title.includes('页面盯梢：盯梢测试') && hitAlert.title.includes('命中关键词「有货」') &&
          hitAlert.detail.includes('有货') && !hitAlert.warn &&
          !!wc && wc.meta.includes('命中关键词「有货」') && wc.last.includes('有货'),
          JSON.stringify({alert: hitAlert, meta: wc && wc.meta}));

    // 5) Create a scheduled task from the form and run it now.
    await fillForm({kind: 'task', name: '定时摘要', url: TASK_URL,
                    intent: '定时摘要任务：总结页面', minutes: 60});
    await ac.ev(`(() => { document.querySelector('#sched-add').click(); return true; })()`);
    snap = await waitUi(ac, (s) => !!cardNamed(s, '定时摘要'));
    const taskCard = cardNamed(snap, '定时摘要');
    const tabsBeforeTask = (await listTargets()).filter((t) => t.url && t.url.startsWith(TASK_URL)).length;
    const llmBeforeTask = calls.length;
    await clickCardButton('定时摘要', 'sched-run');
    snap = await waitUi(ac, (s) => {
      const c = cardNamed(s, '定时摘要');
      return !!c && c.meta.includes('已完成');
    }, 30000);
    const tc = cardNamed(snap, '定时摘要');
    const taskCall = calls.slice(llmBeforeTask)
        .map((c) => String((c.messages || []).find((m) => m.role === 'user')?.content || ''))
        .join('\n');
    await sleep(700);
    const tabsAfterTask = (await listTargets()).filter((t) => t.url && t.url.startsWith(TASK_URL)).length;
    check('task schedule runs an Agent task in a background tab and closes it (result + alert recorded)',
          !!taskCard && taskCard.pill === '定时任务' && !!tc &&
          tc.meta.includes('上次') && tc.meta.includes('已完成') &&
          tc.last.includes('定时任务完成：页面标题为 定时源页') &&
          taskCall.includes('定时摘要任务：总结页面') &&
          snap.alerts.some((a) => a.title.includes('定时任务完成：定时摘要')) &&
          tabsBeforeTask === 0 && tabsAfterTask === 0,
          JSON.stringify({meta: tc && tc.meta, last: tc && tc.last, tabs: [tabsBeforeTask, tabsAfterTask]}));

    // 6) Unattended run: a cross-site click needs confirmation -> auto-denied.
    await fillForm({kind: 'task', name: '无人值守拒绝', url: TASK_URL,
                    intent: '无人值守拒绝任务：点击跨站链接', minutes: 60});
    await ac.ev(`(() => { document.querySelector('#sched-add').click(); return true; })()`);
    snap = await waitUi(ac, (s) => !!cardNamed(s, '无人值守拒绝'));
    const llmBeforeDeny = calls.length;
    await clickCardButton('无人值守拒绝', 'sched-run');
    // The confirmation card must never be left waiting: the task finishes on
    // its own with the model reporting the auto-denial.
    let sawConfirm = false;
    let finished = null;
    const denyDeadline = Date.now() + 30000;
    while (Date.now() < denyDeadline) {
      snap = await ac.ev(READ);
      if (snap.confirmVisible) sawConfirm = true;
      const c = cardNamed(snap, '无人值守拒绝');
      if (c && c.meta.includes('已完成') || (c && c.meta.includes('失败'))) {
        finished = snap;
        break;
      }
      await sleep(150);
    }
    const dc = finished ? cardNamed(finished, '无人值守拒绝') : null;
    const denyCalls = calls.slice(llmBeforeDeny);
    const denyToolResult = denyCalls
        .flatMap((c) => (c.messages || []).filter((m) => m.role === 'tool').map((m) => String(m.content || '')))
        .join('\n');
    check('unattended scheduled task auto-rejects operations needing confirmation (no card, model told)',
          !!finished && !!dc && dc.meta.includes('已完成') && !sawConfirm &&
          dc.last.includes('自动拒绝') &&
          denyToolResult.includes('无人值守任务不能进行人工确认') &&
          finished.alerts.some((a) => a.title.includes('定时任务完成：无人值守拒绝')),
          JSON.stringify({meta: dc && dc.meta, last: dc && dc.last, sawConfirm,
                          rejected: denyToolResult.includes('无人值守任务不能进行人工确认')}));

    // 7) Browser-process timer: schedule added with a 1.5s interval fires by
    //    itself (no 「立即运行」 click). Baseline first, then a content change
    //    raises "页面内容已变化".
    await sleep(500);
    const addResult = await ac.ev(`(() => {
      chrome.send('addSchedule', [{
        kind: 'watch', name: '自动触发盯梢', url: ${JSON.stringify(WATCH_URL)},
        condition: 'changed', interval_ms: 1500,
      }]);
      return true;
    })()`);
    snap = await waitUi(ac, (s) => !!cardNamed(s, '自动触发盯梢'), 8000);
    const autoCard = cardNamed(snap, '自动触发盯梢');
    const autoBaseline = await waitUi(ac, (s) => {
      const c = cardNamed(s, '自动触发盯梢');
      return !!c && c.meta.includes('已建立基线');
    }, 15000);
    const baselineCard = cardNamed(autoBaseline, '自动触发盯梢');
    watchState.text = '库存状态：状态变为已售罄，感谢关注';
    const autoChanged = await waitUi(ac, (s) => {
      const c = cardNamed(s, '自动触发盯梢');
      return !!c && c.meta.includes('页面内容已变化');
    }, 15000);
    const changedCard = cardNamed(autoChanged, '自动触发盯梢');
    check('scheduler timer fires due watches on its own (baseline -> content change alert)',
          addResult === true && !!autoCard && !!baselineCard && !!changedCard &&
          autoChanged.alerts.some((a) => a.title.includes('自动触发盯梢') && a.title.includes('页面内容已变化')),
          JSON.stringify({baseline: baselineCard && baselineCard.meta,
                          changed: changedCard && changedCard.meta,
                          alerts: autoChanged.alerts.map((a) => a.title)}));

    // 8) Pause stops the timer, delete removes the card, clear alerts empties
    //    the alert list.
    await clickCardButton('自动触发盯梢', 'sched-toggle');
    snap = await waitUi(ac, (s) => {
      const c = cardNamed(s, '自动触发盯梢');
      return !!c && c.paused && c.meta.includes('已暂停');
    }, 6000);
    const pausedCard = cardNamed(snap, '自动触发盯梢');
    await clickCardButton('自动触发盯梢', 'sched-remove');
    snap = await waitUi(ac, (s) => !cardNamed(s, '自动触发盯梢'), 6000);
    const removed = !cardNamed(snap, '自动触发盯梢');
    await ac.ev(`(() => { document.querySelector('#alerts-clear').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.alerts.length === 0 && s.alertsPanelHidden, 6000);
    check('pause / delete / clear alerts work',
          !!pausedCard && pausedCard.paused && removed &&
          snap.alertsPanelHidden && snap.alerts.length === 0 &&
          snap.cards.some((c) => c.name === '盯梢测试') &&
          snap.cards.some((c) => c.name === '定时摘要') &&
          snap.cards.some((c) => c.name === '无人值守拒绝'),
          JSON.stringify({removed, alertsHidden: snap.alertsPanelHidden}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m8-scheduled-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    for (const c of cds) { try { c.close(); } catch (e) {} }
    try { chrome.kill(); } catch (e) {}
    site.close();
    llm.close();
    await sleep(700);
    try { fs.rmSync(userDataDir, {recursive: true, force: true, maxRetries: 3}); } catch (e) {}
  }
  process.exit(exitCode);
}

main();
