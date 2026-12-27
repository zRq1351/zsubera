#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// M4 mid-task steering end-to-end test:
//   - while a task is running, the agent panel shows the "补充指令" row
//   - sending a steering instruction records a trace entry immediately
//   - the instruction is buffered and flushed as a user message at the start
//     of the next model turn (never in the middle of a tool-call batch)
//   - the model follows the steered instruction (fills 无糖 instead of the
//     original plan), with the normal same-site preview/audit still applied
//   - the steering row disappears when the task finishes
//
// Usage: node scripts/m4_steer_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m4_steer_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18805;
const LLM_PORT = 18806;
const DEBUG_PORT = 19539;
const START_URL = `http://127.0.0.1:${SITE_PORT}/start.html`;

const log = (...args) => console.log('[m4-steer-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const START_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>M4 补充指令测试页</title></head>
<body>
<h1>M4 补充指令测试页</h1>
<input id="q" placeholder="输入搜索词">
<button id="go" type="button">提交</button>
<div id="out">未提交</div>
<script>
  document.getElementById('go').onclick = function() {
    document.getElementById('out').textContent =
        '已提交:' + document.getElementById('q').value;
  };
</script>
</body></html>`;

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
        const toolMsgs = messages.filter((m) => m.role === 'tool');
        const userMsgs = messages.filter((m) => m.role === 'user');
        const respond = (message, finishReason) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-m4-steer',
            object: 'chat.completion',
            choices: [{index: 0, message, finish_reason: finishReason}],
          }));
        };
        const callTool = (name, args) => respond(
            {
              role: 'assistant',
              content: '',
              tool_calls: [{
                id: `call_${name}_${toolMsgs.length}`,
                type: 'function',
                function: {name, arguments: JSON.stringify(args || {})},
              }],
            },
            'tool_calls');

        if (toolMsgs.length === 0) {
          // Hold the task in a polling wait so the user has a window to steer.
          callTool('wait_for', {selector: '#never', timeout_ms: 3000});
          return;
        }
        if (toolMsgs.length === 1) {
          // The steered instruction must be a user message by now.
          const steered = userMsgs.some(
              (m, i) => i > 0 && /无糖/.test(String(m.content || '')));
          if (!steered) {
            respond({role: 'assistant', content: '未收到补充指令'}, 'stop');
            return;
          }
          callTool('fill', {selector: '#q', value: '无糖'});
          return;
        }
        respond({role: 'assistant', content: '已按补充要求填写无糖'}, 'stop');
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

async function findPageTarget() {
  const list = await (await fetch(
      `http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
  return list.find((x) =>
      x.type === 'page' && x.url.startsWith(`http://127.0.0.1:${SITE_PORT}/`));
}

async function evalOnPage(expr) {
  const target = await findPageTarget();
  if (!target) {
    return null;
  }
  const pageCdp = new CdpConnection(target.webSocketDebuggerUrl);
  await pageCdp.open();
  try {
    return await pageCdp.evaluate(expr);
  } finally {
    pageCdp.close();
  }
}

const READ_STATE = `(() => {
  const status = (document.querySelector('#status') || {}).textContent || '';
  const conclusion = (document.querySelector('#conclusion') || {}).textContent || '';
  const card = document.querySelector('#conclusion-card');
  const steerRow = document.querySelector('#steer-row');
  const traceItems = Array.from(document.querySelectorAll('#trace li')).map(li => ({
    kind: (li.querySelector('.kind') || {}).textContent || '',
    title: (li.querySelector('summary span:last-child') || {}).textContent || '',
    detail: (li.querySelector('pre') || {}).textContent || '',
  }));
  const auditItems = Array.from(document.querySelectorAll('#audit > li')).map(li => ({
    summary: (li.querySelector('summary') || {}).textContent || '',
    body: (li.querySelector('pre') || {}).textContent || '',
  }));
  return {
    status, conclusion, conclusionShown: card ? !card.hidden : false,
    traceItems, auditItems,
    steer: {
      visible: steerRow ? !steerRow.hidden : false,
      value: (document.querySelector('#steer-input') || {}).value || '',
      status: (document.querySelector('#steer-status') || {}).textContent || '',
    },
  };
})()`;

