#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// M7 E2E: upstream balance 402 handling and recovery without restart.
//
// Fake OpenAI-compatible server (18893):
//   - /models returns 200 normally, or 402 when modelsMode='402'
//   - /chat/completions returns 402 ("Insufficient Balance") while
//     chatMode='402', then 200 after the mode flips (simulating a top-up that
//     arrives on the provider side; no client restart, no settings change)
//   - returns a different conclusion once the request carries the new key
// Covers:
//   - 「测试连接」 notes that /models success does not check balance, and maps
//     a 402 from /models to a balance error
//   - chat 402 surfaces an actionable message (余额 / 到账 / 账号一致 / 无需重启)
//   - after the provider recovers, the next task in the SAME window succeeds
//     with the same saved/env key (no negative caching of 402)
//   - saving a new API key in settings takes effect on the next task without
//     restarting the browser
//
// Usage: node scripts/m7_llm402_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m7_llm402_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const LLM_PORT = 18893;
const DEBUG_PORT = 19572;
const OLD_KEY = 'sk-before-recharge';
const NEW_KEY = 'sk-after-recharge-2';

const log = (...args) => console.log('[m7-llm402-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function startFakeLlm() {
  const state = {
    chatMode: '402',
    modelsMode: 'ok',
    chatAuth: [],
    modelsCount: 0,
    chatCount: 0,
  };
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url.endsWith('/models')) {
      state.modelsCount += 1;
      if (state.modelsMode === '402') {
        res.writeHead(402, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({
          error: {message: 'Insufficient Balance', type: 'insufficient_balance'},
        }));
        return;
      }
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({
        object: 'list',
        data: [{id: 'zsubera-fake-model', object: 'model'}],
      }));
      return;
    }
    if (req.method === 'POST' && req.url.endsWith('/chat/completions')) {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        state.chatCount += 1;
        state.chatAuth.push(String(req.headers.authorization || ''));
        if (state.chatMode === '402') {
          res.writeHead(402, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            error: {message: 'Insufficient Balance', type: 'insufficient_balance'},
          }));
          return;
        }
        const auth = String(req.headers.authorization || '');
        const content = auth.includes(NEW_KEY) ?
            '新Key生效后任务成功' : '余额恢复后任务成功';
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({
          id: `chatcmpl-${state.chatCount}`,
          object: 'chat.completion',
          choices: [{
            index: 0,
            message: {role: 'assistant', content},
            finish_reason: 'stop',
          }],
        }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(LLM_PORT, '127.0.0.1', () => resolve({server, state}));
  });
}

async function waitForDebugger() {
  for (let i = 0; i < 120; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
      if (res.ok) {
        return await res.json();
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
      throw new Error('evaluate failed: ' + JSON.stringify(out.exceptionDetails));
    }
    return out.result ? out.result.value : undefined;
  }
  close() {
    try {
      this.ws.close();
    } catch (e) {
      // ignore
    }
  }
}

const READ_STATE = `(() => {
  const txt = (s) => {
    const el = document.querySelector(s);
    return el ? (el.textContent || '').trim() : '';
  };
  return JSON.stringify({
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    settingsStatus: txt('#settings-status'),
    traceText: Array.from(document.querySelectorAll('#trace li'))
        .map((li) => (li.textContent || '').replace(/\\s+/g, ' ').trim())
        .join(' | '),
  });
})()`;

async function readState(cdp) {
  return JSON.parse(await cdp.evaluate(READ_STATE));
}

async function waitForState(cdp, predicate, timeoutMs = 20000, stepMs = 200) {
  const deadline = Date.now() + timeoutMs;
  let snap = null;
  while (Date.now() < deadline) {
    snap = await readState(cdp);
    if (predicate(snap)) {
      return snap;
    }
    await sleep(stepMs);
  }
  return snap;
}

async function showTab(cdp, tab) {
  await cdp.evaluate(`(() => { document.querySelector('#tab-${tab}').click(); return true; })()`);
  await sleep(350);
}

async function testConnection(cdp) {
  await cdp.evaluate(`(() => { document.querySelector('#settings-test').click(); return true; })()`);
  return await waitForState(
      cdp,
      (s) => /连接成功|连接失败/.test(s.settingsStatus || '') &&
             !/正在测试连接/.test(s.settingsStatus || ''),
      12000);
}

async function startTask(cdp, intent) {
  await showTab(cdp, 'task');
  await cdp.evaluate(`(() => {
    const el = document.querySelector('#intent');
    el.value = ${JSON.stringify(intent)};
    el.dispatchEvent(new Event('input', {bubbles: true}));
    document.querySelector('#start').click();
    return true;
  })()`);
}

async function saveNewKey(cdp, newKey) {
  await showTab(cdp, 'settings');
  await cdp.evaluate(`(() => {
    const el = document.querySelector('#llm-api-key');
    el.value = ${JSON.stringify(newKey)};
    el.dispatchEvent(new Event('input', {bubbles: true}));
    document.querySelector('#settings-save').click();
    return true;
  })()`);
  return await waitForState(
      cdp, (s) => (s.settingsStatus || '') === '设置已保存' ||
                  /失败/.test(s.settingsStatus || ''),
      12000);
}

