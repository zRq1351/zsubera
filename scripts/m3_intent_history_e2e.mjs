#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// New Tab intent bar: recent intents (localStorage) E2E:
//   - submitting an intent remembers it (localStorage, newest first, max 5)
//   - a fresh New Tab Page shows history chips + a 「重跑上次」 button
//   - clicking a chip fills the input; clicking 「重跑上次」 immediately
//     re-submits the newest intent without typing
//   - history survives across NTP tabs and is de-duplicated / newest-first
//
// Usage: node scripts/m3_intent_history_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m3_intent_history_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18861;
const LLM_PORT = 18862;
const DEBUG_PORT = 19561;
const TARGET_URL = `http://127.0.0.1:${SITE_PORT}/result.html`;

const log = (...args) => console.log('[m3-intent-history-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const RESULT_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>意图历史结果页</title></head>
<body><h1>意图历史结果页</h1><p>任务已导航到此页。</p></body></html>`;

function startSiteServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(RESULT_HTML);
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
        const userText = String(
            (messages.find((m) => m.role === 'user') || {}).content || '');
        if (toolMsgs.length === 0) {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-intent-history',
            object: 'chat.completion',
            choices: [{
              index: 0, finish_reason: 'tool_calls',
              message: {
                role: 'assistant', content: '',
                tool_calls: [{
                  id: 'call_open_0', type: 'function',
                  function: {name: 'open_url',
                             arguments: JSON.stringify({url: TARGET_URL})},
                }],
              },
            }],
          }));
          return;
        }
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({
          id: 'chatcmpl-intent-history',
          object: 'chat.completion',
          choices: [{index: 0, finish_reason: 'stop',
                     message: {role: 'assistant',
                               content: '意图任务完成：' + userText.slice(0, 30)}}],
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

const PROBE_BAR = `JSON.stringify((() => {
  const host = document.getElementById('zsubera-intent-bar');
  if (!host || !host.shadowRoot) return {present: false};
  const sh = host.shadowRoot;
  const input = sh.getElementById('zsubera-intent-input');
  const history = sh.getElementById('zsubera-intent-history');
  const rerun = sh.getElementById('zsubera-intent-rerun');
  const chips = Array.from(sh.querySelectorAll('#zsubera-intent-chips .chip')).map(
      (c) => ({text: (c.textContent || '').trim(), title: c.getAttribute('title') || ''}));
  return {
    present: true,
    inputValue: input ? input.value : null,
    historyHidden: history ? !!history.hidden : null,
    rerunHidden: rerun ? !!rerun.hidden : null,
    rerunText: rerun ? (rerun.textContent || '').trim() : '',
    chips,
    stored: (() => { try { return window.localStorage.getItem('zsubera.intentHistory.v1'); } catch (e) { return null; } })(),
  };
})())`;

async function openNtp() {
  const res = await fetch(
      `http://127.0.0.1:${DEBUG_PORT}/json/new?${encodeURIComponent('chrome://newtab/')}`,
      {method: 'PUT'});
  if (!res.ok) {
    throw new Error('failed to open NTP: ' + res.status);
  }
  const target = await res.json();
  await sleep(600);
  const cdp = new CdpConnection(target.webSocketDebuggerUrl);
  await cdp.open();
  await cdp.send('Runtime.enable').catch(() => {});
  let probe = null;
  for (let i = 0; i < 60; i++) {
    try {
      probe = JSON.parse(await cdp.evaluate(PROBE_BAR));
    } catch (e) {
      probe = {present: false};
    }
    if (probe && probe.present) {
      break;
    }
    await sleep(200);
  }
  return {id: target.id, cdp, probe};
}

