#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Prominent task-failure card + per-domain navigation anti-retry guard E2E:
//   1) HTTP 402 failure shows #task-error-card with 模型余额不足 badge, full
//      HTTP 402 message, actionable hint and 前往模型设置 button, placed right
//      after #conclusion-card in the task flow (conclusion stays hidden).
//   2) 查看执行轨迹 expands trace; 前往模型设置 switches to settings view.
//   3) After recovery the next successful task hides the error card and shows
//      the normal conclusion card.
//   4) HTTP 401 fails once (non-retryable) with 模型设置分类 badge.
//   5) At 360px the failure card sits right below composer with zero overflow.
//   6) A model trying open_url 5 times on the same dead host only triggers 2
//      real navigations (action trace count == 2); results 3-5 carry the
//      已暂停重试 guard message, and tool messages carry 导航失败诊断.
//
// Usage: node scripts/m9_errorcard_e2e.mjs
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const D_TMP = 'D:\\zsubera-test-temp';
fs.mkdirSync(D_TMP, {recursive: true});
const CHROME = process.env.ZSUBERA_CHROME ||
    path.join(REPO, 'chromium', 'src', 'out', 'Agent', 'chrome.exe');
const AGENTD = process.env.ZSUBERA_AGENTD_PATH ||
    path.join(REPO, 'agentd', 'target', 'release', 'agentd.exe');
const POLICY = path.join(REPO, 'policy.toml');
const LLM_PORT = 19361;
const DEBUG_PORT = 19761;
const DEAD_PORT = 59996; // nothing listens here -> net::ERR_CONNECTION_REFUSED
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m9_errorcard_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const log = (...args) => console.log('[m9-errorcard-e2e]', ...args);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  close() { try { this.ws.close(); } catch (e) {} }
}

