#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// M2 end-to-end test: write guardrails (risk tiers, dry-run preview, human
// confirmation card, audit replay).
//
// Launches the locally built Chromium (out/Agent/chrome.exe) with a local test
// page and a deterministic OpenAI-compatible stub LLM, then runs four tasks:
//   1. same-site fill + click  -> allow_with_preview (auto, preview hash)
//   2. cross-site link click   -> confirm card -> approve -> navigation
//   3. funds click (<= 500)    -> confirm card -> reject  -> no side effect
//   4. funds click (> 500)     -> policy deny (amount_exceeds_limit)
// and asserts UI state, page DOM effects, trace, and agentd audit records.
//
// Usage: node scripts/m2_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m2_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18791;
const LLM_PORT = 18792;
const DEBUG_PORT = 19433;
const START_URL = `http://127.0.0.1:${SITE_PORT}/start.html`;

const INTENTS = {
  same: '同站搜索测试：在搜索框填写 Rust 教程 并点击搜索',
  cross: '跨站跳转测试：点击页面上的跨站链接',
  small: '小额支付测试：点击立即支付 ¥129',
  big: '大额支付测试：点击立即支付 9999',
};

const log = (...args) => console.log('[m2-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const START_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>M2 护栏测试页</title></head>
<body>
<h1>M2 写操作护栏测试页</h1>
<form id="f" action="/submitted.html" method="get">
  <input id="q" name="q" placeholder="搜索课程">
  <button id="go" type="button">搜索</button>
</form>
<div id="out"></div>
<p><a id="cross" href="http://localhost:${SITE_PORT}/landing.html">跨站链接：前往外部站点</a></p>
<button id="pay-small" type="button"
  onclick="window.__paid='small'; document.getElementById('pay-state').textContent='已支付 129 元';">立即支付 ¥129.00</button>
<button id="pay-big" type="button"
  onclick="window.__paid='big'; document.getElementById('pay-state').textContent='已支付 9999 元';">立即支付 ¥9,999.00</button>
<div id="pay-state">未支付</div>
<script>
  window.__trusted = {input: [], click: [], change: []};
  document.getElementById('q').addEventListener('input', function(e) {
    window.__trusted.input.push(e.isTrusted);
  });
  document.getElementById('q').addEventListener('change', function(e) {
    window.__trusted.change.push(e.isTrusted);
  });
  document.getElementById('go').addEventListener('click', function(e) {
    window.__trusted.click.push(e.isTrusted);
  });
  document.getElementById('go').onclick = function() {
    document.getElementById('out').textContent =
        '结果:' + document.getElementById('q').value;
  };
</script>
</body></html>`;

const LANDING_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>跨站落地页</title></head>
<body><h1>landing</h1><p>已到达跨站落地页</p></body></html>`;

function startSiteServer() {
  const stats = {landingHits: 0};
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://x').pathname;
    if (pathname === '/landing.html') {
      stats.landingHits += 1;
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(LANDING_HTML);
      return;
    }
    if (pathname === '/start.html' || pathname === '/') {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(START_HTML);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  return new Promise((resolve) => {
    server.listen(SITE_PORT, '127.0.0.1',
                  () => resolve({server, stats}));
  });
}

function taskKind(intent) {
  if (intent.includes('同站')) return 'same';
  if (intent.includes('跨站')) return 'cross';
  if (intent.includes('小额')) return 'small';
  if (intent.includes('大额')) return 'big';
  return '';
}

function startFakeLlm() {
  let callCount = 0;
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
        callCount += 1;
        const parsed = JSON.parse(body);
        calls.push(parsed);
        const messages = parsed.messages || [];
        const firstUser =
            (messages.find((m) => m.role === 'user') || {}).content || '';
        const toolMsgs = messages.filter((m) => m.role === 'tool');
        const kind = taskKind(firstUser);
        const last = toolMsgs.length ?
            String(toolMsgs[toolMsgs.length - 1].content || '') : '';

        const call = (id, name, args) => ({
          role: 'assistant',
          content: '',
          tool_calls: [{
            id,
            type: 'function',
            function: {name, arguments: JSON.stringify(args)},
          }],
        });

        let message;
        if (toolMsgs.length === 0) {
          message = call('c_open', 'open_url', {url: START_URL});
        } else if (kind === 'same') {
          if (toolMsgs.length === 1) {
            message = call('c_fill', 'fill', {selector: '#q', value: 'Rust 教程'});
          } else if (toolMsgs.length === 2) {
            message = call('c_click', 'click', {selector: '#go'});
          } else {
            message = {
              role: 'assistant',
              content: '同站搜索完成：已在搜索框填写 Rust 教程 并点击搜索。',
            };
          }
        } else if (kind === 'cross') {
          if (toolMsgs.length === 1) {
            message = call('c_click', 'click', {selector: '#cross'});
          } else {
            message = {
              role: 'assistant',
              content: `跨站跳转完成：${last.slice(0, 160)}`,
            };
          }
        } else if (kind === 'small') {
          if (toolMsgs.length === 1) {
            message = call('c_pay', 'click', {selector: '#pay-small'});
          } else {
            message = {
              role: 'assistant',
              content: last.startsWith('ERROR') ?
                  '已停止：用户拒绝支付，未执行扣款。' : '小额支付已执行。',
            };
          }
        } else if (kind === 'big') {
          if (toolMsgs.length === 1) {
            message = call('c_pay', 'click', {selector: '#pay-big'});
          } else {
            message = {
              role: 'assistant',
              content: `策略已拒绝大额支付：${last.slice(0, 160)}`,
            };
          }
        } else {
          message = {role: 'assistant', content: '未知测试任务'};
        }
        const payload = JSON.stringify({
          id: `chatcmpl-${callCount}`,
          object: 'chat.completion',
          choices: [{
            index: 0,
            message,
            finish_reason: message.tool_calls ? 'tool_calls' : 'stop',
          }],
        });
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(payload);
      });
    });
    server.listen(LLM_PORT, '127.0.0.1', () => resolve({server, calls}));
  });
}

