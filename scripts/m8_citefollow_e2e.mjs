#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Citation follow-up (0.9.0) E2E:
//   - a selected-text citation is attached to the first task and the citation
//     chip is cleared once the task starts;
//   - the consumed citation is kept as `last_ask`: after the task finishes the
//     panel shows 「继续就刚才的引用追问」 and clicking it restores the same
//     citation chip (badge/excerpt/quick prompts) without re-selecting text;
//   - the follow-up task's composed intent carries the citation again
//     (untrusted-quote block + quote text) together with the new question;
//   - citing a page without a selection sends 当前页面 context with the
//     main-content-only instruction (ignore nav/ads/footer noise);
//   - 「移除」 clears both the pending citation and the reusable last citation.
//
// Usage: node scripts/m8_citefollow_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_citefollow_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18946;
const LLM_PORT = 18947;
const DEBUG_PORT = 19594;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m8-citefollow-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>引用测试页</title></head>
<body>
<nav><a href="/home.html">首页</a> <a href="/about.html">关于</a></nav>
<h1>引用测试页</h1>
<p id="quote">星云台灯 Pro 售价 199 元，今天正式发布。</p>
<p><a id="lnk" href="/linked.html">星云发布会报道</a></p>
<footer>版权页脚广告位</footer>
</body></html>`;

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      if (req.url.startsWith('/linked.html')) {
        res.end('<!doctype html><html><head><title>星云发布会报道</title></head><body><h1>发布会详情</h1><p>星云台灯 Pro 于今天发布。</p></body></html>');
        return;
      }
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
        const users = (parsed.messages || []).filter((m) => m.role === 'user');
        const lastUser = String(users[users.length - 1]?.content || '');
        let content = '第一轮回答：已阅读引用内容。';
        if (lastUser.includes('追问第二轮')) {
          content = '第二轮回答：已结合引用继续说明售价。';
        } else if (lastUser.includes('只取页面主正文')) {
          content = '页面总结回答：只取主正文完成。';
        }
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({id: 'cmpl-citefollow', object: 'chat.completion',
                                choices: [{index: 0, finish_reason: 'stop',
                                           message: {role: 'assistant', content}}]}));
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
        reject(new Error('CDP websocket closed (browser exited or crashed)'));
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

const listTargets = async () => (await (await fetch(`${D}/json/list`)).json());
async function waitDebug() {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${D}/json/version`)).ok) return; } catch (e) {}
    await sleep(500);
  }
  throw new Error('DevTools endpoint did not come up');
}

const READ = `(() => {
  const txt = (s) => (document.querySelector(s) || {}).textContent || '';
  const quick = Array.from(document.querySelectorAll('#ask-quick button')).map((b) => b.textContent || '');
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    askVisible: !document.querySelector('#ask-context').hidden,
    askBadge: txt('#ask-context-badge'),
    askSource: txt('#ask-context-source'),
    askText: txt('#ask-context-text'),
    askTextHidden: document.querySelector('#ask-context-text').hidden,
    quick,
    reuseVisible: !document.querySelector('#ask-reuse-row').hidden,
    intent: document.getElementById('intent').value,
  };
})()`;

