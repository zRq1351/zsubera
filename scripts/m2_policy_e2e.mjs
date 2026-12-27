#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// M2 site-policy settings end-to-end test:
//   - settings view shows the 安全策略 panel (strict toggle + confirm-host list)
//   - default policy: same-site write (fill) is allowed with preview, no card
//   - "所有写操作一律需要人工确认" escalates same-site writes to a confirm card;
//     approving executes with user consent in the audit record
//   - confirm-host list (normalized from pasted URLs / wildcards) forces a
//     confirm card for writes on that host; rejecting leaves the page untouched
//   - clearing the policy restores automatic same-site writes
//
// Usage: node scripts/m2_policy_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m2_policy_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18801;
const LLM_PORT = 18802;
const DEBUG_PORT = 19537;
const START_URL = `http://127.0.0.1:${SITE_PORT}/start.html`;

const log = (...args) => console.log('[m2-policy-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const START_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>M2 策略测试页</title></head>
<body>
<h1>M2 策略测试页</h1>
<input id="q" placeholder="输入">
<button id="go" type="button">提交</button>
<div id="out">未提交</div>
<script>
  document.getElementById('go').onclick = function() {
    document.getElementById('out').textContent =
        '已提交:' + document.getElementById('q').value;
  };
</script>
</body></html>`;

function startSiteServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const pathname = new URL(req.url, 'http://x').pathname;
      if (pathname === '/start.html' || pathname === '/') {
        res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
        res.end(START_HTML);
        return;
      }
      res.writeHead(404);
      res.end('not found');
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
        const last = toolMsgs.length ?
            String(toolMsgs[toolMsgs.length - 1].content || '') : '';
        const respond = (message, finishReason) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-m2-policy',
            object: 'chat.completion',
            choices: [{index: 0, message, finish_reason: finishReason}],
          }));
        };
        if (toolMsgs.length === 0) {
          respond(
              {
                role: 'assistant',
                content: '',
                tool_calls: [{
                  id: 'call_open',
                  type: 'function',
                  function: {
                    name: 'open_url',
                    arguments: JSON.stringify({url: START_URL}),
                  },
                }],
              },
              'tool_calls');
          return;
        }
        if (toolMsgs.length === 1) {
          respond(
              {
                role: 'assistant',
                content: '',
                tool_calls: [{
                  id: 'call_fill',
                  type: 'function',
                  function: {
                    name: 'fill',
                    arguments: JSON.stringify({selector: '#q', value: '策略测试'}),
                  },
                }],
              },
              'tool_calls');
          return;
        }
        const blocked = /^ERROR:/.test(last) ||
            /人工确认未通过|策略层拒绝/.test(last);
        respond(
            {role: 'assistant', content: blocked ? '写入未执行' : '策略测试完成'},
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

async function findPageTarget() {
  const list = await (await fetch(
      `http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
  return list.find((x) =>
      x.type === 'page' && x.url.startsWith(`http://127.0.0.1:${SITE_PORT}/`));
}

async function evalOnPage(expr) {
  const target = await findPageTarget();
  if (!target) {
    return null;
  }
  const pageCdp = new CdpConnection(target.webSocketDebuggerUrl);
  await pageCdp.open();
  try {
    return await pageCdp.evaluate(expr);
  } finally {
    pageCdp.close();
  }
}

const READ_STATE = `(() => {
  const status = (document.querySelector('#status') || {}).textContent || '';
  const conclusion = (document.querySelector('#conclusion') || {}).textContent || '';
  const card = document.querySelector('#conclusion-card');
  const confirmCard = document.querySelector('#confirm-card');
  const pending = confirmCard && !confirmCard.hidden ? {
    summary: (document.querySelector('#confirm-summary') || {}).textContent || '',
    fields: Array.from(document.querySelectorAll('#confirm-fields li')).map(li => li.textContent),
  } : null;
  const traceItems = Array.from(document.querySelectorAll('#trace li')).map(li => ({
    kind: (li.querySelector('.kind') || {}).textContent || '',
    title: (li.querySelector('summary span:last-child') || {}).textContent || '',
    detail: (li.querySelector('pre') || {}).textContent || '',
  }));
  const auditItems = Array.from(document.querySelectorAll('#audit > li')).map(li => ({
    summary: (li.querySelector('summary') || {}).textContent || '',
    body: (li.querySelector('pre') || {}).textContent || '',
  }));
  const policyStrict = document.querySelector('#policy-strict');
  const policyHosts = document.querySelector('#policy-confirm-hosts');
  return {
    status, conclusion, conclusionShown: card ? !card.hidden : false,
    pending, traceItems, auditItems,
    policy: {
      strictChecked: policyStrict ? policyStrict.checked : null,
      hosts: policyHosts ? policyHosts.value : null,
      status: (document.querySelector('#policy-status') || {}).textContent || '',
    },
  };
})()`;

