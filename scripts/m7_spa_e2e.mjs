#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// M7 E2E: SPA (hash-route) clicks must wait for the new view to render.
//
// A single-page app changes location.hash first and renders the new view
// asynchronously (~900ms). click() must not snapshot the old/empty page under
// the new URL: the tool result handed to the model has to contain the new
// announcement text and report navigated=true.
//
// Usage: node scripts/m7_spa_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m7_spa_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18891;
const LLM_PORT = 18892;
const DEBUG_PORT = 19571;
const START_URL = `http://127.0.0.1:${SITE_PORT}/spa.html`;
const INTENT = '看看游戏公告中心的最新公告';
const NEW_TEXT = '12月24日更新公告：本次更新调整了平衡性，并开启周末活动。';
const OLD_TEXT = '12月17日更新公告：旧版本内容，仅用于版本对比。';

const log = (...args) => console.log('[m7-spa-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const SPA_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>游戏公告中心</title></head>
<body>
<h1>游戏公告中心</h1>
<nav id="list">
  <a href="#/news/2" id="newest">12月24日更新公告</a>
  <a href="#/news/1" id="older">12月17日更新公告</a>
</nav>
<div id="view">请选择公告</div>
<script>
  var PAGES = {
    '/news/2': ${JSON.stringify(NEW_TEXT)},
    '/news/1': ${JSON.stringify(OLD_TEXT)}
  };
  function render() {
    var hash = location.hash || '#/index';
    var view = document.getElementById('view');
    if (hash === '#/index' || hash === '') {
      view.textContent = '请选择公告';
      return;
    }
    view.textContent = '加载中…';
    setTimeout(function() {
      view.textContent = PAGES[hash.replace('#', '')] || '未找到公告';
    }, 900);
  }
  window.addEventListener('hashchange', render);
  render();
</script>
</body></html>`;

function startSiteServer() {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://x').pathname;
    if (pathname === '/spa.html' || pathname === '/') {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(SPA_HTML);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  return new Promise((resolve) => {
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
        const parsed = JSON.parse(body);
        calls.push(parsed);
        const messages = parsed.messages || [];
        const toolMsgs = messages.filter((m) => m.role === 'tool');
        const last = toolMsgs.length ?
            String(toolMsgs[toolMsgs.length - 1].content || '') : '';
        const call = (id, name, args) => ({
          role: 'assistant',
          content: '',
          tool_calls: [{
            id,
            type: 'function',
            function: {name, arguments: JSON.stringify(args)},
          }],
        });
        let message;
        if (toolMsgs.length === 0) {
          message = call('c_open', 'open_url', {url: START_URL});
        } else if (toolMsgs.length === 1) {
          message = call('c_click', 'click', {selector: '#newest'});
        } else {
          const gotNew = last.includes(NEW_TEXT);
          message = {
            role: 'assistant',
            content: gotNew ? `最新公告：${NEW_TEXT}` : '未读取到最新公告',
          };
        }
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({
          id: `chatcmpl-${calls.length}`,
          object: 'chat.completion',
          choices: [{
            index: 0,
            message,
            finish_reason: message.tool_calls ? 'tool_calls' : 'stop',
          }],
        }));
      });
    });
    server.listen(LLM_PORT, '127.0.0.1', () => resolve({server, calls}));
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

async function evalOnPage(expr) {
  const list = await (await fetch(
      `http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
  const target = list.find((x) =>
      x.type === 'page' && x.url.startsWith(`http://127.0.0.1:${SITE_PORT}/`));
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

async function main() {
  if (!fs.existsSync(CHROME)) {
    throw new Error('chrome.exe not found: ' + CHROME);
  }
  if (!fs.existsSync(AGENTD)) {
    throw new Error('agentd.exe not found: ' + AGENTD);
  }
  const siteServer = await startSiteServer();
  const {server: llmServer, calls: llmCalls} = await startFakeLlm();
  const userDataDir = (() => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m7-spa-'));
  process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} });
  return d;
})();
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

    await cdp.evaluate(`(() => {
      const el = document.querySelector('#intent');
      el.value = ${JSON.stringify(INTENT)};
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#start').click();
      return true;
    })()`);
    let status = '';
    let conclusion = '';
    for (let i = 0; i < 240; i++) {
      await sleep(250);
      try {
        const s = JSON.parse(await cdp.evaluate(`JSON.stringify({
          status: (document.querySelector('#status') || {}).textContent || '',
          conclusion: (document.querySelector('#conclusion') || {}).textContent || '',
        })`));
        status = (s.status || '').trim();
        conclusion = (s.conclusion || '').trim();
        if (status === '已完成' || status === '失败' || status === '已取消') {
          break;
        }
      } catch (e) {
        break;
      }
    }
    log('status =', status, 'conclusion =', conclusion);

    // The click tool result handed to the model on the third LLM request.
    const lastCall = llmCalls[llmCalls.length - 1] || {};
    const toolMsgs = (lastCall.messages || []).filter((m) => m.role === 'tool');
    const clickResult = toolMsgs.length ?
        String(toolMsgs[toolMsgs.length - 1].content || '') : '';
    log('click result head:', clickResult.slice(0, 260).replace(/\n/g, ' '));

    check('task finished', status === '已完成', `status=${status}`);
    check('conclusion reports the newest announcement',
          conclusion.includes(NEW_TEXT), conclusion);
    check('click tool result already contains the rendered SPA view',
          clickResult.includes(NEW_TEXT) && !clickResult.includes(OLD_TEXT),
          `len=${clickResult.length}`);
    check('click tool result reports navigated=true',
          /"navigated":\s*true/.test(clickResult), clickResult.slice(0, 120));

    const page = JSON.parse(await evalOnPage(`JSON.stringify({
      hash: location.hash,
      view: (document.getElementById('view') || {}).textContent || '',
    })`));
    log('page =', JSON.stringify(page));
    check('browser is on the newest announcement route with its content',
          page.hash === '#/news/2' && page.view === NEW_TEXT, JSON.stringify(page));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    log('ERROR:', e && e.stack || e);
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
    process.exit(exitCode);
  }
}

main();