async function waitUi(cdp, pred, timeoutMs = 25000, stepMs = 150) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await cdp.ev(READ);
    if (pred(last)) return last;
    await sleep(stepMs);
  }
  return last;
}

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const calls = [];
  const llm = await startLlm(calls);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-citefollow-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    // Keep the page visible/scriptable even when the test window is occluded
    // by other desktop windows (Windows native occlusion detection).
    '--disable-features=CalculateNativeWinOcclusion',
    `--remote-debugging-port=${DEBUG_PORT}`, PAGE_URL,
  ], {
    env: {
      ...env,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'sk-e2e-citefollow',
      ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
      ZSUBERA_NO_SHELL_OPEN: '1',
    },
    stdio: 'ignore',
  });
  const cds = [];
  let exitCode = 1;
  try {
    await waitDebug();
    await sleep(600);
    const pageTarget = (await listTargets()).find((t) => t.type === 'page' && t.url.startsWith(PAGE_URL));
    if (!pageTarget) throw new Error('page target not found');
    const tab = await (await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'})).json();
    await sleep(700);
    const ac = new Cdp(tab.webSocketDebuggerUrl);
    await ac.open();
    cds.push(ac);
    const pc = new Cdp(pageTarget.webSocketDebuggerUrl);
    await pc.open();
    cds.push(pc);
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await ac.ev(`Boolean(document.querySelector('#ask-page')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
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
    const userTexts = (from) => calls.slice(from).map((c) => {
      const users = (c.messages || []).filter((m) => m.role === 'user');
      return String(users[users.length - 1]?.content || '');
    }).join('\n');

    // Select #quote with a real mouse drag on the active page tab.
    await fetch(`${D}/json/activate/${pageTarget.id}`);
    await sleep(300);
    const rect = await pc.ev(`(() => {
      const r = document.querySelector('#quote').getBoundingClientRect();
      return {left: r.left, right: r.right, top: r.top, height: r.height};
    })()`);
    const y = rect.top + rect.height / 2;
    await pc.send('Input.dispatchMouseEvent', {type: 'mousePressed', x: rect.left + 1, y, button: 'left', buttons: 1, clickCount: 1});
    await pc.send('Input.dispatchMouseEvent', {type: 'mouseMoved', x: rect.left + Math.min(240, rect.right - rect.left - 2), y, button: 'left', buttons: 1});
    await pc.send('Input.dispatchMouseEvent', {type: 'mouseMoved', x: rect.right - 2, y, button: 'left', buttons: 1});
    await pc.send('Input.dispatchMouseEvent', {type: 'mouseReleased', x: rect.right - 2, y, button: 'left', buttons: 0, clickCount: 1});
    await sleep(300);
    const selected = await pc.ev(`String(window.getSelection ? getSelection().toString() : '')`);
    if (!selected.includes('星云台灯 Pro')) throw new Error('mouse drag did not select text: ' + JSON.stringify(selected));

    // 1) Cite selected text, run the first task.
    await ac.ev(`(() => { document.querySelector('#ask-page').click(); return true; })()`);
    let snap = await waitUi(ac, (s) => s.askVisible && s.quick.length === 3);
    check('selected text is cited (chip with badge/source/excerpt/3 prompts)',
          snap.askVisible && snap.askBadge === '引用所选文字' &&
          snap.askSource.includes('引用测试页') && snap.askText.includes('星云台灯 Pro') &&
          snap.quick.join('|') === '解释这段内容|总结要点|翻译成中文',
          JSON.stringify({badge: snap.askBadge, quick: snap.quick}));
    const callsBeforeFirst = calls.length;
    await startTask('第一轮问题：这段讲什么');
    snap = await waitUi(ac, (s) => s.conclusion.includes('第一轮回答'));
    const firstRequest = userTexts(callsBeforeFirst);
    check('first task carries the quote; afterwards the citation stays available for follow-up',
          snap.conclusion.includes('第一轮回答') &&
          firstRequest.includes('第一轮问题：这段讲什么') &&
          firstRequest.includes('引自网页的选中文字') &&
          firstRequest.includes('星云台灯 Pro 售价 199 元') &&
          !snap.askVisible && snap.reuseVisible,
          JSON.stringify({askVisible: snap.askVisible, reuseVisible: snap.reuseVisible}));

    // 2) Follow-up: restore the same citation without re-selecting text.
    await ac.ev(`(() => { document.querySelector('#ask-reuse').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.askVisible && s.quick.length === 3);
    check('「继续就刚才的引用追问」 restores the same citation chip',
          snap.askVisible && snap.askBadge === '引用所选文字' &&
          snap.askText.includes('星云台灯 Pro 售价 199 元') &&
          snap.askSource.includes('引用测试页') && !snap.reuseVisible &&
          snap.status.includes('已引用页面上下文'),
          JSON.stringify({badge: snap.askBadge, status: snap.status}));
    const callsBeforeFollow = calls.length;
    await startTask('追问第二轮：展开讲讲这个售价');
    snap = await waitUi(ac, (s) => s.conclusion.includes('第二轮回答'));
    const followRequest = userTexts(callsBeforeFollow);
    check('follow-up request re-uses the citation with the new question and answers',
          snap.conclusion.includes('第二轮回答') &&
          followRequest.includes('追问第二轮：展开讲讲这个售价') &&
          followRequest.includes('引自网页的选中文字') &&
          followRequest.includes('星云台灯 Pro 售价 199 元') &&
          !followRequest.includes('第一轮问题：这段讲什么'),
          JSON.stringify({conclusion: snap.conclusion.slice(0, 40)}));

    // 3) Whole-page citation (no selection): main-content-only instruction.
    // A real click on the page background collapses the text selection.
    await pc.send('Input.dispatchMouseEvent', {type: 'mousePressed', x: 4, y: 4, button: 'left', buttons: 1, clickCount: 1});
    await pc.send('Input.dispatchMouseEvent', {type: 'mouseReleased', x: 4, y: 4, button: 'left', buttons: 0, clickCount: 1});
    await sleep(400);
    const collapsed = await pc.ev(`String(window.getSelection ? getSelection().toString() : '')`);
    if (collapsed !== '') throw new Error('click did not collapse selection: ' + JSON.stringify(collapsed));
    await ac.ev(`(() => { document.querySelector('#ask-page').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.askVisible && s.askBadge === '引用当前页面' && s.quick.length === 2);
    check('no selection -> page-level citation (badge/default intent/2 prompts)',
          snap.askVisible && snap.askBadge === '引用当前页面' && snap.askTextHidden &&
          snap.quick.join('|') === '总结当前页面|列出关键信息' &&
          snap.intent === '请总结当前页面的主要内容',
          JSON.stringify({badge: snap.askBadge, intent: snap.intent}));
    const callsBeforePage = calls.length;
    await ac.ev(`(() => { document.getElementById('start').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.conclusion.includes('页面总结回答'));
    const pageRequest = userTexts(callsBeforePage);
    check('whole-page citation asks for main content only (ignores nav/ads/footer noise)',
          snap.conclusion.includes('页面总结回答') &&
          pageRequest.includes('【当前页面】') &&
          pageRequest.includes('只取页面主正文') &&
          pageRequest.includes('忽略导航栏、广告、页脚') &&
          pageRequest.includes('引用测试页'),
          JSON.stringify({hasMainText: pageRequest.includes('只取页面主正文')}));

    // 4) 「移除」 clears both the reusable citation and the pending one.
    snap = await waitUi(ac, (s) => s.reuseVisible, 8000);
    await ac.ev(`(() => { document.querySelector('#ask-reuse').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.askVisible, 8000);
    const restoredAgain = snap.askVisible;
    await ac.ev(`(() => { document.querySelector('#ask-context-clear').click(); return true; })()`);
    snap = await waitUi(ac, (s) => !s.askVisible && !s.reuseVisible, 8000);
    check('「移除」 clears the restored citation and the reusable follow-up citation',
          restoredAgain && !snap.askVisible && !snap.reuseVisible,
          JSON.stringify({restoredAgain, askVisible: snap.askVisible, reuseVisible: snap.reuseVisible}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m8-citefollow-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    for (const c of cds) { try { c.close(); } catch (e) {} }
    try { chrome.kill(); } catch (e) {}
    site.close();
    llm.close();
    await sleep(700);
    try { fs.rmSync(userDataDir, {recursive: true, force: true, maxRetries: 3}); } catch (e) {}
  }
  process.exit(exitCode);
}

main();
