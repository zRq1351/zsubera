#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Read-only mode (0.21.0) E2E:
//   - enabling 只读模式 in chrome://agent 设置 saves the pref (checkbox stays
//     checked after the settings round-trip) and reports 只读模式已开启;
//   - a task started while read-only is on gets a system-prompt notice; its
//     click and fill calls are refused BEFORE policy authorization with
//     「只读模式已开启：禁止调用写操作工具 …」, the trace shows 只读模式已拦截 for
//     each, read_page still works and the task completes;
//   - the page is untouched (button click counter stays 0, input keeps 原值);
//   - after turning 只读模式 off, a new task has no notice, click executes
//     (counter 1 / out clicked 1), trace has no 只读模式已拦截 and the task
//     completes.
//
// Usage: node scripts/m8_readonly_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_readonly_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18996;
const LLM_PORT = 18997;
const DEBUG_PORT = 19633;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m8-readonly-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>只读模式测试页</title></head>
<body><h1>只读模式测试页</h1>
<button id="btn" onclick="localStorage.clickCount=String(Number(localStorage.clickCount||0)+1); document.getElementById('out').textContent='clicked '+localStorage.clickCount;">按钮</button>
<input id="inp" value="原值"><div id="out"></div></body></html>`;

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(PAGE_HTML);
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
        const allUser = messages.filter((m) => m.role === 'user')
            .map((m) => String(m.content || '')).join('\n');
        const tools = messages.filter((m) => m.role === 'tool');
        const toolTexts = tools.map((m) => String(m.content || ''));
        const lastTool = toolTexts.length ? toolTexts[toolTexts.length - 1] : '';
        const reply = (msg) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-readonly', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop',
                                             message: msg}]}));
        };
        const callTool = (id, name, args) => reply({role: 'assistant', content: '', tool_calls: [{
          id, type: 'function', function: {name, arguments: JSON.stringify(args)},
        }]});
        if (allUser.includes('只读测试任务')) {
          if (tools.length === 0) { callTool('tk-ro-click', 'click', {selector: '#btn'}); return; }
          if (tools.length === 1) { callTool('tk-ro-fill', 'fill', {selector: '#inp', value: '只读测试'}); return; }
          if (tools.length === 2) { callTool('tk-ro-read', 'read_page', {}); return; }
          const okText = (toolTexts[0] || '').includes('只读模式已开启') &&
              (toolTexts[1] || '').includes('只读模式已开启') &&
              !(toolTexts[2] || '').includes('只读模式已开启');
          reply({role: 'assistant', content: okText ? '只读测试完成：写操作被拒绝，读取成功。'
                                                     : '只读测试异常：' + toolTexts.map((t) => t.slice(0, 40)).join(' | ')});
          return;
        }
        if (allUser.includes('只读关闭测试任务')) {
          if (tools.length === 0) { callTool('tk-rw-click', 'click', {selector: '#btn'}); return; }
          reply({role: 'assistant', content: (!lastTool.startsWith('ERROR') &&
              !lastTool.includes('只读模式已开启') &&
              (lastTool.includes('"clicked":true') || lastTool.includes('"ok":true')))
              ? '点击成功：按钮已执行。' : '点击失败：' + lastTool.slice(0, 80)});
          return;
        }
        reply({role: 'assistant', content: '默认完成。'});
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
    this.ws.addEventListener('close', () => {
      for (const {reject} of this.pending.values()) reject(new Error('CDP websocket closed'));
      this.pending.clear();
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
  close() { try { this.ws.close(); } catch (e) {} }
}

async function waitDebug() {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${D}/json/version`)).ok) return; } catch (e) {}
    await sleep(500);
  }
  throw new Error('DevTools endpoint did not come up');
}

const READ = `(() => {
  const txt = (s) => (document.querySelector(s) || {}).textContent || '';
  const q = (s) => document.querySelector(s);
  return {status: txt('#status'), conclusion: txt('#conclusion'), trace: txt('#trace'),
          error: txt('#error'),
          roChecked: q('#read-only-mode') ? q('#read-only-mode').checked : null,
          roStatus: txt('#read-only-status')};
})()`;

async function waitUi(cdp, pred, timeoutMs = 20000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await cdp.ev(READ);
    if (pred(last)) return last;
    await sleep(stepMs);
  }
  return last;
}

