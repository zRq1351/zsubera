#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// M2 close_tab end-to-end test:
//   - close_tab is exposed in the tool schema (11 tools)
//   - opening tab B and closing it always shows a human-confirmation card
//     (risk write_cross_site, summary 关闭标签页「页面B」, 动作/目标/预期影响)
//   - approving closes tab B; because B was the controlled tab, control moves
//     to the adjacent normal tab (页面A); list_tabs/read_page see only 页面A
//   - audit chain records close_tab/write_cross_site/allow with user consent
//   - rejecting a second close request keeps tab B open, reports
//     「人工确认未通过」 to the model and records a deny audit entry
//
// Usage: node scripts/m2_closetab_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m2_closetab_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18815;
const LLM_PORT = 18816;
const DEBUG_PORT = 19544;
const URL_A = `http://127.0.0.1:${SITE_PORT}/a.html`;
const URL_B = `http://127.0.0.1:${SITE_PORT}/b.html`;

const log = (...args) => console.log('[m2-closetab-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PAGE_A = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>页面A</title></head>
<body><h1>起始页</h1><p>页面A正文</p></body></html>`;

const PAGE_B = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>页面B</title></head>
<body><h1>商品 B 详情</h1><p>商品B 价格 ¥200</p></body></html>`;

function startSiteServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const pathname = new URL(req.url, 'http://x').pathname;
      if (pathname === '/a.html' || pathname === '/') {
        res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
        res.end(PAGE_A);
        return;
      }
      if (pathname === '/b.html') {
        res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
        res.end(PAGE_B);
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
        const intent = String((messages.find((m) => m.role === 'user') || {})
                                  .content || '');
        const respond = (message, finishReason) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-m2-closetab',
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
        const toolJson = (i) => {
          try {
            return JSON.parse(String((toolMsgs[i] || {}).content || '{}'));
          } catch (e) {
            return {};
          }
        };
        const rejectFlow = intent.includes('拒绝关闭');

        if (toolMsgs.length === 0) {
          callTool('open_tab', {url: URL_B});
          return;
        }
        if (toolMsgs.length === 1) {
          const opened = toolJson(0);
          callTool('close_tab', {index: opened.tab_index});
          return;
        }
        if (rejectFlow) {
          const closeResult = String((toolMsgs[1] || {}).content || '');
          const rejected = /^ERROR:/.test(closeResult) &&
              /人工确认未通过/.test(closeResult);
          respond(
              {
                role: 'assistant',
                content: rejected ? '关闭被拒绝，标签页保留' : '关闭被意外执行',
              },
              'stop');
          return;
        }
        if (toolMsgs.length === 2) {
          const closeResult = String((toolMsgs[1] || {}).content || '');
          if (/^ERROR:/.test(closeResult)) {
            respond({role: 'assistant', content: '关闭未获批准'}, 'stop');
            return;
          }
          callTool('list_tabs', {});
          return;
        }
        if (toolMsgs.length === 3) {
          callTool('read_page', {});
          return;
        }
        respond({role: 'assistant', content: '关闭完成并回到起始页'}, 'stop');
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

async function siteUrls() {
  const list = await (await fetch(
      `http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
  return list.filter((x) =>
      x.type === 'page' &&
      String(x.url).startsWith(`http://127.0.0.1:${SITE_PORT}/`))
      .map((x) => x.url).sort();
}

const READ_STATE = `(() => {
  const status = (document.querySelector('#status') || {}).textContent || '';
  const conclusion = (document.querySelector('#conclusion') || {}).textContent || '';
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
  return {status, conclusion, pending, traceItems, auditItems};
})()`;

async function runTask(cdp, intent, action, auditTarget) {
  log(`--- task action=${action} ---`);
  await cdp.evaluate(`(() => {
    document.querySelector('#tab-task').click();
    const el = document.querySelector('#intent');
    el.value = ${JSON.stringify(intent)};
    el.dispatchEvent(new Event('input', {bubbles: true}));
    document.querySelector('#start').click();
    return true;
  })()`);
  let snap = null;
  let pendingSeen = null;
  let acted = false;
  for (let i = 0; i < 220; i++) {
    await sleep(250);
    snap = await cdp.evaluate(READ_STATE);
    if (snap.pending && !acted) {
      pendingSeen = snap.pending;
      log(`pending card: ${snap.pending.summary}`);
      await cdp.evaluate(`(() => { document.querySelector('${
          action === 'approve' ? '#confirm-approve' : '#confirm-reject'}').click(); return true; })()`);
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

async function main() {
  if (!fs.existsSync(CHROME)) {
    throw new Error('chrome.exe not found: ' + CHROME);
  }
  if (!fs.existsSync(AGENTD)) {
    throw new Error('agentd.exe not found: ' + AGENTD);
  }
  const siteServer = await startSiteServer();
  const {server: llmServer, calls} = await startFakeLlm();
  const userDataDir = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m2-closetab-')); process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} }); return d; })();

  log('launching chrome with profile', userDataDir);
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`,
    URL_A,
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
    for (let i = 0; i < 40; i++) {
      const urls = await siteUrls();
      if (urls.length === 1 && urls[0] === URL_A) {
        break;
      }
      await sleep(250);
    }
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

    // ---- 1) Approve: confirm card -> tab closed -> control moves to 页面A ----
    const callsBefore1 = calls.length;
    const t1 = await runTask(
        cdp, '打开页面B，在新标签页里完成查看后关闭它（批准关闭），然后回到原页面总结', 'approve', 4);
    const c1 = calls.slice(callsBefore1);

    // ---- Tool schema ----
    const toolNames = ((c1[0] || {}).tools || []).map(
        (t) => t.function && t.function.name);
    check('tool schema exposes close_tab (incl. find_in_page/update_plan)',
          toolNames.includes('close_tab') && toolNames.includes('find_in_page') &&
          toolNames.includes('update_plan') && toolNames.length >= 13,
          JSON.stringify(toolNames));
    const finalMsgs = (c1.length ? (c1[c1.length - 1].messages || []) : [])
                          .filter((m) => m.role === 'tool');
    const toolContent = (i) => {
      try {
        return JSON.parse(String((finalMsgs[i] || {}).content || '{}'));
      } catch (e) {
        return {};
      }
    };
    const opened = toolContent(0);
    const closed = toolContent(1);
    const listed = toolContent(2);
    const readBack = toolContent(3);

    check('closing a tab always shows a human-confirmation card with the target details',
          Boolean(t1.pendingSeen) &&
          /关闭标签页 #1「页面B」/.test(t1.pendingSeen.summary || '') &&
          t1.pendingSeen.fields.some((f) => /动作：关闭标签页/.test(f)) &&
          t1.pendingSeen.fields.some(
              (f) => /目标：标签页 #1「页面B」/.test(f) && f.includes(URL_B)) &&
          t1.pendingSeen.fields.some((f) => /当前受控标签页/.test(f)) &&
          t1.pendingSeen.fields.some(
              (f) => /预期影响：.*未保存的状态将丢失/.test(f)),
          JSON.stringify(t1.pendingSeen));
    const previewItem = t1.snap.traceItems.find((t) => t.kind === 'preview');
    check('preview marks close_tab as write_cross_site and approval is traced',
          Boolean(previewItem) && /risk=write_cross_site/.test(previewItem.detail) &&
          /动作：关闭标签页/.test(previewItem.detail) &&
          t1.snap.traceItems.some(
              (t) => t.kind === 'confirm' && /用户已批准执行/.test(t.title) &&
                  /关闭标签页 #1「页面B」/.test(t.title)),
          JSON.stringify({preview: previewItem && previewItem.detail.slice(0, 120)}));

    check('approved close_tab closes 页面B and moves control to adjacent 页面A',
          opened.opened_new_tab === true && opened.tab_index === 1 &&
          closed.ok === true && closed.closed === true &&
          closed.closed_title === '页面B' && closed.closed_url === URL_B &&
          closed.remaining_tabs === 1 && closed.controlled_switched === true &&
          closed.controlled_title === '页面A' &&
          closed.controlled_url === URL_A &&
          (listed.tabs || []).length === 1 &&
          (listed.tabs || [])[0].url === URL_A &&
          (listed.tabs || [])[0].controlled === true &&
          listed.controlled_index === 0 &&
          readBack.title === '页面A' && /页面A正文/.test(readBack.text || ''),
          JSON.stringify({closed: [closed.closed_title, closed.remaining_tabs,
                                   closed.controlled_title],
                          listed: listed.tabs}));
    const urlsAfter1 = await siteUrls();
    const actionTitles1 = t1.snap.traceItems.filter(
        (t) => t.kind === 'action').map((t) => t.title);
    check('the browser really closed the tab and the task concluded normally',
          urlsAfter1.length === 1 && urlsAfter1[0] === URL_A &&
          t1.snap.status === '已完成' &&
          /关闭完成并回到起始页/.test(t1.snap.conclusion) &&
          actionTitles1.join(',') === 'open_tab,close_tab,list_tabs,read_page',
          JSON.stringify({urls: urlsAfter1, actions: actionTitles1}));
    const audit1 = t1.snap.auditItems.map((a) => JSON.parse(a.body));
    const closeAudit1 = audit1.find((r) => r.type === 'close_tab');
    check('audit chain records the approved close with user consent',
          audit1.length === 4 && Boolean(closeAudit1) &&
          closeAudit1.risk === 'write_cross_site' &&
          closeAudit1.decision === 'allow' && closeAudit1.consent &&
          closeAudit1.consent.by === 'user' &&
          /^[0-9a-f]{64}$/.test(closeAudit1.consent.preview_hash || ''),
          JSON.stringify(audit1.map(
              (r) => [r.type, r.risk, r.decision, r.consent && r.consent.by])));

    // ---- 3) Reject: tab stays open, tool error reaches the model, deny audited ----
    const t2 = await runTask(
        cdp, '再次打开页面B，并尝试关闭它（拒绝关闭），保留这个标签页', 'reject', 2);
    const urlsAfter2 = await siteUrls();
    const audit2 = t2.snap.auditItems.map((a) => JSON.parse(a.body));
    const closeAudit2 = audit2.find((r) => r.type === 'close_tab');
    check('rejecting close_tab keeps 页面B open and reports the rejection to the model',
          Boolean(t2.pendingSeen) &&
          /关闭标签页 #1「页面B」/.test(t2.pendingSeen.summary || '') &&
          t2.snap.status === '已完成' &&
          /关闭被拒绝，标签页保留/.test(t2.snap.conclusion) &&
          urlsAfter2.length === 2 && urlsAfter2.includes(URL_A) &&
          urlsAfter2.includes(URL_B) &&
          t2.snap.traceItems.some(
              (t) => t.kind === 'policy' && /人工确认未通过/.test(t.title)) &&
          !t2.snap.traceItems.some(
              (t) => t.kind === 'action' && t.title === 'close_tab'),
          JSON.stringify({urls: urlsAfter2, conclusion: t2.snap.conclusion}));
    check('audit chain records the rejected close as a deny decision',
          audit2.length === 2 && Boolean(closeAudit2) &&
          closeAudit2.risk === 'write_cross_site' &&
          closeAudit2.decision === 'deny' && closeAudit2.consent &&
          closeAudit2.consent.by === 'user',
          JSON.stringify(audit2.map(
              (r) => [r.type, r.risk, r.decision, r.consent && r.consent.by])));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m2-closetab-e2e] ERROR', e);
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
