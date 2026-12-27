#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// M3 shell end-to-end test: task session strip (current + archived sessions,
// read-only history view) and task cancellation.
//
// Launches the locally built Chromium with a local test page and a
// deterministic OpenAI-compatible stub LLM, opens chrome://agent and checks:
//   - the session strip shows the current task with its status
//   - starting another task archives the previous one into the strip
//   - clicking a history chip opens a read-only view; "back" restores live
//   - the cancel button stops a running task and late model replies are ignored
//   - the cancelled task is archived with the "已取消" status
//
// Usage: node scripts/m3_shell_e2e.mjs
import {spawn, spawnSync} from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const REPO = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.ZSUBERA_CHROME ||
    path.join(REPO, 'chromium', 'src', 'out', 'Agent', 'chrome.exe');
const AGENTD = process.env.ZSUBERA_AGENTD_PATH ||
    path.join(REPO, 'agentd', 'target', 'release', 'agentd.exe');
const POLICY = path.join(REPO, 'policy.toml');
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m3_shell_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18793;
const LLM_PORT = 18794;
const DEBUG_PORT = 19533;
const START_URL = `http://127.0.0.1:${SITE_PORT}/start.html`;
const SLOW_REPLY_MS = 6000;

const log = (...args) => console.log('[m3-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const START_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>M3 会话测试页</title></head>
<body><h1>M3 会话条测试页</h1><p>这是用于验证任务会话条与取消按钮的本地页面。</p></body></html>`;

function startSiteServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const pathname = new URL(req.url, 'http://x').pathname;
      if (pathname === '/start.html' || pathname === '/') {
        res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
        res.end(START_HTML);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    server.listen(SITE_PORT, '127.0.0.1', () => resolve(server));
  });
}

function startFakeLlm() {
  const calls = [];
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) {
        res.writeHead(404);
        res.end();
        return;
      }
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        let parsed = {};
        try {
          parsed = JSON.parse(body);
        } catch (e) {}
        calls.push(parsed);
        const messages = parsed.messages || [];
        const firstUser =
            (messages.find((m) => m.role === 'user') || {}).content || '';
        const toolMsgs = messages.filter((m) => m.role === 'tool');
        const respond = (message, finishReason) => {
          const payload = JSON.stringify({
            id: 'chatcmpl-m3',
            object: 'chat.completion',
            choices: [{
              index: 0,
              message,
              finish_reason: finishReason,
            }],
          });
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(payload);
        };
        if (firstUser.includes('慢任务')) {
          // Deliberately slow reply: the test cancels the task while waiting.
          setTimeout(() => {
            respond({role: 'assistant', content: '慢任务完成'}, 'stop');
          }, SLOW_REPLY_MS);
          return;
        }
        if (toolMsgs.length === 0) {
          respond(
              {
                role: 'assistant',
                content: '',
                tool_calls: [{
                  id: 'call_open',
                  type: 'function',
                  function: {
                    name: 'open_url',
                    arguments: JSON.stringify({url: START_URL}),
                  },
                }],
              },
              'tool_calls');
          return;
        }
        if (firstUser.includes('任务二')) {
          // Markdown-rich conclusion to exercise the result card renderer.
          respond({
            role: 'assistant',
            content: '结论：**任务二**\n\n| 字段 | 值 |\n|---|---|\n| 状态 | 完成 |\n\n- 第一项\n- 第二项',
          }, 'stop');
          return;
        }
        respond({role: 'assistant', content: `结论：${firstUser}`}, 'stop');
      });
    });
    server.listen(LLM_PORT, '127.0.0.1', () => resolve({server, calls}));
  });
}

async function waitForDebugger() {
  for (let i = 0; i < 80; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
      if (res.ok) {
        return;
      }
    } catch (e) {
      // not up yet
    }
    await sleep(500);
  }
  throw new Error('Chrome DevTools endpoint did not come up');
}

class CdpConnection {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
  }
  async open() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, {once: true});
      this.ws.addEventListener('error', () => reject(new Error('ws error')), {
        once: true,
      });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const {resolve, reject} = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) {
          reject(new Error(JSON.stringify(msg.error)));
        } else {
          resolve(msg.result);
        }
      }
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, {resolve, reject});
      this.ws.send(JSON.stringify({id, method, params}));
    });
  }
  async evaluate(expression) {
    const out = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (out.exceptionDetails) {
      throw new Error('evaluate failed: ' +
                      JSON.stringify(out.exceptionDetails).slice(0, 400));
    }
    return out.result ? out.result.value : undefined;
  }
  close() {
    this.ws.close();
  }
}

const UI_STATE = `(() => {
  const q = (s) => document.querySelector(s);
  const chips = Array.from(document.querySelectorAll('#session-strip .session-chip'))
      .map((c) => ({
        label: (c.querySelector('.chip-label') || {}).textContent || '',
        cls: c.className,
        title: c.title || '',
        active: c.classList.contains('active'),
      }));
  return {
    status: (q('#status') || {}).textContent || '',
    conclusion: (q('#conclusion') || {}).textContent || '',
    conclusionShown: q('#conclusion-card') ? !q('#conclusion-card').hidden : false,
    bannerShown: q('#history-banner') ? !q('#history-banner').hidden : false,
    sessionsShown: q('#sessions-section') ? !q('#sessions-section').hidden : false,
    cancelShown: q('#cancel') ? !q('#cancel').hidden : false,
    cancelDisabled: q('#cancel') ? q('#cancel').disabled : true,
    startDisabled: q('#start') ? q('#start').disabled : false,
    traceTitles: Array.from(document.querySelectorAll('#trace li')).map((li) => {
      const summary = li.querySelector('summary span:last-child');
      return summary ? summary.textContent : (li.textContent || '');
    }),
    md: {
      strong: Array.from(document.querySelectorAll('#conclusion strong'))
          .map((e) => e.textContent || ''),
      tables: document.querySelectorAll('#conclusion table').length,
      rows: document.querySelectorAll('#conclusion tbody tr').length,
      listItems: document.querySelectorAll('#conclusion li').length,
      rawHasStars: ((q('#conclusion') || {}).textContent || '').includes('**'),
    },
    chips,
  };
})()`;

async function readUi(cdp) {
  return await cdp.evaluate(UI_STATE);
}

async function waitUi(cdp, predicate, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  let ui = null;
  while (Date.now() < deadline) {
    ui = await readUi(cdp);
    if (predicate(ui)) {
      return ui;
    }
    await sleep(200);
  }
  return ui;
}

async function startTask(cdp, intent) {
  await cdp.evaluate(`(() => {
    const el = document.querySelector('#intent');
    el.value = ${JSON.stringify(intent)};
    el.dispatchEvent(new Event('input', {bubbles: true}));
    document.querySelector('#start').click();
    return true;
  })()`);
}

async function main() {
  if (!fs.existsSync(CHROME)) {
    throw new Error('chrome.exe not found: ' + CHROME);
  }
  if (!fs.existsSync(AGENTD)) {
    throw new Error('agentd.exe not found: ' + AGENTD);
  }
  const siteServer = await startSiteServer();
  const {server: llmServer, calls: llmCalls} = await startFakeLlm();
  const userDataDir = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m3-e2e-')); process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} }); return d; })();

  const launchChrome = () => spawn(CHROME, [
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`,
    START_URL,
  ], {
    env: {
      ...process.env,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'e2e-test-key',
      ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: AGENTD,
      ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
    },
    stdio: 'ignore',
  });

  async function connectAgent() {
    const targetRes = await fetch(
        `http://127.0.0.1:${DEBUG_PORT}/json/new?` +
        encodeURIComponent('chrome://agent/'),
        {method: 'PUT'});
    if (!targetRes.ok) {
      throw new Error('failed to open chrome://agent tab: ' + targetRes.status);
    }
    const target = await targetRes.json();
    await sleep(800);
    const conn = new CdpConnection(target.webSocketDebuggerUrl);
    await conn.open();
    await conn.send('Runtime.enable');
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await conn.evaluate(
          `Boolean(document.querySelector('#intent')) && ` +
          `Boolean(document.querySelector('#session-strip')) && ` +
          `typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) {
        break;
      }
      await sleep(500);
    }
    if (!ready) {
      throw new Error('chrome://agent WebUI did not become ready');
    }
    return conn;
  }

  log('launching chrome with profile', userDataDir);
  let chrome = launchChrome();

  let exitCode = 1;
  let cdp = null;
  try {
    await waitForDebugger();
    cdp = await connectAgent();

    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok), extra});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    // ---- 1) First task: only the live task chip is shown ----
    const emptyUi = await readUi(cdp);
    check('session strip hidden before any task',
          emptyUi.sessionsShown === false && emptyUi.chips.length === 0);

    await startTask(cdp, '任务一：读取当前页面');
    const ui1 = await waitUi(
        cdp, (u) => u.status === '已完成' && u.conclusion.includes('任务一'));
    log('task1 ui =', JSON.stringify(
        {status: ui1.status, conclusion: ui1.conclusion, chips: ui1.chips}));
    check('task1 finished with conclusion',
          ui1.status === '已完成' && ui1.conclusion.includes('任务一') &&
          ui1.conclusionShown);
    check('session strip shows the current task with its status',
          ui1.sessionsShown && ui1.chips.length === 1 && ui1.chips[0].active &&
          /任务一/.test(ui1.chips[0].label) &&
          /已完成/.test(ui1.chips[0].title || '') &&
          ui1.chips[0].cls.includes('chip-done'),
          JSON.stringify(ui1.chips));

    // ---- 2) Second task archives the first one into the strip ----
    await startTask(cdp, '任务二：读取当前页面');
    const ui2 = await waitUi(
        cdp, (u) => u.status === '已完成' && u.conclusion.includes('任务二'));
    log('task2 ui =', JSON.stringify(
        {status: ui2.status, chips: ui2.chips.map((c) => [c.label, c.title])}));
    check('task2 finished with conclusion',
          ui2.status === '已完成' && ui2.conclusion.includes('任务二'));
    check('previous task archived as a history chip',
          ui2.chips.length === 2 && ui2.chips[0].active &&
          /任务二/.test(ui2.chips[0].label) &&
          /任务一/.test(ui2.chips[1].label) && !ui2.chips[1].active &&
          /已完成/.test(ui2.chips[1].title || '') &&
          ui2.chips[1].cls.includes('chip-done'),
          JSON.stringify(ui2.chips));
    check('conclusion rendered as a formatted card (bold/table/list, no raw markdown)',
          ui2.md.strong.includes('任务二') && ui2.md.tables === 1 &&
          ui2.md.rows === 1 && ui2.md.listItems === 2 && !ui2.md.rawHasStars,
          JSON.stringify(ui2.md));

    // ---- 3) Clicking a history chip opens a read-only view ----
    await cdp.evaluate(`(() => {
      const chips = document.querySelectorAll('#session-strip .session-chip');
      chips[1].click();
      return true;
    })()`);
    const hist = await waitUi(
        cdp, (u) => u.bannerShown && u.conclusion.includes('任务一'));
    check('history chip opens read-only history view',
          hist.bannerShown && hist.conclusion.includes('任务一') &&
          !hist.conclusion.includes('任务二') && hist.chips[1].active &&
          !hist.chips[0].active && hist.traceTitles.length >= 3,
          `banner=${hist.bannerShown} conclusion=${hist.conclusion.slice(0, 40)}`);
    check('history view does not show a pending confirmation',
          hist.cancelShown === false && hist.startDisabled === false);

    await cdp.evaluate(`(() => {
      document.querySelector('#back-to-current').click();
      return true;
    })()`);
    const back = await waitUi(
        cdp, (u) => !u.bannerShown && u.conclusion.includes('任务二'));
    check('back to current restores the live task view',
          !back.bannerShown && back.conclusion.includes('任务二') &&
          back.chips[0].active && !back.chips[1].active);

    // ---- 4) Slow task: cancel button stops it, late model reply ignored ----
    await startTask(cdp, '慢任务：等待取消');
    const running = await waitUi(
        cdp,
        (u) => u.cancelShown && !u.cancelDisabled && /思考中/.test(u.status),
        15000);
    check('cancel button is shown while a task is running',
          running.cancelShown && !running.cancelDisabled &&
          /思考中/.test(running.status) && running.startDisabled,
          `status=${running.status} cancelShown=${running.cancelShown}`);
    await cdp.evaluate(`(() => {
      document.querySelector('#cancel').click();
      return true;
    })()`);
    const cancelled = await waitUi(cdp, (u) => u.status === '已取消', 10000);
    check('cancel stops the running task',
          cancelled.status === '已取消' && !cancelled.cancelShown &&
          cancelled.traceTitles.some((t) => /任务已取消/.test(t)),
          `status=${cancelled.status} trace=${cancelled.traceTitles.slice(-3).join('|')}`);

    // Wait for the slow stub reply to arrive; it must be ignored.
    await sleep(SLOW_REPLY_MS + 800);
    const afterSlow = await readUi(cdp);
    check('late model reply after cancel is ignored',
          afterSlow.status === '已取消' &&
          !afterSlow.conclusion.includes('慢任务完成'),
          `status=${afterSlow.status} conclusion=${afterSlow.conclusion.slice(0, 30)}`);

    // ---- 5) Next task archives the cancelled one with its status ----
    await startTask(cdp, '任务四：读取当前页面');
    const ui4 = await waitUi(
        cdp, (u) => u.status === '已完成' && u.conclusion.includes('任务四'));
    log('task4 chips =', JSON.stringify(
        ui4.chips.map((c) => [c.label, c.title, c.cls])));
    check('cancelled session archived with 已取消 status (all past sessions kept)',
          ui4.chips.length === 4 && ui4.chips[0].active &&
          /任务四/.test(ui4.chips[0].label) &&
          ui4.chips.some(
              (c) => /慢任务/.test(c.label) && /已取消/.test(c.title || '') &&
                  c.cls.includes('chip-cancel')),
          JSON.stringify(ui4.chips.map((c) => [c.label, c.title])));

    // ---- 6) Sessions survive a browser restart (persisted JSON file) ----
    const sessionsFile =
        path.join(userDataDir, 'Default', 'zsubera-agent-sessions.json');
    check('sessions file persisted in the profile directory',
          fs.existsSync(sessionsFile) &&
          JSON.parse(fs.readFileSync(sessionsFile, 'utf8')).sessions.length === 4,
          sessionsFile);

    if (cdp) {
      cdp.close();
      cdp = null;
    }
    chrome.kill();
    await sleep(2000);
    chrome = launchChrome();
    await waitForDebugger();
    cdp = await connectAgent();
    const restored = await waitUi(cdp, (u) => u.chips.length === 4, 15000);
    log('restored chips =', JSON.stringify(
        restored.chips.map((c) => [c.label, c.title, c.active])));
    check('session strip restored after restart (4 archived sessions)',
          restored.sessionsShown && restored.chips.length === 4 &&
          restored.chips.every((c) => !c.active) &&
          /任务四/.test(restored.chips[0].label) &&
          restored.chips.some(
              (c) => /慢任务/.test(c.label) && /已取消/.test(c.title || '')),
          JSON.stringify(restored.chips.map((c) => [c.label, c.title])));

    // Clicking a restored chip shows its persisted trace/conclusion.
    await cdp.evaluate(`(() => {
      document.querySelectorAll('#session-strip .session-chip')[0].click();
      return true;
    })()`);
    const restoredHist = await waitUi(
        cdp, (u) => u.bannerShown && u.conclusion.includes('任务四'));
    check('restored session opens read-only view with persisted trace',
          restoredHist.bannerShown &&
          restoredHist.conclusion.includes('任务四') &&
          restoredHist.traceTitles.length >= 3,
          `trace=${restoredHist.traceTitles.length}`);

    // ---- 7) Rerun a historical session from the read-only view ----
    await cdp.evaluate(`(() => {
      document.querySelector('#rerun-session').click();
      return true;
    })()`);
    const rerunUi = await waitUi(
        cdp,
        (u) => !u.bannerShown && u.status === '已完成' &&
            u.conclusion.includes('任务四') && u.chips.length === 5,
        30000);
    check('rerun starts the historical intent again and archives it',
          !rerunUi.bannerShown && rerunUi.status === '已完成' &&
          rerunUi.conclusion.includes('任务四') && rerunUi.chips.length === 5 &&
          rerunUi.chips[0].active && /任务四/.test(rerunUi.chips[0].label),
          JSON.stringify(rerunUi.chips.map((c) => [c.label, c.active])));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m3-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    try {
      if (cdp) {
        cdp.close();
      }
    } catch (e) {}
    try {
      chrome.kill();
    } catch (e) {}
    siteServer.close();
    llmServer.close();
    await sleep(500);
  }
  process.exit(exitCode);
}

main();