async function runTask(cdp, kind, action, auditTarget) {
  log(`--- task [${kind}] action=${action} ---`);
  await cdp.evaluate(`(() => {
    document.querySelector('#tab-task').click();
    const el = document.querySelector('#intent');
    el.value = '策略测试：填写输入框';
    el.dispatchEvent(new Event('input', {bubbles: true}));
    document.querySelector('#start').click();
    return true;
  })()`);
  let snap = null;
  let pendingSeen = null;
  let acted = false;
  for (let i = 0; i < 200; i++) {
    await sleep(300);
    snap = await cdp.evaluate(READ_STATE);
    if (snap.pending && !acted) {
      pendingSeen = snap.pending;
      log(`pending card: ${snap.pending.summary} | ${snap.pending.fields.join(' ; ')}`);
      if (action !== 'none') {
        await cdp.evaluate(`(() => { document.querySelector('${
            action === 'approve' ? '#confirm-approve' : '#confirm-reject'}').click(); return true; })()`);
      }
      acted = true;
    }
    const done = snap.status === '已完成' || snap.status === '失败' ||
        snap.status === '已取消';
    if (done && snap.auditItems.length >= auditTarget && !snap.pending) {
      break;
    }
  }
  log(`status=${snap.status} conclusion=${(snap.conclusion || '').slice(0, 60)}`);
  log(`trace=${snap.traceItems.map((t) => `${t.kind}:${t.title}`).join(' | ')}`);
  log(`audit=${snap.auditItems.map((a) => a.summary).join(' | ')}`);
  return {snap, pendingSeen};
}

async function savePolicy(cdp, strict, hostsText) {
  await cdp.evaluate(`(() => {
    document.querySelector('#tab-settings').click();
    const strict = document.querySelector('#policy-strict');
    strict.checked = ${strict ? 'true' : 'false'};
    strict.dispatchEvent(new Event('change', {bubbles: true}));
    const hosts = document.querySelector('#policy-confirm-hosts');
    hosts.value = ${JSON.stringify(hostsText)};
    hosts.dispatchEvent(new Event('input', {bubbles: true}));
    document.querySelector('#policy-save').click();
    return true;
  })()`);
  let ui = null;
  for (let i = 0; i < 40; i++) {
    await sleep(200);
    ui = await cdp.evaluate(READ_STATE);
    if (ui.policy.status === '策略已保存') {
      break;
    }
  }
  // Wait for the settings snapshot pushed after saving (normalized hosts).
  await sleep(400);
  ui = await cdp.evaluate(READ_STATE);
  return ui.policy;
}

