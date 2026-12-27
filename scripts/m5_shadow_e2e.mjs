#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Open Shadow DOM support E2E test (m5):
//   - snapshot lists controls inside open shadow roots (and nested ones) with
//     stable "zs:<id>" selectors, plus custom-element hosts; light-DOM
//     controls keep ordinary CSS selectors
//   - fill / click / wait_for / highlight work on zs:<id> references deep
//     inside shadow trees
//   - the registry survives snapshots, so user undo can restore a shadow-DOM
//     field after later read_page calls
//
// Usage: node scripts/m5_shadow_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m5_shadow_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18851;
const LLM_PORT = 18852;
const DEBUG_PORT = 19558;
const START_URL = `http://127.0.0.1:${SITE_PORT}/start.html`;

const log = (...args) => console.log('[m5-shadow-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const START_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>Shadow DOM 测试页</title></head>
<body>
<h1>Shadow DOM 测试页</h1>
<p>普通输入框（light DOM）：<input id="light" placeholder="普通输入"></p>
<my-search-widget></my-search-widget>
<script>
  class MyInnerBox extends HTMLElement {
    constructor() {
      super();
      var sr = this.attachShadow({mode: 'open'});
      sr.innerHTML = '<div class="box"><label for="note">备注</label>' +
        '<input id="note" type="text" aria-label="备注" placeholder="填写备注">' +
        '<button id="save" type="button">保存</button>' +
        '<div id="saved">未保存</div></div>';
      var note = sr.getElementById('note');
      sr.getElementById('save').addEventListener('click', function() {
        sr.getElementById('saved').textContent = '已保存：' + note.value;
      });
    }
  }
  customElements.define('my-inner-box', MyInnerBox);

  class MySearchWidget extends HTMLElement {
    constructor() {
      super();
      var sr = this.attachShadow({mode: 'open'});
      sr.innerHTML = '<div class="box"><label for="q">站内搜索</label>' +
        '<input id="q" type="text" placeholder="在组件内搜索">' +
        '<button id="go" type="button">查找</button>' +
        '<div id="result">未开始</div>' +
        '<my-inner-box></my-inner-box></div>';
      var q = sr.getElementById('q');
      sr.getElementById('go').addEventListener('click', function() {
        window.__shadowSearched = (window.__shadowSearched || 0) + 1;
        sr.getElementById('result').textContent = '组件结果：' + q.value;
      });
    }
  }
  customElements.define('my-search-widget', MySearchWidget);
</script>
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
  const state = {};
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
        const respond = (content) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-m5-shadow',
            object: 'chat.completion',
            choices: [{index: 0,
                       message: {role: 'assistant', content},
                       finish_reason: 'stop'}],
          }));
        };
        const callTool = (name, args) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-m5-shadow',
            object: 'chat.completion',
            choices: [{
              index: 0, finish_reason: 'tool_calls',
              message: {
                role: 'assistant', content: '',
                tool_calls: [{
                  id: `call_${name}_${toolMsgs.length}`,
                  type: 'function',
                  function: {name, arguments: JSON.stringify(args || {})},
                }],
              },
            }],
          }));
        };
        const contentOf = (i) => String((toolMsgs[i] || {}).content || '');
        const isError = (i) => contentOf(i).startsWith('ERROR');
        const parseSnap = (i) => {
          try {
            return JSON.parse(contentOf(i));
          } catch (e) {
            return {};
          }
        };

        if (toolMsgs.length === 0) {
          callTool('read_page', {});
          return;
        }
        if (toolMsgs.length === 1) {
          const snap = parseSnap(0);
          const els = snap.elements || [];
          const q = els.find((e) => e.tag === 'input' &&
              String(e.text).includes('在组件内搜索'));
          const go = els.find((e) => e.tag === 'button' &&
              String(e.text).trim() === '查找');
          state.qSel = q && q.selector;
          state.goSel = go && go.selector;
          if (!q || !go) {
            respond('缺少组件控件：' + JSON.stringify(els.map((e) => e.tag + ':' + e.text)));
            return;
          }
          callTool('fill', {selector: q.selector, value: '未来浏览器'});
          return;
        }
        if (toolMsgs.length === 2) {
          callTool('click', {selector: state.goSel});
          return;
        }
        if (toolMsgs.length === 3) {
          callTool('wait_for', {selector: state.goSel, timeout_ms: 2000});
          return;
        }
        if (toolMsgs.length === 4) {
          callTool('read_page', {});
          return;
        }
        if (toolMsgs.length === 5) {
          const snap = parseSnap(4);
          const els = snap.elements || [];
          const note = els.find((e) => e.tag === 'input' &&
              String(e.text).includes('备注'));
          const save = els.find((e) => e.tag === 'button' &&
              String(e.text).trim() === '保存');
          state.noteSel = note && note.selector;
          state.saveSel = save && save.selector;
          if (!note || !save) {
            respond('未找到嵌套备注框：' + JSON.stringify(els.map((e) => e.tag + ':' + e.text)));
            return;
          }
          callTool('fill', {selector: note.selector, value: '已验证'});
          return;
        }
        if (toolMsgs.length === 6) {
          callTool('click', {selector: state.saveSel});
          return;
        }
        if (toolMsgs.length === 7) {
          const ok = !isError(1) && !isError(2) && !isError(4) && !isError(6);
          respond(ok ?
              'Shadow DOM 操作完成：组件结果：未来浏览器，备注已保存：已验证' :
              ('Shadow 操作失败：' + contentOf(1).slice(0, 60) + ' | ' +
               contentOf(2).slice(0, 60) + ' | ' + contentOf(4).slice(0, 60) +
               ' | ' + contentOf(6).slice(0, 60)));
          return;
        }
        respond('Shadow 结束');
      });
    });
    server.listen(LLM_PORT, '127.0.0.1', () => resolve({server, calls, state}));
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
  const undo = document.querySelector('#undo-write');
  const undoRow = document.querySelector('#undo-row');
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    undoShown: undoRow ? !undoRow.hidden : false,
    undoDisabled: undo ? !!undo.disabled : true,
    auditItems: Array.from(document.querySelectorAll('#audit > li')).map(li => {
      try { return JSON.parse((li.querySelector('pre') || {}).textContent || '{}'); }
      catch (e) { return {}; }
    }),
    traceItems: Array.from(document.querySelectorAll('#trace li')).map(li => ({
      kind: (li.querySelector('.kind') || {}).textContent || '',
      title: (li.querySelector('summary span:last-child') || {}).textContent || '',
    })),
  };
})()`;

const PROBE_PAGE = `JSON.stringify((() => {
  const host = document.querySelector('my-search-widget');
  const sr = host && host.shadowRoot;
  const inner = sr && sr.querySelector('my-inner-box');
  const isr = inner && inner.shadowRoot;
  return {
    q: sr && sr.getElementById('q') ? sr.getElementById('q').value : null,
    out: sr && sr.getElementById('result') ? sr.getElementById('result').textContent : null,
    note: isr && isr.getElementById('note') ? isr.getElementById('note').value : null,
    saved: isr && isr.getElementById('saved') ? isr.getElementById('saved').textContent : null,
    searched: window.__shadowSearched || 0,
    light: (document.getElementById('light') || {}).value || '',
  };
})())`;

async function main() {
  if (!fs.existsSync(CHROME)) {
    throw new Error('chrome.exe not found: ' + CHROME);
  }
  if (!fs.existsSync(AGENTD)) {
    throw new Error('agentd.exe not found: ' + AGENTD);
  }
  const siteServer = await startSiteServer();
  const {server: llmServer, calls, state: llmState} = await startFakeLlm();
  const userDataDir = (() => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m5-shadow-'));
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
    const probe = async () => JSON.parse(await pageCdp.evaluate(PROBE_PAGE));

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

    await cdp.evaluate(`(() => {
      document.querySelector('#tab-task').click();
      const iso = document.querySelector('#isolate-mode');
      if (iso) { iso.checked = false; iso.dispatchEvent(new Event('change', {bubbles: true})); }
      const pm = document.querySelector('#plan-mode');
      if (pm) { pm.checked = false; pm.dispatchEvent(new Event('change', {bubbles: true})); }
      const el = document.querySelector('#intent');
      el.value = '请使用页面上的搜索组件搜索「未来浏览器」并点击查找；然后在下方卡片的备注框填入「已验证」并点击保存，最后告诉我两个结果。';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#start').click();
      return true;
    })()`);

    let snap = null;
    for (let i = 0; i < 200; i++) {
      await sleep(120);
      snap = await cdp.evaluate(READ_STATE);
      if (snap.status === '已完成' || snap.status === '失败' ||
          snap.status === '已取消') {
        await sleep(500);
        snap = await cdp.evaluate(READ_STATE);
        break;
      }
    }
    log(`task: status=${snap.status} conclusion=${(snap.conclusion || '').slice(0, 90)}`);

    // Snapshot delivered to the model in the second LLM request.
    const secondMsgs = (calls[1] || {}).messages || [];
    const toolMsgs = secondMsgs.filter((m) => m.role === 'tool');
    let snapshot = {};
    try {
      snapshot = JSON.parse(String((toolMsgs[0] || {}).content || '{}'));
    } catch (e) {}
    const els = snapshot.elements || [];
    const shadowInputs = els.filter((e) => e.shadow === true &&
        e.selector && /^zs:\d+$/.test(e.selector));
    const hostEl = els.find((e) => e.tag === 'my-search-widget');
    const lightEl = els.find((e) => e.selector === '#light');
    const texts = els.map((e) => `${e.tag}:${e.text}`);
    check('snapshot lists open shadow-root controls with zs:<id> refs and keeps light-DOM selectors',
          hostEl && lightEl && shadowInputs.length >= 4 &&
          els.some((e) => e.tag === 'input' && e.shadow === true &&
                    /在组件内搜索/.test(e.text || '') && /^zs:\d+$/.test(e.selector)) &&
          els.some((e) => e.tag === 'button' && e.shadow === true &&
                    (e.text || '').trim() === '查找' && /^zs:\d+$/.test(e.selector)) &&
          els.some((e) => e.tag === 'input' && e.shadow === true &&
                    /备注/.test(e.text || '') && /^zs:\d+$/.test(e.selector)) &&
          els.some((e) => e.tag === 'button' && e.shadow === true &&
                    (e.text || '').trim() === '保存' && /^zs:\d+$/.test(e.selector)),
          JSON.stringify({host: hostEl && hostEl.selector, light: lightEl && lightEl.selector,
                          shadowCount: shadowInputs.length, tags: texts}));

    const usedSelectors = [];
    for (const call of calls) {
      for (const m of call.messages || []) {
        for (const tc of m.tool_calls || []) {
          try {
            const args = JSON.parse(tc.function.arguments || '{}');
            if (args.selector) {
              usedSelectors.push(`${tc.function.name}:${args.selector}`);
            }
          } catch (e) {}
        }
      }
    }
    check('fill/click/wait_for were called with zs:<id> references',
          ['fill', 'click', 'wait_for'].every((name) =>
              usedSelectors.some((s) => s.startsWith(name + ':zs:'))) &&
          llmState.qSel !== llmState.noteSel &&
          llmState.goSel !== llmState.saveSel,
          JSON.stringify({used: usedSelectors, state: llmState}));

    const page = await probe();
    log('page state: ' + JSON.stringify(page));
    check('filling and clicking inside the outer shadow root works',
          page.q === '未来浏览器' && page.out === '组件结果：未来浏览器' &&
          page.searched === 1,
          JSON.stringify({q: page.q, out: page.out, searched: page.searched}));
    check('filling and clicking inside a nested (second-level) shadow root works',
          page.note === '已验证' && page.saved === '已保存：已验证',
          JSON.stringify({note: page.note, saved: page.saved}));
    const fillAudit = snap.auditItems.filter((r) => r.type === 'fill');
    const clickAudit = snap.auditItems.filter((r) => r.type === 'click');
    check('task completes with the expected conclusion, light DOM untouched and write audits allowed',
          snap.status === '已完成' &&
          /组件结果：未来浏览器/.test(snap.conclusion || '') &&
          /备注已保存：已验证/.test(snap.conclusion || '') &&
          page.light === '' &&
          fillAudit.length === 2 && fillAudit.every((r) => r.decision === 'allow') &&
          clickAudit.length === 2 && clickAudit.every((r) => r.decision === 'allow'),
          JSON.stringify({status: snap.status, light: page.light,
                          audit: snap.auditItems.map(
                              (r) => `${r.type}/${r.risk}/${r.decision}`)}));

    // Undo the last write (nested shadow input) using the same zs reference.
    check('undo control is offered after shadow-DOM writes',
          snap.undoShown === true && snap.undoDisabled === false,
          JSON.stringify({undoShown: snap.undoShown, undoDisabled: snap.undoDisabled}));
    await cdp.evaluate(
        `(() => { document.querySelector('#undo-write').click(); return true; })()`);
    let restored = null;
    for (let i = 0; i < 60; i++) {
      await sleep(120);
      restored = await probe();
      if (restored.note === '') {
        break;
      }
    }
    log('after undo: ' + JSON.stringify(restored));
    check('undo restores the nested shadow-DOM field through its stable zs reference',
          restored.note === '' && restored.q === '未来浏览器' &&
          restored.light === '',
          JSON.stringify({note: restored.note, q: restored.q}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m5-shadow-e2e] ERROR', e);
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
