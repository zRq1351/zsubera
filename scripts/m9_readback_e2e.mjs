#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Tool verifiability & snapshot E2E (0.31.0):
//   - read_element returns the FULL value (>40 chars), value_chars, checked/
//     disabled/expanded/aria state, and Monaco editor_text/editor_kind/
//     editor_proxy for hidden editor proxies;
//   - read_page snapshot keeps disabled controls flagged, adds checked/
//     expanded/selected/pressed, flags editor proxies, and prefers
//     aria-label selectors over long nth-of-type chains;
//   - fill returns verified/match/value readback (exact success; mismatch is
//     reported as verified:false with the actual value when the page resets
//     the field);
//   - press_key supports PageDown scrolling and Ctrl+A combos.
//
// Usage: node scripts/m9_readback_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m9_readback_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19032;
const LLM_PORT = 19033;
const DEBUG_PORT = 19802;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const LONG_VALUE =
    '旧值-ABCDEFGHIJKLMNOPQRSTUVWXYZ-0123456789-末尾-TAIL-END-1234567890';

const log = (...args) => console.log('[m9-readback-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>读回校验测试页</title>
<style>.view-lines { white-space: pre; }</style></head>
<body>
<h1>读回校验测试页</h1>
<input id="long" value="${LONG_VALUE}">
<input id="agree" type="checkbox">
<button id="menu" aria-expanded="false">菜单</button>
<button id="save" disabled>保存</button>
<div id="cb" role="checkbox" aria-checked="true" aria-label="同意条款" tabindex="0">✓</div>
<div class="monaco-editor">
  <pre class="view-lines">class Solution {
    int x = 1;
}</pre>
  <textarea class="inputarea" aria-label="代码编辑器"></textarea>
</div>
<input id="stubborn" value="原始值">
<div style="height: 2400px">占位</div>
<p id="bottom">页面底部</p>
<script>
document.getElementById('stubborn').addEventListener('input', function() {
  this.value = '被页面重置';
});
</script>
</body></html>`;

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(PAGE_HTML);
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
            id: 'chatcmpl-m9-readback', object: 'chat.completion',
            choices: [{index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop'}],
          }));
        };
        const finish = (text) => reply({role: 'assistant', content: text});
        const call = (name, args, id) => reply({
          role: 'assistant', content: '',
          tool_calls: [{id: id, type: 'function',
                        function: {name: name, arguments: JSON.stringify(args)}}],
        });
        if (allUserText.includes('滚动按键任务')) {
          if (tools.length === 0) {
            call('press_key', {key: 'PageDown'}, 'call_pgdn');
          } else {
            finish('滚动完成。');
          }
          return;
        }
        if (allUserText.includes('读取元素任务')) {
          if (tools.length === 0) {
            call('read_element', {selector: '#long'}, 'call_read_long');
          } else if (tools.length === 1) {
            call('read_element', {selector: 'textarea[aria-label="代码编辑器"]'},
                 'call_read_editor');
          } else {
            finish('读取完成。');
          }
          return;
        }
        if (allUserText.includes('状态元素任务')) {
          const seq = ['#agree', '#save', '#menu', '#cb'];
          if (tools.length < seq.length) {
            call('read_element', {selector: seq[tools.length]},
                 'call_state_' + tools.length);
          } else {
            finish('状态读取完成。');
          }
          return;
        }
        if (allUserText.includes('快照字段任务')) {
          if (tools.length === 0) {
            call('read_page', {}, 'call_snapshot');
          } else {
            finish('快照完成。');
          }
          return;
        }
        if (allUserText.includes('校验填充任务')) {
          if (tools.length === 0) {
            call('fill', {selector: '#long', value: '新的完整内容'}, 'call_fill_long');
          } else if (tools.length === 1) {
            call('fill', {selector: '#stubborn', value: '新值'}, 'call_fill_stubborn');
          } else {
            finish('填充校验完成。');
          }
          return;
        }
        if (allUserText.includes('组合键任务')) {
          if (tools.length === 0) {
            call('fill', {selector: '#long', value: 'ABCDEF'}, 'call_fill_combo');
          } else if (tools.length === 1) {
            call('press_key', {key: 'a', ctrl: true}, 'call_ctrl_a');
          } else {
            finish('组合键完成。');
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
      const t = list.find((x) => x.type === 'page' && String(x.url || '').startsWith(PAGE_URL));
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

async function waitUi(cdp, pred, timeoutMs = 25000, stepMs = 120) {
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m9-readback-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    // Native window occlusion would mark the test window hidden when another
    // window covers it, breaking synthetic page-level scrolling keys.
    '--disable-backgrounding-occluded-windows',
    '--disable-features=CalculateNativeWinOcclusion',
    `--remote-debugging-port=${DEBUG_PORT}`, PAGE_URL,
  ], {
    env: {
      ...env,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'sk-e2e-readback',
      ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
      ZSUBERA_NO_SHELL_OPEN: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const chromeLog = fs.createWriteStream(path.join(os.tmpdir(), 'm9_readback_chrome.log'));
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

    // 1) PageDown scroll (fresh page has body focus). Synthetic PageDown only
    // scrolls a foreground tab, so bring the controlled page to the front.
    // Synthetic PageDown only scrolls a foreground tab: bring it to front and
    // wait until the renderer reports it visible (can lag under parallel runs).
    for (let i = 0; i < 20; i++) {
      await pc.send('Page.bringToFront');
      await sleep(150);
      const vis = await pc.ev(`document.visibilityState`);
      if (vis === 'visible') break;
    }
    const preFocus = await pc.ev(`JSON.stringify({focus: document.hasFocus(),
      vis: document.visibilityState, y: Math.round(window.scrollY)})`);
    await startTask('滚动按键任务：用 PageDown 向下滚动页面');
    let snap = await waitUi(ac, (s) => s.status === '已完成' || s.status.includes('失败'));
    // Smooth scrolling animates: give the page up to 2s to settle.
    let scrollY = 0;
    for (let i = 0; i < 20; i++) {
      scrollY = await pc.ev(`Math.round(window.scrollY)`);
      if (Number(scrollY) > 0) break;
      await sleep(100);
    }
    const postFocus = await pc.ev(`JSON.stringify({focus: document.hasFocus(),
      vis: document.visibilityState, active: (document.activeElement || {}).tagName})`);
    const keyMsgs = toolJsonList(calls).filter((r) => r && r.pressed === true);
    check('press_key PageDown scrolls the page',
          !!snap && snap.status === '已完成' && Number(scrollY) > 0,
          JSON.stringify({status: snap && snap.status, scrollY, preFocus, postFocus,
                          keyMsgs: keyMsgs.slice(-1)}));
    await pc.ev(`window.scrollTo(0, 0); true`);

    // 2) read_element full value + editor proxy text.
    await startTask('读取元素任务：读取 #long 的完整值与编辑器状态');
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status.includes('失败'));
    const json1 = toolJsonList(calls);
    const readLong = json1.find((r) => r && typeof r.value === 'string' &&
        r.value.startsWith('旧值-ABCDEFGHIJKLMNOPQRSTUVWXYZ'));
    const readEditor = json1.find((r) => r && r.editor_kind === 'monaco');
    check('read_element returns the full value beyond the 40-char snapshot clip',
          !!readLong && readLong.value === LONG_VALUE &&
          readLong.value_chars === LONG_VALUE.length &&
          readLong.tag === 'input' && readLong.disabled === false,
          JSON.stringify({value: readLong && readLong.value, chars: readLong && readLong.value_chars}));
    check('read_element returns Monaco editor_text and flags the hidden proxy',
          !!readEditor && readEditor.editor_proxy === true &&
          String(readEditor.editor_text || '').includes('class Solution') &&
          String(readEditor.editor_text || '').includes('int x = 1;'),
          JSON.stringify({kind: readEditor && readEditor.editor_kind,
                          text: readEditor && readEditor.editor_text,
                          proxy: readEditor && readEditor.editor_proxy}));

    // 3) read_element state fields.
    await startTask('状态元素任务：读取复选框、禁用按钮和展开状态');
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status.includes('失败'));
    const json2 = toolJsonList(calls);
    const stAgree = json2.find((r) => r && r.selector === '#agree');
    const stSave = json2.find((r) => r && r.selector === '#save');
    const stMenu = json2.find((r) => r && r.selector === '#menu');
    const stCb = json2.find((r) => r && r.selector === '#cb');
    check('read_element exposes checked / disabled / expanded / aria-checked state',
          !!stAgree && stAgree.checked === false && stAgree.disabled === false &&
          !!stSave && stSave.disabled === true &&
          !!stMenu && stMenu.expanded === false &&
          !!stCb && stCb.aria_checked === 'true',
          JSON.stringify({agree: stAgree && stAgree.checked, save: stSave && stSave.disabled,
                          menu: stMenu && stMenu.expanded, cb: stCb && stCb.aria_checked}));

    // 4) read_page snapshot fields + selector preference.
    await startTask('快照字段任务：读取当前页面快照');
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status.includes('失败'));
    const json3 = toolJsonList(calls);
    const snapshotResult = json3.find((r) => r && Array.isArray(r.elements));
    const els = (snapshotResult && snapshotResult.elements) || [];
    const elSave = els.find((e) => e.tag === 'button' && e.text === '保存');
    const elAgree = els.find((e) => e.selector === '#agree');
    const elMenu = els.find((e) => e.selector === '#menu');
    const elCb = els.find((e) => e.selector === '#cb');
    const elEditor = els.find((e) => e.tag === 'textarea' && e.editor_proxy === true);
    check('snapshot keeps disabled controls flagged and adds checked/expanded/aria-checked',
          !!elSave && elSave.disabled === true &&
          !!elAgree && elAgree.checked === false &&
          !!elMenu && elMenu.expanded === false &&
          !!elCb && elCb.checked === true,
          JSON.stringify({save: elSave, agree: elAgree, menu: elMenu, cb: elCb}));
    check('snapshot marks the Monaco proxy as editor_proxy and prefers aria-label selectors',
          !!elEditor && elEditor.selector === 'textarea[aria-label="代码编辑器"]',
          JSON.stringify({editor: elEditor}));

    // 5) fill verified readback: exact success + mismatch detection.
    await startTask('校验填充任务：填写 #long 和 #stubborn');
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status.includes('失败'));
    const json4 = toolJsonList(calls);
    const fillOk = json4.find((r) => r && r.filled === true && r.verified === true);
    const fillBad = json4.find((r) => r && r.filled === true && r.verified === false);
    check('fill reports verified:true with the readback value on success',
          !!fillOk && fillOk.match === 'exact' &&
          fillOk.value === '新的完整内容' && fillOk.length_chars === 6 &&
          fillOk.selector === '#long',
          JSON.stringify(fillOk && {match: fillOk.match, value: fillOk.value,
                                    length_chars: fillOk.length_chars}));
    check('fill reports verified:false with the actual value when the page resets the field',
          !!fillBad && fillBad.match === 'mismatch' &&
          fillBad.value === '被页面重置' && fillBad.selector === '#stubborn',
          JSON.stringify(fillBad && {match: fillBad.match, value: fillBad.value}));

    // 6) Ctrl+A combo selects all text in the focused input.
    await startTask('组合键任务：在 #long 中全选文本');
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status.includes('失败'));
    const sel = await pc.ev(`(() => {
      const el = document.getElementById('long');
      return JSON.stringify({value: el.value, start: el.selectionStart, end: el.selectionEnd,
                             active: document.activeElement === el});
    })()`);
    const selObj = JSON.parse(sel || '{}');
    const json5 = toolJsonList(calls);
    const ctrlAResult = json5.find((r) => r && r.pressed === true && String(r.key || '').toLowerCase() === 'a');
    check('press_key ctrl+a selects the whole input value',
          !!snap && snap.status === '已完成' &&
          selObj.value === 'ABCDEF' && selObj.start === 0 && selObj.end === 6 &&
          !!ctrlAResult,
          JSON.stringify({sel: selObj, ctrlA: ctrlAResult}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m9-readback-e2e] ERROR', e);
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
