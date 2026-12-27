#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// History session strip: status filter + intent search E2E:
//   - run 3 tasks: completed A, failed B, completed C
//   - the strip shows a session count; filtering by status 失败 leaves only B
//   - searching intent text keeps only matching sessions
//   - a query with no match shows an empty hint and "显示 0 / 3 条"
//   - clearing filters restores all archived sessions (newest first)
//
// Usage: node scripts/m3_historyfilter_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m3_historyfilter_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18865;
const LLM_PORT = 18866;
const DEBUG_PORT = 19563;
const START_URL = `http://127.0.0.1:${SITE_PORT}/start.html`;

const log = (...args) => console.log('[m3-historyfilter-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const START_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>历史筛选测试页</title></head>
<body><h1>历史筛选测试页</h1><p>这一页用于验证历史会话状态筛选与搜索。</p></body></html>`;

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
        const messages = parsed.messages || [];
        const userText = String(
            (messages.find((m) => m.role === 'user') || {}).content || '');
        if (/失败任务/.test(userText)) {
          res.writeHead(500, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({error: {message: 'simulated upstream failure'}}));
          return;
        }
        const toolMsgs = messages.filter((m) => m.role === 'tool');
        if (toolMsgs.length === 0) {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-historyfilter',
            object: 'chat.completion',
            choices: [{
              index: 0, finish_reason: 'tool_calls',
              message: {
                role: 'assistant', content: '',
                tool_calls: [{
                  id: 'call_read_0', type: 'function',
                  function: {name: 'read_page', arguments: '{}'},
                }],
              },
            }],
          }));
          return;
        }
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({
          id: 'chatcmpl-historyfilter',
          object: 'chat.completion',
          choices: [{index: 0, finish_reason: 'stop',
                     message: {role: 'assistant',
                               content: '任务完成：' + userText.slice(0, 20)}}],
        }));
      });
    });
    server.listen(LLM_PORT, '127.0.0.1', () => resolve(server));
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

const READ_STATE = `(() => {
  const txt = (sel) => (document.querySelector(sel) || {}).textContent || '';
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    count: txt('#session-filter-count'),
    chips: Array.from(document.querySelectorAll('#session-strip .session-chip')).map(
        (c) => (c.textContent || '').trim()),
    chipsAll: Array.from(document.querySelectorAll('#session-strip > *')).map(
        (c) => (c.textContent || '').trim()),
    emptyHint: Array.from(document.querySelectorAll('#session-strip > .muted')).some(
        (el) => /没有匹配的历史任务/.test(el.textContent || '')),
    visibleChips: Array.from(document.querySelectorAll('#session-strip .session-chip')).filter(
        (c) => getComputedStyle(c).display !== 'none').length,
    expanded: (() => {
      const s = document.querySelector('#session-strip');
      return s ? s.classList.contains('expanded') : false;
    })(),
    moreText: txt('#session-more'),
    moreHidden: (() => {
      const m = document.querySelector('#session-more');
      return m ? !!m.hidden : true;
    })(),
    metas: Array.from(document.querySelectorAll('#session-strip .chip-meta')).map(
        (m) => (m.textContent || '').trim()),
    visibleMetas: Array.from(document.querySelectorAll('#session-strip .chip-meta')).filter(
        (m) => getComputedStyle(m).display !== 'none').length,
    stripStyle: (() => {
      const s = document.querySelector('#session-strip');
      if (!s) return null;
      const cs = getComputedStyle(s);
      return {flexDirection: cs.flexDirection, overflowY: cs.overflowY,
              maxHeight: cs.maxHeight};
    })(),
    sectionHidden: (() => {
      const s = document.querySelector('#sessions-section');
      return s ? !!s.hidden : true;
    })(),
  };
})()`;

async function waitFor(cdp, pred, timeoutMs = 15000, stepMs = 120) {
  const deadline = Date.now() + timeoutMs;
  let snap = null;
  while (Date.now() < deadline) {
    snap = await cdp.evaluate(READ_STATE);
    if (pred(snap)) {
      return snap;
    }
    await sleep(stepMs);
  }
  return snap;
}

async function main() {
  if (!fs.existsSync(CHROME)) {
    throw new Error('chrome.exe not found: ' + CHROME);
  }
  if (!fs.existsSync(AGENTD)) {
    throw new Error('agentd.exe not found: ' + AGENTD);
  }
  const siteServer = await startSiteServer();
  const llmServer = await startFakeLlm();
  const userDataDir = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m3-historyfilter-')); process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} }); return d; })();
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;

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
      ...env,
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

    const runTask = async (intent) => {
      await cdp.evaluate(`(() => {
        document.querySelector('#tab-task').click();
        const iso = document.querySelector('#isolate-mode');
        if (iso) { iso.checked = false; iso.dispatchEvent(new Event('change', {bubbles: true})); }
        const pm = document.querySelector('#plan-mode');
        if (pm) { pm.checked = false; pm.dispatchEvent(new Event('change', {bubbles: true})); }
        const el = document.querySelector('#intent');
        el.value = ${JSON.stringify(intent)};
        el.dispatchEvent(new Event('input', {bubbles: true}));
        document.querySelector('#start').click();
        return true;
      })()`);
      // Let the new task leave the previous terminal state first.
      for (let i = 0; i < 40; i++) {
        await sleep(100);
        const s = await cdp.evaluate(READ_STATE);
        if (!['已完成', '失败', '已取消'].includes(s.status)) {
          break;
        }
      }
      return waitFor(
          cdp, (s) => s.status === '已完成' || s.status === '失败' ||
              s.status === '已取消', 20000, 120);
    };

    const A = '完成任务A：读取当前页面并总结';
    const B = '失败任务：触发模型错误';
    const C = '完成任务B：再次读取当前页面';

    let done = await runTask(A);
    log('task A: ' + done.status);
    done = await runTask(B);
    log('task B: ' + done.status + ' conclusion=' + (done.conclusion || '').slice(0, 40));
    done = await runTask(C);
    await sleep(500);
    log('task C: ' + done.status);

    let snap = await cdp.evaluate(READ_STATE);
    log('strip: ' + JSON.stringify(snap.chips) + ' count=' + snap.count);
    check('three archived sessions are listed (2 completed, 1 failed) with a total count',
          snap.sectionHidden === false && snap.count === '共 3 条' &&
          snap.chips.length === 3 &&
          snap.chips[0].includes('完成任务B') &&
          snap.chips[1].includes('失败任务') &&
          snap.chips[2].includes('完成任务A'),
          JSON.stringify({chips: snap.chips, count: snap.count}));

    // ---- Collapsed one-line strip + 「历史 (N)」 drawer ----
    check('strip stays one line by default: 2 chips visible + 历史 (3) button',
          snap.visibleChips === 2 && snap.expanded === false &&
          snap.moreHidden === false && snap.moreText === '历史 (3) ▾' &&
          snap.visibleMetas === 0,
          JSON.stringify({visible: snap.visibleChips, more: snap.moreText,
                          expanded: snap.expanded}));
    await cdp.evaluate(`(() => {
      document.querySelector('#session-more').click();
      return true;
    })()`);
    await sleep(250);
    snap = await cdp.evaluate(READ_STATE);
    check('历史 (N) opens a scrollable list of all archived tasks with status + time',
          snap.expanded === true && snap.visibleChips === 3 &&
          snap.moreText === '收起 ▴' && snap.visibleMetas === 3 &&
          /已完成 · \d{1,2}\/\d{1,2} \d{2}:\d{2}/.test(snap.metas[0] || '') &&
          snap.metas.every((m) => /·/.test(m)) &&
          snap.stripStyle.flexDirection === 'column' &&
          snap.stripStyle.overflowY === 'auto' &&
          snap.stripStyle.maxHeight === '232px',
          JSON.stringify({expanded: snap.expanded, visible: snap.visibleChips,
                          metas: snap.metas, style: snap.stripStyle}));
    await cdp.evaluate(`(() => {
      document.querySelector('#session-more').click();
      return true;
    })()`);
    await sleep(250);
    snap = await cdp.evaluate(READ_STATE);
    check('collapsing returns to the one-line strip',
          snap.expanded === false && snap.visibleChips === 2 &&
          snap.moreText === '历史 (3) ▾' && snap.visibleMetas === 0,
          JSON.stringify({visible: snap.visibleChips, more: snap.moreText}));

    // Filter by status 失败.
    await cdp.evaluate(`(() => {
      const sel = document.querySelector('#session-status-filter');
      sel.value = '失败';
      sel.dispatchEvent(new Event('change', {bubbles: true}));
      return true;
    })()`);
    await sleep(250);
    snap = await cdp.evaluate(READ_STATE);
    log('filter 失败: ' + JSON.stringify(snap.chips) + ' count=' + snap.count);
    check('filtering by status 失败 keeps only the failed session',
          snap.count === '显示 1 / 3 条' && snap.chips.length === 1 &&
          snap.chips[0].includes('失败任务') && snap.emptyHint === false,
          JSON.stringify({chips: snap.chips, count: snap.count}));

    // Search for a completed intent while status filter is reset.
    await cdp.evaluate(`(() => {
      const sel = document.querySelector('#session-status-filter');
      sel.value = '';
      sel.dispatchEvent(new Event('change', {bubbles: true}));
      const q = document.querySelector('#session-search');
      q.value = '完成任务A';
      q.dispatchEvent(new Event('input', {bubbles: true}));
      return true;
    })()`);
    await sleep(250);
    snap = await cdp.evaluate(READ_STATE);
    log('search 完成任务A: ' + JSON.stringify(snap.chips) + ' count=' + snap.count);
    check('searching by intent keyword keeps only matching sessions',
          snap.count === '显示 1 / 3 条' && snap.chips.length === 1 &&
          snap.chips[0].includes('完成任务A') && snap.emptyHint === false,
          JSON.stringify({chips: snap.chips, count: snap.count}));

    // No-match query shows the empty hint.
    await cdp.evaluate(`(() => {
      const q = document.querySelector('#session-search');
      q.value = '不存在的关键词';
      q.dispatchEvent(new Event('input', {bubbles: true}));
      return true;
    })()`);
    await sleep(250);
    snap = await cdp.evaluate(READ_STATE);
    log('search none: ' + JSON.stringify(snap.chips) + ' count=' + snap.count + ' hint=' + snap.emptyHint);
    check('a query with no match shows 显示 0 / 3 条 and the empty hint',
          snap.count === '显示 0 / 3 条' && snap.chips.length === 0 &&
          snap.emptyHint === true && snap.sectionHidden === false,
          JSON.stringify({chips: snap.chips, count: snap.count, emptyHint: snap.emptyHint}));

    // Clear search -> all sessions restored.
    await cdp.evaluate(`(() => {
      const q = document.querySelector('#session-search');
      q.value = '';
      q.dispatchEvent(new Event('input', {bubbles: true}));
      return true;
    })()`);
    await sleep(250);
    snap = await cdp.evaluate(READ_STATE);
    log('cleared: ' + JSON.stringify(snap.chips) + ' count=' + snap.count);
    check('clearing the filters restores all archived sessions (newest first)',
          snap.count === '共 3 条' && snap.chips.length === 3 &&
          snap.chips[0].includes('完成任务B') &&
          snap.chips[1].includes('失败任务') &&
          snap.chips[2].includes('完成任务A') && snap.emptyHint === false,
          JSON.stringify({chips: snap.chips, count: snap.count}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m3-historyfilter-e2e] ERROR', e);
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