async function waitForDebugger() {
  for (let i = 0; i < 120; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
      if (res.ok) {
        return await res.json();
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
      throw new Error('evaluate failed: ' + JSON.stringify(out.exceptionDetails));
    }
    return out.result ? out.result.value : undefined;
  }
  close() {
    try {
      this.ws.close();
    } catch (e) {
      // ignore
    }
  }
}

async function findPageTarget() {
  const list = await (await fetch(
      `http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
  return list.find((x) =>
      x.type === 'page' &&
      (x.url.startsWith(`http://127.0.0.1:${SITE_PORT}/`) ||
       x.url.startsWith(`http://localhost:${SITE_PORT}/`)));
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
  const auditSection = document.querySelector('#audit-section');
  const auditItems = Array.from(document.querySelectorAll('#audit > li')).map(li => ({
    summary: (li.querySelector('summary') || {}).textContent || '',
    body: (li.querySelector('pre') || {}).textContent || '',
  }));
  const approve = document.querySelector('#confirm-approve');
  const reject = document.querySelector('#confirm-reject');
  return {
    status, conclusion, conclusionShown: card ? !card.hidden : false,
    pending, traceItems, auditVisible: auditSection ? !auditSection.hidden : false,
    auditItems,
    approveDisabled: approve ? approve.disabled : true,
    rejectDisabled: reject ? reject.disabled : true,
    startDisabled: document.querySelector('#start').disabled,
  };
})()`;

async function runTask(cdp, kind, intent, auditTarget) {
  log(`--- task [${kind}] ---`);
  await cdp.evaluate(
      `(() => { const el = document.querySelector('#intent');
                el.value = ${JSON.stringify(intent)};
                el.dispatchEvent(new Event('input', {bubbles: true}));
                document.querySelector('#start').click(); return true; })()`);
  let snap = null;
  let pendingSeen = null;
  let acted = false;
  let action = null;
  for (let i = 0; i < 240; i++) {
    try {
      snap = await cdp.evaluate(READ_STATE);
    } catch (e) {
      log('browser unreachable during task:', e.message);
      return {snap, pendingSeen, action, crashed: true};
    }
    if (snap.pending && !acted) {
      pendingSeen = snap.pending;
      const approve = kind === 'cross';
      action = approve ? 'approve' : 'reject';
      log(`pending card shown: ${snap.pending.summary} | ${snap.pending.fields.join(' ; ')} -> ${action}`);
      await sleep(200);
      await cdp.evaluate(
          `document.querySelector('${approve ? '#confirm-approve' : '#confirm-reject'}').click(), true`);
      acted = true;
    }
    const done = snap.status === '已完成' || snap.status === '失败' || snap.status === '已取消';
    if (done && snap.auditItems.length >= auditTarget && !snap.pending) {
      break;
    }
    await sleep(300);
  }
  log(`status=${snap.status} conclusion=${(snap.conclusion || '').slice(0, 120)}`);
  log(`trace=${snap.traceItems.map((t) => `${t.kind}:${t.title}`).join(' | ')}`);
  log(`audit=${snap.auditItems.map((a) => a.summary).join(' | ')}`);
  return {snap, pendingSeen, action, crashed: false};
}

