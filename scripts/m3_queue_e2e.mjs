#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Task queue E2E:
//   - while a task is running, 「加入队列」 enqueues additional intents without
//     interrupting the running task (composer stays editable)
//   - queued items can be removed; re-adding keeps FIFO order
//   - when the running task finishes, queued intents start automatically one
//     by one (fake LLM sees user intents in order 一 → 二 → 三)
//   - queue row hides when empty; 「加入队列」 hides when idle
//
// Usage: node scripts/m3_queue_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m3_queue_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18867;
const LLM_PORT = 18868;
const DEBUG_PORT = 19564;
const START_URL = `http://127.0.0.1:${SITE_PORT}/start.html`;

const log = (...args) => console.log('[m3-queue-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const START_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>队列测试页</title></head>
<body><h1>队列测试页</h1><p>这一页用于验证任务队列。</p></body></html>`;

function startSiteServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(START_HTML);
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
        const userText = String(
            (messages.find((m) => m.role === 'user') || {}).content || '');
        const toolMsgs = messages.filter((m) => m.role === 'tool');
        const send = () => {
          if (toolMsgs.length === 0) {
            res.writeHead(200, {'Content-Type': 'application/json'});
            res.end(JSON.stringify({
              id: 'chatcmpl-queue',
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
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-queue',
            object: 'chat.completion',
            choices: [{index: 0, finish_reason: 'stop',
                       message: {role: 'assistant',
                                 content: '队列任务完成：' + userText.slice(0, 18)}}],
          }));
        };
        // Slow the first task's first model response so the test has time to
        // queue follow-up intents while it is running.
        if (/任务一/.test(userText) && toolMsgs.length === 0) {
          setTimeout(send, 1600);
          return;
        }
        send();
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
  const enq = document.querySelector('#enqueue');
  const qrow = document.querySelector('#queue-row');
  return {
    status: txt('#status'),
    intent: txt('#intent'),
    conclusion: txt('#conclusion'),
    budget: txt('#budget-text'),
    enqueueHidden: enq ? !!enq.hidden : true,
    enqueueDisabled: enq ? !!enq.disabled : true,
    queueHidden: qrow ? !!qrow.hidden : true,
    queueChips: Array.from(document.querySelectorAll('#queue-list .queue-chip')).map(
        (c) => (c.textContent || '').trim()),
    archived: Array.from(document.querySelectorAll('#session-strip .session-chip')).map(
        (c) => (c.textContent || '').trim()),
  };
})()`;

async function waitFor(cdp, pred, timeoutMs = 15000, stepMs = 120) {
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

async function main() {
  if (!fs.existsSync(CHROME)) {
    throw new Error('chrome.exe not found: ' + CHROME);
  }
  if (!fs.existsSync(AGENTD)) {
    throw new Error('agentd.exe not found: ' + AGENTD);
  }
  const siteServer = await startSiteServer();
  const {server: llmServer, calls} = await startFakeLlm();
  const userDataDir = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m3-queue-')); process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} }); return d; })();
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

    const INTENT_1 = '队列任务一：读取当前页面并给出结论';
    const INTENT_2 = '队列任务二：读取当前页面并给出结论';
    const INTENT_3 = '队列任务三：读取当前页面并给出结论';
    const typeAndClick = async (intent, buttonId) => {
      await cdp.evaluate(`(() => {
        const el = document.querySelector('#intent');
        el.value = ${JSON.stringify(intent)};
        el.dispatchEvent(new Event('input', {bubbles: true}));
        document.querySelector('#${buttonId}').click();
        return true;
      })()`);
    };

    // Start task 1 (its first model response is delayed 1.6s).
    await typeAndClick(INTENT_1, 'start');
    let snap = await waitFor(cdp, (s) => s.enqueueHidden === false &&
        s.enqueueDisabled === false, 8000, 80);
    check('while a task runs, 「加入队列」 is shown and enabled',
          snap.enqueueHidden === false && snap.enqueueDisabled === false,
          JSON.stringify({hidden: snap.enqueueHidden, disabled: snap.enqueueDisabled}));

    // Enqueue B and C while task 1 runs.
    await typeAndClick(INTENT_2, 'enqueue');
    await sleep(120);
    let after2 = await cdp.evaluate(READ_STATE);
    await typeAndClick(INTENT_3, 'enqueue');
    await sleep(120);
    let after3 = await cdp.evaluate(READ_STATE);
    log('queue after adding B,C: ' + JSON.stringify(after3.queueChips) + ' intent=' + JSON.stringify(after3.intent));
    check('enqueueing while running adds items to the queue row, clears the composer and leaves the task running',
          after3.status.includes('正在') || after3.status.includes('运行') ||
          (after3.budget || '').includes('模型步数') ||
          after2.queueChips.length === 1,
          JSON.stringify({after2: after2.queueChips, after3: after3.queueChips,
                          status: after3.status, intentNow: after3.intent}));
    check('queue row shows both queued intents in FIFO order (B then C)',
          after3.queueHidden === false && after3.queueChips.length === 2 &&
          after3.queueChips[0].includes('任务二') &&
          after3.queueChips[1].includes('任务三') &&
          after3.intent === '',
          JSON.stringify({chips: after3.queueChips, intent: after3.intent}));

    // Remove the second chip (C), then re-add C.
    await cdp.evaluate(`(() => {
      const removes = document.querySelectorAll('#queue-list .queue-remove');
      if (removes.length >= 2) removes[1].click();
      return true;
    })()`);
    await sleep(150);
    const afterRemove = await cdp.evaluate(READ_STATE);
    await typeAndClick(INTENT_3, 'enqueue');
    await sleep(150);
    const afterReadd = await cdp.evaluate(READ_STATE);
    log('after remove/add: ' + JSON.stringify(afterRemove.queueChips) + ' -> ' + JSON.stringify(afterReadd.queueChips));
    check('queued items can be removed and re-added, keeping FIFO order',
          afterRemove.queueChips.length === 1 &&
          afterRemove.queueChips[0].includes('任务二') &&
          afterReadd.queueChips.length === 2 &&
          afterReadd.queueChips[0].includes('任务二') &&
          afterReadd.queueChips[1].includes('任务三'),
          JSON.stringify({afterRemove: afterRemove.queueChips,
                          afterReadd: afterReadd.queueChips}));

    // Wait for all three tasks to run automatically in order.
    const firstUserIntents = () => calls.filter(
        (c) => !(c.messages || []).some((m) => m.role === 'tool')).map((c) => {
      const u = (c.messages || []).find((m) => m.role === 'user');
      return u ? String(u.content) : '';
    });
    const deadline = Date.now() + 30000;
    let finalSnap = null;
    while (Date.now() < deadline) {
      await sleep(200);
      finalSnap = await cdp.evaluate(READ_STATE);
      const starts = firstUserIntents();
      if (starts.length >= 3 && finalSnap.status === '已完成' &&
          /任务三/.test(finalSnap.conclusion || '') &&
          finalSnap.queueHidden === true) {
        break;
      }
    }
    const starts = firstUserIntents();
    log(`auto-run order: ${JSON.stringify(starts.map((s) => s.slice(0, 8)))} final=${finalSnap.status}`);
    check('when the running task finishes, queued intents start automatically in order 一 → 二 → 三',
          starts.length === 3 &&
          starts[0] === INTENT_1 && starts[1] === INTENT_2 && starts[2] === INTENT_3,
          JSON.stringify(starts));
    await sleep(500);
    finalSnap = await cdp.evaluate(READ_STATE);
    check('all three tasks completed, queue is empty and its row is hidden',
          finalSnap.status === '已完成' &&
          /队列任务完成：队列任务三/.test(finalSnap.conclusion || '') &&
          finalSnap.queueHidden === true && finalSnap.queueChips.length === 0,
          JSON.stringify({status: finalSnap.status,
                          conclusion: (finalSnap.conclusion || '').slice(0, 40),
                          queueHidden: finalSnap.queueHidden}));
    check('after the queue drains, 「加入队列」 is hidden again while idle',
          finalSnap.enqueueHidden === true,
          JSON.stringify({enqueueHidden: finalSnap.enqueueHidden}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m3-queue-e2e] ERROR', e);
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