async function main() {
  if (!fs.existsSync(CHROME)) {
    throw new Error('chrome.exe not found: ' + CHROME);
  }
  if (!fs.existsSync(AGENTD)) {
    throw new Error('agentd.exe not found: ' + AGENTD);
  }
  const {server: llmServer, state: llm} = await startFakeLlm();
  const userDataDir = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m7-llm402-')); process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} }); return d; })();
  log('launching chrome with profile', userDataDir);
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`,
    'about:blank',
  ], {
    env: {
      ...process.env,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: OLD_KEY,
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
    if (!targetRes.ok) {
      throw new Error('failed to open chrome://agent tab: ' + targetRes.status);
    }
    const target = await targetRes.json();
    await sleep(800);
    cdp = new CdpConnection(target.webSocketDebuggerUrl);
    await cdp.open();
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await cdp.evaluate(
          `Boolean(document.querySelector('#intent')) && ` +
          `typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) {
        break;
      }
      await sleep(400);
    }
    if (!ready) {
      throw new Error('chrome://agent WebUI did not become ready');
    }
    // Dismiss the onboarding overlay if a fresh profile shows it.
    await cdp.evaluate(`(() => {
      const skip = document.querySelector('#ob-skip');
      if (skip && skip.offsetParent !== null) skip.click();
      return true;
    })()`);
    await sleep(300);

    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok), extra});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    // ---- 1) 「测试连接」 semantics ----------------------------------------
    await showTab(cdp, 'settings');
    const okTest = await testConnection(cdp);
    log('test(/models 200):', okTest.settingsStatus);
    check('测试连接 on /models 200 reports success and notes it does not check balance',
          /连接成功（HTTP 200）/.test(okTest.settingsStatus) &&
          /不校验账户余额/.test(okTest.settingsStatus),
          okTest.settingsStatus);

    llm.modelsMode = '402';
    const errTest = await testConnection(cdp);
    log('test(/models 402):', errTest.settingsStatus);
    check('测试连接 maps a 402 from /models to a balance error',
          /HTTP 402/.test(errTest.settingsStatus) &&
          /余额不足/.test(errTest.settingsStatus),
          errTest.settingsStatus);
    llm.modelsMode = 'ok';

    // ---- 2) chat 402 while balance is empty ------------------------------
    await startTask(cdp, '402 余额不足时的任务');
    const s1 = await waitForState(
        cdp, (s) => ['已完成', '失败', '已取消'].includes(s.status), 25000);
    log('task1:', s1.status, '|', s1.traceText.slice(-260));
    check('task fails while upstream chat returns 402',
          s1.status === '失败', `status=${s1.status}`);
    check('402 error explains balance/top-up/key ownership and no-restart retry',
          /HTTP 402/.test(s1.traceText) && /余额不足/.test(s1.traceText) &&
          /充值/.test(s1.traceText) && /无需重启/.test(s1.traceText),
          s1.traceText.slice(-200));
    check('first chat used the env API key (no saved key yet)',
          llm.chatCount === 1 && llm.chatAuth[0] === `Bearer ${OLD_KEY}`,
          `count=${llm.chatCount} auth=${llm.chatAuth[0]}`);

    // ---- 3) provider balance recovers; same window/key works next task ---
    llm.chatMode = 'ok';
    await startTask(cdp, '充值到账后重试任务');
    const s2 = await waitForState(
        cdp, (s) => s.status === '已完成' &&
                    /余额恢复后任务成功/.test(s.conclusion), 25000);
    log('task2:', s2.status, s2.conclusion);
    check('after top-up the next task in the same window succeeds (no restart)',
          s2.status === '已完成' && /余额恢复后任务成功/.test(s2.conclusion),
          `status=${s2.status} conclusion=${s2.conclusion}`);
    check('recovered task no longer contains a 402 error',
          !/HTTP 402/.test(s2.traceText), s2.traceText.slice(0, 120));
    check('same API key reused after recovery (no negative caching of 402)',
          llm.chatCount === 2 && llm.chatAuth[1] === `Bearer ${OLD_KEY}`,
          `count=${llm.chatCount} auth=${llm.chatAuth[1]}`);

    // ---- 4) saving a new API key takes effect without restart ------------
    const saved = await saveNewKey(cdp, NEW_KEY);
    log('save new key:', saved.settingsStatus);
    await startTask(cdp, '更换 Key 后立即重试');
    const s3 = await waitForState(
        cdp, (s) => s.status === '已完成' &&
                    /新Key生效后任务成功/.test(s.conclusion), 25000);
    log('task3:', s3.status, s3.conclusion);
    check('saving a new key in settings succeeds',
          saved.settingsStatus === '设置已保存', saved.settingsStatus);
    check('next task immediately uses the newly saved key',
          s3.status === '已完成' && /新Key生效后任务成功/.test(s3.conclusion) &&
          llm.chatCount === 3 && llm.chatAuth[2] === `Bearer ${NEW_KEY}`,
          `status=${s3.status} conclusion=${s3.conclusion} auth=${llm.chatAuth[2]}`);

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    log('ERROR:', (e && e.stack) || e);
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
    llmServer.close();
    await sleep(400);
    process.exit(exitCode);
  }
}

main();