async function main() {
  if (!fs.existsSync(CHROME)) {
    throw new Error('chrome.exe not found: ' + CHROME);
  }
  if (!fs.existsSync(AGENTD)) {
    throw new Error('agentd.exe not found: ' + AGENTD);
  }
  const siteServer = await startSiteServer();
  const {server: llmServer, calls} = await startFakeLlm();
  const userDataDir = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m4-steer-')); process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} }); return d; })();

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
    if (!targetRes.ok) {
      throw new Error('failed to open chrome://agent tab: ' + targetRes.status);
    }
    const target = await targetRes.json();
    await sleep(800);
    cdp = new CdpConnection(target.webSocketDebuggerUrl);
    await cdp.open();
    await cdp.send('Runtime.enable');
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await cdp.evaluate(
          `Boolean(document.querySelector('#intent')) && ` +
          `Boolean(document.querySelector('#steer-input')) && ` +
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

    const before = await cdp.evaluate(READ_STATE);
    check('steer row is hidden while idle', !before.steer.visible,
          JSON.stringify(before.steer));

    await cdp.evaluate(`(() => {
      document.querySelector('#tab-task').click();
      const el = document.querySelector('#intent');
      el.value = '帮我填写搜索词';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#start').click();
      return true;
    })()`);

    // Wait until the first tool (wait_for) is actually executing, then steer.
    let snap = null;
    let steerVisible = false;
    let sent = false;
    for (let i = 0; i < 250; i++) {
      await sleep(100);
      snap = await cdp.evaluate(READ_STATE);
      if (snap.steer.visible) {
        steerVisible = true;
      }
      const waiting = snap.traceItems.some(
          (t) => t.kind === 'action' && t.title === 'wait_for');
      if (waiting && !sent) {
        await cdp.evaluate(`(() => {
          const el = document.querySelector('#steer-input');
          el.focus();
          el.value = '只保留无糖款';
          el.dispatchEvent(new Event('input', {bubbles: true}));
          document.querySelector('#steer-send').click();
          return true;
        })()`);
        sent = true;
        const afterSend = await cdp.evaluate(READ_STATE);
        check('sending a steering instruction shows immediate UI feedback',
              afterSend.steer.status.includes('已发送') &&
              afterSend.steer.value === '',
              JSON.stringify(afterSend.steer));
        continue;
      }
      if (sent && (snap.status === '已完成' || snap.status === '失败' ||
          snap.status === '已取消')) {
        break;
      }
    }
    log(`status=${snap.status} conclusion=${(snap.conclusion || '').slice(0, 60)}`);
    log(`trace=${snap.traceItems.map((t) => `${t.kind}:${t.title}`).join(' | ')}`);
    log(`audit=${snap.auditItems.map((a) => a.summary).join(' | ')}`);

    check('steer row becomes visible while the task is running',
          steerVisible && sent);

    // ---- Model request shape: steer is a user message flushed after tool ----
    const finalMsgs = (calls.length ?
        (calls[calls.length - 1].messages || []) : []);
    const steerIndex = finalMsgs.findIndex(
        (m) => m.role === 'user' && /补充指令/.test(String(m.content || '')) &&
            /只保留无糖款/.test(String(m.content || '')));
    const roles = finalMsgs.map((m) => m.role);
    check('steer is delivered to the model as a user message on the next turn',
          steerIndex > 1 && calls.length >= 2,
          JSON.stringify({steerIndex, roles}));
    // Tool-call protocol check: every 'tool' message must directly follow an
    // assistant tool_calls message or another tool message.
    let protocolOk = true;
    for (let i = 0; i < finalMsgs.length; i++) {
      if (finalMsgs[i].role !== 'tool') {
        continue;
      }
      let j = i - 1;
      while (j >= 0 && finalMsgs[j].role === 'tool') {
        j--;
      }
      if (j < 0 || finalMsgs[j].role !== 'assistant' ||
          !Array.isArray(finalMsgs[j].tool_calls)) {
        protocolOk = false;
      }
    }
    check('conversation stays valid: steer never splits tool_calls from its results',
          protocolOk && steerIndex > roles.indexOf('tool'),
          JSON.stringify(roles));

    // ---- The model followed the steer and the normal guardrails still ran ----
    const pageState = JSON.parse(await evalOnPage(
        `JSON.stringify({q: document.querySelector('#q').value})`));
    const audit = snap.auditItems.map((a) => JSON.parse(a.body));
    const fill = audit.find((r) => r.type === 'fill');
    check('model follows the steered instruction (fills 无糖)',
          snap.status === '已完成' &&
          /已按补充要求填写无糖/.test(snap.conclusion) &&
          pageState.q === '无糖',
          JSON.stringify({q: pageState.q, conclusion: snap.conclusion}));
    check('steered write still goes through preview + audit (same-site system consent)',
          Boolean(fill) && fill.decision === 'allow' &&
          fill.risk === 'write_same_site' && fill.consent &&
          fill.consent.by === 'system',
          JSON.stringify(fill ?
              [fill.type, fill.risk, fill.decision, fill.consent &&
                  fill.consent.by] : null));

    // ---- Trace & UI cleanup ----
    check('trace records the user steering instruction',
          snap.traceItems.some((t) => t.kind === 'steer' &&
              /用户补充指令/.test(t.title) && /只保留无糖款/.test(t.detail)),
          JSON.stringify(snap.traceItems.filter((t) => t.kind === 'steer')));
    const done = await cdp.evaluate(READ_STATE);
    check('steer row is hidden again after the task finishes',
          !done.steer.visible && done.steer.status === '',
          JSON.stringify(done.steer));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m4-steer-e2e] ERROR', e);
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