async function main() {
  if (!fs.existsSync(CHROME)) {
    throw new Error('chrome.exe not found: ' + CHROME);
  }
  if (!fs.existsSync(AGENTD)) {
    throw new Error('agentd.exe not found: ' + AGENTD);
  }
  const siteServer = await startSiteServer();
  const {server: llmServer} = await startFakeLlm();
  const userDataDir = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m2-policy-')); process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} }); return d; })();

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
          `Boolean(document.querySelector('#policy-strict')) && ` +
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

    // ---- 1) Default settings view ----
    await cdp.evaluate(
        `(() => { document.querySelector('#tab-settings').click(); return true; })()`);
    await sleep(500);
    const defaults = (await cdp.evaluate(READ_STATE)).policy;
    check('settings view shows default site policy (not strict, no hosts)',
          defaults.strictChecked === false && defaults.hosts === '',
          JSON.stringify(defaults));

    // ---- 2) Default policy: same-site fill auto-allowed ----
    const t1 = await runTask(cdp, 'default', 'none', 2);
    const pageAfter = async () => JSON.parse(await evalOnPage(
        `JSON.stringify({q: document.querySelector('#q').value,
                         out: document.querySelector('#out').textContent})`));
    const p1 = await pageAfter();
    const a1 = t1.snap.auditItems.map((a) => JSON.parse(a.body));
    const fill1 = a1.find((r) => r.type === 'fill');
    check('default policy auto-allows same-site fill with system preview',
          !t1.pendingSeen && t1.snap.status === '已完成' &&
          /策略测试完成/.test(t1.snap.conclusion) && p1.q === '策略测试' &&
          Boolean(fill1) && fill1.decision === 'allow' &&
          fill1.risk === 'write_same_site' && fill1.consent &&
          fill1.consent.by === 'system',
          JSON.stringify({q: p1.q, fill: fill1 ?
              [fill1.risk, fill1.decision, fill1.consent && fill1.consent.by] : null}));

    // ---- 3) Strict mode: every write needs confirmation; approve executes ----
    const pol1 = await savePolicy(cdp, true, '');
    check('saving strict policy persists the toggle',
          pol1.status === '策略已保存' && pol1.strictChecked === true,
          JSON.stringify(pol1));
    const t2 = await runTask(cdp, 'strict', 'approve', 2);
    const p2 = await pageAfter();
    const a2 = t2.snap.auditItems.map((a) => JSON.parse(a.body));
    const fill2 = a2.find((r) => r.type === 'fill');
    check('strict mode forces a confirm card for same-site fill',
          Boolean(t2.pendingSeen) &&
          /填写/.test(t2.pendingSeen.summary || '') &&
          t2.pendingSeen.fields.some(
              (f) => /所有写操作一律需要人工确认/.test(f)) &&
          t2.snap.traceItems.some((t) => t.kind === 'preview' &&
              /risk=write_cross_site/.test(t.detail) &&
              /一律需要人工确认/.test(t.detail)),
          t2.pendingSeen ? t2.pendingSeen.fields.join(' ; ') : 'no card');
    check('approving in strict mode executes with user consent in audit',
          t2.snap.status === '已完成' &&
          /策略测试完成/.test(t2.snap.conclusion) && p2.q === '策略测试' &&
          Boolean(fill2) && fill2.decision === 'allow' &&
          fill2.risk === 'write_cross_site' && fill2.consent &&
          fill2.consent.by === 'user' &&
          /^[0-9a-f]{64}$/.test(fill2.consent.preview_hash || ''),
          JSON.stringify({q: p2.q, fill: fill2 ?
              [fill2.risk, fill2.decision, fill2.consent && fill2.consent.by] : null}));

    // ---- 4) Confirm-host list: normalized hosts force confirmation ----
    const pol2 = await savePolicy(
        cdp, false, 'http://127.0.0.1:18801/some/path\n*.Example.COM\n\nbad host');
    check('confirm-host rules are normalized from pasted URLs / wildcards',
          pol2.status === '策略已保存' && pol2.strictChecked === false &&
          pol2.hosts === '127.0.0.1\nexample.com',
          JSON.stringify({strict: pol2.strictChecked, hosts: pol2.hosts}));
    const t3 = await runTask(cdp, 'host-rule', 'reject', 1);
    const p3 = await pageAfter();
    check('host in confirm list forces a confirm card even without strict mode',
          Boolean(t3.pendingSeen) &&
          /填写/.test(t3.pendingSeen.summary || '') &&
          t3.pendingSeen.fields.some(
              (f) => /「始终需要人工确认的站点」/.test(f)),
          t3.pendingSeen ? t3.pendingSeen.fields.join(' ; ') : 'no card');
    check('rejecting leaves the page untouched and reports to the model',
          t3.snap.status === '已完成' &&
          /写入未执行/.test(t3.snap.conclusion) && p3.q === '' &&
          t3.snap.traceItems.some((t) => /人工确认未通过/.test(t.title)) &&
          !t3.snap.traceItems.some((t) => t.kind === 'action' &&
              t.title === 'fill'),
          JSON.stringify({q: p3.q, conclusion: t3.snap.conclusion}));

    // ---- 5) Clearing the policy restores automatic same-site writes ----
    const pol3 = await savePolicy(cdp, false, '');
    check('clearing policy saves empty host list', pol3.status === '策略已保存' &&
          pol3.strictChecked === false && pol3.hosts === '',
          JSON.stringify(pol3));
    const t4 = await runTask(cdp, 'cleared', 'none', 2);
    const p4 = await pageAfter();
    check('cleared policy auto-allows same-site fill again',
          !t4.pendingSeen && t4.snap.status === '已完成' &&
          /策略测试完成/.test(t4.snap.conclusion) && p4.q === '策略测试',
          JSON.stringify({q: p4.q, conclusion: t4.snap.conclusion}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m2-policy-e2e] ERROR', e);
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
