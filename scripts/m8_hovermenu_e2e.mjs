#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Animated hover-menu / duplicate-selector E2E:
//   - page keeps a hidden clone of the menu before the live menu; a selector
//     like li[data-value="16"] must resolve the visible node, not the clone
//   - the live hover menu slides in with a 300ms transform transition; hover
//     waits for the transition and click re-resolves coordinates after
//     activation, so the click lands on 360P instead of the shifted 720P row
//
// Usage: node scripts/m8_hovermenu_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_hovermenu_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18915;
const LLM_PORT = 18916;
const DEBUG_PORT = 19585;
const START_URL = `http://127.0.0.1:${SITE_PORT}/quality.html`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m8-hovermenu-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>画质菜单回归页</title>
<style>
  body { margin: 0; font-family: sans-serif; }
  .wrap { position: absolute; left: 40px; top: 60px; width: 240px; }
  #trigger { width: 220px; height: 40px; }
  .menu { display: none; position: absolute; left: 0; top: 44px; width: 220px;
          margin: 0; padding: 0; list-style: none; background: #fff;
          border: 1px solid #ccc; box-sizing: border-box; }
  .wrap:hover .menu.live { display: block; }
  .wrap:hover .menu.live { animation: slideIn 300ms ease-out forwards; }
  @keyframes slideIn { from { transform: translateY(-36px); } to { transform: translateY(0); } }
  .menu li { height: 36px; line-height: 36px; padding: 0 12px; cursor: pointer; }
</style></head>
<body>
<div class="wrap" id="wrap">
  <button id="trigger">1080P 高清 自动</button>
  <!-- hidden clone before the live menu (selector must skip this one) -->
  <ul class="menu clone" style="display:none">
    <li class="q" data-value="16">360P 流畅</li>
  </ul>
  <ul class="menu live" id="qmenu">
    <li class="q" data-value="64" onclick="pick('64','720P 准高清')">720P 准高清</li>
    <li class="q" data-value="16" onclick="pick('16','360P 流畅')">360P 流畅</li>
  </ul>
</div>
<div id="quality" style="position:absolute;left:40px;top:260px">当前 1080P 高清</div>
<div id="clicks" style="position:absolute;left:40px;top:300px"></div>
<script>
  window.__picked = [];
  function pick(v, label) {
    window.__picked.push(v);
    document.getElementById('quality').textContent = '当前 ' + label;
    document.getElementById('clicks').textContent = '已选 ' + window.__picked.join(',');
  }
</script>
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
          res.end(JSON.stringify({id: 'cmpl-hm', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop',
                                             message: msg}]}));
        };
        const call = (id, name, args) => ({
          role: 'assistant', content: '',
          tool_calls: [{id, type: 'function', function: {name, arguments: JSON.stringify(args)}}],
        });
        if (toolMsgs.length === 0) return reply(call('q1', 'hover', {selector: '#trigger'}));
        if (toolMsgs.length === 1) return reply(call('q2', 'click', {selector: 'li[data-value="16"]'}));
        reply({role: 'assistant', content: '画质切换完成：已选择 360P 流畅。'});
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-hovermenu-'));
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
      el.value = '把视频画质切换到 360P 流畅';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#start').click();
      return true;
    })()`);
    const snap = await waitFor(ac, (s) => s.status === '已完成' && s.startDisabled === false);
    check('task using animated hover menu completes',
          snap.status === '已完成' && snap.conclusion.includes('360P'),
          JSON.stringify({status: snap.status, conclusion: String(snap.conclusion || '').slice(0, 80)}));

    const state = await page.ev(`({
      quality: document.querySelector('#quality').textContent,
      picked: window.__picked || [],
      clicks: document.querySelector('#clicks').textContent,
      visibleMenu: (() => {
        const el = document.querySelector('#qmenu');
        const cs = getComputedStyle(el);
        return {display: cs.display, transform: cs.transform, visibility: cs.visibility};
      })(),
      visibleItems: Array.from(document.querySelectorAll('li[data-value="16"]')).map((el) => ({
        hiddenClone: el.closest('.clone') !== null,
        w: el.getBoundingClientRect().width,
        h: el.getBoundingClientRect().height,
        display: getComputedStyle(el.parentElement).display,
      })),
    })`);
    check('click selects 360P (value 16), not the shifted 720P row',
          state.quality === '当前 360P 流畅' && state.picked.length === 1 && state.picked[0] === '16',
          JSON.stringify({quality: state.quality, picked: state.picked, clicks: state.clicks}));
    check('hover menu finished its slide-in transition',
          state.visibleMenu.display === 'block' &&
          (state.visibleMenu.transform === 'none' || state.visibleMenu.transform === 'matrix(1, 0, 0, 1, 0, 0)'),
          JSON.stringify(state.visibleMenu));

    const lastCall = calls.length ? calls[calls.length - 1] : {messages: []};
    const tools = (lastCall.messages || []).filter((m) => m.role === 'tool').map((m) => String(m.content || ''));
    const clickResult = tools.find((t) => t.includes('"clicked"')) || '';
    check('click resolves the visible duplicate menu item instead of reporting not visible',
          clickResult.includes('"clicked":true') && !clickResult.includes('not visible') &&
          clickResult.includes('360P'),
          JSON.stringify({click: clickResult.slice(0, 200), visibleItems: state.visibleItems}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m8-hovermenu-e2e] ERROR', e);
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
