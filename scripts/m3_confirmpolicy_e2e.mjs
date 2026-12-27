#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// One-click site policy from the confirmation card E2E:
//   - a pending write confirmation on http://127.0.0.1 shows
//     「总是确认「127.0.0.1」」 and 「禁止写入「127.0.0.1」」 buttons
//   - 「总是确认」 adds the host to confirm_hosts, keeps the current card
//     pending (nothing is approved), and forces confirmation on later writes
//     even with strict policy turned off
//   - 「禁止写入」 moves the host to deny_hosts, rejects the current write, and
//     later writes to that host are denied by policy without any card
//
// Usage: node scripts/m3_confirmpolicy_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m3_confirmpolicy_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18839;
const LLM_PORT = 18840;
const DEBUG_PORT = 19556;
const START_URL = `http://127.0.0.1:${SITE_PORT}/start.html`;

const log = (...args) => console.log('[m3-confirmpolicy-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const START_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>确认卡片策略测试页</title></head>
<body><h1>确认卡片策略测试页</h1>
<input id="q" placeholder="输入"><div id="out">未提交</div></body></html>`;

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
        const toolMsgs = messages.filter((m) => m.role === 'tool');
        const userText = String(
            (messages.find((m) => m.role === 'user') || {}).content || '');
        const toolContent = String((toolMsgs[0] || {}).content || '');
        const toolError = toolContent.startsWith('ERROR');
        const respond = (content) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-m3-confirmpolicy',
            object: 'chat.completion',
            choices: [{index: 0,
                       message: {role: 'assistant', content},
                       finish_reason: 'stop'}],
          }));
        };
        const callFill = (value) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-m3-confirmpolicy',
            object: 'chat.completion',
            choices: [{
              index: 0, finish_reason: 'tool_calls',
              message: {
                role: 'assistant', content: '',
                tool_calls: [{
                  id: 'call_fill_0', type: 'function',
                  function: {name: 'fill',
                             arguments: JSON.stringify({selector: '#q', value})},
                }],
              },
            }],
          }));
        };
        if (toolMsgs.length === 0) {
          if (/第三次/.test(userText)) {
            callFill('第三次填写');
          } else if (/第二次/.test(userText)) {
            callFill('第二次填写');
          } else {
            callFill('第一次填写');
          }
          return;
        }
        if (/第三次/.test(userText)) {
          respond('第三次被策略禁止：' + (toolError ? '收到策略拒绝' : '意外成功'));
        } else if (/第二次/.test(userText)) {
          respond('第二次结束：' + (toolError ? '确认被拒绝' : '意外执行'));
        } else {
          respond('第一次结束：' + (toolError ? '确认被拒绝' : '意外执行'));
        }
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
  const confirmCard = document.querySelector('#confirm-card');
  const siteRow = document.querySelector('#confirm-site-row');
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    settingsStatus: txt('#policy-status'),
    pending: confirmCard ? !confirmCard.hidden : false,
    pendingSummary: txt('#confirm-summary'),
    siteRowShown: siteRow ? !siteRow.hidden : false,
    alwaysText: txt('#confirm-site-always'),
    denyText: txt('#confirm-site-deny'),
    siteNote: txt('#confirm-site-note'),
    alwaysDisabled: (document.querySelector('#confirm-site-always') || {}).disabled,
    denyDisabled: (document.querySelector('#confirm-site-deny') || {}).disabled,
    policyStrict: !!(document.querySelector('#policy-strict') || {}).checked,
    confirmHosts: (document.querySelector('#policy-confirm-hosts') || {}).value || '',
    denyHosts: (document.querySelector('#policy-deny-hosts') || {}).value || '',
    auditItems: Array.from(document.querySelectorAll('#audit > li')).map(li => {
      try { return JSON.parse((li.querySelector('pre') || {}).textContent || '{}'); }
      catch (e) { return {}; }
    }),
    traceKinds: Array.from(document.querySelectorAll('#trace li .kind')).map(
        (el) => (el.textContent || '')),
  };
})()`;

const PROBE_PAGE = `JSON.stringify({
  q: (document.getElementById('q') || {}).value || '',
  out: (document.getElementById('out') || {}).textContent || '',
})`;

async function waitFor(cdp, pred, timeoutMs = 10000, stepMs = 120) {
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
  const userDataDir = (() => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m3-confirmpolicy-'));
  process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} });
  return d;
})();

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
  let pageCdp = null;
  try {
    await waitForDebugger();
    let pageTarget = null;
    for (let i = 0; i < 40; i++) {
      const list = await (await fetch(
          `http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
      pageTarget = list.find(
          (x) => x.type === 'page' && x.url.startsWith(`http://127.0.0.1:${SITE_PORT}/`));
      if (pageTarget) {
        break;
      }
      await sleep(200);
    }
    if (!pageTarget) {
      throw new Error('page target not found');
    }
    pageCdp = new CdpConnection(pageTarget.webSocketDebuggerUrl);
    await pageCdp.open();
    const probePage = async () => JSON.parse(await pageCdp.evaluate(PROBE_PAGE));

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

    const openSettings = async () => {
      await cdp.evaluate(
          `(() => { document.querySelector('#tab-settings').click(); return true; })()`);
      await sleep(400);
    };
    const openTask = async () => {
      await cdp.evaluate(
          `(() => { document.querySelector('#tab-task').click(); return true; })()`);
      await sleep(150);
    };
    const startTask = async (intent) => {
      await openTask();
      await cdp.evaluate(`(() => {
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
    };
    const waitDone = async () => {
      const deadline = Date.now() + 20000;
      let snap = null;
      while (Date.now() < deadline) {
        await sleep(140);
        snap = await cdp.evaluate(READ_STATE);
        if (snap.status === '已完成' || snap.status === '失败' ||
            snap.status === '已取消') {
          await sleep(500);
          snap = await cdp.evaluate(READ_STATE);
          return snap;
        }
      }
      return snap;
    };

    // ---- 1. strict on -> fill requires confirmation on 127.0.0.1 ----
    await openSettings();
    await cdp.evaluate(`(() => {
      const s = document.querySelector('#policy-strict');
      s.checked = true; s.dispatchEvent(new Event('change', {bubbles: true}));
      document.querySelector('#policy-save').click();
      return true;
    })()`);
    let snap = await waitFor(cdp, (s) => /已保存/.test(s.settingsStatus), 8000, 120);
    await startTask('第一次填写：在输入框填写内容');
    snap = await waitFor(cdp, (s) => s.pending && s.siteRowShown, 15000, 100);
    check('the confirmation card offers one-click site policy buttons for the target host',
          snap && snap.pending && snap.siteRowShown &&
          snap.alwaysText === '总是确认「127.0.0.1」' &&
          snap.denyText === '禁止写入「127.0.0.1」' &&
          snap.alwaysDisabled === false && snap.denyDisabled === false,
          JSON.stringify({always: snap && snap.alwaysText,
                          deny: snap && snap.denyText,
                          row: snap && snap.siteRowShown}));

    // ---- 2. 总是确认：saves confirm_hosts, keeps card pending ----
    await cdp.evaluate(
        `(() => { document.querySelector('#confirm-site-always').click(); return true; })()`);
    snap = await waitFor(
        cdp, (s) => /始终需要人工确认/.test(s.siteNote || ''), 6000, 120);
    const pageAfterAlways = await probePage();
    log(`after 总是确认: note=${JSON.stringify(snap && snap.siteNote)} pending=${snap && snap.pending}`);
    check('总是确认 adds the host to confirm_hosts but does not approve the pending write',
          snap && snap.pending === true &&
          /已将「127\.0\.0\.1」加入「始终需要人工确认」名单/.test(snap.siteNote || '') &&
          pageAfterAlways.q === '',
          JSON.stringify({pending: snap && snap.pending,
                          note: snap && snap.siteNote, q: pageAfterAlways.q}));
    await openSettings();
    snap = await waitFor(
        cdp, (s) => /(^|\n)127\.0\.0\.1(\n|$)/.test(s.confirmHosts || ''), 5000, 120);
    const confirmHostsHas = /(^|\n)127\.0\.0\.1(\n|$)/.test(snap.confirmHosts || '');
    log(`settings after 总是确认: confirmHosts=${JSON.stringify(snap.confirmHosts)} denyHosts=${JSON.stringify(snap.denyHosts)}`);
    check('the settings page shows 127.0.0.1 in the always-confirm list',
          confirmHostsHas,
          JSON.stringify({confirmHosts: snap.confirmHosts}));

    // ---- 3. turn strict OFF; confirm_hosts alone must still require confirm ----
    await cdp.evaluate(`(() => {
      const s = document.querySelector('#policy-strict');
      s.checked = false; s.dispatchEvent(new Event('change', {bubbles: true}));
      document.querySelector('#policy-save').click();
      return true;
    })()`);
    let savedOff = false;
    for (let i = 0; i < 40; i++) {
      await sleep(120);
      snap = await cdp.evaluate(READ_STATE);
      if (/已保存/.test(snap.settingsStatus || '') && snap.policyStrict === false) {
        savedOff = true;
        break;
      }
    }
    await openTask();
    // Reject the first pending write so task 1 finishes.
    await cdp.evaluate(
        `(() => { document.querySelector('#confirm-reject').click(); return true; })()`);
    let done1 = await waitDone();
    log(`task1 done: status=${done1.status} conclusion=${done1.conclusion}`);
    check('task 1 ends with the rejected write reported to the model',
          savedOff && done1.status === '已完成' &&
          /第一次结束：确认被拒绝/.test(done1.conclusion || ''),
          JSON.stringify({status: done1.status,
                          conclusion: (done1.conclusion || '').slice(0, 40)}));

    // Task 2: strict off but confirm_hosts still forces a confirmation.
    await startTask('第二次填写：在输入框填写内容');
    snap = await waitFor(
        cdp, (s) => s.pending && s.siteRowShown &&
            s.alwaysDisabled === false, 15000, 100);
    const pageSecond = await probePage();
    check('with strict off, the host in confirm_hosts still triggers a confirmation card',
          snap && snap.pending && snap.siteRowShown &&
          snap.noNote === undefined && (snap.siteNote || '') === '' &&
          pageSecond.q === '',
          JSON.stringify({pending: snap && snap.pending,
                          summary: snap && snap.pendingSummary,
                          note: snap && snap.siteNote}));

    // ---- 4. 禁止写入：rejects current write + moves host to deny_hosts ----
    await cdp.evaluate(
        `(() => { document.querySelector('#confirm-site-deny').click(); return true; })()`);
    const done2 = await waitDone();
    const pageAfterDeny = await probePage();
    await openSettings();
    snap = await waitFor(
        cdp, (s) => /(^|\n)127\.0\.0\.1(\n|$)/.test(s.denyHosts || ''), 5000, 120);
    const denyHas = /(^|\n)127\.0\.0\.1(\n|$)/.test(snap.denyHosts || '');
    const confirmHasAfter = /(^|\n)127\.0\.0\.1(\n|$)/.test(snap.confirmHosts || '');
    log(`after 禁止写入: denyHosts=${JSON.stringify(snap.denyHosts)} confirmHosts=${JSON.stringify(snap.confirmHosts)} task2=${done2.conclusion}`);
    check('禁止写入 rejects the pending write and moves the host from confirm_hosts to deny_hosts',
          done2.status === '已完成' &&
          /第二次结束：确认被拒绝/.test(done2.conclusion || '') &&
          pageAfterDeny.q === '' && denyHas && !confirmHasAfter,
          JSON.stringify({conclusion: (done2.conclusion || '').slice(0, 40),
                          q: pageAfterDeny.q, denyHas, confirmHasAfter}));
    await openTask();

    // ---- 5. Task 3: denied by policy without any confirmation card ----
    await startTask('第三次填写：在输入框填写内容');
    const done3 = await waitDone();
    const pageThird = await probePage();
    const fillAudit = (done3.auditItems || []).find((r) => r.type === 'fill');
    log(`task3: status=${done3.status} conclusion=${done3.conclusion} audit=${JSON.stringify(done3.auditItems.map((r) => [r.type, r.risk, r.decision, r.reason]))}`);
    check('later writes to a denied host are blocked by policy without any confirmation card',
          done3.status === '已完成' &&
          /第三次被策略禁止：收到策略拒绝/.test(done3.conclusion || '') &&
          pageThird.q === '' &&
          !(done3.traceKinds || []).includes('confirm') &&
          Boolean(fillAudit) && fillAudit.decision === 'deny' &&
          /rejected/.test(String(fillAudit.result || '')),
          JSON.stringify({status: done3.status,
                          conclusion: (done3.conclusion || '').slice(0, 50),
                          q: pageThird.q,
                          fill: fillAudit && [fillAudit.risk, fillAudit.decision,
                                              fillAudit.reason]}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m3-confirmpolicy-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    try {
      if (pageCdp) {
        pageCdp.close();
      }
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