async function main() {
  let mode = '402';
  const chatCalls = [];
  const llm = http.createServer((req, res) => {
    if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) {
      res.writeHead(404); res.end(); return;
    }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let parsed = {};
      try { parsed = JSON.parse(body); } catch (e) {}
      chatCalls.push({mode, body: parsed});
      if (mode === '402' || mode === '401') {
        const code = mode === '402' ? 402 : 401;
        res.writeHead(code, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({error: {
          message: mode === '402' ? 'Insufficient Balance' : 'Invalid API key provided',
          type: mode === '402' ? 'billing_error' : 'authentication_error',
        }}));
        return;
      }
      const messages = (parsed.messages || []);
      const toolMsgs = messages.filter((m) => m.role === 'tool');
      let message;
      if (mode === 'navloop' && toolMsgs.length < 5) {
        const n = toolMsgs.length + 1;
        message = {
          role: 'assistant', content: '',
          tool_calls: [{id: 'call_nav_' + n, type: 'function',
                        function: {name: 'open_url', arguments: JSON.stringify({url: `http://127.0.0.1:${DEAD_PORT}/page${n}`})}}],
        };
      } else {
        message = mode === 'navloop' ?
            {role: 'assistant', content: '已停止重复打开并如实说明该主机无法连接。'} :
            {role: 'assistant', content: '恢复后的正常结论：任务完成。'};
      }
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({id: 'cmpl-err', object: 'chat.completion',
                              choices: [{index: 0, finish_reason: message.tool_calls ? 'tool_calls' : 'stop', message}]}));
    });
  });
  await new Promise((r) => llm.listen(LLM_PORT, '127.0.0.1', r));

  const userDataDir = fs.mkdtempSync(path.join(D_TMP, 'm9-errorcard-profile-'));
  const exportDir = fs.mkdtempSync(path.join(D_TMP, 'm9-errorcard-export-'));
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, 'about:blank',
  ], {
    env: {
      ...process.env, TEMP: D_TMP, TMP: D_TMP, TMPDIR: D_TMP,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'e2e-key', ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET, ZSUBERA_EXPORT_DIR: exportDir,
      ZSUBERA_NO_SHELL_OPEN: '1',
    },
    stdio: 'ignore',
  });

  let exitCode = 1;
  let cdp = null;
  const results = [];
  try {
    for (let i = 0; i < 80; i++) {
      try { if ((await fetch(`${D}/json/version`)).ok) break; } catch (e) {}
      await sleep(350);
    }
    await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'});
    await sleep(1200);
    const tabs = await (await fetch(`${D}/json/list`)).json();
    const target = tabs.find((t) => String(t.url).startsWith('chrome://agent'));
    cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.open();
    for (let i = 0; i < 60; i++) {
      if (await cdp.ev(`Boolean(document.querySelector('#task-error-card')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`)) break;
      await sleep(250);
    }
    await cdp.ev(`(() => { const o = document.querySelector('#onboarding-overlay'); if (o && !o.hidden) document.querySelector('#ob-skip').click(); return true; })()`);

    const check = (name, ok, extra = '') => {
      results.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };
    const startTask = async (intent) => {
      await cdp.ev(`(() => {
        document.querySelector('#tab-task').click();
        document.querySelector('#intent').value = ${JSON.stringify(intent)};
        document.querySelector('#start').click();
        return true;
      })()`);
      for (let i = 0; i < 30; i++) {
        await sleep(80);
        const st = await cdp.ev(`document.getElementById('status').textContent`);
        if (!['已完成', '失败', '已取消'].includes(st)) break;
      }
    };
    const waitDone = async (ms = 60000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        const st = await cdp.ev(`document.getElementById('status').textContent`);
        if (['已完成', '失败', '已取消'].includes(st)) { await sleep(400); return; }
        await sleep(200);
      }
    };

    // 1) 402 card
    mode = '402';
    await startTask('触发 402 测试');
    await waitDone(30000);
    const s402 = await cdp.ev(`(() => {
      const card = document.getElementById('task-error-card');
      const prev = card.previousElementSibling;
      return {
        hidden: card.hidden, h: card.getBoundingClientRect().height,
        prevId: prev ? prev.id : '', nextId: card.nextElementSibling ? card.nextElementSibling.id : '',
        kind: document.getElementById('task-error-kind').textContent,
        text: document.getElementById('task-error-text').textContent,
        hint: document.getElementById('task-error-hint').textContent,
        settingsHidden: document.getElementById('task-error-settings').hidden,
        conclusionHidden: document.getElementById('conclusion-card').hidden,
      };
    })()`);
    check('HTTP 402 failure shows prominent card with badge, full error, hint and settings button above fold',
          !s402.hidden && s402.h > 40 && s402.prevId === 'conclusion-card' &&
          s402.nextId === 'remember-conclusion-row' && s402.kind === '模型余额不足' &&
          s402.text.includes('HTTP 402') && /充值/.test(s402.hint) &&
          !s402.settingsHidden && s402.conclusionHidden,
          JSON.stringify(s402));

    // 2) Buttons
    await cdp.ev(`document.getElementById('task-error-trace').click()`);
    await sleep(100);
    const traceOpen = await cdp.ev(`document.getElementById('trace-section').open === true`);
    await cdp.ev(`document.getElementById('task-error-settings').click()`);
    await sleep(150);
    const settingsShown = await cdp.ev(`!document.getElementById('view-settings').hidden`);
    check('查看执行轨迹 opens trace and 前往模型设置 switches to settings view',
          traceOpen && settingsShown, JSON.stringify({traceOpen, settingsShown}));

    // 3) Recovery
    mode = 'ok';
    await startTask('充值到账后恢复任务');
    await waitDone(30000);
    const rec = await cdp.ev(`(() => ({
      status: document.getElementById('status').textContent,
      errHidden: document.getElementById('task-error-card').hidden,
      concHidden: document.getElementById('conclusion-card').hidden,
      conc: document.getElementById('conclusion').textContent,
    }))()`);
    check('after recovery next task hides error card and shows conclusion',
          rec.status === '已完成' && rec.errHidden && !rec.concHidden && rec.conc.includes('恢复后的正常结论'),
          JSON.stringify(rec));

    // 4) 401 single attempt
    mode = '401';
    const before401 = chatCalls.filter((c) => c.mode === '401').length;
    await startTask('触发 401 测试');
    await waitDone(30000);
    const s401 = await cdp.ev(`(() => ({
      status: document.getElementById('status').textContent,
      errHidden: document.getElementById('task-error-card').hidden,
      kind: document.getElementById('task-error-kind').textContent,
      text: document.getElementById('task-error-text').textContent,
    }))()`);
    const calls401 = chatCalls.filter((c) => c.mode === '401').length - before401;
    check('HTTP 401 fails in 1 attempt with API Key classification card',
          s401.status === '失败' && !s401.errHidden && s401.kind === 'API Key 无效或无权限' &&
          s401.text.includes('HTTP 401') && calls401 === 1,
          JSON.stringify({...s401, calls401}));

    // 5) Narrow 360px layout on error card (fresh 402)
    await cdp.send('Emulation.setDeviceMetricsOverride', {width: 360, height: 760, deviceScaleFactor: 1, mobile: false});
    await sleep(200);
    mode = '402';
    await startTask('窄屏 402 测试');
    await waitDone(30000);
    const narrowErr = await cdp.ev(`(() => {
      const comp = document.querySelector('.composer').getBoundingClientRect();
      const card = document.getElementById('task-error-card');
      const r = card.getBoundingClientRect();
      return {status: document.getElementById('status').textContent,
              gap: Math.round(r.top - comp.bottom), w: Math.round(r.width),
              overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth};
    })()`);
    check('at 360px failure card sits directly under composer (gap < 32px) with zero horizontal overflow',
          narrowErr.status === '失败' && narrowErr.gap < 32 && narrowErr.w >= 330 && narrowErr.overflow <= 1,
          JSON.stringify(narrowErr));
    await cdp.send('Emulation.setDeviceMetricsOverride', {width: 1100, height: 820, deviceScaleFactor: 1, mobile: false});
    await sleep(200);

    // 6) Navigation anti-retry guard
    mode = 'navloop';
    await startTask(`请反复打开 http://127.0.0.1:${DEAD_PORT} 测试防重试守卫`);
    await waitDone(60000);
    const navSnap = await cdp.ev(`(() => {
      const lis = Array.from(document.querySelectorAll('#trace li'));
      const titles = lis.map((li) => (li.querySelector('summary span:last-child') || {}).textContent || '');
      const traceText = document.getElementById('trace').textContent || '';
      return {
        status: document.getElementById('status').textContent,
        conc: document.getElementById('conclusion').textContent,
        actionNavCount: titles.filter((t) => t === 'open_url').length,
        resultFailCount: titles.filter((t) => t === 'open_url 失败').length,
        traceText,
      };
    })()`);
    const allToolText = chatCalls.filter((c) => c.mode === 'navloop').flatMap((c) =>
        (c.body.messages || []).filter((m) => m.role === 'tool').map((m) => String(m.content || ''))).join('\n');
    check('same-host retry guard caps real navigations at 2 for 5 open_url calls and feeds stop/proxy guidance to model',
          navSnap.status === '已完成' && navSnap.actionNavCount === 2 &&
          navSnap.resultFailCount >= 4 && navSnap.traceText.includes('已暂停重试') &&
          allToolText.includes('导航失败诊断') && allToolText.includes('已暂停重试'),
          JSON.stringify({status: navSnap.status, actionNavCount: navSnap.actionNavCount,
                          resultFailCount: navSnap.resultFailCount,
                          sawHint: allToolText.includes('导航失败诊断')}));

    const allOk = results.every((r) => r.ok);
    log(`E2E RESULT: ${allOk ? 'PASS' : 'FAIL'} (${results.filter((r) => r.ok).length}/${results.length})`);
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m9-errorcard-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    if (cdp) cdp.close();
    try { chrome.kill(); } catch (e) {}
    llm.close();
    await sleep(800);
    try { fs.rmSync(userDataDir, {recursive: true, force: true, maxRetries: 3}); } catch (e) {}
    try { fs.rmSync(exportDir, {recursive: true, force: true, maxRetries: 3}); } catch (e) {}
  }
  process.exit(exitCode);
}

main();
