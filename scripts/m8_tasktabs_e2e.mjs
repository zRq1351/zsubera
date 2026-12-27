#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Task workspace ("恢复此任务的页面") E2E:
//   - each archived task remembers the http(s) pages open when it finished
//   - selecting an archived history task shows 「恢复此任务的页面（N）」
//   - clicking it opens those pages again in new background tabs
//
// Usage: node scripts/m8_tasktabs_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_tasktabs_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18891;
const LLM_PORT = 18892;
const DEBUG_PORT = 19568;
const BASE = `http://127.0.0.1:${SITE_PORT}`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m8-tasktabs-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function startSiteServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const name = req.url.includes('b.html') ? 'B' : 'A';
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">` +
              `<title>页面 ${name}</title></head><body><h1>页面 ${name}</h1></body></html>`);
    });
    server.listen(SITE_PORT, '127.0.0.1', () => resolve(server));
  });
}

function startFakeLlm() {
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
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({
          id: 'chatcmpl-tasktabs', object: 'chat.completion',
          choices: [{index: 0, finish_reason: 'stop',
                     message: {role: 'assistant', content: '任务完成：已读取页面。'}}],
        }));
      });
    });
    server.listen(LLM_PORT, '127.0.0.1', () => resolve(server));
  });
}

class Cdp {
  constructor(url) {
    this.url = url;
    this.id = 0;
    this.pending = new Map();
  }
  async open() {
    this.ws = new WebSocket(this.url);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, {once: true});
      this.ws.addEventListener('error', () => reject(new Error('ws error')), {once: true});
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
    if (out.exceptionDetails) {
      throw new Error('evaluate failed: ' + JSON.stringify(out.exceptionDetails).slice(0, 300));
    }
    return out.result ? out.result.value : undefined;
  }
  close() {
    this.ws.close();
  }
}

const listTargets = async () => (await (await fetch(`${D}/json/list`)).json());
const countUrls = async (needle) =>
    (await listTargets()).filter((t) => t.type === 'page' && t.url.includes(needle)).length;

async function waitForDebugger() {
  for (let i = 0; i < 80; i++) {
    try {
      if ((await fetch(`${D}/json/version`)).ok) return;
    } catch (e) {}
    await sleep(500);
  }
  throw new Error('DevTools endpoint did not come up');
}

const READ_STATE = `(() => {
  const txt = (s) => (document.querySelector(s) || {}).textContent || '';
  const vis = (s) => { const e = document.querySelector(s); return e ? !e.hidden : false; };
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    startDisabled: !!document.querySelector('#start').disabled,
    bannerVisible: vis('#history-banner'),
    restoreVisible: vis('#restore-session-tabs'),
    restoreText: txt('#restore-session-tabs').trim(),
    chips: Array.from(document.querySelectorAll('#session-strip .session-chip')).map(
        (c) => ({id: c.getAttribute('data-id') || '', text: (c.textContent || '').trim()})),
  };
})()`;

async function waitFor(cdp, pred, timeoutMs = 20000, stepMs = 150) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await cdp.ev(READ_STATE);
    if (pred(last)) return last;
    await sleep(stepMs);
  }
  return last;
}

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found: ' + CHROME);
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found: ' + AGENTD);
  const siteServer = await startSiteServer();
  const llmServer = await startFakeLlm();
  const userDataDir = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-tasktabs-')); process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} }); return d; })();
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  log('launching chrome with profile', userDataDir);
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, `${BASE}/a.html`,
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
    await waitForDebugger();
    for (let i = 0; i < 60; i++) {
      if ((await listTargets()).some((t) => t.url.startsWith(`${BASE}/a.html`))) break;
      await sleep(250);
    }
    const tabRes = await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'});
    const agentTab = await tabRes.json();
    await sleep(700);
    const ac = new Cdp(agentTab.webSocketDebuggerUrl);
    await ac.open();
    cds.push(ac);
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await ac.ev(`Boolean(document.querySelector('#intent')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('chrome://agent did not become ready');

    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };
    const runTask = async (intent) => {
      await ac.ev(`(() => {
        const el = document.querySelector('#intent');
        el.value = ${JSON.stringify(intent)};
        el.dispatchEvent(new Event('input', {bubbles: true}));
        document.querySelector('#start').click();
        return true;
      })()`);
      return await waitFor(ac, (s) => s.status === '已完成' &&
          s.conclusion.includes('任务完成') && s.startDisabled === false);
    };

    const snapA = await runTask('任务甲：读取页面 A');
    check('task A completes and archives its page', snapA.status === '已完成', JSON.stringify({status: snapA.status}));

    // Task B runs with page B also open, so its workspace differs from A.
    const bRes = await fetch(`${D}/json/new?` + encodeURIComponent(`${BASE}/b.html`), {method: 'PUT'});
    await bRes.json();
    await sleep(1200);
    const snapB = await runTask('任务乙：读取页面 B');
    check('task B completes with both pages open', snapB.status === '已完成', JSON.stringify({status: snapB.status}));

    // Select archived task A from the history strip.
    const clicked = await ac.ev(`(() => {
      const chips = Array.from(document.querySelectorAll('#session-strip .session-chip'));
      const chip = chips.find((c) => (c.textContent || '').includes('任务甲'));
      if (!chip) return false;
      chip.click();
      return true;
    })()`);
    await sleep(400);
    const viewing = await waitFor(ac, (s) => s.bannerVisible && s.restoreVisible ? s : null, 5000, 150);
    check('history view shows 「恢复此任务的页面（N）」 for the archived task',
          clicked && viewing && viewing.restoreText.includes('恢复此任务的页面') &&
          viewing.restoreText.includes('（1）'),
          JSON.stringify({clicked, restoreText: viewing && viewing.restoreText}));

    const before = await countUrls('/a.html');
    await ac.ev(`(() => { document.querySelector('#restore-session-tabs').click(); return true; })()`);
    let after = before;
    for (let i = 0; i < 40; i++) {
      await sleep(200);
      after = await countUrls('/a.html');
      if (after > before) break;
    }
    const pagesB = await countUrls('/b.html');
    check('clicking restore reopens the task page in a new background tab',
          before === 1 && after === 2 && pagesB === 1,
          JSON.stringify({beforeA: before, afterA: after, pagesB}));

    await ac.ev(`(() => { document.querySelector('#back-to-current').click(); return true; })()`);
    const live = await waitFor(ac, (s) => s.status === '已完成' && s.bannerVisible === false ? s : null, 4000, 100);
    check('returning to the live task works after restoring history tabs',
          Boolean(live), JSON.stringify({bannerVisible: live && live.bannerVisible}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m8-tasktabs-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    for (const c of cds) {
      try { c.close(); } catch (e) {}
    }
    try { chrome.kill(); } catch (e) {}
    siteServer.close();
    llmServer.close();
    await sleep(600);
    try { fs.rmSync(userDataDir, {recursive: true, force: true, maxRetries: 3}); } catch (e) {}
  }
  process.exit(exitCode);
}

main();
