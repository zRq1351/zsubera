#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Tool interaction E2E (0.31.0):
//   - wait_for extended conditions: value match, enabled=true, gone=true, and
//     value-mismatch timeout diagnostics;
//   - undo tool reverts the last fill/select_option writes one by one;
//   - go_back navigates to the previous history entry;
//   - reload reloads the controlled tab (page state resets).
//
// Usage: node scripts/m9_interact2_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m9_interact2_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19042;
const LLM_PORT = 19043;
const DEBUG_PORT = 19812;
const PAGE1_URL = `http://127.0.0.1:${SITE_PORT}/page1.html`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m9-interact2-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PAGE1_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>交互测试页</title></head>
<body>
<h1>交互测试页</h1>
<input id="q" value="初始">
<input id="u" value="撤销初始">
<button id="enable">启用</button>
<button id="go" disabled>确定</button>
<button id="hide">隐藏横幅</button>
<div id="banner">横幅内容</div>
<a id="next" href="/page2.html">下一页</a>
<script>
document.getElementById('enable').addEventListener('click', function() {
  setTimeout(function() { document.getElementById('go').disabled = false; }, 700);
});
document.getElementById('hide').addEventListener('click', function() {
  setTimeout(function() { document.getElementById('banner').style.display = 'none'; }, 800);
});
</script>
</body></html>`;

const PAGE2_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>第二页</title></head>
<body><h1>第二页</h1><p>这是第二页内容用于后退测试。</p></body></html>`;

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(String(req.url || '').includes('page2') ? PAGE2_HTML : PAGE1_HTML);
    });
    s.listen(SITE_PORT, '127.0.0.1', () => resolve(s));
  });
}

