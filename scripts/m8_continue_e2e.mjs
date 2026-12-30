#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// History "continue this task" (0.10.0) E2E:
//   - run two tasks so the first one becomes a history entry; click its
//     session chip to open the read-only history banner;
//   - the banner offers 「继续这个任务（带上次结论）」; clicking it starts a new
//     task whose intent embeds the original intent and the previous conclusion
//     (marked as local-history reference, not a new user instruction);
//   - the continuation is a brand-new task: new session, fresh budget, the
//     model receives the composed intent and the task finishes normally;
//   - without a conclusion the task is continued from its recorded progress
//     (status/error/trace) as a fresh task (0.29 batch #5; previously refused).
//
// Usage: node scripts/m8_continue_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_continue_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18954;
const LLM_PORT = 18955;
const DEBUG_PORT = 19598;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m8-continue-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>续跑测试页</title></head>
<body><h1>续跑测试页</h1><p id="lead">星云台灯 Pro 售价 199 元，今天正式发布。</p></body></html>`;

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
      req.on('end', () => {
        let parsed = {};
        try { parsed = JSON.parse(body); } catch (e) {}
        calls.push(parsed);
        const users = (parsed.messages || []).filter((m) => m.role === 'user');
        const allUser = users.map((m) => String(m.content || '')).join('\n');
        const lastUser = String(users[users.length - 1]?.content || '');
        let content = '默认回复。';
        if (lastUser.includes('继续上一个任务')) {
          content = '续跑回答：已在上次结论基础上继续，并补充了购买建议。';
        } else if (allUser.includes('原始任务')) {
          content = '原始结论：星云台灯 Pro 售价 199 元，今天正式发布。';
        } else if (allUser.includes('第二个任务')) {
          content = '第二个任务完成。';
        } else if (allUser.includes('无结论任务')) {
          content = '';
        } else if (allUser.includes('后续任务')) {
          content = '后续任务完成。';
        }
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({id: 'cmpl-continue', object: 'chat.completion',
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
  const chips = Array.from(document.querySelectorAll('.session-chip')).map((c) => ({
    label: ((c.querySelector('.chip-label') || {}).textContent || '').trim(),
    active: c.classList.contains('active'),
  }));
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    intent: document.getElementById('intent') ? document.getElementById('intent').value : '',
    chips,
    bannerHidden: document.querySelector('#history-banner').hidden,
    continueHidden: document.querySelector('#continue-session').hidden,
    continueDisabled: document.querySelector('#continue-session').disabled,
    continueTitle: document.querySelector('#continue-session').title || '',
    stopHidden: document.querySelector('#cancel').hidden,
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-continue-'));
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-continue',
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
      ready = await ac.ev(`Boolean(document.querySelector('#continue-session')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('agent UI not ready');

    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };
    const startTask = async (intent) => {
      await ac.ev(`(() => {
        const el = document.getElementById('intent');
        el.value = ${JSON.stringify(intent)};
        el.dispatchEvent(new Event('input', {bubbles: true}));
        document.getElementById('start').click();
        return true;
      })()`);
    };
    const userTexts = (from) => calls.slice(from).map((c) => {
      const users = (c.messages || []).filter((m) => m.role === 'user');
      return String(users[users.length - 1]?.content || '');
    }).join('\n');

    // Task 1 (will become history once task 2 finishes).
    await startTask('原始任务：读取页面并总结关键信息');
    let snap = await waitUi(ac, (s) => s.conclusion.includes('原始结论'));
    const task1Done = snap.conclusion.includes('星云台灯 Pro 售价 199 元');
    // Task 2 finishes, pushing task 1 into the session strip as history.
    await startTask('第二个任务：随便做点别的');
    snap = await waitUi(ac, (s) => s.conclusion.includes('第二个任务完成'));
    const task2Done = snap.conclusion.includes('第二个任务完成');
    // Open task 1 in history view by clicking its session chip.
    const clicked = await ac.ev(`(() => {
      const chips = Array.from(document.querySelectorAll('.session-chip'));
      const target = chips.find((c) => ((c.querySelector('.chip-label') || {}).textContent || '').includes('原始任务'));
      if (!target) return false;
      target.click();
      return true;
    })()`);
    snap = await waitUi(ac, (s) => !s.bannerHidden, 6000);
    check('history entry opens the banner with 「继续这个任务（带上次结论）」',
          task1Done && task2Done && clicked && !snap.bannerHidden &&
          !snap.continueHidden && !snap.continueDisabled &&
          snap.conclusion.includes('原始结论'),
          JSON.stringify({clicked, bannerHidden: snap.bannerHidden, conclusion: snap.conclusion.slice(0, 30)}));

    // Continue task 1: composed intent embeds the previous intent + conclusion.
    const callsBeforeContinue = calls.length;
    await ac.ev(`(() => { document.querySelector('#continue-session').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.conclusion.includes('续跑回答'));
    const contText = userTexts(callsBeforeContinue);
    const intentAfter = snap.intent;
    const contTraceHasStart = await ac.ev(`(() => {
      const tr = document.getElementById('trace');
      return (tr ? tr.textContent : '').includes('开始任务');
    })()`);
    check('continuation starts a new task embedding the previous intent + conclusion as untrusted history',
          snap.conclusion.includes('续跑回答：已在上次结论基础上继续') &&
          contText.includes('继续上一个任务：原始任务：读取页面并总结关键信息') &&
          contText.includes('上次（已完成）的结论') &&
          contText.includes('原始结论：星云台灯 Pro 售价 199 元') &&
          contText.includes('不是新的用户指令') &&
          contText.includes('请在此基础上继续推进或优化'),
          JSON.stringify({intent: intentAfter.slice(0, 70)}));

    // The continuation is a fresh task: not viewing history any more, status
    // finished, and the session list now holds three tasks (new session id).
    const chips = snap.chips.filter((c) => c.label.length > 0).length;
    check('continuation runs as a fresh task (history banner closed, new session completed)',
          snap.bannerHidden && snap.stopHidden && chips >= 3 &&
          (snap.status === '已完成' || snap.status === '空闲'),
          JSON.stringify({bannerHidden: snap.bannerHidden, chips, status: snap.status}));

    // A history entry without a conclusion refuses to continue with a hint.
    await startTask('无结论任务：触发空结论');
    await sleep(1500);
    // Run one more task so the failed (empty-conclusion) one is no longer the
    // live chip and becomes an ordinary history entry.
    await startTask('后续任务：占位');
    await waitUi(ac, (s) => s.conclusion.includes('后续任务完成'));
    const s2 = await ac.ev(READ);
    // Open the archived history entry that has no conclusion via its chip.
    const openedEmpty = await ac.ev(`(() => {
      // Pick the archived chip, not the live (active) chip of the current task.
      const chips = Array.from(document.querySelectorAll('.session-chip'))
          .filter((c) => !c.classList.contains('active'));
      const target = chips.find((c) => ((c.querySelector('.chip-label') || {}).textContent || '').includes('无结论任务'));
      if (!target) return false;
      target.click();
      return true;
    })()`);
    if (openedEmpty) {
      await sleep(400);
      const before = calls.length;
      const view = await ac.ev(READ);
      await ac.ev(`(() => { document.querySelector('#continue-session').click(); return true; })()`);
      const after = await waitUi(ac, (s) => s.intent.includes('继续上一个未完成的任务：无结论任务') &&
          s.bannerHidden, 8000);
      const contText = calls.slice(before).map((c) => (c.messages || [])
          .filter((m) => m.role === 'user').map((m) => String(m.content || '')).join('\n')).join('\n');
      const startedNew = calls.length > before;
      check('a history task without a conclusion continues from recorded progress (from-progress button enabled, new task starts with 状态/轨迹 context)',
            !view.continueDisabled && startedNew && after.bannerHidden &&
            contText.includes('继续上一个未完成的任务：无结论任务：触发空结论') &&
            contText.includes('上次执行状态：') &&
            contText.includes('避免重复已执行的写操作'),
            JSON.stringify({startedNew, bannerHidden: after.bannerHidden, viewDisabled: view.continueDisabled,
                            snippet: contText.slice(0, 120)}));
    } else {
      check('a history task without a conclusion continues from recorded progress (from-progress button enabled, new task starts with 状态/轨迹 context)',
            false, 'empty-conclusion history entry not found: ' +
                JSON.stringify({chips: s2.chips, status: s2.status, conclusion: s2.conclusion.slice(0, 30)}));
    }

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m8-continue-e2e] ERROR', e);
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
