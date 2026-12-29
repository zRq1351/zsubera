#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Visual grounding click_point (Unreleased) E2E:
//   - Task 1: fake LLM calls screenshot_page, then click_point(x=240, y=100)
//     (center of a 400x120 button at CSS 40,40; window 900x650 → bitmap 1:1);
//     the browser resolves the element at that point to a zs:<ref>, hands off
//     to the normal click preview/policy flow, and the button's onclick fires
//     (page #out becomes "1"); the task completes with 视觉点击完成。 and the
//     trace records click_point 定位结果 / selector=zs:.
//   - Task 2: click_point before any screenshot → tool result error
//     尚无可用的页面截图; task still completes with 无截图测试完成。.
//   - Task 3: screenshot_page then click_point(9999,9999) → tool result error
//     超出最近一次截图范围; task completes with 越界测试完成。.
//
// Usage: node scripts/m8_clickpoint_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_clickpoint_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19160;
const LLM_PORT = 19161;
const DEBUG_PORT = 19673;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;

const log = (...args) => console.log('[m8-clickpoint-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>视觉点击测试页</title>
<style>body{margin:0;background:#fff;font-family:sans-serif}#go{position:absolute;left:40px;top:40px;width:400px;height:120px;background:#1c7ed6;color:#fff;font-size:24px;border:0}#out{position:absolute;left:40px;top:190px;font-size:24px}</style></head>
<body><button id="go" onclick="var o=document.getElementById('out'); o.textContent=String(Number(o.textContent)+1);">开始计数</button>
<div id="out">0</div></body></html>`;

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
    const counters = {};
    const s = http.createServer((req, res) => {
      if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) {
        res.writeHead(404); res.end(); return;
      }
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', async () => {
        let parsed = {};
        try { parsed = JSON.parse(body); } catch (e) {}
        const msgs = parsed.messages || [];
        const allUser = msgs.filter((m) => m.role === 'user')
            .map((m) => typeof m.content === 'string' ? m.content : '').join('\n');
        let kind = 'other';
        if (allUser.includes('视觉点击测试')) kind = 'visual';
        else if (allUser.includes('无截图点击测试')) kind = 'noshot';
        else if (allUser.includes('越界点击测试')) kind = 'oob';
        counters[kind] = (counters[kind] || 0) + 1;
        const n = counters[kind];
        calls.push({kind, n, body: parsed});
        await sleep(50);
        const reply = (message, finish = 'stop') => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: `cmpl-clickpoint-${kind}-${n}`, object: 'chat.completion',
              choices: [{index: 0, finish_reason: finish, message}],
              usage: {prompt_tokens: 50, completion_tokens: 10, total_tokens: 60}}));
        };
        const toolCall = (id, name, args) => reply({
          role: 'assistant', content: '',
          tool_calls: [{id, type: 'function',
              function: {name, arguments: JSON.stringify(args)}}],
        }, 'tool_calls');
        if (kind === 'visual') {
          if (n === 1) { toolCall('shot_v', 'screenshot_page', {}); return; }
          if (n === 2) { toolCall('cp_v', 'click_point', {x: 240, y: 100}); return; }
          reply({role: 'assistant', content: '视觉点击完成。'});
          return;
        }
        if (kind === 'noshot') {
          if (n === 1) { toolCall('cp_n', 'click_point', {x: 10, y: 10}); return; }
          reply({role: 'assistant', content: '无截图测试完成。'});
          return;
        }
        if (kind === 'oob') {
          if (n === 1) { toolCall('shot_o', 'screenshot_page', {}); return; }
          if (n === 2) { toolCall('cp_o', 'click_point', {x: 9999, y: 9999}); return; }
          reply({role: 'assistant', content: '越界测试完成。'});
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
  return {status: txt('#status'), conclusion: txt('#conclusion'), error: txt('#error'), trace: txt('#trace')};
})()`;

async function waitUi(cdp, pred, timeoutMs = 25000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await cdp.ev(READ);
    if (pred(last)) return last;
    await sleep(stepMs);
  }
  return last;
}

function toolContent(body, id) {
  const m = ((body && body.messages) || []).find((x) => x.role === 'tool' && x.tool_call_id === id);
  return m ? String(m.content || '') : '';
}

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const calls = [];
  const llm = await startLlm(calls);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-clickpoint-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync', '--window-size=900,650',
    `--remote-debugging-port=${DEBUG_PORT}`, PAGE_URL,
  ], {
    env: {
      ...env,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'sk-e2e-clickpoint',
      ZSUBERA_LLM_MODEL: 'zsubera-fake-vision-model',
      ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
      ZSUBERA_NO_SHELL_OPEN: '1',
    },
    stdio: 'ignore',
  });
  let ac = null;
  let pageCdp = null;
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
      ready = await ac.ev(`Boolean(document.querySelector('#start')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('agent UI not ready');
    const pageTarget = (await (await fetch(`${D}/json/list`)).json())
        .find((t) => t.type === 'page' && t.url === PAGE_URL);
    if (!pageTarget) throw new Error('test page target not found');
    pageCdp = new Cdp(pageTarget.webSocketDebuggerUrl);
    await pageCdp.open();
    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };
    const submit = async (intent) => {
      await ac.ev(`(() => {
        const el = document.getElementById('intent');
        el.value = ${JSON.stringify(intent)};
        el.dispatchEvent(new Event('input', {bubbles: true}));
        return true;
      })()`);
      await ac.ev(`(() => { document.getElementById('start').click(); return true; })()`);
    };

    // Task 1: screenshot → click_point → real click on the button.
    await submit('视觉点击测试：截图后按坐标点击按钮');
    let snap = await waitUi(ac, (s) => s.status === '已完成' || s.status === '失败', 25000);
    const visual = calls.filter((c) => c.kind === 'visual');
    const clickResult = visual[2] ? toolContent(visual[2].body, 'cp_v') : '';
    const out1 = await pageCdp.ev(`(document.getElementById('out') || {}).textContent || ''`);
    const tr1 = snap.trace || '';
    check('screenshot_page + click_point(240,100) resolves the button via zs: ref, hands off to the click policy flow and fires its onclick (page #out=1)',
          snap.status === '已完成' && (snap.conclusion || '').includes('视觉点击完成。') &&
          visual.length === 3 && out1 === '1' &&
          tr1.includes('click_point') && tr1.includes('按最近截图坐标 (240.0, 100.0)') &&
          tr1.includes('click_point 定位结果') && tr1.includes('selector=zs:') &&
          tr1.includes('转交 click 试运行预览与策略授权') && tr1.includes('试运行预览') &&
          clickResult.includes('"ok":true'),
          JSON.stringify({status: snap.status, out: out1, calls: visual.length,
                          resolved: tr1.includes('selector=zs:'),
                          clickOk: clickResult.includes('"ok":true')}));

    // Task 2: click_point without any screenshot.
    await submit('无截图点击测试：直接按坐标点击');
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status === '失败', 25000);
    const noshot = calls.filter((c) => c.kind === 'noshot');
    const noshotResult = noshot[1] ? toolContent(noshot[1].body, 'cp_n') : '';
    check('click_point before screenshot_page returns 尚无可用的页面截图 and the task still completes',
          snap.status === '已完成' && (snap.conclusion || '').includes('无截图测试完成。') &&
          noshot.length === 2 && noshotResult.includes('尚无可用的页面截图') &&
          (snap.trace || '').includes('尚无可用的页面截图'),
          JSON.stringify({status: snap.status, result: noshotResult.slice(0, 120)}));

    // Task 3: coordinates outside the last screenshot.
    await submit('越界点击测试：超出截图范围');
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status === '失败', 25000);
    const oob = calls.filter((c) => c.kind === 'oob');
    const oobResult = oob[2] ? toolContent(oob[2].body, 'cp_o') : '';
    const out3 = await pageCdp.ev(`(document.getElementById('out') || {}).textContent || ''`);
    check('click_point coordinates outside the last screenshot return 超出最近一次截图范围 with the bitmap size and do not click',
          snap.status === '已完成' && (snap.conclusion || '').includes('越界测试完成。') &&
          oob.length === 3 && oobResult.includes('超出最近一次截图范围') &&
          out3 === '1',
          JSON.stringify({status: snap.status, out: out3, result: oobResult.slice(0, 140)}));

    const failed = checks.filter((c) => !c.ok);
    log(`summary: ${checks.length - failed.length}/${checks.length} checks passed`);
    if (failed.length) throw new Error('failed checks: ' + failed.map((c) => c.name).join(' | '));
    exitCode = 0;
  } finally {
    try { if (ac) ac.close(); } catch (e) {}
    try { if (pageCdp) pageCdp.close(); } catch (e) {}
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
    try { llm.closeAllConnections && llm.closeAllConnections(); llm.close(); } catch (e) {}
    try { site.closeAllConnections && site.closeAllConnections(); site.close(); } catch (e) {}
    await sleep(600);
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
  }
  process.exit(exitCode);
}

main().catch((e) => {
  console.error('[m8-clickpoint-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
