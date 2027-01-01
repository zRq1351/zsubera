#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Human takeover (captcha / login wall) E2E:
//   - a captcha page pauses the task automatically (banner, reason, trace),
//     no further model calls are made while waiting, and the wall-clock budget
//     does not count the waiting time
//   - after the human solves it and clicks "已处理，继续任务", the agent
//     re-reads the page and finishes the original task
//   - a login wall (password field + 请先登录) pauses with a login reason
//   - the model can also call request_human_takeover(reason) explicitly
//
// Usage: node scripts/m8_takeover_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_takeover_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18916;
const LLM_PORT = 18917;
const DEBUG_PORT = 19579;
const BASE = `http://127.0.0.1:${SITE_PORT}`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m8-takeover-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PAGES = {
  '/captcha.html': `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>安全验证</title></head>
<body><main id="app"><h1>请完成安全验证</h1><p>拖动滑块完成验证后继续访问</p>
<div id="slider">向右滑动滑块完成拼图</div></main></body></html>`,
  '/login.html': `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>登录</title></head>
<body><main id="app"><h1>请先登录后继续</h1><p>登录后可查看订单详情</p>
<input id="pwd" type="password" name="password" placeholder="请输入密码">
<button type="button">登录</button></main></body></html>`,
  '/solved.html': `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>验证通过</title></head>
<body><main id="app"><h1>验证通过</h1><p>订单内容：Zsubera 测试订单，状态已完成。</p></main></body></html>`,
  '/loggedin.html': `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>已登录</title></head>
<body><main id="app"><h1>已登录</h1><p>欢迎回来，订单内容：Zsubera 测试订单。</p></main></body></html>`,
};

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      const u = new URL(req.url, BASE);
      const html = PAGES[u.pathname] || PAGES['/captcha.html'];
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(html);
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
        const firstUser = messages.find((m) => m.role === 'user');
        const firstText = firstUser ? String(firstUser.content || '') : '';
        const isLoginTask = firstText.includes('登录任务');
        const toolMsgs = messages.filter((m) => m.role === 'tool');
        const userMsgs = messages.filter((m) => m.role === 'user');
        const resumes = Math.max(0, userMsgs.length - 1);
        const lastTool = toolMsgs.length ?
            String(toolMsgs[toolMsgs.length - 1].content || '') : '';
        const reply = (msg) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-takeover', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop',
                                             message: msg}]}));
        };
        const callRead = () => reply({
          role: 'assistant', content: '',
          tool_calls: [{id: 'tk-read-' + messages.length, type: 'function',
                        function: {name: 'read_page', arguments: '{}'}}],
        });
        if (!isLoginTask) {
          // Captcha task: read -> (paused) -> read -> finish.
          if (toolMsgs.length === 0) return callRead();
          if (toolMsgs.length === 1) return callRead();
          reply({role: 'assistant',
                 content: '验证码已由用户完成，任务继续并成功结束：' +
                          (lastTool.includes('验证通过') ? '读到验证通过后的订单内容。' : '页面状态：' + lastTool.slice(0, 60))});
          return;
        }
        // Login task: read (login wall pause) -> request_human_takeover (manual
        // pause) -> finish.
        if (toolMsgs.length === 0) return callRead();
        if (toolMsgs.length === 1) {
          return reply({
            role: 'assistant', content: '',
            tool_calls: [{id: 'tk-takeover-' + messages.length, type: 'function',
                          function: {name: 'request_human_takeover',
                                     arguments: JSON.stringify({reason: '需要用户输入短信验证码完成二次验证'})}}],
          });
        }
        reply({role: 'assistant',
               content: '登录与短信验证已完成，任务成功。' +
                        (resumes >= 2 ? '（经历两次人工接管恢复）' : '')});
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
  const card = document.querySelector('#takeover-card');
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    startDisabled: !!document.querySelector('#start').disabled,
    traces: Array.from(document.querySelectorAll('#trace li')).map((li) => (li.textContent || '').trim()),
    takeoverVisible: !!(card && !card.hidden),
    takeoverReason: txt('#takeover-reason'),
    resumeDisabled: !!document.querySelector('#takeover-resume').disabled,
  };
})()`;

async function waitUi(cdp, pred, timeoutMs = 25000, stepMs = 150) {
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-takeover-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, `${BASE}/captcha.html`,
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
  const cds = [];
  let exitCode = 1;
  try {
    await waitDebug();
    let pageTarget = null;
    for (let i = 0; i < 60; i++) {
      pageTarget = (await listTargets()).find((t) => t.url.startsWith(`${BASE}/captcha.html`));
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
    // This suite covers manual takeover; select it explicitly because the
    // default captcha mode is "auto_once" since 0.31.6.
    await ac.ev(`(() => {
      const sel = document.querySelector('#captcha-mode');
      sel.value = 'manual';
      sel.dispatchEvent(new Event('change', {bubbles: true}));
      document.querySelector('#captcha-save').click();
      return true;
    })()`);
    await sleep(700);

    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    // ---- Task 1: captcha page auto-detection -> manual solve -> resume ----
    await ac.ev(`(() => {
      const el = document.querySelector('#intent');
      el.value = '验证码任务：读取验证通过后的页面内容';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#start').click();
      return true;
    })()`);
    const paused1 = await waitUi(ac, (s) => s.takeoverVisible && s.takeoverReason.length > 0 &&
                                         s.status.includes('需要人工接管'), 15000);
    check('captcha page pauses the task with a takeover banner and reason',
          paused1.takeoverVisible && paused1.takeoverReason.includes('人机验证') &&
          paused1.status.includes('需要人工接管'),
          JSON.stringify({reason: paused1.takeoverReason.slice(0, 60), status: paused1.status.slice(0, 40)}));
    check('takeover is recorded in the trace',
          paused1.traces.some((t) => /检测到人机验证/.test(t) && /人工接管/.test(t)),
          JSON.stringify(paused1.traces.filter((t) => /接管/.test(t)).slice(0, 2).map((t) => t.slice(0, 80))));

    const callsAtPause = calls.length;
    await sleep(1300);
    const stillPaused = await ac.ev(READ);
    check('task stays paused: no further model calls while waiting for the human',
          stillPaused.takeoverVisible && calls.length === callsAtPause,
          JSON.stringify({callsAtPause, callsNow: calls.length}));

    // Human solves the captcha in the controlled tab, then clicks resume.
    await page.ev(`(() => { location.href = '${BASE}/solved.html'; return true; })()`);
    await sleep(900);
    await ac.ev(`(() => { document.querySelector('#takeover-resume').click(); return true; })()`);
    const done1 = await waitUi(ac, (s) => s.status === '已完成' && s.startDisabled === false &&
                                         !s.takeoverVisible, 20000);
    check('after human resume the agent re-reads the page and finishes the task',
          done1.status === '已完成' && done1.conclusion.includes('成功结束') &&
          !done1.takeoverVisible,
          JSON.stringify({status: done1.status, conclusion: done1.conclusion.slice(0, 80)}));
    check('resume records the paused duration and resumes the conversation',
          done1.traces.some((t) => /用户已完成人工接管/.test(t) && /paused_ms=/.test(t)),
          JSON.stringify(done1.traces.filter((t) => /用户已完成人工接管/.test(t)).slice(0, 1).map((t) => t.slice(0, 90))));

    // ---- Task 2: login wall auto-detection -> resume -> manual takeover tool -> resume ----
    await page.ev(`(() => { location.href = '${BASE}/login.html'; return true; })()`);
    await sleep(700);
    await ac.ev(`(() => {
      const el = document.querySelector('#intent');
      el.value = '登录任务：查看我的订单内容';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#start').click();
      return true;
    })()`);
    const paused2 = await waitUi(ac, (s) => s.takeoverVisible && s.takeoverReason.includes('登录') &&
                                          s.status.includes('需要人工接管'), 15000);
    check('login wall (password field + 请先登录) pauses with a login reason',
          paused2.takeoverVisible && paused2.takeoverReason.includes('登录墙') &&
          paused2.traces.some((t) => /检测到登录墙/.test(t)),
          JSON.stringify({reason: paused2.takeoverReason.slice(0, 60)}));

    // Human logs in in the controlled tab, then resumes -> the model calls
    // request_human_takeover for SMS verification.
    await page.ev(`(() => { location.href = '${BASE}/loggedin.html'; return true; })()`);
    await sleep(900);
    await ac.ev(`(() => { document.querySelector('#takeover-resume').click(); return true; })()`);
    const paused3 = await waitUi(ac, (s) => s.takeoverVisible && s.takeoverReason.includes('短信验证码'), 15000);
    check('request_human_takeover(reason) pauses with the model-supplied reason',
          paused3.takeoverVisible && paused3.takeoverReason.includes('需要用户输入短信验证码') &&
          paused3.traces.some((t) => /模型请求人工接管/.test(t)),
          JSON.stringify({reason: paused3.takeoverReason.slice(0, 60)}));

    await ac.ev(`(() => { document.querySelector('#takeover-resume').click(); return true; })()`);
    const done2 = await waitUi(ac, (s) => s.status === '已完成' && s.startDisabled === false &&
                                         !s.takeoverVisible, 20000);
    const resumeTraces = done2.traces.filter((t) => /用户已完成人工接管/.test(t));
    check('second resume completes the task and both takeovers are traced',
          done2.status === '已完成' && done2.conclusion.includes('任务成功') &&
          resumeTraces.length === 2 &&
          done2.traces.some((t) => /检测到登录墙/.test(t)) &&
          done2.traces.some((t) => /模型请求人工接管/.test(t)),
          JSON.stringify({status: done2.status, resumes: resumeTraces.length}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m8-takeover-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    for (const c of cds) { try { c.close(); } catch (e) {} }
    try { chrome.kill(); } catch (e) {}
    site.close();
    llm.close();
    await sleep(700);
    try { fs.rmSync(userDataDir, {recursive: true, force: true, maxRetries: 3}); } catch (e) {}
  }
  process.exit(exitCode);
}

main();