async function pageState(D) {
  const targets = await (await fetch(`${D}/json/list`)).json();
  const t = targets.find((x) => x.type === 'page' && (x.url || '').startsWith(PAGE_URL));
  if (!t) return null;
  const pc = new Cdp(t.webSocketDebuggerUrl);
  await pc.open();
  const st = await pc.ev(`({clicks: localStorage.clickCount || '0', inp: document.getElementById('inp').value, out: document.getElementById('out').textContent})`);
  pc.close();
  return st;
}

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const calls = [];
  const llm = await startLlm(calls);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-readonly-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, PAGE_URL,
  ], {
    env: {
      ...env,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'sk-e2e-readonly',
      ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
      ZSUBERA_NO_SHELL_OPEN: '1',
    },
    stdio: 'ignore',
  });
  let ac = null;
  let exitCode = 1;
  try {
    await waitDebug();
    await sleep(600);
    const tab = await (await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'})).json();
    await sleep(800);
    ac = new Cdp(tab.webSocketDebuggerUrl);
    await ac.open();
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await ac.ev(`Boolean(document.querySelector('#start')) && Boolean(document.querySelector('#tab-settings')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('agent UI not ready');
    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };
    const submit = async (intent) => {
      await ac.ev(`(() => {
        document.getElementById('tab-task').click();
        const el = document.getElementById('intent');
        el.value = ${JSON.stringify(intent)};
        el.dispatchEvent(new Event('input', {bubbles: true}));
        return true;
      })()`);
      await ac.ev(`(() => { document.getElementById('start').click(); return true; })()`);
    };
    const toolTextsFrom = (from) => {
      const out = [];
      for (const c of calls.slice(from)) {
        for (const m of (c.messages || [])) {
          if (m.role === 'tool') out.push(String(m.content || ''));
        }
      }
      return out;
    };
    const sys = (i) => String(((calls[i] || {}).messages || []).find((m) => m.role === 'system')?.content || '');

    // 1) Enable read-only via the settings UI.
    await ac.ev(`(() => { document.getElementById('tab-settings').click(); return true; })()`);
    await waitUi(ac, (s) => s.roChecked === false, 6000);
    await ac.ev(`(() => {
      const el = document.getElementById('read-only-mode');
      el.checked = true; el.dispatchEvent(new Event('change', {bubbles: true}));
      document.getElementById('read-only-save').click();
      return true;
    })()`);
    let snap = await waitUi(ac, (s) => s.roStatus.includes('只读模式已开启') && s.roChecked === true, 8000);
    check('enabling 只读模式 in 设置 saves the pref (checkbox stays checked after the settings round-trip)',
          snap.roChecked === true && snap.roStatus.includes('只读模式已开启'),
          JSON.stringify({checked: snap.roChecked, status: snap.roStatus}));

    // 2) Task in read-only mode: click/fill refused, read_page works.
    const c0 = calls.length;
    await submit('只读测试任务：尝试写入并读取');
    snap = await waitUi(ac, (s) => s.status === '已完成' && (s.conclusion || '').includes('只读测试完成'), 25000);
    // Distinct tool results (later model requests repeat earlier results in
    // their message history, so dedupe before counting blocked tools).
    const tt = [...new Set(toolTextsFrom(c0))];
    check('with read-only on, the system prompt announces it and click + fill are refused before policy with 只读模式已开启 while read_page still works',
          calls.length > c0 && sys(c0).includes('当前已开启「只读模式」') &&
          tt.filter((t) => t.includes('只读模式已开启')).length === 2 &&
          tt.some((t) => t.includes('禁止调用写操作工具 click')) &&
          tt.some((t) => t.includes('禁止调用写操作工具 fill')) &&
          (snap.conclusion || '').includes('只读测试完成：写操作被拒绝，读取成功。') &&
          (snap.trace || '').includes('只读模式已拦截') &&
          (snap.trace || '').includes('写操作工具 click') &&
          (snap.trace || '').includes('写操作工具 fill') && !(snap.error || ''),
          JSON.stringify({blocked: tt.filter((t) => t.includes('只读模式已开启')).length,
                          trace: (snap.trace || '').includes('只读模式已拦截'),
                          conclusion: (snap.conclusion || '').slice(0, 40)}));
    const p1 = await pageState(firstD());
    check('the blocked click and fill did not touch the page (click counter 0, input still 原值, #out empty)',
          Boolean(p1) && p1.clicks === '0' && p1.inp === '原值' && p1.out === '',
          JSON.stringify(p1));

    // 3) Disable read-only and run again: click executes.
    await ac.ev(`(() => { document.getElementById('tab-settings').click(); return true; })()`);
    await waitUi(ac, (s) => s.roChecked === true, 5000);
    await ac.ev(`(() => {
      const el = document.getElementById('read-only-mode');
      el.checked = false; el.dispatchEvent(new Event('change', {bubbles: true}));
      document.getElementById('read-only-save').click();
      return true;
    })()`);
    snap = await waitUi(ac, (s) => s.roStatus.includes('只读模式已关闭') && s.roChecked === false, 8000);
    const c1 = calls.length;
    await submit('只读关闭测试任务：点击按钮');
    snap = await waitUi(ac, (s) => s.status === '已完成' && (s.conclusion || '').includes('点击成功'), 25000);
    const p2 = await pageState(firstD());
    check('after turning 只读模式 off, a new task has no notice, click executes (counter 1 / out clicked 1) with no 只读模式已拦截 trace',
          calls.length > c1 && !sys(c1).includes('当前已开启「只读模式」') &&
          (snap.conclusion || '').includes('点击成功：按钮已执行。') &&
          !(snap.trace || '').includes('只读模式已拦截') &&
          Boolean(p2) && p2.clicks === '1' && p2.out === 'clicked 1' && p2.inp === '原值',
          JSON.stringify({conclusion: (snap.conclusion || '').slice(0, 30), page: p2,
                          traceBlocked: (snap.trace || '').includes('只读模式已拦截')}));

    const failed = checks.filter((c) => !c.ok);
    log(`summary: ${checks.length - failed.length}/${checks.length} checks passed`);
    if (failed.length) throw new Error('failed checks: ' + failed.map((c) => c.name).join(' | '));
    exitCode = 0;
  } finally {
    try { if (ac) ac.close(); } catch (e) {}
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
    try { llm.closeAllConnections && llm.closeAllConnections(); llm.close(); } catch (e) {}
    try { site.closeAllConnections && site.closeAllConnections(); site.close(); } catch (e) {}
    await sleep(600);
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
  }
  process.exit(exitCode);

  function firstD() { return D; }
}

main().catch((e) => {
  console.error('[m8-readonly-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
