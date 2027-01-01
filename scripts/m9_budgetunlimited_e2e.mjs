#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Execution budget unlimited mode E2E (0.30.8):
//   - settings budget panel exposes #budget-unlimited (default unchecked)
//   - with a finite 4-step budget, a tool-looping task fails at step 4
//   - checking 无限模式 and saving disables the three inputs, persists across
//     reload, and lets the same tool-loop survive 7 steps and finish with
//     「模型步数 7/不限」 and no step/time/token limit failure
//   - unchecking restores the previously saved numeric limits (4 / 300 / 0)
//     and the finite step limit is enforced again
//
// Usage: node scripts/m9_budgetunlimited_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m9_budgetunlimited_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18933;
const LLM_PORT = 18934;
const DEBUG_PORT = 19663;
const START_URL = `http://127.0.0.1:${SITE_PORT}/start.html`;

const log = (...args) => console.log('[m9-budgetunlimited-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const START_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>无限预算测试页</title></head>
<body><h1>无限预算测试页</h1><p>用于验证执行预算无限模式。</p></body></html>`;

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
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        let parsed = {};
        try { parsed = JSON.parse(body); } catch (e) {}
        calls.push(parsed);
        const messages = parsed.messages || [];
        const toolMsgs = messages.filter((m) => m.role === 'tool');
        const userText = messages.filter((m) => m.role === 'user')
                             .map((m) => String(m.content || '')).join('\n');
        const respond = (message, finishReason) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-m9-budgetunlimited',
            object: 'chat.completion',
            choices: [{index: 0, message, finish_reason: finishReason}],
          }));
        };
        const callReadPage = () => respond(
            {
              role: 'assistant',
              content: '',
              tool_calls: [{
                id: 'call_read_' + toolMsgs.length,
                type: 'function',
                function: {name: 'read_page', arguments: '{}'},
              }],
            },
            'tool_calls');

        if (userText.includes('无限模式任务')) {
          if (toolMsgs.length < 6) {
            callReadPage();
            return;
          }
          respond({role: 'assistant', content: '无限模式完成'}, 'stop');
          return;
        }
        // 限步任务：一直读取页面，直到触发步数上限。
        callReadPage();
      });
    });
    server.listen(LLM_PORT, '127.0.0.1', () => resolve({server, calls}));
  });
}

async function waitForDebugger() {
  for (let i = 0; i < 80; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
      if (res.ok) return;
    } catch (e) {}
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
      this.ws.addEventListener('error', () => reject(new Error('ws error')), {once: true});
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const {resolve, reject} = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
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
  close() { this.ws.close(); }
}

const READ_STATE = `(() => {
  const status = (document.querySelector('#status') || {}).textContent || '';
  const conclusion = (document.querySelector('#conclusion') || {}).textContent || '';
  const error = (document.querySelector('#error-line') || {}).textContent || '';
  const budgetRow = document.querySelector('#budget-row');
  const traceItems = Array.from(document.querySelectorAll('#trace li')).map(li => ({
    kind: (li.querySelector('.kind') || {}).textContent || '',
    title: (li.querySelector('summary span:last-child') || {}).textContent || '',
  }));
  const errorItems = Array.from(document.querySelectorAll('#trace li.error'))
      .map(li => li.textContent || '');
  const u = document.querySelector('#budget-unlimited');
  return {
    status, conclusion, error, errorItems, traceItems,
    budget: {
      shown: budgetRow ? !budgetRow.hidden : false,
      text: (document.querySelector('#budget-text') || {}).textContent || '',
    },
    settings: {
      maxSteps: (document.querySelector('#budget-max-steps') || {}).value || '',
      maxSeconds: (document.querySelector('#budget-max-seconds') || {}).value || '',
      maxTokens: (document.querySelector('#budget-max-tokens') || {}).value || '',
      unlimited: u ? Boolean(u.checked) : null,
      stepsDisabled: Boolean((document.querySelector('#budget-max-steps') || {}).disabled),
      secondsDisabled: Boolean((document.querySelector('#budget-max-seconds') || {}).disabled),
      tokensDisabled: Boolean((document.querySelector('#budget-max-tokens') || {}).disabled),
      status: (document.querySelector('#budget-status') || {}).textContent || '',
    },
  };
})()`;

async function saveBudgetSteps(cdp, value) {
  await cdp.evaluate(`(() => {
    document.querySelector('#tab-settings').click();
    const u = document.querySelector('#budget-unlimited');
    if (u.checked) {
      u.checked = false;
      u.dispatchEvent(new Event('change', {bubbles: true}));
    }
    const el = document.querySelector('#budget-max-steps');
    el.value = ${JSON.stringify(String(value))};
    el.dispatchEvent(new Event('input', {bubbles: true}));
    document.querySelector('#budget-save').click();
    return true;
  })()`);
  for (let i = 0; i < 40; i++) {
    await sleep(200);
    const snap = await cdp.evaluate(READ_STATE);
    if (snap.settings.status === '预算已保存') break;
  }
  await sleep(400);
  return (await cdp.evaluate(READ_STATE)).settings;
}

async function setUnlimited(cdp, checked) {
  await cdp.evaluate(`(() => {
    document.querySelector('#tab-settings').click();
    const u = document.querySelector('#budget-unlimited');
    u.checked = ${checked ? 'true' : 'false'};
    u.dispatchEvent(new Event('change', {bubbles: true}));
    document.querySelector('#budget-save').click();
    return true;
  })()`);
  for (let i = 0; i < 40; i++) {
    await sleep(200);
    const snap = await cdp.evaluate(READ_STATE);
    if (snap.settings.status === '预算已保存') break;
  }
  await sleep(400);
  return (await cdp.evaluate(READ_STATE)).settings;
}

async function runTask(cdp, intent) {
  await cdp.evaluate(`(() => {
    document.querySelector('#tab-task').click();
    const el = document.querySelector('#intent');
    el.value = ${JSON.stringify(intent)};
    el.dispatchEvent(new Event('input', {bubbles: true}));
    document.querySelector('#start').click();
    return true;
  })()`);
  let snap = null;
  for (let i = 0; i < 240; i++) {
    await sleep(200);
    snap = await cdp.evaluate(READ_STATE);
    if (snap.status === '已完成' || snap.status === '失败' || snap.status === '已取消') {
      await sleep(600);
      snap = await cdp.evaluate(READ_STATE);
      break;
    }
  }
  log(`status=${snap.status} budget=${snap.budget.text}`);
  return snap;
}

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found: ' + CHROME);
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found: ' + AGENTD);
  const siteServer = await startSiteServer();
  const {server: llmServer, calls} = await startFakeLlm();
  const userDataDir = (() => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m9-budgetunlimited-'));
    process.on('exit', () => {
      try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {}
    });
    return d;
  })();

  log('launching chrome with profile', userDataDir);
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, START_URL,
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

  let exitCode = 1;
  let cdp = null;
  try {
    await waitForDebugger();
    const targetRes = await fetch(
        `http://127.0.0.1:${DEBUG_PORT}/json/new?` +
        encodeURIComponent('chrome://agent/'),
        {method: 'PUT'});
    if (!targetRes.ok) throw new Error('failed to open chrome://agent tab: ' + targetRes.status);
    const target = await targetRes.json();
    await sleep(800);
    cdp = new CdpConnection(target.webSocketDebuggerUrl);
    await cdp.open();
    await cdp.send('Runtime.enable');
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await cdp.evaluate(
          `Boolean(document.querySelector('#intent')) && ` +
          `Boolean(document.querySelector('#budget-unlimited')) && ` +
          `typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(500);
    }
    if (!ready) throw new Error('chrome://agent WebUI did not become ready');

    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok), extra});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    // 1) Default: unlimited checkbox exists, unchecked, inputs enabled.
    await cdp.evaluate(`(() => { document.querySelector('#tab-settings').click(); return true; })()`);
    await sleep(600);
    const defaults = (await cdp.evaluate(READ_STATE)).settings;
    check('执行预算 panel shows an unchecked 无限模式 switch with inputs enabled by default',
          defaults.unlimited === false && defaults.stepsDisabled === false &&
          defaults.secondsDisabled === false && defaults.tokensDisabled === false &&
          defaults.maxSteps === '14' && defaults.maxSeconds === '300',
          JSON.stringify(defaults));

    // 2) Finite 4-step budget still fails a tool-looping task at 4 steps.
    const saved4 = await saveBudgetSteps(cdp, 4);
    const callsBefore1 = calls.length;
    const t1 = await runTask(cdp, '限步任务：一直读取页面直到被步数限制');
    check('finite budget still enforces the 4-step limit before enabling unlimited mode',
          saved4.maxSteps === '4' && saved4.unlimited === false &&
          t1.status === '失败' &&
          t1.errorItems.some((t) => /超过单任务最大模型步数限制（4 步）/.test(t)) &&
          t1.traceItems.filter((t) => t.kind === 'action' && t.title === 'read_page').length === 4 &&
          calls.length - callsBefore1 === 4,
          JSON.stringify({steps: saved4.maxSteps, status: t1.status,
                          llmCalls: calls.length - callsBefore1, errors: t1.errorItems}));

    // 3) Enable unlimited: inputs disabled, saved, persists across reload,
    //    stored numeric values kept.
    const unlimitedOn = await setUnlimited(cdp, true);
    check('enabling 无限模式 saves, disables the three budget inputs and keeps stored numbers',
          unlimitedOn.status === '预算已保存' && unlimitedOn.unlimited === true &&
          unlimitedOn.stepsDisabled === true && unlimitedOn.secondsDisabled === true &&
          unlimitedOn.tokensDisabled === true && unlimitedOn.maxSteps === '4' &&
          unlimitedOn.maxSeconds === '300' && unlimitedOn.maxTokens === '0',
          JSON.stringify(unlimitedOn));

    await cdp.send('Page.reload', {});
    await sleep(1500);
    for (let i = 0; i < 40; i++) {
      if (await cdp.evaluate(`Boolean(document.querySelector('#budget-unlimited')) && ` +
                             `Boolean(document.querySelector('#view-settings'))`)) break;
      await sleep(300);
    }
    await cdp.evaluate(`(() => { document.querySelector('#tab-settings').click(); return true; })()`);
    await sleep(600);
    const afterReload = (await cdp.evaluate(READ_STATE)).settings;
    check('无限模式 persists after reload and the inputs stay disabled',
          afterReload.unlimited === true && afterReload.stepsDisabled === true &&
          afterReload.secondsDisabled === true && afterReload.tokensDisabled === true &&
          afterReload.maxSteps === '4',
          JSON.stringify(afterReload));

    // 4) Unlimited task: survives 7 model turns (6 tool calls) and finishes
    //    with 模型步数 7/不限 (no step/time/token limit failure).
    const callsBefore2 = calls.length;
    const t2 = await runTask(cdp, '无限模式任务：连续读取页面后总结');
    const t2Calls = calls.slice(callsBefore2);
    check('unlimited task completes after 7 steps (beyond the saved 4-step limit) with 模型步数 7/不限',
          t2.status === '已完成' && /无限模式完成/.test(t2.conclusion) &&
          t2Calls.length === 7 &&
          t2.traceItems.filter((t) => t.kind === 'action' && t.title === 'read_page').length === 6 &&
          t2.budget.shown && /模型步数 7\/不限/.test(t2.budget.text) &&
          !t2.traceItems.some((t) => t.kind === 'budget') &&
          !t2.errorItems.some((t) => /预算|最长运行时间/.test(t)),
          JSON.stringify({status: t2.status, conclusion: t2.conclusion,
                          llmCalls: t2Calls.length, budget: t2.budget.text}));

    // 5) Disable unlimited: restores 4 / 300 / 0 and enables inputs again.
    const unlimitedOff = await setUnlimited(cdp, false);
    check('disabling 无限模式 restores the saved 4 / 300 / 0 limits and re-enables inputs',
          unlimitedOff.status === '预算已保存' && unlimitedOff.unlimited === false &&
          unlimitedOff.stepsDisabled === false && unlimitedOff.secondsDisabled === false &&
          unlimitedOff.tokensDisabled === false && unlimitedOff.maxSteps === '4' &&
          unlimitedOff.maxSeconds === '300' && unlimitedOff.maxTokens === '0',
          JSON.stringify(unlimitedOff));

    // 6) Finite limit enforced again after turning the mode off.
    const t3 = await runTask(cdp, '限步任务二：关闭无限模式后再次触发步数上限');
    check('after turning 无限模式 off the 4-step limit fails the looping task again',
          t3.status === '失败' &&
          t3.errorItems.some((t) => /超过单任务最大模型步数限制（4 步）/.test(t)) &&
          t3.traceItems.filter((t) => t.kind === 'action' && t.title === 'read_page').length === 4,
          JSON.stringify({status: t3.status, errors: t3.errorItems}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m9-budgetunlimited-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    try { if (cdp) cdp.close(); } catch (e) {}
    try { chrome.kill(); } catch (e) {}
    siteServer.close();
    llmServer.close();
    await sleep(500);
  }
  process.exit(exitCode);
}

main();
