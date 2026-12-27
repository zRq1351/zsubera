#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// M2 site-policy deny-list end-to-end test ("禁止写入的站点"):
//   - settings view exposes the deny-hosts textarea; hosts are normalized
//   - a write (fill) on a denied host is rejected by agentd's policy engine
//     with reason site_policy_denied: no confirmation card is shown, the page
//     is untouched and the audit chain records a deny decision
//   - reads / navigation on the denied host are still allowed
//   - clearing the deny list restores normal same-site writes with preview
//
// Usage: node scripts/m2_policy_deny_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m2_policy_deny_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18811;
const LLM_PORT = 18812;
const DEBUG_PORT = 19542;
const START_URL = `http://127.0.0.1:${SITE_PORT}/start.html`;

const log = (...args) => console.log('[m2-policy-deny-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const START_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>M2 禁止写入测试页</title></head>
<body>
<h1>M2 禁止写入测试页</h1>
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
        const respond = (message, finishReason) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-m2-policy-deny',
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
          callTool('open_url', {url: START_URL});
          return;
        }
        if (toolMsgs.length === 1) {
          callTool('fill', {selector: '#q', value: '禁止写入测试'});
          return;
        }
        const fillResult = String(toolMsgs[1].content || '');
        const blocked = /^ERROR:/.test(fillResult) ||
            /策略层拒绝|site_policy_denied/.test(fillResult);
        respond(
            {role: 'assistant', content: blocked ? '写入被策略拒绝' : '写入成功执行'},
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
  return {
    status, conclusion, conclusionShown: card ? !card.hidden : false,
    pending, traceItems, auditItems,
    policy: {
      strictChecked: (document.querySelector('#policy-strict') || {}).checked,
      hosts: (document.querySelector('#policy-confirm-hosts') || {}).value,
      denyHosts: (document.querySelector('#policy-deny-hosts') || {}).value,
      status: (document.querySelector('#policy-status') || {}).textContent || '',
    },
  };
})()`;

async function savePolicy(cdp, strict, confirmText, denyText) {
  await cdp.evaluate(`(() => {
    document.querySelector('#tab-settings').click();
    const strict = document.querySelector('#policy-strict');
    strict.checked = ${strict ? 'true' : 'false'};
    strict.dispatchEvent(new Event('change', {bubbles: true}));
    const hosts = document.querySelector('#policy-confirm-hosts');
    hosts.value = ${JSON.stringify(confirmText)};
    hosts.dispatchEvent(new Event('input', {bubbles: true}));
    const deny = document.querySelector('#policy-deny-hosts');
    deny.value = ${JSON.stringify(denyText)};
    deny.dispatchEvent(new Event('input', {bubbles: true}));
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
  await sleep(400);
  ui = await cdp.evaluate(READ_STATE);
  return ui.policy;
}

async function runTask(cdp) {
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
  for (let i = 0; i < 200; i++) {
    await sleep(250);
    snap = await cdp.evaluate(READ_STATE);
    if (snap.pending && !pendingSeen) {
      pendingSeen = snap.pending;
    }
    if (snap.status === '已完成' || snap.status === '失败' ||
        snap.status === '已取消') {
      await sleep(500);
      snap = await cdp.evaluate(READ_STATE);
      break;
    }
  }
  log(`status=${snap.status} conclusion=${(snap.conclusion || '').slice(0, 60)}`);
  log(`trace=${snap.traceItems.map((t) => `${t.kind}:${t.title}`).join(' | ')}`);
  log(`audit=${snap.auditItems.map((a) => a.summary).join(' | ')}`);
  return {snap, pendingSeen};
}

const pageValue = async () => JSON.parse(await evalOnPage(
    `JSON.stringify({q: document.querySelector('#q').value})`));

async function main() {
  if (!fs.existsSync(CHROME)) {
    throw new Error('chrome.exe not found: ' + CHROME);
  }
  if (!fs.existsSync(AGENTD)) {
    throw new Error('agentd.exe not found: ' + AGENTD);
  }
  const siteServer = await startSiteServer();
  const {server: llmServer} = await startFakeLlm();
  const userDataDir = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m2-policy-deny-')); process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} }); return d; })();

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
          `Boolean(document.querySelector('#policy-deny-hosts')) && ` +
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
    check('settings view shows an empty deny-hosts list by default',
          defaults.denyHosts === '' && defaults.hosts === '' &&
          defaults.strictChecked === false,
          JSON.stringify(defaults));

    // ---- 2) Save deny list with normalization ----
    const saved = await savePolicy(
        cdp, false, '', `http://127.0.0.1:${SITE_PORT}/some/path\n*.Example.COM\n\nbad host`);
    check('deny-host rules are normalized from pasted URLs / wildcards',
          saved.status === '策略已保存' && saved.strictChecked === false &&
          saved.hosts === '' && saved.denyHosts === '127.0.0.1\nexample.com',
          JSON.stringify({hosts: saved.hosts, deny: saved.denyHosts}));

    // ---- 3) Write on a denied host is denied outright (no confirm card) ----
    const t1 = await runTask(cdp);
    const p1 = await pageValue();
    check('write on a denied host is rejected without any confirmation card',
          t1.pendingSeen === null && t1.snap.status === '已完成' &&
          /写入被策略拒绝/.test(t1.snap.conclusion) && p1.q === '',
          JSON.stringify({q: p1.q, conclusion: t1.snap.conclusion,
                          pending: t1.pendingSeen}));
    const preview1 = t1.snap.traceItems.find((t) => t.kind === 'preview');
    const denyTrace = t1.snap.traceItems.find(
        (t) => t.kind === 'policy' && /策略层拒绝执行/.test(t.title));
    check('preview flags the deny list and agentd denies with site_policy_denied',
          Boolean(preview1) &&
          /risk=write_same_site/.test(preview1.detail) &&
          /禁止写入的站点/.test(preview1.detail) &&
          /直接拒绝/.test(preview1.detail) &&
          Boolean(denyTrace) &&
          /decision=deny reason=site_policy_denied/.test(denyTrace.detail) &&
          !t1.snap.traceItems.some(
              (t) => t.kind === 'action' && t.title === 'fill'),
          JSON.stringify({preview: preview1 && preview1.detail.slice(0, 160),
                          deny: denyTrace && denyTrace.detail.slice(0, 140)}));
    const a1 = t1.snap.auditItems.map((a) => JSON.parse(a.body));
    const fillAudit = a1.find((r) => r.type === 'fill');
    check('audit chain records the denied write and the allowed read',
          a1.length === 2 &&
          a1.some((r) => r.type === 'navigate' && r.risk === 'read' &&
              r.decision === 'allow') &&
          Boolean(fillAudit) && fillAudit.decision === 'deny' &&
          fillAudit.risk === 'write_same_site' &&
          fillAudit.consent == null,
          JSON.stringify(a1.map(
              (r) => [r.type, r.risk, r.decision, r.consent && r.consent.by])));

    // ---- 4) Clearing the deny list restores same-site writes ----
    const cleared = await savePolicy(cdp, false, '', '');
    const t2 = await runTask(cdp);
    const p2 = await pageValue();
    const a2 = t2.snap.auditItems.map((a) => JSON.parse(a.body));
    const fill2 = a2.find((r) => r.type === 'fill');
    check('clearing the deny list auto-allows the same-site fill again',
          cleared.status === '策略已保存' && cleared.denyHosts === '' &&
          t2.pendingSeen === null && t2.snap.status === '已完成' &&
          /写入成功执行/.test(t2.snap.conclusion) && p2.q === '禁止写入测试' &&
          Boolean(fill2) && fill2.decision === 'allow' &&
          fill2.risk === 'write_same_site' && fill2.consent &&
          fill2.consent.by === 'system',
          JSON.stringify({q: p2.q, fill: fill2 ?
              [fill2.risk, fill2.decision, fill2.consent && fill2.consent.by] :
              null}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m2-policy-deny-e2e] ERROR', e);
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
