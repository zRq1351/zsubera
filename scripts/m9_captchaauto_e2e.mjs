#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Captcha handling mode E2E (0.31.6):
//   - settings panel #settings-captcha shows the 3 modes and defaults to
//     "auto_once" (自动尝试一次后失败)
//   - auto_once: a captcha page that clears itself right after detection is
//     re-checked after the ~1.5s wait and the task continues without pausing
//   - auto_once: a persistent captcha page gets one checkbox click, is
//     re-checked and then fails the task (no takeover banner, trace recorded)
//   - direct_fail: selected via the settings UI, fails immediately with no
//     auto-attempt trace; invalid modes are rejected
//
// Usage: node scripts/m9_captchaauto_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m9_captchaauto_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18920;
const LLM_PORT = 18921;
const DEBUG_PORT = 19583;
const BASE = `http://127.0.0.1:${SITE_PORT}`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m9-captchaauto-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PAGES = {
  // Self-clearing captcha: after 600ms the page replaces itself with the
  // passed content, so the 1.5s re-check in auto_once sees no challenge.
  '/verify-selfclear.html': `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>安全验证</title></head>
<body><main id="app"><h1>请完成安全验证</h1><p>请输入图形验证码</p>
<script>setTimeout(function(){
  document.title='验证通过';
  document.getElementById('app').innerHTML='<h1>验证通过</h1><p>订单内容：Zsubera 自动通过测试订单，状态已完成。</p>';
}, 600);</script></main></body></html>`,
  // Persistent captcha with a same-document "I'm not a robot" checkbox.
  '/verify-hold.html': `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>安全验证</title></head>
<body><main id="app"><h1>请完成安全验证</h1><p>请输入图形验证码</p>
<label><input id="robot" type="checkbox" aria-label="我不是机器人"> 我不是机器人</label>
</main></body></html>`,
};

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      const u = new URL(req.url, BASE);
      const html = PAGES[u.pathname] || PAGES['/verify-selfclear.html'];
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
        const toolMsgs = messages.filter((m) => m.role === 'tool');
        const lastTool = toolMsgs.length ?
            String(toolMsgs[toolMsgs.length - 1].content || '') : '';
        const reply = (msg) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-captchaauto', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop',
                                             message: msg}]}));
        };
        const callRead = () => reply({
          role: 'assistant', content: '',
          tool_calls: [{id: 'tk-read-' + messages.length, type: 'function',
                        function: {name: 'read_page', arguments: '{}'}}],
        });
        // Every task starts with read_page. The self-clearing captcha task
        // continues after auto-pass (toolMsgs=1, second user message), so it
        // calls read_page once more and then finishes.
        if (toolMsgs.length === 0) return callRead();
        if (toolMsgs.length === 1) return callRead();
        reply({role: 'assistant',
               content: '自动通过任务成功：' +
                        (lastTool.includes('验证通过') ? '读到验证通过后的订单内容。' :
                         '页面状态：' + lastTool.slice(0, 60))});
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
    captchaMode: (document.querySelector('#captcha-mode') || {}).value || '',
    captchaStatus: txt('#captcha-status'),
    captchaOptions: Array.from(document.querySelectorAll('#captcha-mode option')).map((o) => o.value),
  };
})()`;

async function waitUi(cdp, pred, timeoutMs = 25000, stepMs = 120) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await cdp.ev(READ);
    if (pred(last)) return last;
    await sleep(stepMs);
  }
  return last;
}

async function saveMode(cdp, mode) {
  await cdp.ev(`(() => {
    const sel = document.querySelector('#captcha-mode');
    if (sel.value !== ${JSON.stringify(mode)}) {
      sel.value = ${JSON.stringify(mode)};
      sel.dispatchEvent(new Event('change', {bubbles: true}));
    }
    document.querySelector('#captcha-save').click();
    return true;
  })()`);
}

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const calls = [];
  const llm = await startLlm(calls);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m9-captcha-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, `${BASE}/verify-selfclear.html`,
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
      pageTarget = (await listTargets()).find((t) => t.url.startsWith(`${BASE}/verify-selfclear.html`));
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

    // ---- Check 1: default settings UI ----
    const init = await waitUi(ac, (s) => s.captchaMode === 'auto_once', 5000);
    check('settings panel shows captcha mode with default auto_once and 3 options',
          init.captchaMode === 'auto_once' &&
          init.captchaOptions.includes('manual') &&
          init.captchaOptions.includes('auto_once') &&
          init.captchaOptions.includes('direct_fail'),
          JSON.stringify({mode: init.captchaMode, options: init.captchaOptions}));

    // ---- Task A: auto_once, captcha clears during the 1.5s wait ----
    await page.ev(`(() => { location.href = '${BASE}/verify-selfclear.html'; return true; })()`);
    await sleep(900);
    await page.ev(`(() => {
      document.title = '安全验证';
      document.getElementById('app').innerHTML = '<h1>请完成安全验证</h1><p>请输入图形验证码</p>';
      setTimeout(function(){
        document.title = '验证通过';
        document.getElementById('app').innerHTML = '<h1>验证通过</h1><p>订单内容：Zsubera 自动通过测试订单，状态已完成。</p>';
      }, 600);
      return true;
    })()`);
    await ac.ev(`(() => {
      const el = document.querySelector('#intent');
      el.value = '自动通过验证码任务：读取通过后的订单内容';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#start').click();
      return true;
    })()`);
    const doneA = await waitUi(ac, (s) => s.status === '已完成' && s.startDisabled === false &&
                                         !s.takeoverVisible, 20000);
    check('auto_once: captcha cleared during wait -> task continues without pause and finishes',
          doneA.status === '已完成' && !doneA.takeoverVisible &&
          doneA.traces.some((t) => /检测到人机验证，自动尝试一次/.test(t)) &&
          doneA.traces.some((t) => /验证码自动尝试通过，继续任务/.test(t)) &&
          !doneA.traces.some((t) => /等待人工接管/.test(t)),
          JSON.stringify({status: doneA.status, traces: doneA.traces.slice(-4).map((t) => t.slice(-140))}));
    check('auto_once pass resumes the model conversation and completes the original task',
          doneA.conclusion.includes('自动通过任务成功') &&
          doneA.conclusion.includes('验证通过后的订单内容'),
          JSON.stringify({conclusion: doneA.conclusion.slice(0, 90)}));

    // ---- Task B: auto_once, persistent captcha + checkbox -> click once -> fail ----
    await page.ev(`(() => { location.href = '${BASE}/verify-hold.html'; return true; })()`);
    await sleep(800);
    const callsBeforeB = calls.length;
    const startB = Date.now();
    await ac.ev(`(() => {
      const el = document.querySelector('#intent');
      el.value = '验证码失败任务：查看需要人机验证的页面';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#start').click();
      return true;
    })()`);
    const failB = await waitUi(ac, (s) => s.status === '失败' && s.startDisabled === false &&
                                         !s.takeoverVisible, 15000);
    const elapsedB = Date.now() - startB;
    check('auto_once: persistent captcha tries checkbox once, re-checks and fails without pausing',
          failB.status === '失败' && !failB.takeoverVisible &&
          failB.traces.some((t) => /检测到人机验证，自动尝试一次/.test(t)) &&
          failB.traces.some((t) => /自动尝试点击人机验证勾选框/.test(t)) &&
          failB.traces.some((t) => /验证码自动尝试失败，任务终止/.test(t)),
          JSON.stringify({status: failB.status, elapsedMs: elapsedB, traces: failB.traces.filter((t) => /自动尝试|验证码/.test(t)).slice(0, 4).map((t) => t.slice(0, 80))}));
    check('auto_once failure explains the outcome and does not keep calling the model',
          failB.traces.some((t) => /已自动尝试一次仍未通过/.test(t) && /自动尝试一次后失败/.test(t)) &&
          calls.length === callsBeforeB + 1,
          JSON.stringify({callsBeforeB, callsNow: calls.length, elapsedMs: elapsedB}));
    check('auto_once attempt takes at least the 1.5s + 1s wait-and-recheck window',
          elapsedB >= 2000,
          `elapsedMs=${elapsedB}`);

    // ---- Save direct_fail through the settings UI ----
    await saveMode(ac, 'direct_fail');
    const savedDirect = await waitUi(ac, (s) => s.captchaStatus.includes('验证码处理方式已保存') &&
                                               s.captchaMode === 'direct_fail', 5000);
    check('settings UI saves direct_fail and reflects the persisted mode',
          savedDirect.captchaStatus.includes('验证码处理方式已保存') &&
          savedDirect.captchaMode === 'direct_fail',
          JSON.stringify({mode: savedDirect.captchaMode, status: savedDirect.captchaStatus}));

    // ---- Invalid mode is rejected and does not change the stored mode ----
    await ac.ev(`chrome.send('saveCaptchaMode', ['bogus'])`);
    const invalidRes = await waitUi(ac, (s) => s.captchaStatus.includes('无效的验证码处理方式'), 5000);
    check('invalid captcha mode is rejected',
          invalidRes.captchaStatus.includes('无效的验证码处理方式'),
          JSON.stringify({status: invalidRes.captchaStatus}));
    await sleep(400);

    // ---- Task C: direct_fail fails immediately with no auto attempt ----
    await page.ev(`(() => {
      document.title = '安全验证';
      document.getElementById('app').innerHTML = '<h1>请完成安全验证</h1><p>请输入图形验证码</p>';
      return true;
    })()`);
    await sleep(400);
    const callsBeforeC = calls.length;
    const startC = Date.now();
    await ac.ev(`(() => {
      const el = document.querySelector('#intent');
      el.value = '直接失败验证码任务：查看需要人机验证的页面';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#start').click();
      return true;
    })()`);
    const failC = await waitUi(ac, (s) => s.status === '失败' && s.startDisabled === false &&
                                         !s.takeoverVisible, 10000);
    const elapsedC = Date.now() - startC;
    check('direct_fail: captcha fails immediately with no auto-attempt and no pause',
          failC.status === '失败' && !failC.takeoverVisible &&
          failC.traces.some((t) => /验证码处理策略：直接失败/.test(t)) &&
          !failC.traces.some((t) => /自动尝试一次/.test(t)) &&
          calls.length === callsBeforeC + 1,
          JSON.stringify({status: failC.status, elapsedMs: elapsedC, traces: failC.traces.filter((t) => /验证码|直接失败/.test(t)).slice(0, 3).map((t) => t.slice(0, 80))}));
    check('direct_fail is faster than the auto attempt and reports the direct_fail strategy',
          elapsedC < elapsedB &&
          failC.traces.some((t) => /直接失败/.test(t) && /任务未继续执行/.test(t)),
          JSON.stringify({elapsedC, elapsedB}));

    // ---- Restore auto_once through the settings UI ----
    await saveMode(ac, 'auto_once');
    const savedAuto = await waitUi(ac, (s) => s.captchaStatus.includes('验证码处理方式已保存') &&
                                               s.captchaMode === 'auto_once', 5000);
    check('settings UI switches back to auto_once',
          savedAuto.captchaStatus.includes('验证码处理方式已保存') &&
          savedAuto.captchaMode === 'auto_once',
          JSON.stringify({mode: savedAuto.captchaMode}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m9-captchaauto-e2e] ERROR', e);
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