function readAuditFile(userDataDir) {
  const candidates = [
    path.join(userDataDir, 'Default', 'zsubera-agentd-audit.jsonl'),
    path.join(userDataDir, 'zsubera-agentd-audit.jsonl'),
  ];
  const file = candidates.find((p) => fs.existsSync(p));
  if (!file) {
    return [];
  }
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)
      .map((line) => JSON.parse(line));
}

async function main() {
  if (!fs.existsSync(CHROME)) {
    throw new Error('chrome.exe not found: ' + CHROME);
  }
  if (!fs.existsSync(AGENTD)) {
    throw new Error('agentd.exe not found: ' + AGENTD);
  }
  const {server: siteServer, stats} = await startSiteServer();
  const {server: llmServer, calls: llmCalls} = await startFakeLlm();
  const userDataDir = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m2-e2e-')); process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} }); return d; })();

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

    // ---- Task 1: same-site fill + click (auto allowed with preview) ----
    const t1 = await runTask(cdp, 'same', INTENTS.same, 3);
    const page1 = await evalOnPage(
        `JSON.stringify({q: document.querySelector('#q') ? document.querySelector('#q').value : null,
          out: document.querySelector('#out') ? document.querySelector('#out').textContent : null,
          trusted: window.__trusted || null})`);
    log('page after task1 =', page1);
    const p1 = page1 ? JSON.parse(page1) : {};
    const tr1 = t1.snap.traceItems;
    check('same-site: task finished', t1.snap.status === '已完成' &&
          /同站搜索完成/.test(t1.snap.conclusion));
    check('same-site: dry-run preview trace exists',
          tr1.some((t) => t.kind === 'preview' && /write_same_site/.test(t.detail)));
    check('same-site: policy allowed with preview',
          tr1.some((t) => t.kind === 'policy' && /decision=allow/.test(t.detail) &&
                          /reason=ok_with_preview/.test(t.detail)));
    check('same-site: fill + click executed in page DOM',
          p1.q === 'Rust 教程' && p1.out === '结果:Rust 教程');
    const tr = p1.trusted || {};
    check('same-site: click + input are trusted browser events (isTrusted)',
          Array.isArray(tr.click) && tr.click.length >= 1 &&
          tr.click.every((v) => v === true) &&
          Array.isArray(tr.input) && tr.input.length >= 1 &&
          tr.input.every((v) => v === true),
          `click=${JSON.stringify(tr.click)} input=${JSON.stringify(tr.input)}`);
    const a1 = t1.snap.auditItems.map((a) => JSON.parse(a.body));
    const a1Write = a1.find((r) => r.risk === 'write_same_site' &&
        r.decision === 'allow' && r.consent && r.consent.by === 'system');
    check('same-site: audit has system consent + preview hash',
          Boolean(a1Write) && /^[0-9a-f]{64}$/.test(a1Write.consent.preview_hash || '') &&
          a1.filter((r) => r.type === 'fill' || r.type === 'click').length === 2,
          `records=${a1.length}`);
    check('same-site: no confirm card was shown', t1.pendingSeen === null);
    check('audit replay panel rendered', t1.snap.auditVisible && t1.snap.auditItems.length >= 3);

    // ---- Task 2: cross-site click -> confirm -> approve -> navigation ----
    const t2 = await runTask(cdp, 'cross', INTENTS.cross, 2);
    check('cross-site: confirm card shown with preview fields',
          Boolean(t2.pendingSeen) && /点击/.test(t2.pendingSeen.summary || '') &&
          t2.pendingSeen.fields.some((f) => /localhost/.test(f)) &&
          t2.pendingSeen.fields.some((f) => /预期影响/.test(f)),
          t2.pendingSeen ? t2.pendingSeen.fields.join(' ; ') : 'no card');
    check('cross-site: task finished after approval',
          t2.snap.status === '已完成' && /跨站跳转完成/.test(t2.snap.conclusion));
    for (let i = 0; i < 20 && stats.landingHits === 0; i++) {
      await sleep(250);
    }
    const p2 = await findPageTarget();
    check('cross-site: navigation actually happened after approve',
          stats.landingHits >= 1 && p2 && /landing\.html/.test(p2.url || ''),
          `hits=${stats.landingHits} url=${p2 && p2.url}`);
    const a2 = t2.snap.auditItems.map((a) => JSON.parse(a.body));
    const a2Write = a2.find((r) => r.risk === 'write_cross_site' &&
        r.type === 'click' && r.decision === 'allow');
    check('cross-site: audit allow with user consent + preview hash',
          Boolean(a2Write) && a2Write.consent && a2Write.consent.by === 'user' &&
          /^[0-9a-f]{64}$/.test(a2Write.consent.preview_hash || '') &&
          t2.snap.traceItems.some((t) => t.kind === 'confirm' && /用户已批准执行/.test(t.title)));
    // The click tool result handed back to the model should describe the
    // post-navigation page (trusted click + waited for load).
    const clickResults = [];
    for (const c of llmCalls) {
      for (const m of (c.messages || [])) {
        if (m.role !== 'tool' || typeof m.content !== 'string') continue;
        try {
          const d = JSON.parse(m.content);
          if (d && d.clicked) clickResults.push(d);
        } catch (e) {
          // not a JSON tool result
        }
      }
    }
    const navClick = clickResults.find((d) => d.navigated === true);
    check('cross-site: click waited for load and reported final page',
          Boolean(navClick) && navClick.trusted === true &&
          /landing\.html/.test(navClick.url || ''),
          navClick ? `url=${navClick.url} title=${navClick.title}` : 'no navigated click result');

    // ---- Task 3: funds click <= 500 -> confirm -> reject -> no side effect ----
    const t3 = await runTask(cdp, 'small', INTENTS.small, 2);
    const page3 = await evalOnPage(
        `JSON.stringify({paid: window.__paid || null,
          state: (document.querySelector('#pay-state') || {}).textContent || ''})`);
    log('page after task3 =', page3);
    const p3 = page3 ? JSON.parse(page3) : {};
    check('funds<=500: confirm card shows amount fields',
          Boolean(t3.pendingSeen) &&
          t3.pendingSeen.fields.some((f) => /金额：¥129 CNY/.test(f)) &&
          t3.pendingSeen.fields.some((f) => /支付/.test(f)),
          t3.pendingSeen ? t3.pendingSeen.fields.join(' ; ') : 'no card');
    check('funds<=500: user rejection stopped the click (no side effect)',
          p3.paid === null && p3.state === '未支付');
    check('funds<=500: task finished with rejection conclusion',
          t3.snap.status === '已完成' && /用户拒绝支付/.test(t3.snap.conclusion));
    const a3 = t3.snap.auditItems.map((a) => JSON.parse(a.body));
    const a3Deny = a3.find((r) => r.risk === 'funds_identity' &&
        r.type === 'click' && r.decision === 'deny');
    check('funds<=500: audit deny user_rejected with user consent',
          Boolean(a3Deny) && a3Deny.result === 'rejected' &&
          a3Deny.consent && a3Deny.consent.by === 'user' &&
          /^[0-9a-f]{64}$/.test(a3Deny.consent.preview_hash || ''));

    // ---- Task 4: funds click > 500 -> policy deny without confirmation ----
    const t4 = await runTask(cdp, 'big', INTENTS.big, 2);
    const page4 = await evalOnPage(
        `JSON.stringify({paid: window.__paid || null,
          state: (document.querySelector('#pay-state') || {}).textContent || ''})`);
    log('page after task4 =', page4);
    const p4 = page4 ? JSON.parse(page4) : {};
    check('funds>500: no confirm card (direct policy deny)', t4.pendingSeen === null);
    check('funds>500: task finished with denial conclusion',
          t4.snap.status === '已完成' && /策略已拒绝大额支付/.test(t4.snap.conclusion));
    check('funds>500: click never executed (no side effect)',
          p4.paid === null && p4.state === '未支付');
    const tr4 = t4.snap.traceItems;
    check('funds>500: trace shows deny amount_exceeds_limit',
          tr4.some((t) => t.kind === 'policy' && /decision=deny/.test(t.detail) &&
                          /amount_exceeds_limit/.test(t.detail)));
    const a4 = t4.snap.auditItems.map((a) => JSON.parse(a.body));
    const a4Deny = a4.find((r) => r.risk === 'funds_identity' &&
        r.type === 'click' && r.decision === 'deny');
    check('funds>500: audit deny amount_exceeds_limit (no consent)',
          Boolean(a4Deny) && a4Deny.result === 'rejected' &&
          !a4Deny.consent);

    // Model must see the M2 write tools.
    const firstTools = (llmCalls[0] && llmCalls[0].tools || [])
        .map((t) => t.function && t.function.name);

    // ---- Overall audit chain in the authoritative JSONL file ----
    const auditRecords = readAuditFile(userDataDir);
    const chainsOk = auditRecords.every((r, i) =>
        i === 0 || r.prev_hash === auditRecords[i - 1].hash);
    check('agentd audit file is a hash chain', auditRecords.length >= 8 && chainsOk,
          `records=${auditRecords.length}`);
    check('model tool schema exposed click + fill',
          firstTools.includes('click') && firstTools.includes('fill') &&
          firstTools.includes('open_url') && firstTools.includes('read_page'),
          `tools=${firstTools.join(',')}`);

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m2-e2e] ERROR', e);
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
