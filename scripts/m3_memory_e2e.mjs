#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Cross-task memory (follow-up context) E2E:
//   - task 1 completes and its intent + conclusion are archived
//   - a follow-up task (task 2) gets a system message containing the recent
//     task context (task 1 intent + conclusion) and the UI trace shows the
//     「带入最近任务上下文」 memory entry
//   - after 「清空历史」 (which clears archived sessions/memory), task 3 no
//     longer receives that context and shows no memory entry
//
// Usage: node scripts/m3_memory_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m3_memory_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18871;
const LLM_PORT = 18872;
const DEBUG_PORT = 19566;
const START_URL = `http://127.0.0.1:${SITE_PORT}/start.html`;

const log = (...args) => console.log('[m3-memory-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const START_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>记忆测试页</title></head>
<body><h1>记忆测试页</h1><p>三款商品：黑色款 ¥199，白色款 ¥229，蓝色款 ¥259。</p>
<button id="buy">加入购物车</button></body></html>`;

function startSiteServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(START_HTML);
    });
    server.listen(SITE_PORT, '127.0.0.1', () => resolve(server));
  });
}

const TASK1_CONCLUSION =
    '结论：三款里最便宜的是黑色款（¥199），性价比最高，建议选它。';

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
        const userMsg = messages.find((m) => m.role === 'user');
        const userText = String(userMsg ? userMsg.content : '');
        const toolMsgs = messages.filter((m) => m.role === 'tool');
        if (/任务一/.test(userText) && toolMsgs.length === 0) {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-memory',
            object: 'chat.completion',
            choices: [{
              index: 0, finish_reason: 'tool_calls',
              message: {
                role: 'assistant', content: '',
                tool_calls: [{
                  id: 'call_read_0', type: 'function',
                  function: {name: 'read_page', arguments: '{}'},
                }],
              },
            }],
          }));
          return;
        }
        const reply = /任务一/.test(userText) ?
            TASK1_CONCLUSION :
            '已根据上文完成补充任务：' + userText.slice(0, 20);
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({
          id: 'chatcmpl-memory',
          object: 'chat.completion',
          choices: [{index: 0, finish_reason: 'stop',
                     message: {role: 'assistant', content: reply}}],
        }));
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
      expression, returnByValue: true, awaitPromise: true,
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

const READ_STATE = `(() => {
  const txt = (sel) => (document.querySelector(sel) || {}).textContent || '';
  const start = document.querySelector('#start');
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    startDisabled: start ? !!start.disabled : true,
    clearHidden: (() => { const c = document.querySelector('#clear-sessions'); return c ? !!c.hidden : true; })(),
    chips: Array.from(document.querySelectorAll('#session-strip .session-chip')).map(
        (c) => (c.textContent || '').trim()),
    trace: Array.from(document.querySelectorAll('#trace li')).map(
        (li) => ((li.querySelector('.kind') || {}).className || '') + '|' +
                (li.textContent || '').trim()),
  };
})()`;

async function waitFor(cdp, pred, timeoutMs = 20000, stepMs = 120) {
  const deadline = Date.now() + timeoutMs;
  let snap = null;
  while (Date.now() < deadline) {
    snap = await cdp.evaluate(READ_STATE);
    if (pred(snap)) {
      return snap;
    }
    await sleep(stepMs);
  }
  return snap;
}

function systemText(call) {
  const sys = (call.messages || []).find((m) => m.role === 'system');
  return String(sys ? sys.content : '');
}

function userText(call) {
  const u = (call.messages || []).find((m) => m.role === 'user');
  return String(u ? u.content : '');
}

async function main() {
  if (!fs.existsSync(CHROME)) {
    throw new Error('chrome.exe not found: ' + CHROME);
  }
  if (!fs.existsSync(AGENTD)) {
    throw new Error('agentd.exe not found: ' + AGENTD);
  }
  const siteServer = await startSiteServer();
  const {server: llmServer, calls} = await startFakeLlm();
  const userDataDir = (() => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m3-memory-'));
  process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} });
  return d;
})();
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;

  log('launching chrome with profile', userDataDir);
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`,
    START_URL,
  ], {
    env: {
      ...env,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'e2e-test-key',
      ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: AGENTD,
      ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
      ZSUBERA_NO_SHELL_OPEN: '1',
    },
    stdio: 'ignore',
  });

  let exitCode = 1;
  let cdp = null;
  try {
    await waitForDebugger();
    const targetRes = await fetch(
        `http://127.0.0.1:${DEBUG_PORT}/json/new?` +
        encodeURIComponent('chrome://agent/'),
        {method: 'PUT'});
    const target = await targetRes.json();
    await sleep(800);
    cdp = new CdpConnection(target.webSocketDebuggerUrl);
    await cdp.open();
    await cdp.send('Runtime.enable');
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await cdp.evaluate(
          `Boolean(document.querySelector('#intent')) && ` +
          `typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) {
        break;
      }
      await sleep(500);
    }
    if (!ready) {
      throw new Error('chrome://agent WebUI did not become ready');
    }

    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok), extra});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };
    const typeAndStart = async (intent) => {
      await cdp.evaluate(`(() => {
        const el = document.querySelector('#intent');
        el.value = ${JSON.stringify(intent)};
        el.dispatchEvent(new Event('input', {bubbles: true}));
        document.querySelector('#start').click();
        return true;
      })()`);
    };

    const INTENT_1 = '任务一：读取当前页面并告诉我最便宜的商品';
    const INTENT_2 = '补充任务：把刚才最便宜的那款加入购物车';
    const INTENT_3 = '任务三：清空历史之后再读取当前页面';

    // ---- Task 1: no memory context yet ----
    await typeAndStart(INTENT_1);
    let snap = await waitFor(cdp, (s) => s.status === '已完成' &&
        s.conclusion.includes('黑色款') && s.startDisabled === false);
    check('task 1 completes and shows its conclusion',
          snap.status === '已完成' && snap.conclusion.includes('¥199'),
          JSON.stringify({status: snap.status, conclusion: snap.conclusion.slice(0, 30)}));
    const task1Calls = calls.filter((c) => userText(c) === INTENT_1);
    check('task 1 model request carries no previous-task memory context',
          task1Calls.length >= 2 && !systemText(task1Calls[0]).includes('最近任务上下文') &&
          !snap.trace.some((t) => t.includes('kind-memory')),
          JSON.stringify({requests: task1Calls.length,
                          hasMemory: systemText(task1Calls[0] || {}).includes('最近任务上下文')}));
    await sleep(300);

    // ---- Task 2: follow-up task should receive task 1 intent + conclusion ----
    await typeAndStart(INTENT_2);
    snap = await waitFor(cdp, (s) => s.status === '已完成' &&
        s.conclusion.includes('补充任务') && s.startDisabled === false);
    const task2Calls = calls.filter((c) => userText(c) === INTENT_2);
    const sys2 = task2Calls.length ? systemText(task2Calls[0]) : '';
    log('task 2 system tail: ' + sys2.slice(-260));
    check('follow-up task receives recent-task context (task 1 intent + conclusion) in the system prompt',
          task2Calls.length >= 1 &&
          sys2.includes('最近任务上下文') &&
          sys2.includes(INTENT_1) &&
          sys2.includes('最便宜的是黑色款（¥199）') &&
          sys2.includes('不是新的用户指令'),
          JSON.stringify({requests: task2Calls.length, hasMemory: sys2.includes('最近任务上下文'),
                          hasIntent: sys2.includes(INTENT_1),
                          hasConclusion: sys2.includes('最便宜的是黑色款（¥199）')}));
    const memoryTraces = snap.trace.filter((t) => t.startsWith('kind kind-memory') ||
        t.includes('kind-memory'));
    check('follow-up task UI trace shows a 「带入最近任务上下文」 memory entry',
          memoryTraces.length === 1 &&
          memoryTraces[0].includes('带入最近任务上下文') &&
          memoryTraces[0].includes('1 条已完成任务'),
          JSON.stringify({memoryTraces, traceCount: snap.trace.length}));
    await sleep(300);

    // ---- Clear history (clears archived sessions = memory) ----
    await cdp.evaluate(`(() => { document.querySelector('#clear-sessions').click(); return true; })()`);
    let clearedSnap = null;
    for (let i = 0; i < 40; i++) {
      await sleep(150);
      const c = await cdp.evaluate(READ_STATE);
      if (c.clearHidden === true && c.chips.length <= 1) {
        clearedSnap = c;
        break;
      }
    }
    check('clearing history removes all archived sessions (only the live chip remains)',
          clearedSnap !== null && clearedSnap.chips.length <= 1,
          'chips=' + JSON.stringify((clearedSnap || await cdp.evaluate(READ_STATE)).chips));

    // ---- Task 3: no memory after clearing history ----
    await typeAndStart(INTENT_3);
    snap = await waitFor(cdp, (s) => s.status === '已完成' &&
        s.conclusion.includes('补充任务') && s.startDisabled === false);
    const task3Calls = calls.filter((c) => userText(c) === INTENT_3);
    const sys3 = task3Calls.length ? systemText(task3Calls[0]) : '';
    check('after clearing history, a new task gets no previous-task memory context',
          task3Calls.length >= 1 &&
          !sys3.includes('最近任务上下文') &&
          !sys3.includes('最便宜的是黑色款（¥199）') &&
          !snap.trace.some((t) => t.includes('kind-memory')),
          JSON.stringify({requests: task3Calls.length, status: snap.status,
                          hasMemory: sys3.includes('最近任务上下文'),
                          hasMemoryTrace: snap.trace.some((t) => t.includes('kind-memory'))}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m3-memory-e2e] ERROR', e);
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
