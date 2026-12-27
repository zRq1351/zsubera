#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// In-page HUD confirmation notice + focus shortcut + final-state badge E2E:
//   - with strict policy on, a fill needs human confirmation; while waiting,
//     the controlled page shows a read-only notice under the pill:
//     "需要你确认：…" + live countdown "剩余 N 秒" + a 「去确认」 button
//   - the in-page notice has NO approve/reject button (only 停止 and 去确认)
//   - clicking 「去确认」 only brings chrome://agent to the front; the task is
//     still pending (nothing was approved, the page was not modified)
//   - approving in chrome://agent clears the notice and the task completes
//   - on completion the page shows a "✓ 已完成" badge briefly and then the
//     whole HUD removes itself
//
// Usage: node scripts/m4_hudconfirm_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m4_hudconfirm_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18837;
const LLM_PORT = 18838;
const DEBUG_PORT = 19555;
const START_URL = `http://127.0.0.1:${SITE_PORT}/start.html`;

const log = (...args) => console.log('[m4-hudconfirm-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const START_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>确认提示测试页</title></head>
<body>
<h1>确认提示测试页</h1>
<input id="q" placeholder="输入">
<button id="go" type="button">提交</button>
<div id="out">未提交</div>
</body></html>`;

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
        const respond = (message) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-m4-hudconfirm',
            object: 'chat.completion',
            choices: [{index: 0, message, finish_reason: 'stop'}],
          }));
        };
        const callTool = (name, args) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-m4-hudconfirm',
            object: 'chat.completion',
            choices: [{
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{
                  id: `call_${name}_${toolMsgs.length}`,
                  type: 'function',
                  function: {name, arguments: JSON.stringify(args || {})},
                }],
              },
            }],
          }));
        };
        if (toolMsgs.length === 0) {
          callTool('fill', {selector: '#q', value: '确认提示'});
          return;
        }
        if (toolMsgs.length === 1) {
          callTool('read_page', {});
          return;
        }
        respond({role: 'assistant', content: '审批后完成'});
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
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    settingsStatus: txt('#policy-status'),
    pending: confirmCard ? !confirmCard.hidden : false,
    pendingSummary: txt('#confirm-summary'),
    traceKinds: Array.from(document.querySelectorAll('#trace li .kind')).map(
        (el) => (el.textContent || '')),
    auditItems: Array.from(document.querySelectorAll('#audit > li')).map(li => {
      try { return JSON.parse((li.querySelector('pre') || {}).textContent || '{}'); }
      catch (e) { return {}; }
    }),
  };
})()`;

const PROBE_PAGE = `JSON.stringify((() => {
  const hud = document.getElementById('__zsubera_hud__');
  const hl = document.getElementById('__zsubera_hl__');
  const sr = hud && hud.shadowRoot;
  const out = {
    hudPresent: !!hud, visibility: document.visibilityState,
    promptHidden: true, promptText: '', promptCount: '', goText: '',
    goVisible: false, goPointer: '',
    buttons: [], resultHidden: true, resultText: '', resultClass: '',
    rowDisplay: '', hl: hl ? (hl.textContent || '') : '',
    qValue: (document.getElementById('q') || {}).value || '',
    outText: (document.getElementById('out') || {}).textContent || '',
  };
  if (sr) {
    const p = sr.getElementById('prompt');
    const t = sr.getElementById('ptext');
    const c = sr.getElementById('pcount');
    const g = sr.getElementById('go');
    const r = sr.getElementById('result');
    const row = sr.getElementById('hudrow');
    if (p) out.promptHidden = !!p.hidden;
    if (t) out.promptText = t.textContent || '';
    if (c) out.promptCount = c.textContent || '';
    if (g) {
      out.goText = g.textContent || '';
      out.goPointer = getComputedStyle(g).pointerEvents || '';
      const rect = g.getBoundingClientRect();
      out.goVisible = rect.width > 0 && rect.height > 0;
    }
    out.buttons = Array.from(sr.querySelectorAll('button')).map(
        (b) => (b.textContent || '').trim());
    if (r) {
      out.resultHidden = !!r.hidden;
      out.resultText = r.textContent || '';
      out.resultClass = r.className || '';
    }
    if (row) out.rowDisplay = getComputedStyle(row).display || row.style.display || '';
  }
  return out;
})())`;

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
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m4-hudconfirm-'));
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
    await pageCdp.send('Page.enable').catch(() => {});
    const probe = async () => JSON.parse(await pageCdp.evaluate(PROBE_PAGE));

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
    // Put the controlled page tab in front (as a user watching the page would),
    // so chrome://agent is in a background tab until 「去确认」 is clicked.
    await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/activate/${pageTarget.id}`)
        .catch(() => {});
    await sleep(700);

    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok), extra});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    // Turn on strict policy (every write needs human confirmation).
    await cdp.evaluate(`(() => {
      document.querySelector('#tab-settings').click();
      const strict = document.querySelector('#policy-strict');
      strict.checked = true;
      strict.dispatchEvent(new Event('change', {bubbles: true}));
      document.querySelector('#policy-save').click();
      return true;
    })()`);
    let snap = null;
    for (let i = 0; i < 60; i++) {
      await sleep(120);
      snap = await cdp.evaluate(READ_STATE);
      if (/已保存/.test(snap.settingsStatus || '')) {
        break;
      }
    }
    check('strict policy is saved (all writes need confirmation)',
          /已保存/.test(snap && snap.settingsStatus || ''),
          JSON.stringify({settingsStatus: snap && snap.settingsStatus}));

    // Start a task whose first action is a fill -> confirmation required.
    await cdp.evaluate(`(() => {
      document.querySelector('#tab-task').click();
      const iso = document.querySelector('#isolate-mode');
      if (iso) { iso.checked = false; iso.dispatchEvent(new Event('change', {bubbles: true})); }
      const pm = document.querySelector('#plan-mode');
      if (pm) { pm.checked = false; pm.dispatchEvent(new Event('change', {bubbles: true})); }
      const el = document.querySelector('#intent');
      el.value = '确认提示测试：在输入框填写「确认提示」';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#start').click();
      return true;
    })()`);

    // Wait for the in-page confirmation notice.
    let seen = null;
    for (let i = 0; i < 200; i++) {
      await sleep(80);
      const p = await probe();
      if (p.hudPresent && !p.promptHidden && p.promptText) {
        seen = p;
        break;
      }
    }
    log('confirmation notice: ' + JSON.stringify(seen));
    check('HUD shows a read-only 需要你确认 notice with live countdown and 去确认 button',
          seen && seen.promptText.startsWith('需要你确认：') &&
          seen.promptText.length > 8 &&
          /^剩余 \d+ 秒$/.test(seen.promptCount) &&
          seen.goText === '去确认' && seen.goVisible &&
          seen.goPointer === 'auto',
          JSON.stringify(seen && {text: seen.promptText, count: seen.promptCount,
                                  go: seen.goText, buttons: seen.buttons}));
    check('the in-page notice offers no approve/reject control (only 停止 and 去确认)',
          seen && seen.buttons.length === 2 &&
          seen.buttons.includes('停止') && seen.buttons.includes('去确认') &&
          !seen.buttons.some((b) => /批准|同意|拒绝|approve|reject/i.test(b)),
          JSON.stringify(seen && seen.buttons));

    // Agent UI must still show its pending confirmation card.
    snap = await cdp.evaluate(READ_STATE);
    const pendingSummary = snap.pendingSummary;
    log('pending confirm in panel: ' + JSON.stringify(pendingSummary) + ' pending=' + snap.pending);

    // Before clicking 去确认 the page is the active tab (visible); after clicking
    // it, chrome://agent must be brought to the front and NOTHING else may
    // happen: the task stays pending and the input is still empty.
    // chrome://agent is a browser_ui WebUI whose visibilityState stays
    // 'visible' even in a background tab, so use document.hasFocus() as the
    // "is the agent tab in front?" signal. Make sure the page tab is in front
    // right before clicking so the agent tab is really in the background.
    let agentFocusedBefore = await cdp.evaluate('document.hasFocus()');
    for (let i = 0; i < 12 && agentFocusedBefore; i++) {
      await fetch(
          `http://127.0.0.1:${DEBUG_PORT}/json/activate/${pageTarget.id}`)
          .catch(() => {});
      await pageCdp.send('Page.bringToFront').catch(() => {});
      await sleep(300);
      agentFocusedBefore = await cdp.evaluate('document.hasFocus()');
    }
    await pageCdp.evaluate(`(() => {
      const hud = document.getElementById('__zsubera_hud__');
      const b = hud && hud.shadowRoot && hud.shadowRoot.getElementById('go');
      if (!b) return 'no-button';
      b.click();
      return 'clicked';
    })()`);
    let agentFocusedAfter = agentFocusedBefore;
    for (let i = 0; i < 40; i++) {
      await sleep(80);
      agentFocusedAfter = await cdp.evaluate('document.hasFocus()');
      if (agentFocusedAfter) {
        break;
      }
    }
    await sleep(400);
    const afterFocus = await probe();
    snap = await cdp.evaluate(READ_STATE);
    agentFocusedAfter = await cdp.evaluate('document.hasFocus()');
    log(`focus: agentFocusedBefore=${agentFocusedBefore} agentFocusedAfter=${agentFocusedAfter} status=${snap.status} pending=${snap.pending}`);
    check('clicking 去确认 brings chrome://agent to the front without approving anything',
          agentFocusedBefore === false && agentFocusedAfter === true &&
          snap.pending === true && /等待人工确认/.test(snap.status || '') &&
          afterFocus.qValue === '' &&
          calls.length === 1,
          JSON.stringify({agentFocusedBefore, agentFocusedAfter,
                          status: snap.status, pending: snap.pending,
                          q: afterFocus.qValue, calls: calls.length}));

    // Approve in the panel: the notice must disappear and the fill proceeds.
    await cdp.evaluate(
        `(() => { document.querySelector('#confirm-approve').click(); return true; })()`);
    let promptGone = false;
    for (let i = 0; i < 60; i++) {
      await sleep(100);
      const p = await probe();
      if (p.promptHidden) {
        promptGone = true;
        break;
      }
    }
    let doneSnap = null;
    for (let i = 0; i < 150; i++) {
      await sleep(100);
      doneSnap = await cdp.evaluate(READ_STATE);
      if (doneSnap.status === '已完成' || doneSnap.status === '失败' ||
          doneSnap.status === '已取消') {
        break;
      }
    }
    await sleep(300);
    doneSnap = await cdp.evaluate(READ_STATE);
    const pageNow = await probe();
    log(`after approve: status=${doneSnap.status} conclusion=${doneSnap.conclusion} promptHidden=${promptGone} q=${pageNow.qValue}`);
    check('approving in the panel clears the page notice and the task completes',
          promptGone && doneSnap.status === '已完成' &&
          /审批后完成/.test(doneSnap.conclusion || '') &&
          pageNow.qValue === '确认提示' && pageNow.outText === '未提交',
          JSON.stringify({status: doneSnap.status, q: pageNow.qValue,
                          conclusion: (doneSnap.conclusion || '').slice(0, 40)}));
    check('the approval audit records consent by user and the read_page stays allow',
          doneSnap.auditItems.some((r) => r.type === 'fill' &&
              (r.risk === 'write_same_site' || r.risk === 'write_cross_site') &&
              r.decision === 'allow' &&
              r.consent && r.consent.by === 'user') &&
          doneSnap.auditItems.some((r) => r.type === 'read_page' &&
              r.decision === 'allow'),
          JSON.stringify(doneSnap.auditItems.map(
              (r) => [r.type, r.risk, r.decision,
                      r.consent ? r.consent.by : ''])));

    // Final-state badge: visible right after completion, then gone.
    let badge = null;
    for (let i = 0; i < 40; i++) {
      await sleep(80);
      const p = await probe();
      if (p.hudPresent && !p.resultHidden) {
        badge = p;
        break;
      }
    }
    log('final badge: ' + JSON.stringify(badge));
    check('a ✓ 已完成 badge is shown on the page when the task completes',
          badge && /已完成/.test(badge.resultText || '') &&
          /done/.test(badge.resultClass || '') &&
          badge.promptHidden === true,
          JSON.stringify(badge && {text: badge.resultText, cls: badge.resultClass}));

    const tGone = Date.now();
    let gone = false;
    for (let i = 0; i < 100; i++) {
      await sleep(100);
      const p = await probe();
      if (!p.hudPresent) {
        gone = true;
        break;
      }
    }
    const goneMs = Date.now() - tGone;
    check('the final badge removes itself and leaves no HUD residue',
          gone === true,
          JSON.stringify({gone, ms: goneMs}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m4-hudconfirm-e2e] ERROR', e);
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