async function waitNavigatedAway(id, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const list = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
    const t = list.find((x) => x.id === id);
    if (!t || !String(t.url).startsWith('chrome://newtab')) {
      return t ? t.url : 'closed';
    }
    await sleep(200);
  }
  return null;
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
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-intent-history-'));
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
    'chrome://newtab/',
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
  const opened = [];
  try {
    await waitForDebugger();
    const first = await openNtp();
    opened.push(first.cdp);
    if (!first.probe || !first.probe.present) {
      throw new Error('intent bar not present on first NTP');
    }

    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok), extra});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    check('a fresh profile has no intent history yet (row hidden)',
          first.probe.historyHidden === true &&
          first.probe.chips.length === 0 &&
          first.probe.rerunHidden === true,
          JSON.stringify(first.probe));

    // ---- Intent A on NTP #1 ----
    const INTENT_A = '历史意图A：打开本地示例结果页并告诉我标题';
    const INTENT_B = '历史意图B：再次打开示例结果页并总结';
    await first.cdp.evaluate(`(() => {
      const sh = document.getElementById('zsubera-intent-bar').shadowRoot;
      const input = sh.getElementById('zsubera-intent-input');
      input.value = ${JSON.stringify(INTENT_A)};
      input.dispatchEvent(new Event('input', {bubbles: true}));
      sh.getElementById('zsubera-intent-go').click();
      return true;
    })()`);
    const navA = await waitNavigatedAway(first.id);
    log('after intent A -> ' + navA);

    // ---- Fresh NTP #2: history should contain A; chip fills input ----
    const second = await openNtp();
    opened.push(second.cdp);
    const p2 = second.probe;
    log('NTP2 probe: ' + JSON.stringify(p2));
    check('a fresh New Tab shows a history chip for the submitted intent and a 重跑上次 button',
          p2.historyHidden === false && p2.rerunHidden === false &&
          p2.rerunText === '重跑上次' &&
          p2.chips.length === 1 && p2.chips[0].title === INTENT_A,
          JSON.stringify(p2));
    await second.cdp.evaluate(`(() => {
      const sh = document.getElementById('zsubera-intent-bar').shadowRoot;
      sh.querySelector('#zsubera-intent-chips .chip').click();
      return true;
    })()`);
    await sleep(150);
    const afterChip = JSON.parse(await second.cdp.evaluate(PROBE_BAR));
    check('clicking a history chip fills the intent input without submitting',
          afterChip.inputValue === INTENT_A &&
          (await waitNavigatedAway(second.id, 600)) === null,
          JSON.stringify({inputValue: afterChip.inputValue}));

    // ---- Submit intent B on NTP #2 ----
    await second.cdp.evaluate(`(() => {
      const sh = document.getElementById('zsubera-intent-bar').shadowRoot;
      const input = sh.getElementById('zsubera-intent-input');
      input.value = ${JSON.stringify(INTENT_B)};
      input.dispatchEvent(new Event('input', {bubbles: true}));
      sh.getElementById('zsubera-intent-go').click();
      return true;
    })()`);
    const navB = await waitNavigatedAway(second.id);
    log('after intent B -> ' + navB);

    // ---- Fresh NTP #3: newest-first [B, A]; 重跑上次 re-submits B ----
    const third = await openNtp();
    opened.push(third.cdp);
    const p3 = third.probe;
    log('NTP3 probe: ' + JSON.stringify(p3));
    check('history is newest-first and keeps both intents (persisted in localStorage)',
          p3.historyHidden === false && p3.chips.length === 2 &&
          p3.chips[0].title === INTENT_B && p3.chips[1].title === INTENT_A &&
          typeof p3.stored === 'string' &&
          p3.stored.indexOf(INTENT_B) >= 0 &&
          p3.stored.indexOf(INTENT_B) < p3.stored.indexOf(INTENT_A),
          JSON.stringify({chips: p3.chips, stored: p3.stored}));
    await third.cdp.evaluate(`(() => {
      const sh = document.getElementById('zsubera-intent-bar').shadowRoot;
      sh.getElementById('zsubera-intent-rerun').click();
      return true;
    })()`);
    const navRerun = await waitNavigatedAway(third.id);
    await sleep(500);
    const bMessages = calls.filter((c) => {
      const u = (c.messages || []).find((m) => m.role === 'user');
      return u && String(u.content) === INTENT_B;
    });
    log(`rerun -> ${navRerun}; LLM requests for intent B: ${bMessages.length}`);
    check('clicking 重跑上次 immediately re-submits the newest intent without typing',
          navRerun !== null && navRerun !== 'closed' &&
          navRerun.startsWith('http://127.0.0.1:' + SITE_PORT) &&
          bMessages.length >= 4,
          JSON.stringify({navRerun, bRequests: bMessages.length}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m3-intent-history-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    for (const c of opened) {
      try {
        c.close();
      } catch (e) {}
    }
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
