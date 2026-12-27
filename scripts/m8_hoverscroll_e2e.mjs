#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// hover + scroll tools E2E:
//   - hover(#trigger) reveals a CSS :hover submenu; click(#subItem) then works
//   - scroll(down, 900) actually scrolls the page and is reported in trace
//
// Usage: node scripts/m8_hoverscroll_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_hoverscroll_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18905;
const LLM_PORT = 18906;
const DEBUG_PORT = 19575;
const START_URL = `http://127.0.0.1:${SITE_PORT}/hover.html`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m8-hoverscroll-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>悬停滚动测试页</title>
<style>
  .sub { display: none; }
  .menu:hover .sub { display: block; }
</style></head>
<body><h1>悬停滚动测试页</h1>
<div class="menu">
  <button id="trigger">菜单</button>
  <div class="sub"><button id="subItem" onclick="document.getElementById('out').textContent='子菜单已点击'">子菜单项</button></div>
</div>
<div id="out">未点击</div>
<div style="height:2400px"></div>
<div id="bottom">底部内容</div>
</body></html>`;

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(HTML);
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
        const toolMsgs = messages.filter((m) => m.role === 'tool');
        const reply = (msg) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-hs', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop',
                                             message: msg}]}));
        };
        const call = (id, name, args) => ({
          role: 'assistant', content: '',
          tool_calls: [{id, type: 'function', function: {name, arguments: JSON.stringify(args)}}],
        });
        if (toolMsgs.length === 0) return reply(call('h1', 'hover', {selector: '#trigger'}));
        if (toolMsgs.length === 1) return reply(call('h2', 'click', {selector: '#subItem'}));
        if (toolMsgs.length === 2) return reply(call('h3', 'scroll', {direction: 'down', amount: 900}));
        reply({role: 'assistant', content: '悬停与滚动测试完成：已点击子菜单并向下滚动。'});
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
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    startDisabled: !!document.querySelector('#start').disabled,
    traces: Array.from(document.querySelectorAll('#trace li')).map((li) => (li.textContent || '').trim()),
  };
})()`;

async function waitFor(cdp, pred, timeoutMs = 20000, stepMs = 150) {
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-hoverscroll-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  log('launching chrome with profile', userDataDir);
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, START_URL,
  ], {
    env: {
      ...env,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'e2e-test-key', ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
      ZSUBERA_NO_SHELL_OPEN: '1',
    },
    stdio: 'ignore',
  });
  let exitCode = 1;
  const cds = [];
  try {
    await waitDebug();
    let pageTarget = null;
    for (let i = 0; i < 60; i++) {
      pageTarget = (await listTargets()).find((t) => t.url.startsWith(START_URL));
      if (pageTarget) break;
      await sleep(250);
    }
    if (!pageTarget) throw new Error('page target not found');
    const page = new Cdp(pageTarget.webSocketDebuggerUrl);
    await page.open();
    cds.push(page);
    for (let i = 0; i < 40; i++) {
      if (await page.ev('document.readyState === "complete"')) break;
      await sleep(150);
    }
    const tabRes = await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'});
    const tab = await tabRes.json();
    await sleep(700);
    const ac = new Cdp(tab.webSocketDebuggerUrl);
    await ac.open();
    cds.push(ac);
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await ac.ev(`Boolean(document.querySelector('#intent')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('agent UI not ready');

    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    await ac.ev(`(() => {
      const el = document.querySelector('#intent');
      el.value = '悬停滚动任务：悬停菜单并点击子菜单项，然后向下滚动';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#start').click();
      return true;
    })()`);
    const snap = await waitFor(ac, (s) => s.status === '已完成' && s.startDisabled === false);
    check('task using hover + click + scroll completes',
          snap.status === '已完成' && snap.conclusion.includes('悬停与滚动测试完成'),
          JSON.stringify({status: snap.status}));

    const out = await page.ev(`document.querySelector('#out').textContent`);
    check('hover reveals the :hover submenu so the follow-up click succeeds',
          out === '子菜单已点击', JSON.stringify({out}));

    const scrollY = await page.ev('window.scrollY');
    check('scroll(down, 900) actually scrolls the page', scrollY >= 800,
          JSON.stringify({scrollY}));

    const lastCall = calls.length ? calls[calls.length - 1] : {messages: []};
    const tools = (lastCall.messages || []).filter((m) => m.role === 'tool').map((m) => String(m.content || ''));
    const hoverResult = tools.find((t) => t.includes('"hovered"')) || tools[0] || '';
    const scrollResult = tools.find((t) => t.includes('"scroll_y"')) || '';
    log('hover tool result: ' + hoverResult.slice(0, 300));
    check('hover result reports hovered/tag and scroll result reports scroll_y/moved',
          hoverResult.includes('"hovered":true') && hoverResult.includes('"tag":"button"') &&
          scrollResult.includes('"direction":"down"') && scrollResult.includes('"moved":true'),
          JSON.stringify({hover: hoverResult.slice(0, 160), scroll: scrollResult.slice(0, 160)}));

    check('trace records hover and scroll actions',
          snap.traces.some((t) => t.includes('hover') && t.includes('#trigger')) &&
          snap.traces.some((t) => t.includes('scroll') && t.includes('down')),
          JSON.stringify(snap.traces.filter((t) => t.includes('hover') || t.includes('scroll')).slice(0, 3)));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m8-hoverscroll-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    for (const c of cds) { try { c.close(); } catch (e) {} }
    try { chrome.kill(); } catch (e) {}
    site.close();
    llm.close();
    await sleep(600);
    try { fs.rmSync(userDataDir, {recursive: true, force: true, maxRetries: 3}); } catch (e) {}
  }
  process.exit(exitCode);
}

main();