function startLlm(calls) {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) {
        res.writeHead(404); res.end(); return;
      }
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        let parsed = {};
        try { parsed = JSON.parse(body); } catch (e) {}
        calls.push(parsed);
        const messages = parsed.messages || [];
        const allUserText = messages.filter((m) => m.role === 'user')
            .map((m) => String(m.content || '')).join('\n');
        const tools = messages.filter((m) => m.role === 'tool');
        const reply = (message) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-m9-interact2', object: 'chat.completion',
            choices: [{index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop'}],
          }));
        };
        const finish = (text) => reply({role: 'assistant', content: text});
        const call = (name, args, id) => reply({
          role: 'assistant', content: '',
          tool_calls: [{id: id, type: 'function',
                        function: {name: name, arguments: JSON.stringify(args)}}],
        });
        if (allUserText.includes('等待值任务')) {
          if (tools.length === 0) {
            call('fill', {selector: '#q', value: '等待目标'}, 'call_w_fill');
          } else if (tools.length === 1) {
            call('wait_for', {selector: '#q', value: '等待目标', timeout_ms: 4000}, 'call_w_value_ok');
          } else if (tools.length === 2) {
            call('wait_for', {selector: '#q', value: '不会出现的值', timeout_ms: 600}, 'call_w_value_bad');
          } else {
            finish('等待值任务完成。');
          }
          return;
        }
        if (allUserText.includes('等待可用与消失任务')) {
          if (tools.length === 0) {
            call('click', {selector: '#enable'}, 'call_click_enable');
          } else if (tools.length === 1) {
            call('wait_for', {selector: '#go', enabled: true, timeout_ms: 4000}, 'call_w_enabled');
          } else if (tools.length === 2) {
            call('click', {selector: '#hide'}, 'call_click_hide');
          } else if (tools.length === 3) {
            call('wait_for', {selector: '#banner', gone: true, timeout_ms: 4000}, 'call_w_gone');
          } else {
            finish('等待可用与消失任务完成。');
          }
          return;
        }
        if (allUserText.includes('撤销任务')) {
          if (tools.length === 0) {
            call('fill', {selector: '#u', value: '第一次'}, 'call_u_fill1');
          } else if (tools.length === 1) {
            call('fill', {selector: '#u', value: '第二次'}, 'call_u_fill2');
          } else if (tools.length === 2 || tools.length === 3) {
            call('undo', {}, 'call_undo_' + tools.length);
          } else {
            finish('撤销任务完成。');
          }
          return;
        }
        if (allUserText.includes('刷新后退任务')) {
          if (tools.length === 0) {
            call('click', {selector: '#next'}, 'call_click_next');
          } else if (tools.length === 1) {
            call('go_back', {}, 'call_go_back');
          } else if (tools.length === 2) {
            call('reload', {}, 'call_reload');
          } else {
            finish('刷新后退任务完成。');
          }
          return;
        }
        finish('未知任务。');
      });
    });
    s.listen(LLM_PORT, '127.0.0.1', () => resolve(s));
  });
}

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
    this.ws.addEventListener('close', () => {
      for (const {reject} of this.pending.values()) {
        reject(new Error('CDP websocket closed'));
      }
      this.pending.clear();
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
  close() { this.ws.close(); }
}

async function waitDebug() {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${D}/json/version`)).ok) return; } catch (e) {}
    await sleep(500);
  }
  throw new Error('DevTools endpoint did not come up');
}

async function findPageTarget() {
  for (let i = 0; i < 40; i++) {
    try {
      const list = await (await fetch(`${D}/json/list`)).json();
      const t = list.find((x) => x.type === 'page' && String(x.url || '').includes('page1.html'));
      if (t) return t;
    } catch (e) {}
    await sleep(250);
  }
  throw new Error('test page target not found');
}

const READ = `(() => {
  const txt = (s) => (document.querySelector(s) || {}).textContent || '';
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
  };
})()`;

async function waitUi(cdp, pred, timeoutMs = 30000, stepMs = 120) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await cdp.ev(READ);
    if (pred(last)) return last;
    await sleep(stepMs);
  }
  return last;
}

function toolContents(calls) {
  return calls.flatMap((c) => (c.messages || []))
      .filter((m) => m.role === 'tool')
      .map((m) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content));
}

function parseToolJson(text) {
  if (!text) return null;
  const i = text.indexOf('{');
  if (i < 0) return null;
  try { return JSON.parse(text.slice(i)); } catch (e) { return null; }
}

function toolJsonList(calls) {
  return toolContents(calls).map(parseToolJson).filter(Boolean);
}

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const calls = [];
  const llm = await startLlm(calls);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m9-interact2-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, PAGE1_URL,
  ], {
    env: {
      ...env,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'sk-e2e-interact2',
      ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
      ZSUBERA_NO_SHELL_OPEN: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const chromeLog = fs.createWriteStream(path.join(os.tmpdir(), 'm9_interact2_chrome.log'));
  chrome.stdout.pipe(chromeLog);
  chrome.stderr.pipe(chromeLog);
  const cds = [];
  let exitCode = 1;
  try {
    await waitDebug();
    await sleep(600);
    const pageTarget = await findPageTarget();
    const pc = new Cdp(pageTarget.webSocketDebuggerUrl);
    await pc.open();
    cds.push(pc);
    const tab = await (await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'})).json();
    await sleep(800);
    const ac = new Cdp(tab.webSocketDebuggerUrl);
    await ac.open();
    cds.push(ac);
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await ac.ev(`Boolean(document.querySelector('#start')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('agent UI not ready');

    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };
    const startTask = async (intent) => {
      await ac.ev(`(() => {
        const el = document.getElementById('intent');
        el.value = ${JSON.stringify(intent)};
        el.dispatchEvent(new Event('input', {bubbles: true}));
        document.getElementById('start').click();
        return true;
      })()`);
    };

    // 1) wait_for value: success + mismatch diagnostics.
    await startTask('等待值任务：等待 #q 的值变为等待目标');
    let snap = await waitUi(ac, (s) => s.status === '已完成' || s.status.includes('失败'));
    const j1 = toolJsonList(calls);
    const waitOk = j1.find((r) => r && r.found === true && r.valueMatched === true);
    const contents1 = toolContents(calls);
    const waitBadText = contents1.find((t) => t.includes('等待超时') && t.includes('不会出现的值'));
    check('wait_for selector+value succeeds once the value matches',
          !!snap && snap.status === '已完成' && !!waitOk,
          JSON.stringify({waitOk}));
    check('wait_for value mismatch timeout includes current-value diagnostics',
          !!waitBadText &&
          waitBadText.includes('当前值与期望不一致') &&
          waitBadText.includes('不要原样重复'),
          JSON.stringify({text: waitBadText && waitBadText.slice(0, 220)}));

    // 2) wait_for enabled=true and gone=true.
    await startTask('等待可用与消失任务：等待按钮可用和横幅消失');
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status.includes('失败'));
    const j2 = toolJsonList(calls);
    const waitEnabled = j2.find((r) => r && r.found === true && r.enabled === true);
    const waitGone = j2.find((r) => r && r.found === true && r.gone === true);
    check('wait_for enabled=true resolves after the control becomes enabled',
          !!snap && snap.status === '已完成' && !!waitEnabled,
          JSON.stringify({enabled: waitEnabled}));
    check('wait_for gone=true resolves once the element is hidden',
          !!waitGone, JSON.stringify({gone: waitGone}));

    // 3) undo reverts successive writes.
    await startTask('撤销任务：连续写入两次后逐步撤销');
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status.includes('失败'));
    const j3 = toolJsonList(calls);
    const undone = j3.filter((r) => r && r.undone === true);
    const uVal = await pc.ev(`document.getElementById('u').value + '|' + document.getElementById('q').value`);
    check('undo tool reverts the last two writes step by step',
          !!snap && snap.status === '已完成' && undone.length >= 2 &&
          uVal === '撤销初始|等待目标',
          JSON.stringify({undone: undone.length, uVal}));

    // 4) go_back + reload.
    await startTask('刷新后退任务：打开下一页、后退并重新加载');
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status.includes('失败'));
    const j4 = toolJsonList(calls);
    const nav2 = j4.find((r) => r && String(r.title || '') === '第二页');
    const back = j4.find((r) => r && String(r.url || '').includes('page1.html') &&
        String(r.title || '') === '交互测试页');
    const state = await pc.ev(`JSON.stringify({title: document.title,
      url: location.href, q: document.getElementById('q').value})`);
    const st = JSON.parse(state || '{}');
    check('go_back returns to the previous page snapshot',
          !!snap && snap.status === '已完成' && !!nav2 && !!back,
          JSON.stringify({nav2: nav2 && nav2.title, back: back && back.url}));
    check('reload resets the page state (filled value back to initial)',
          st.title === '交互测试页' && String(st.url).includes('page1.html') &&
          st.q === '初始',
          JSON.stringify(st));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m9-interact2-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    for (const c of cds) { try { c.close(); } catch (e) {} }
    try { chrome.kill(); } catch (e) {}
    site.close();
    llm.close();
    await sleep(700);
    if (!process.env.ZSUBERA_KEEP_TMP) {
      try { fs.rmSync(userDataDir, {recursive: true, force: true, maxRetries: 3}); } catch (e) {}
    }
  }
  process.exit(exitCode);
}

main();
