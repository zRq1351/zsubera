#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// M2 automation tools end-to-end test: select_option + wait_for.
//
// Launches the locally built Chromium with a local test page and a
// deterministic OpenAI-compatible stub LLM, opens chrome://agent and checks:
//   - the model tool schema exposes select_option and wait_for
//   - select_option goes through the write guardrails (preview + policy allow
//     with system consent + audit record) and selects an option by visible
//     label, firing input/change events
//   - wait_for polls until a delayed element becomes visible and reports
//     found=true with waited_ms
//   - wait_for returns an error to the model on timeout (read-only, allowed)
//
// Usage: node scripts/m2_tools_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m2_tools_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18797;
const LLM_PORT = 18798;
const DEBUG_PORT = 19535;
const START_URL = `http://127.0.0.1:${SITE_PORT}/start.html`;

const log = (...args) => console.log('[m2-tools-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const START_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>M2 工具测试页</title></head>
<body>
<h1>M2 工具测试页</h1>
<select id="city">
  <option value="">请选择</option>
  <option value="bj">北京</option>
  <option value="sh">上海</option>
  <option value="gz">广州</option>
</select>
<button id="apply" type="button">应用</button>
<div id="out">未应用</div>
<button id="defer" type="button">加载详情</button>
<div id="late" style="display:none">加载完成：详情已就绪</div>
<input id="search" placeholder="搜索">
<div id="search-out">未按键</div>
<div id="dialog">弹窗内容</div>
<button class="ghost" type="button">无ID按钮</button>
<script>
  window.__selChange = [];
  document.getElementById('city').addEventListener('change', function() {
    window.__selChange.push(document.getElementById('city').value);
  });
  document.getElementById('apply').onclick = function() {
    var c = document.getElementById('city');
    document.getElementById('out').textContent =
        '城市:' + c.options[c.selectedIndex].text + '/' + c.value;
  };
  document.getElementById('defer').onclick = function() {
    setTimeout(function() {
      document.getElementById('late').style.display = 'block';
    }, 700);
  };
  document.getElementById('search').addEventListener('keydown', function(e) {
    if (e.key === 'Enter') {
      e.preventDefault();
      document.getElementById('search-out').textContent =
          'key:' + e.key + '/trusted:' + e.isTrusted;
    }
  });
  document.addEventListener('keydown', function(e) {
    if (e.key === 'Escape') {
      document.getElementById('dialog').style.display = 'none';
    }
  });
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

function taskKind(intent) {
  if (intent.includes('城市')) return 'select';
  if (intent.includes('超时')) return 'timeout';
  if (intent.includes('等待')) return 'wait';
  if (intent.includes('按键')) return 'key';
  if (intent.includes('撤销')) return 'undo';
  return '';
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
        const firstUser =
            (messages.find((m) => m.role === 'user') || {}).content || '';
        const toolMsgs = messages.filter((m) => m.role === 'tool');
        const last = toolMsgs.length ?
            String(toolMsgs[toolMsgs.length - 1].content || '') : '';
        const kind = taskKind(firstUser);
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
        } else if (kind === 'select') {
          if (toolMsgs.length === 1) {
            message = call('c_select', 'select_option',
                           {selector: '#city', value: '上海'});
          } else if (toolMsgs.length === 2) {
            message = call('c_apply', 'click', {selector: '#apply'});
          } else {
            message = {role: 'assistant', content: '已选择上海并应用'};
          }
        } else if (kind === 'wait') {
          if (toolMsgs.length === 1) {
            message = call('c_defer', 'click', {selector: '#defer'});
          } else if (toolMsgs.length === 2) {
            message = call('c_wait', 'wait_for',
                           {selector: '#late', timeout_ms: 4000});
          } else {
            message = {role: 'assistant', content: '详情已加载'};
          }
        } else if (kind === 'timeout') {
          if (toolMsgs.length === 1) {
            message = call('c_timeout', 'wait_for',
                           {selector: '#never', timeout_ms: 600});
          } else {
            message = {
              role: 'assistant',
              content: /等待超时/.test(last) ?
                  '等待超时已确认' : `意外的工具结果：${last.slice(0, 80)}`,
            };
          }
        } else if (kind === 'key') {
          if (toolMsgs.length === 1) {
            message = call('c_fill', 'fill',
                           {selector: '#search', value: '键盘测试'});
          } else if (toolMsgs.length === 2) {
            message = call('c_enter', 'press_key', {key: 'Enter'});
          } else if (toolMsgs.length === 3) {
            message = call('c_escape', 'press_key', {key: 'Escape'});
          } else {
            message = {role: 'assistant', content: '按键流程完成'};
          }
        } else if (kind === 'undo') {
          if (toolMsgs.length === 1) {
            message = call('c_fill2', 'fill',
                           {selector: '#search', value: '撤销测试'});
          } else if (toolMsgs.length === 2) {
            message = call('c_sel2', 'select_option',
                           {selector: '#city', value: '北京'});
          } else {
            message = {role: 'assistant', content: '撤销测试完成'};
          }
        } else {
          message = {role: 'assistant', content: '未知测试任务'};
        }
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({
          id: 'chatcmpl-m2-tools',
          object: 'chat.completion',
          choices: [{index: 0, message,
                     finish_reason: message.tool_calls ? 'tool_calls' : 'stop'}],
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
  const undoBtn = document.querySelector('#undo-write');
  const undoRowEl = document.querySelector('#undo-row');
  return {
    status, conclusion, conclusionShown: card ? !card.hidden : false,
    traceItems, auditVisible: auditSection ? !auditSection.hidden : false,
    auditItems,
    undo: {
      rowShown: undoRowEl ? !undoRowEl.hidden : false,
      disabled: undoBtn ? undoBtn.disabled : true,
      text: undoBtn ? undoBtn.textContent : '',
    },
  };
})()`;

async function runTask(cdp, kind, intent, auditTarget) {
  log(`--- task [${kind}] ---`);
  await cdp.evaluate(`(() => {
    const el = document.querySelector('#intent');
    el.value = ${JSON.stringify(intent)};
    el.dispatchEvent(new Event('input', {bubbles: true}));
    document.querySelector('#start').click();
    return true;
  })()`);
  let snap = null;
  for (let i = 0; i < 200; i++) {
    await sleep(300);
    snap = await cdp.evaluate(READ_STATE);
    const done = snap.status === '已完成' || snap.status === '失败' ||
        snap.status === '已取消';
    if (done && snap.auditItems.length >= auditTarget) {
      break;
    }
  }
  log(`status=${snap.status} conclusion=${(snap.conclusion || '').slice(0, 80)}`);
  log(`trace=${snap.traceItems.map((t) => `${t.kind}:${t.title}`).join(' | ')}`);
  log(`audit=${snap.auditItems.map((a) => a.summary).join(' | ')}`);
  return snap;
}

function toolResultContents(calls) {
  const out = [];
  for (const c of calls) {
    for (const m of (c.messages || [])) {
      if (m.role === 'tool') {
        out.push(String(m.content || ''));
      }
    }
  }
  return out;
}

async function main() {
  if (!fs.existsSync(CHROME)) {
    throw new Error('chrome.exe not found: ' + CHROME);
  }
  if (!fs.existsSync(AGENTD)) {
    throw new Error('agentd.exe not found: ' + AGENTD);
  }
  const siteServer = await startSiteServer();
  const {server: llmServer, calls: llmCalls} = await startFakeLlm();
  const userDataDir = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m2-tools-')); process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} }); return d; })();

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

    // ---- 1) select_option: write guardrails + label matching ----
    const s1 = await runTask(cdp, 'select', '选择城市为上海并应用', 3);
    const firstTools = ((llmCalls[0] && llmCalls[0].tools) || [])
        .map((t) => t.function && t.function.name);
    check('model tool schema exposes select_option + wait_for + press_key',
          firstTools.includes('select_option') && firstTools.includes('wait_for') &&
          firstTools.includes('press_key'),
          `tools=${firstTools.join(',')}`);
    const page1 = await evalOnPage(`JSON.stringify({
      value: document.querySelector('#city').value,
      text: document.querySelector('#city').options[
          document.querySelector('#city').selectedIndex].text,
      out: document.querySelector('#out').textContent,
      changes: window.__selChange || [],
    })`);
    log('page after select task =', page1);
    const p1 = page1 ? JSON.parse(page1) : {};
    check('select task finished with conclusion',
          s1.status === '已完成' && /上海/.test(s1.conclusion));
    check('select_option selected the option by visible label (input/change fired)',
          p1.value === 'sh' && p1.text === '上海' &&
          p1.out === '城市:上海/sh' &&
          Array.isArray(p1.changes) && p1.changes.includes('sh'),
          JSON.stringify(p1));
    check('select_option went through write preview + policy allow',
          s1.traceItems.some((t) => t.kind === 'preview' &&
              /risk=write_same_site/.test(t.detail) && /选择下拉选项/.test(t.detail)) &&
          s1.traceItems.some((t) => t.kind === 'action' &&
              t.title === 'select_option') &&
          s1.traceItems.some((t) => t.kind === 'policy' &&
              /decision=allow/.test(t.detail) &&
              /reason=ok_with_preview/.test(t.detail)),
          '');
    const a1 = s1.auditItems.map((a) => JSON.parse(a.body));
    const a1Sel = a1.find((r) => r.type === 'select_option');
    check('select_option audit record allow + system consent + preview hash',
          Boolean(a1Sel) && a1Sel.risk === 'write_same_site' &&
          a1Sel.decision === 'allow' && a1Sel.consent &&
          a1Sel.consent.by === 'system' &&
          /^[0-9a-f]{64}$/.test(a1Sel.consent.preview_hash || ''),
          a1Sel ? JSON.stringify({risk: a1Sel.risk, consent: a1Sel.consent.by}) : 'missing');
    // Page snapshots (open_url / read_page) must expose interactive elements
    // with selectors the write tools can consume directly.
    const resultsAfterSelect = toolResultContents(llmCalls);
    const snapshotResult = resultsAfterSelect.find(
        (c) => /"elements":\[/.test(c) && /"ready":/.test(c));
    let snapshotJson = null;
    try {
      snapshotJson = snapshotResult ? JSON.parse(snapshotResult) : null;
    } catch (e) {}
    const snapshotElements = (snapshotJson && snapshotJson.elements) || [];
    const snapshotSels = snapshotElements.map((e) => e.selector);
    const ghost = snapshotElements.find((e) => e.text === '无ID按钮');
    const ghostOk = Boolean(ghost) && await evalOnPage(
        `(() => { try { var el = document.querySelector(${JSON.stringify(ghost ? ghost.selector : '#none')}); ` +
        `return Boolean(el && el.textContent.includes('无ID按钮')); } catch (e) { return false; } })()`);
    check('page snapshot includes interactive elements with usable selectors',
          Boolean(snapshotJson) && snapshotSels.includes('#city') &&
          snapshotSels.includes('#apply') && snapshotSels.includes('#defer') &&
          snapshotSels.includes('#search') &&
          snapshotElements.some((e) => e.selector === '#city' && e.tag === 'select') &&
          snapshotElements.some((e) => e.selector === '#apply' && e.tag === 'button' && /应用/.test(e.text || '')) &&
          Boolean(ghost) && /^[^#]/.test(ghost.selector) && ghostOk === true &&
          typeof snapshotJson.text === 'string' && snapshotJson.text.length > 10,
          `selectors=${snapshotSels.slice(0, 8).join(',')} ghost=${ghost ? ghost.selector : 'missing'}`);

    // ---- 3) wait_for: polls until the delayed element becomes visible ----
    const s2 = await runTask(cdp, 'wait', '等待详情加载完成', 3);
    const page2 = await evalOnPage(`JSON.stringify({
      display: document.querySelector('#late').style.display,
      text: document.querySelector('#late').textContent,
      out: document.querySelector('#out').textContent,
    })`);
    log('page after wait task =', page2);
    const p2 = page2 ? JSON.parse(page2) : {};
    const toolResults = toolResultContents(llmCalls);
    const waitFound = toolResults.find((c) => /"found":true/.test(c) &&
        /"waited_ms"/.test(c) && /"elementFound":true/.test(c));
    const waitJson = waitFound ? JSON.parse(waitFound) : null;
    check('wait task finished with conclusion',
          s2.status === '已完成' && /详情已加载/.test(s2.conclusion));
    // 0.9.0 polls every 120 ms during the first 1.5 s (was a fixed 200 ms), so
    // the wait now returns earlier; the delayed element appears 700 ms after the
    // click, part of which elapses before wait_for starts.
    check('wait_for waited for the delayed element (found + waited_ms)',
          Boolean(waitJson) && waitJson.ok === true && waitJson.found === true &&
          typeof waitJson.waited_ms === 'number' && waitJson.waited_ms >= 200,
          waitJson ? `waited_ms=${waitJson.waited_ms}` : 'no wait_for tool result');
    check('delayed element is visible after wait_for returned',
          p2.display === 'block' && /加载完成/.test(p2.text || ''));
    const a2 = s2.auditItems.map((a) => JSON.parse(a.body));
    const a2Wait = a2.find((r) => r.type === 'read_page' && r.decision === 'allow');
    check('wait_for authorized as read-only action in audit',
          Boolean(a2Wait) && a2Wait.risk === 'read' && !a2Wait.consent,
          a2Wait ? a2Wait.type : 'missing');
    check('select task did not leak side effects into wait task',
          !/城市:上海/.test(p2.out || '') && /未应用/.test(p2.out || ''),
          `out=${p2.out}`);

    // ---- 4) wait_for timeout: error reported back to the model ----
    const s3 = await runTask(cdp, 'timeout', '等待一个不会出现的元素直到超时', 2);
    const timeoutResults = toolResultContents(llmCalls);
    const timeoutError = timeoutResults.find((c) => /^ERROR: 等待超时/.test(c));
    check('wait_for timeout returns an error to the model',
          s3.status === '已完成' && /等待超时已确认/.test(s3.conclusion) &&
          Boolean(timeoutError),
          timeoutError ? timeoutError.slice(0, 90) :
              (s3.conclusion || '').slice(0, 60));
    check('timeout wait_for did not change the page',
          s3.auditItems.map((a) => JSON.parse(a.body))
              .every((r) => r.decision === 'allow') && s3.auditItems.length === 2);

    // ---- 5) press_key: real key events on the focused element + guardrails ----
    const s4 = await runTask(cdp, 'key', '按键测试：输入后回车并关闭弹窗', 4);
    const page4 = await evalOnPage(`JSON.stringify({
      search: document.querySelector('#search').value,
      out: document.querySelector('#search-out').textContent,
      dialogDisplay: document.querySelector('#dialog').style.display,
    })`);
    log('page after key task =', page4);
    const p4 = page4 ? JSON.parse(page4) : {};
    check('key task finished with conclusion',
          s4.status === '已完成' && /按键流程完成/.test(s4.conclusion));
    check('press_key sends trusted Enter/Escape events to the page',
          p4.search === '键盘测试' &&
          p4.out === 'key:Enter/trusted:true' &&
          p4.dialogDisplay === 'none',
          JSON.stringify(p4));
    check('press_key went through write preview + policy allow',
          s4.traceItems.some((t) => t.kind === 'preview' &&
              /risk=write_same_site/.test(t.detail) && /发送按键/.test(t.detail) &&
              /key=Enter/.test(t.detail)) &&
          s4.traceItems.filter((t) => t.kind === 'action' &&
              t.title === 'press_key').length === 2 &&
          s4.traceItems.some((t) => t.kind === 'policy' &&
              /decision=allow/.test(t.detail) &&
              /reason=ok_with_preview/.test(t.detail)),
          '');
    const a4 = s4.auditItems.map((a) => JSON.parse(a.body));
    const pressRecords = a4.filter((r) => r.type === 'press_key');
    check('press_key audit records allow + system consent + preview hash',
          pressRecords.length === 2 &&
          pressRecords.every((r) => r.decision === 'allow' &&
              r.risk === 'write_same_site' && r.consent &&
              r.consent.by === 'system' &&
              /^[0-9a-f]{64}$/.test(r.consent.preview_hash || '')),
          JSON.stringify(pressRecords.map((r) => [r.risk, r.decision])));

    // ---- 6) Rollback points: undo reversible writes in reverse order ----
    const s5 = await runTask(cdp, 'undo', '撤销测试：填写并选择后撤销', 3);
    const page5 = await evalOnPage(`JSON.stringify({
      search: document.querySelector('#search').value,
      city: document.querySelector('#city').value,
      out: document.querySelector('#out').textContent,
    })`);
    log('page after undo task =', page5, 'undo =', JSON.stringify(s5.undo));
    const p5 = page5 ? JSON.parse(page5) : {};
    check('undo task applied fill + select and shows rollback points',
          s5.status === '已完成' && /撤销测试完成/.test(s5.conclusion) &&
          p5.search === '撤销测试' && p5.city === 'bj' &&
          s5.undo.rowShown && !s5.undo.disabled &&
          /（2）/.test(s5.undo.text || ''),
          JSON.stringify({page: p5, undo: s5.undo}));

    // First undo restores the select (last write) back to the placeholder.
    await cdp.evaluate(
        `(() => { document.querySelector('#undo-write').click(); return true; })()`);
    let undoUi = null;
    let undoPage = null;
    for (let i = 0; i < 30; i++) {
      await sleep(250);
      undoPage = JSON.parse(await evalOnPage(`JSON.stringify({
        search: document.querySelector('#search').value,
        city: document.querySelector('#city').value,
      })`));
      undoUi = await cdp.evaluate(READ_STATE);
      if (undoPage.city === '' && /（1）/.test(undoUi.undo.text || '')) {
        break;
      }
    }
    check('first undo restores the select and keeps the earlier fill',
          Boolean(undoPage) && undoPage.city === '' &&
          undoPage.search === '撤销测试' &&
          /（1）/.test(undoUi.undo.text || '') &&
          undoUi.traceItems.some(
              (t) => t.kind === 'undo' && /已撤销上一步写入/.test(t.title)),
          JSON.stringify(undoPage));

    // Second undo restores the input to its original empty value.
    await cdp.evaluate(
        `(() => { document.querySelector('#undo-write').click(); return true; })()`);
    let finalUi = null;
    let finalPage = null;
    for (let i = 0; i < 30; i++) {
      await sleep(250);
      finalPage = JSON.parse(await evalOnPage(`JSON.stringify({
        search: document.querySelector('#search').value,
        city: document.querySelector('#city').value,
      })`));
      finalUi = await cdp.evaluate(READ_STATE);
      if (finalPage.search === '' && !finalUi.undo.rowShown) {
        break;
      }
    }
    check('second undo restores the input and hides the rollback UI',
          finalPage.search === '' && finalPage.city === '' &&
          !finalUi.undo.rowShown &&
          finalUi.traceItems.filter(
              (t) => t.kind === 'undo' && /已撤销上一步写入/.test(t.title))
                  .length === 2,
          JSON.stringify({page: finalPage, undo: finalUi.undo}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m2-tools-e2e] ERROR', e);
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
