#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// New-tab awareness after click (target=_blank) E2E:
//   - clicking a target=_blank link reports `new_tabs` (index/url/title) in
//     the click tool result and records a trace entry
//   - the new tab is opened while the controlled tab stays on the old page
//
// Usage: node scripts/m8_newtab_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_newtab_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18901;
const LLM_PORT = 18902;
const DEBUG_PORT = 19573;
const BASE = `http://127.0.0.1:${SITE_PORT}`;
const START_URL = `${BASE}/index.html`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m8-newtab-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      if (req.url.includes('result.html')) {
        res.end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
                '<title>结果页面</title></head><body><h1>结果页面</h1><p>这是新标签页中的结果。</p></body></html>');
      } else {
        res.end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
                '<title>入口页面</title></head><body><h1>入口页面</h1>' +
                `<a id="ext" href="${BASE}/result.html" target="_blank">在新标签页打开结果</a></body></html>`);
      }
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
          res.end(JSON.stringify({id: 'cmpl-newtab', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop',
                                             message: msg}]}));
        };
        if (toolMsgs.length === 0) {
          return reply({role: 'assistant', content: '',
                        tool_calls: [{id: 'c_ext', type: 'function',
                                      function: {name: 'click', arguments: JSON.stringify({selector: '#ext'})}}]});
        }
        reply({role: 'assistant', content: '新标签页已打开：结果页面。'});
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
    traceTitles: Array.from(document.querySelectorAll('#trace li')).map((li) => (li.textContent || '').trim()),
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-newtab-'));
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
    for (let i = 0; i < 60; i++) {
      if ((await listTargets()).some((t) => t.url.startsWith(START_URL))) break;
      await sleep(250);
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

    const INTENT = '新标签任务：点击「在新标签页打开结果」';
    await ac.ev(`(() => {
      const el = document.querySelector('#intent');
      el.value = ${JSON.stringify(INTENT)};
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#start').click();
      return true;
    })()`);
    const snap = await waitFor(ac, (s) => s.status === '已完成' && s.startDisabled === false);
    check('task clicking a target=_blank link completes',
          snap.status === '已完成' && snap.conclusion.includes('新标签页已打开'),
          JSON.stringify({status: snap.status}));

    const lastCall = calls.length ? calls[calls.length - 1] : {messages: []};
    const tools = (lastCall.messages || []).filter((m) => m.role === 'tool').map((m) => String(m.content || ''));
    const clickResult = tools.find((t) => t.includes('result.html')) || '';
    let parsed = null;
    try { parsed = JSON.parse(clickResult); } catch (e) {}
    const newTabs = parsed && Array.isArray(parsed.new_tabs) ? parsed.new_tabs : [];
    check('click result reports new_tabs with index/url/title',
          newTabs.length === 1 && newTabs[0].url === `${BASE}/result.html` &&
          newTabs[0].title === '结果页面' && Number.isInteger(newTabs[0].index),
          JSON.stringify({newTabs}));

    const targets = await listTargets();
    const resultTabs = targets.filter((t) => t.type === 'page' && t.url === `${BASE}/result.html`);
    const entryTabs = targets.filter((t) => t.type === 'page' && t.url === START_URL);
    check('the new tab is really open and the controlled tab stays on the old page',
          resultTabs.length === 1 && entryTabs.length === 1,
          JSON.stringify({resultTabs: resultTabs.length, entryTabs: entryTabs.length}));

    check('trace records 「点击打开了新标签页」',
          snap.traceTitles.some((t) => t.includes('点击打开了新标签页') && t.includes('result.html')),
          JSON.stringify(snap.traceTitles.filter((t) => t.includes('新标签页'))));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m8-newtab-e2e] ERROR', e);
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
