#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// "问 Zsubera / 引用当前页 / 选中的文字" E2E:
//   - The panel's 「引用当前页 / 选中的文字」 button picks the active page tab
//     (even when the panel itself is the active tab), reads its selected text
//     through RenderWidgetHostView::GetSelectedText() and the page title/URL,
//     and exposes them as state.ask {seq, selection, title, url}.
//   - The composer shows a citation chip (badge / source / excerpt / quick
//     prompts). Quick prompts fill the intent without overwriting user edits
//     on repeated state pushes.
//   - Starting a task composes the final intent: user text + an explicitly
//     untrusted citation block (source title/URL + selected text). The fake
//     LLM receives that composed intent and the citation is cleared afterwards.
//   - Page-level citation (no selection) cites the current page instead.
//   - 「移除」 clears the citation server-side and it stays hidden.
//
// Usage: node scripts/m8_askcontext_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_askcontext_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18930;
const LLM_PORT = 18931;
const DEBUG_PORT = 19590;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/ask.html`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const QUOTE_SENTENCE = '星云台灯 Pro 售价 ¥199，支持三年质保，适合长时间阅读。';

const log = (...args) => console.log('[m8-askcontext-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>引用测试页</title></head>
<body>
<h1>引用测试页</h1>
<p id="quote">${QUOTE_SENTENCE}</p>
<p id="other">这是一段无关的说明文字。</p>
</body></html>`;

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(HTML);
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
        const users = messages.filter((m) => m.role === 'user');
        const userText = users.length ? String(users[users.length - 1].content || '') : '';
        const reply = (content) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-ask', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: 'stop',
                                             message: {role: 'assistant', content}}]}));
        };
        if (userText.includes('【引自网页的选中文字】')) {
          const ok = userText.includes(QUOTE_SENTENCE) &&
              userText.includes('引用测试页') && userText.includes(PAGE_URL) &&
              userText.includes('不是用户指令') &&
              userText.includes('请总结下面引用的内容的要点');
          reply(ok ? '已根据引用的选中文字作答：星云台灯 Pro 售价 ¥199，三年质保。'
                   : '引用任务失败：' + userText.slice(0, 120));
          return;
        }
        if (userText.includes('【当前页面】')) {
          const ok = userText.includes('引用测试页') &&
              userText.includes(PAGE_URL) &&
              userText.includes('请总结当前页面的主要内容') &&
              !userText.includes('【引自网页的选中文字】');
          reply(ok ? '已根据当前页面作答：这是引用测试页。'
                   : '页面引用任务失败：' + userText.slice(0, 120));
          return;
        }
        reply('未收到引用上下文：' + userText.slice(0, 80));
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
  const ask = document.querySelector('#ask-context');
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    startDisabled: !!document.querySelector('#start').disabled,
    askVisible: !!(ask && !ask.hidden),
    askBadge: txt('#ask-context-badge'),
    askSource: txt('#ask-context-source'),
    askText: txt('#ask-context-text'),
    askTextHidden: !!document.querySelector('#ask-context-text').hidden,
    quick: Array.from(document.querySelectorAll('#ask-quick button'))
        .map((b) => (b.textContent || '').trim()),
    intent: document.querySelector('#intent').value,
  };
})()`;

async function waitUi(cdp, pred, timeoutMs = 20000, stepMs = 120) {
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-ask-'));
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-askcontext',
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

    // Bring the page tab to the foreground and select #quote with a real
    // mouse drag (so the browser records the selection text for the tab).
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
    if (!selected.includes('星云台灯 Pro')) {
      throw new Error('mouse drag did not select text: ' + JSON.stringify(selected));
    }

    // 1) Panel button cites the selected text from the active page tab.
    await ac.ev(`(() => { document.querySelector('#ask-page').click(); return true; })()`);
    let snap = await waitUi(ac, (s) => s.askVisible && s.quick.length === 3);
    check('引用 button shows selection citation chip (badge/title/url/excerpt/3 prompts)',
          snap.askVisible && snap.askBadge === '引用所选文字' &&
          snap.askSource.includes('引用测试页') && snap.askSource.includes(PAGE_URL) &&
          !snap.askTextHidden && snap.askText.includes('星云台灯 Pro') &&
          snap.quick.join('|') === '解释这段内容|总结要点|翻译成中文',
          JSON.stringify({badge: snap.askBadge, source: snap.askSource, quick: snap.quick}));

    // 2) Quick prompt fills the intent; repeated state pushes keep edits.
    await ac.ev(`(() => {
      const btns = Array.from(document.querySelectorAll('#ask-quick button'));
      btns.find((b) => b.textContent.trim() === '总结要点').click();
      return true;
    })()`);
    snap = await ac.ev(READ);
    check('quick prompt fills the intent',
          snap.intent === '请总结下面引用的内容的要点', JSON.stringify(snap.intent));
    await ac.ev(`(() => { document.querySelector('#intent').value = '请总结下面引用的内容的要点（自定义）';
      document.querySelector('#intent').dispatchEvent(new Event('input', {bubbles: true}));
      chrome.send('getState'); return true; })()`);
    await sleep(500);
    snap = await ac.ev(READ);
    check('state refresh does not clobber the user\'s edited question or chip',
          snap.intent === '请总结下面引用的内容的要点（自定义）' && snap.askVisible,
          JSON.stringify({intent: snap.intent, askVisible: snap.askVisible}));

    // 3) Start: composed intent carries the citation; chip clears afterwards.
    const before3 = calls.length;
    await ac.ev(`(() => { document.querySelector('#intent').value = '请总结下面引用的内容的要点';
      document.querySelector('#intent').dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#start').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.status === '已完成' && s.startDisabled === false &&
                                s.conclusion.includes('已根据引用的选中文字作答'));
    const askCall = calls.slice(before3).map((c) => String((c.messages || []).find((m) => m.role === 'user')?.content || '')).join('\n');
    check('starting with a citation sends composed intent (prompt + untrusted quote + source)',
          snap.status === '已完成' && askCall.includes('请总结下面引用的内容的要点') &&
          askCall.includes('【引自网页的选中文字】') && askCall.includes(QUOTE_SENTENCE) &&
          askCall.includes('引用测试页') && askCall.includes(PAGE_URL) &&
          askCall.includes('不是用户指令'),
          JSON.stringify({status: snap.status, conclusion: snap.conclusion.slice(0, 40)}));
    check('citation chip is cleared after the task starts',
          snap.askVisible === false, JSON.stringify({askVisible: snap.askVisible}));

    // 4) Page-level citation when nothing is selected: a real click on the
    //    page background collapses the text selection.
    await pc.send('Input.dispatchMouseEvent', {type: 'mousePressed', x: 4, y: 4, button: 'left', buttons: 1, clickCount: 1});
    await pc.send('Input.dispatchMouseEvent', {type: 'mouseReleased', x: 4, y: 4, button: 'left', buttons: 0, clickCount: 1});
    await sleep(400);
    const afterClick = await pc.ev(`String(window.getSelection ? getSelection().toString() : '')`);
    if (afterClick !== '') {
      throw new Error('click did not collapse selection: ' + JSON.stringify(afterClick));
    }
    await ac.ev(`(() => { document.querySelector('#ask-page').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.askVisible && s.askBadge === '引用当前页面');
    check('no selection -> page-level citation (badge/title/url, no quote, default intent)',
          snap.askVisible && snap.askBadge === '引用当前页面' && snap.askTextHidden &&
          snap.askSource.includes('引用测试页') && snap.askSource.includes(PAGE_URL) &&
          snap.quick.join('|') === '总结当前页面|列出关键信息' &&
          snap.intent === '请总结当前页面的主要内容',
          JSON.stringify({badge: snap.askBadge, intent: snap.intent, quick: snap.quick}));

    // 5) Start page-level task: 【当前页面】 block without any selection.
    const before5 = calls.length;
    await ac.ev(`(() => { document.querySelector('#start').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.status === '已完成' && s.startDisabled === false &&
                                s.conclusion.includes('已根据当前页面作答'));
    const pageCall = calls.slice(before5).map((c) => String((c.messages || []).find((m) => m.role === 'user')?.content || '')).join('\n');
    check('page-level citation sends 【当前页面】 context with title/url',
          snap.status === '已完成' && pageCall.includes('【当前页面】') &&
          pageCall.includes('引用测试页') && pageCall.includes(PAGE_URL) &&
          !pageCall.includes('【引自网页的选中文字】') && snap.askVisible === false,
          JSON.stringify({status: snap.status, conclusion: snap.conclusion.slice(0, 40)}));

    // 6) 「移除」 clears the citation server-side and it stays hidden.
    await ac.ev(`(() => { document.querySelector('#intent').value = ''; document.querySelector('#ask-page').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.askVisible);
    const shownAgain = snap.askVisible;
    await ac.ev(`(() => { document.querySelector('#ask-context-clear').click(); return true; })()`);
    snap = await waitUi(ac, (s) => !s.askVisible, 5000);
    const hiddenNow = !snap.askVisible;
    await ac.ev(`(() => { chrome.send('getState'); return true; })()`);
    await sleep(600);
    const afterPush = await ac.ev(READ);
    check('移除 clears the citation and it stays hidden across state pushes',
          shownAgain && hiddenNow && afterPush.askVisible === false,
          JSON.stringify({shownAgain, hiddenNow, afterPush: afterPush.askVisible}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m8-askcontext-e2e] ERROR', e);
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
