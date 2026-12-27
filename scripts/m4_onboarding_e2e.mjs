#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// First-run onboarding wizard E2E:
//   - a fresh profile without any API key auto-opens the onboarding overlay
//     (step 1) and shows the setup banner
//   - 「保存并继续」 with an empty key is rejected with a clear message
//   - 「保存并测试连接」 saves the LLM settings and reports 连接成功, staying on step 1
//   - 「保存并继续」 advances to step 2 (privacy + confirmation policy summary,
//     step dots update); 「上一步」 goes back; 「我已了解，开始使用」 closes the
//     overlay, hides the banner, prefills the example intent and a task runs
//   - a freshly opened chrome://agent tab does not auto-open onboarding again;
//     「重新打开新手引导」 shows it, 「跳过，稍后配置」 closes it
//
// Usage: node scripts/m4_onboarding_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m4_onboarding_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18869;
const LLM_PORT = 18870;
const DEBUG_PORT = 19565;

const log = (...args) => console.log('[m4-onboarding-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const START_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>引导任务页</title></head>
<body><h1>引导任务页</h1><p>新手引导完成后运行的任务页。</p></body></html>`;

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
  const calls = [];
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url.endsWith('/models')) {
        calls.push({auth: req.headers.authorization || '', modelsRequest: true});
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({
          object: 'list',
          data: [{id: 'zsubera-fake-model', object: 'model', created: 0,
                  owned_by: 'zsubera'}],
        }));
        return;
      }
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
        calls.push({auth: req.headers.authorization || '', body: parsed});
        const isTest = (parsed.messages || []).length <= 2 &&
            (parsed.max_tokens != null || parsed.max_completion_tokens != null);
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({
          id: 'chatcmpl-onboarding',
          object: 'chat.completion',
          model: parsed.model || 'zsubera-fake-model',
          choices: [{
            index: 0,
            finish_reason: 'stop',
            message: {
              role: 'assistant',
              content: isTest ? '连接正常' : '新手引导测试完成',
            },
          }],
          usage: {prompt_tokens: 5, completion_tokens: 5, total_tokens: 10},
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

const READ_STATE = `(() => {
  const txt = (sel) => (document.querySelector(sel) || {}).textContent || '';
  const hidden = (sel) => {
    const el = document.querySelector(sel);
    return el ? !!el.hidden : true;
  };
  const cls = (sel) => {
    const el = document.querySelector(sel);
    return el ? el.className : '';
  };
  const val = (sel) => {
    const el = document.querySelector(sel);
    return el ? el.value : null;
  };
  return {
    overlayHidden: hidden('#onboarding-overlay'),
    step1Hidden: hidden('#ob-step-1'),
    step2Hidden: hidden('#ob-step-2'),
    obStatus: txt('#ob-status'),
    obStatusError: (document.querySelector('#ob-status') || {classList: {contains: () => false}}).classList.contains('error'),
    dot1Class: cls('#ob-dot-1'),
    dot2Class: cls('#ob-dot-2'),
    step2Text: txt('#ob-step-2'),
    bannerHidden: hidden('#setup-banner'),
    intent: val('#intent'),
    status: txt('#status'),
    conclusion: txt('#conclusion'),
  };
})()`;

async function waitFor(cdp, pred, timeoutMs = 12000, stepMs = 120) {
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

async function openAgentTab() {
  const res = await fetch(
      `http://127.0.0.1:${DEBUG_PORT}/json/new?` +
      encodeURIComponent('chrome://agent/'),
      {method: 'PUT'});
  const target = await res.json();
  await sleep(700);
  const cdp = new CdpConnection(target.webSocketDebuggerUrl);
  await cdp.open();
  await cdp.send('Runtime.enable').catch(() => {});
  let ready = false;
  for (let i = 0; i < 60; i++) {
    ready = await cdp.evaluate(
        `Boolean(document.querySelector('#intent')) && ` +
        `typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
    if (ready) {
      break;
    }
    await sleep(400);
  }
  return {cdp, ready};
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
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m4-onboarding-'));
  process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} });
  return d;
})();
  const env = {...process.env};
  delete env.ZSUBERA_LLM_BASE_URL;
  delete env.ZSUBERA_LLM_API_KEY;
  delete env.ZSUBERA_LLM_MODEL;
  delete env.ZSUBERA_EXPORT_DIR;

  log('launching chrome with profile', userDataDir);
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`,
    `http://127.0.0.1:${SITE_PORT}/start.html`,
  ], {
    env: {
      ...env,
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
    const first = await openAgentTab();
    opened.push(first.cdp);
    if (!first.ready) {
      throw new Error('chrome://agent WebUI did not become ready');
    }
    const cdp = first.cdp;

    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok), extra});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    // 1) Auto-open on a fresh profile with no API key.
    let snap = await waitFor(
        cdp, (s) => s.overlayHidden === false && s.step1Hidden === false, 8000);
    log('fresh state: ' + JSON.stringify({overlayHidden: snap.overlayHidden,
        step1Hidden: snap.step1Hidden, bannerHidden: snap.bannerHidden}));
    check('fresh profile auto-opens the onboarding overlay at step 1 and shows the setup banner',
          snap.overlayHidden === false && snap.step1Hidden === false &&
          snap.step2Hidden === true && snap.bannerHidden === false &&
          !snap.dot1Class.includes('active') === false,
          JSON.stringify({overlayHidden: snap.overlayHidden,
                          step1Hidden: snap.step1Hidden,
                          bannerHidden: snap.bannerHidden,
                          dot1: snap.dot1Class}));

    // 2) Empty key is rejected.
    await cdp.evaluate(
        `(() => { document.querySelector('#ob-save-next').click(); return true; })()`);
    await sleep(250);
    snap = await cdp.evaluate(READ_STATE);
    log('empty-key validation: ' + JSON.stringify(snap.obStatus));
    check('saving with an empty API Key is rejected with a clear message',
          /请填写 API Key/.test(snap.obStatus || '') &&
          snap.overlayHidden === false && snap.step1Hidden === false,
          JSON.stringify({obStatus: snap.obStatus}));

    // 3) Fill in the fake LLM and test the connection.
    const LLM_BASE = `http://127.0.0.1:${LLM_PORT}/v1`;
    await cdp.evaluate(`(() => {
      const set = (id, v) => {
        const el = document.querySelector(id);
        el.value = v;
        el.dispatchEvent(new Event('input', {bubbles: true}));
      };
      set('#ob-base-url', ${JSON.stringify(LLM_BASE)});
      set('#ob-model', 'zsubera-fake-model');
      set('#ob-api-key', 'sk-onboarding-test-key');
      document.querySelector('#ob-save-test').click();
      return true;
    })()`);
    snap = await waitFor(
        cdp, (s) => /连接成功|连接失败/.test(s.obStatus || ''), 12000, 150);
    log('test result: ' + JSON.stringify(snap.obStatus));
    check('「保存并测试连接」 saves the settings and reports 连接成功 without leaving step 1',
          /连接成功/.test(snap.obStatus || '') &&
          snap.overlayHidden === false && snap.step1Hidden === false &&
          calls.some((c) => /Bearer sk-onboarding-test-key/.test(c.auth)),
          JSON.stringify({obStatus: snap.obStatus, calls: calls.length}));

    // 4) Save & continue -> step 2; back -> step 1; continue again -> step 2.
    await cdp.evaluate(
        `(() => { document.querySelector('#ob-save-next').click(); return true; })()`);
    snap = await waitFor(
        cdp, (s) => s.step2Hidden === false && s.step1Hidden === true, 8000, 120);
    const step2Text = snap.step2Text || '';
    check('「保存并继续」 advances to step 2 with privacy/policy summary and updated step dots',
          snap.overlayHidden === false && snap.step2Hidden === false &&
          snap.step1Hidden === true &&
          snap.dot1Class.includes('done') && snap.dot2Class.includes('active') &&
          step2Text.includes('本地脱敏') && step2Text.includes('提示注入防线') &&
          step2Text.includes('写操作护栏') && step2Text.includes('禁止写入名单'),
          JSON.stringify({dot1: snap.dot1Class, dot2: snap.dot2Class,
                          step2Len: step2Text.length}));
    await cdp.evaluate(
        `(() => { document.querySelector('#ob-back').click(); return true; })()`);
    await sleep(200);
    const backSnap = await cdp.evaluate(READ_STATE);
    await cdp.evaluate(
        `(() => { document.querySelector('#ob-save-next').click(); return true; })()`);
    snap = await waitFor(
        cdp, (s) => s.step2Hidden === false && s.step1Hidden === true, 8000, 120);
    log('after back & continue again: step2Hidden=' + snap.step2Hidden);

    // 5) Finish -> overlay closes, banner hides, example intent prefilled, task runs.
    await cdp.evaluate(
        `(() => { document.querySelector('#ob-finish').click(); return true; })()`);
    await sleep(600);
    snap = await cdp.evaluate(READ_STATE);
    log('after finish: ' + JSON.stringify({overlayHidden: snap.overlayHidden,
        bannerHidden: snap.bannerHidden, intent: (snap.intent || '').slice(0, 40)}));
    const examplePrefilled = /developer\.mozilla\.org/.test(snap.intent || '');
    const overlayClosed = snap.overlayHidden === true && snap.bannerHidden === true;
    await cdp.evaluate(
        `(() => { document.querySelector('#start').click(); return true; })()`);
    // Let the new task leave any previous terminal state, then wait for it.
    await sleep(300);
    let done = null;
    for (let i = 0; i < 150; i++) {
      await sleep(150);
      done = await cdp.evaluate(READ_STATE);
      if (done.status === '已完成' || done.status === '失败' ||
          done.status === '已取消') {
        await sleep(400);
        done = await cdp.evaluate(READ_STATE);
        break;
      }
    }
    log(`task after onboarding: status=${done.status} conclusion=${done.conclusion}`);
    check('finishing onboarding closes the overlay, hides the banner, prefills the example intent and a task runs',
          backSnap.step1Hidden === false && overlayClosed &&
          examplePrefilled && done.status === '已完成' &&
          /新手引导测试完成/.test(done.conclusion || ''),
          JSON.stringify({backStep1Visible: backSnap.step1Hidden === false,
                          overlayClosed, examplePrefilled,
                          status: done.status,
                          conclusion: (done.conclusion || '').slice(0, 30)}));

    // 6) Fresh agent tab: onboarding does not auto-open; reopen -> skip works.
    const second = await openAgentTab();
    opened.push(second.cdp);
    const cdp2 = second.cdp;
    await sleep(800);
    let snap2 = await cdp2.evaluate(READ_STATE);
    const noAutoOpen = snap2.overlayHidden === true && snap2.bannerHidden === true;
    await cdp2.evaluate(
        `(() => { document.querySelector('#tab-settings').click(); return true; })()`);
    await sleep(350);
    await cdp2.evaluate(
        `(() => { document.querySelector('#reopen-onboarding').click(); return true; })()`);
    await sleep(400);
    snap2 = await cdp2.evaluate(READ_STATE);
    const reopened = snap2.overlayHidden === false && snap2.step1Hidden === false;
    await cdp2.evaluate(
        `(() => { document.querySelector('#ob-skip').click(); return true; })()`);
    await sleep(500);
    snap2 = await cdp2.evaluate(READ_STATE);
    const skipped = snap2.overlayHidden === true;
    log(`second tab: noAutoOpen=${noAutoOpen} reopened=${reopened} skipped=${skipped}`);
    check('a fresh agent tab does not auto-open onboarding; 重新打开 shows it and 跳过 closes it',
          noAutoOpen && reopened && skipped,
          JSON.stringify({noAutoOpen, reopened, skipped}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m4-onboarding-e2e] ERROR', e);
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
