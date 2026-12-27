#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// M2 find_in_page end-to-end test:
//   - find_in_page is exposed in the tool schema (12 tools)
//   - on a long page whose read_page text is truncated before the target, the
//     model locates 「ZX-42」 via find_in_page: total_matches=2, returned=2,
//     match text + surrounding context (before/after) as requested
//   - context_chars is clamped to 20..300 (asking for 5 still returns up to 20
//     chars of context on each side)
//   - every step is a read-only read_page audit record, no confirmation card
//
// Usage: node scripts/m2_find_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m2_find_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18825;
const LLM_PORT = 18826;
const DEBUG_PORT = 19549;
const START_URL = `http://127.0.0.1:${SITE_PORT}/long.html`;

const log = (...args) => console.log('[m2-find-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function buildLongPage() {
  let fillers = '';
  for (let i = 1; i <= 140; i++) {
    fillers += `<p>第 ${i} 段：这是用于凑长度的普通说明文字，内容与目标关键词无关，` +
        `只是让页面正文超过读取上限，便于验证长页面查找能力。</p>\n`;
  }
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>长文测试页</title></head>
<body>
<h1>长文测试页</h1>
${fillers}
<h2>技术规格</h2>
<p>关键规格：型号 ZX-42 的重量是 1.8 公斤，续航 14 小时，保修三年。</p>
<p>包装清单：ZX-42 的包装内含说明书与充电线。</p>
</body></html>`;
}

function startSiteServer() {
  const html = buildLongPage();
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(html);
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
        const respond = (message, finishReason) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-m2-find',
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
          callTool('read_page', {});
          return;
        }
        if (toolMsgs.length === 1) {
          callTool('find_in_page', {text: 'ZX-42', context_chars: 40});
          return;
        }
        if (toolMsgs.length === 2) {
          // context_chars below the minimum: must be clamped to 20.
          callTool('find_in_page', {text: 'ZX-42', context_chars: 5});
          return;
        }
        let found = false;
        try {
          const r = JSON.parse(String(toolMsgs[1].content || '{}'));
          found = r.ok === true && r.total_matches === 2 &&
              (r.matches || []).length === 2 &&
              /1\.8 公斤/.test((r.matches || [])[0].after || '');
        } catch (e) {}
        respond(
            {role: 'assistant',
             content: found ? '已定位到 ZX-42 的规格' : '未找到 ZX-42'},
            'stop');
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

const READ_STATE = `(() => {
  const txt = (sel) => (document.querySelector(sel) || {}).textContent || '';
  const confirmCard = document.querySelector('#confirm-card');
  const traceItems = Array.from(document.querySelectorAll('#trace li')).map(li => ({
    kind: (li.querySelector('.kind') || {}).textContent || '',
    title: (li.querySelector('summary span:last-child') || {}).textContent || '',
  }));
  const auditItems = Array.from(document.querySelectorAll('#audit > li')).map(li => ({
    summary: (li.querySelector('summary') || {}).textContent || '',
    body: (li.querySelector('pre') || {}).textContent || '',
  }));
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    pending: confirmCard ? !confirmCard.hidden : false,
    traceItems, auditItems,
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
  const userDataDir = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m2-find-')); process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} }); return d; })();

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
      document.querySelector('#tab-task').click();
      const el = document.querySelector('#intent');
      el.value = '在长页面里找到型号 ZX-42 的重量与包装说明';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#start').click();
      return true;
    })()`);
    let snap = null;
    for (let i = 0; i < 200; i++) {
      await sleep(250);
      snap = await cdp.evaluate(READ_STATE);
      if (snap.status === '已完成' || snap.status === '失败' ||
          snap.status === '已取消') {
        await sleep(600);
        snap = await cdp.evaluate(READ_STATE);
        break;
      }
    }
    log(`status=${snap.status} conclusion=${(snap.conclusion || '').slice(0, 50)}`);
    log(`trace=${snap.traceItems.map((t) => `${t.kind}:${t.title}`).join(' | ')}`);
    log(`audit=${snap.auditItems.map((a) => a.summary).join(' | ')}`);

    const finalMsgs = calls.length ?
        (calls[calls.length - 1].messages || []).filter(
            (m) => m.role === 'tool') : [];
    const toolContent = (i) => {
      try {
        return JSON.parse(String((finalMsgs[i] || {}).content || '{}'));
      } catch (e) {
        return {};
      }
    };

    // ---- 1) Tool schema ----
    const toolNames = ((calls[0] || {}).tools || []).map(
        (t) => t.function && t.function.name);
    check('tool schema exposes find_in_page (incl. update_plan)',
          toolNames.includes('find_in_page') &&
          toolNames.includes('update_plan') && toolNames.length >= 13,
          JSON.stringify(toolNames));

    // ---- 2) read_page is truncated before the target ----
    const read = toolContent(0);
    check('read_page text on the long page is truncated before the target text',
          read.title === '长文测试页' && typeof read.text === 'string' &&
          read.text.length > 1500 && !read.text.includes('ZX-42'),
          JSON.stringify({title: read.title, textLen: (read.text || '').length,
                          hasTarget: (read.text || '').includes('ZX-42')}));

    // ---- 3) find_in_page with context 40 ----
    const find40 = toolContent(1);
    const m0 = (find40.matches || [])[0] || {};
    const m1 = (find40.matches || [])[1] || {};
    check('find_in_page locates both ZX-42 occurrences with surrounding context',
          find40.ok === true && find40.query === 'ZX-42' &&
          find40.total_matches === 2 && find40.returned === 2 &&
          find40.truncated === false && find40.title === '长文测试页' &&
          m0.match === 'ZX-42' && /关键规格/.test(m0.before || '') &&
          /的重量是 1\.8 公斤/.test(m0.after || '') &&
          /保修三年/.test(m0.after || '') &&
          m1.match === 'ZX-42' && /包装清单/.test(m1.before || '') &&
          /的包装内含说明书与充电线/.test(m1.after || ''),
          JSON.stringify({total: find40.total_matches,
                          m0: [m0.before, m0.after], m1: [m1.before, m1.after]}));

    // ---- 4) context_chars below minimum is clamped to 20 ----
    const find5 = toolContent(2);
    const c0 = (find5.matches || [])[0] || {};
    check('context_chars is clamped to at least 20 characters per side',
          find5.ok === true && find5.total_matches === 2 &&
          c0.match === 'ZX-42' &&
          typeof c0.before === 'string' && c0.before.length > 0 &&
          c0.before.length <= 20 && c0.after.length <= 20 &&
          /1\.8 公斤/.test(c0.after || ''),
          JSON.stringify({beforeLen: (c0.before || '').length,
                          afterLen: (c0.after || '').length,
                          before: c0.before, after: c0.after}));

    // ---- 5) Outcome, trace, audit ----
    check('task completes using the searched context, with read-only audit only',
          snap.status === '已完成' && !snap.pending &&
          /已定位到 ZX-42 的规格/.test(snap.conclusion) &&
          snap.traceItems.filter((t) => t.kind === 'action').map(
              (t) => t.title).join(',') === 'read_page,find_in_page,find_in_page',
          JSON.stringify({conclusion: snap.conclusion,
                          actions: snap.traceItems.filter((t) => t.kind === 'action').map((t) => t.title)}));
    const audit = snap.auditItems.map((a) => JSON.parse(a.body));
    check('all steps are allowed read_page audit records (3)',
          audit.length === 3 &&
          audit.every((r) => r.type === 'read_page' && r.risk === 'read' &&
              r.decision === 'allow'),
          JSON.stringify(audit.map((r) => [r.type, r.risk, r.decision])));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m2-find-e2e] ERROR', e);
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
