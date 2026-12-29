#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Task history search tool (0.19.0) E2E — search_history(query):
//   - archived tasks are searched by keywords (AND-ed tokens, intent +
//     conclusion); matches come newest first (max 5) with intent/status/
//     conclusion/created_at and scanned/count fields;
//   - task "历史搜索任务" calls search_history("台灯 199"): only 任务甲
//     matches (count 1), the trace shows 搜索历史任务：台灯 199, and the final
//     conclusion uses the archived conclusion text;
//   - task "历史多词搜索任务" calls search_history("历史结论"): both 甲 and 乙
//     match (count 2);
//   - task "历史空搜索任务" calls search_history("不存在XYZ关键词"): count 0;
//   - task "隔离历史搜索任务" (临时隔离会话) is rejected with 临时隔离 and the
//     tool result contains no historical data (no leak).
//
// Usage: node scripts/m8_historysearch_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_historysearch_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18992;
const LLM_PORT = 18993;
const DEBUG_PORT = 19627;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m8-historysearch-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>历史搜索测试页</title></head>
<body><h1>历史搜索测试页</h1><p>一个小页面。</p></body></html>`;

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(PAGE_HTML);
    });
    s.listen(SITE_PORT, '127.0.0.1', () => resolve(s));
  });
}

function startLlm(calls, finals) {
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
        const allUser = messages.filter((m) => m.role === 'user')
            .map((m) => String(m.content || '')).join('\n');
        const tools = messages.filter((m) => m.role === 'tool');
        const lastTool = tools.length ? String(tools[tools.length - 1].content || '') : '';
        const reply = (msg, tag) => {
          if (tag && !msg.tool_calls) finals.push({tag, text: msg.content});
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-historysearch', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop',
                                             message: msg}]}));
        };
        const callTool = (id, query) => reply({role: 'assistant', content: '', tool_calls: [{
          id, type: 'function',
          function: {name: 'search_history', arguments: JSON.stringify({query})},
        }]});
        if (allUser.includes('历史任务甲')) { reply({role: 'assistant', content: '历史结论甲：星云台灯 Pro 售价 199 元，黑色款有现货。'}, 'A'); return; }
        if (allUser.includes('历史任务乙')) { reply({role: 'assistant', content: '历史结论乙：与台灯无关的内容。'}, 'B'); return; }
        if (allUser.includes('隔离历史搜索任务')) {
          if (tools.length === 0) { callTool('tk-search-iso', '台灯 199'); return; }
          reply({role: 'assistant', content: lastTool.includes('临时隔离') && !lastTool.includes('历史任务甲')
              ? '隔离检索被拒绝。' : '隔离检索异常：' + lastTool.slice(0, 80)}, 'F');
          return;
        }
        if (allUser.includes('历史多词搜索任务')) {
          if (tools.length === 0) { callTool('tk-search-2', '历史结论'); return; }
          reply({role: 'assistant', content: (/"count":\s*2/.test(lastTool) && lastTool.includes('历史任务甲') &&
              lastTool.includes('历史任务乙')) ? '多词检索命中 2 条。' : '多词检索失败：' + lastTool.slice(0, 80)}, 'D');
          return;
        }
        if (allUser.includes('历史空搜索任务')) {
          if (tools.length === 0) { callTool('tk-search-0', '不存在XYZ关键词'); return; }
          reply({role: 'assistant', content: /"count":\s*0/.test(lastTool)
              ? '空检索命中 0 条。' : '空检索失败：' + lastTool.slice(0, 80)}, 'E');
          return;
        }
        if (allUser.includes('历史搜索任务')) {
          if (tools.length === 0) { callTool('tk-search-1', '台灯 199'); return; }
          reply({role: 'assistant', content: (/"count":\s*1/.test(lastTool) && lastTool.includes('历史任务甲') &&
              lastTool.includes('199') && !lastTool.includes('历史任务乙'))
              ? '历史检索命中：星云台灯 Pro 售价 199 元。' : '检索失败：' + lastTool.slice(0, 80)}, 'C');
          return;
        }
        reply({role: 'assistant', content: '默认完成。'});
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
      for (const {reject} of this.pending.values()) reject(new Error('CDP websocket closed'));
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
  close() { try { this.ws.close(); } catch (e) {} }
}

async function waitDebug() {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${D}/json/version`)).ok) return; } catch (e) {}
    await sleep(500);
  }
  throw new Error('DevTools endpoint did not come up');
}

const READ = `(() => {
  const txt = (s) => (document.querySelector(s) || {}).textContent || '';
  return {status: txt('#status'), conclusion: txt('#conclusion'), trace: txt('#trace'), error: txt('#error')};
})()`;

async function waitUi(cdp, pred, timeoutMs = 20000, stepMs = 100) {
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
  const finals = [];
  const llm = await startLlm(calls, finals);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-historysearch-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, PAGE_URL,
  ], {
    env: {
      ...env,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'sk-e2e-historysearch',
      ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
      ZSUBERA_NO_SHELL_OPEN: '1',
    },
    stdio: 'ignore',
  });
  let ac = null;
  let exitCode = 1;
  try {
    await waitDebug();
    await sleep(600);
    const tab = await (await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'})).json();
    await sleep(800);
    ac = new Cdp(tab.webSocketDebuggerUrl);
    await ac.open();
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
    const submit = async (intent) => {
      await ac.ev(`(() => {
        const el = document.getElementById('intent');
        el.value = ${JSON.stringify(intent)};
        el.dispatchEvent(new Event('input', {bubbles: true}));
        return true;
      })()`);
      await ac.ev(`(() => { document.getElementById('start').click(); return true; })()`);
    };
    const toolTexts = (from) => {
      const out = [];
      for (const c of calls.slice(from)) {
        for (const m of (c.messages || [])) {
          if (m.role === 'tool') out.push(String(m.content || ''));
        }
      }
      return out;
    };
    const waitFinal = async (tag, ms = 15000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        const f = finals.find((x) => x.tag === tag);
        if (f) return f.text;
        await sleep(80);
      }
      return '';
    };

    // Seed two archived tasks: 甲 (lamp price) and 乙 (unrelated).
    let c0 = calls.length;
    await submit('历史任务甲：价格是多少');
    let snap = await waitUi(ac, (s) => s.status === '已完成' && (s.conclusion || '').includes('历史结论甲'), 20000);
    await submit('历史任务乙：随便聊聊');
    snap = await waitUi(ac, (s) => s.status === '已完成' && (s.conclusion || '').includes('历史结论乙'), 20000);
    check('two tasks were archived first (历史任务甲 with 台灯/199, 历史任务乙 unrelated)',
          (snap.conclusion || '').includes('历史结论乙'),
          JSON.stringify({conclusion: (snap.conclusion || '').slice(0, 40)}));

    // 1) Single-match AND search: 台灯 199 → only 甲.
    let from = calls.length;
    await submit('历史搜索任务：查一下以前台灯的价格');
    snap = await waitUi(ac, (s) => s.status === '已完成' && (s.conclusion || '').includes('历史检索'), 20000);
    let tool = toolTexts(from).find((t) => t.includes('matched') || t.includes('"count"') || t.includes('历史任务甲')) || '';
    check('search_history("台灯 199") returns exactly the matching archived task (count 1, 甲 only, with conclusion) and the answer uses it',
          /"count":\s*1/.test(tool) && tool.includes('历史任务甲') && tool.includes('199') &&
          !tool.includes('历史任务乙') && (snap.conclusion || '').includes('星云台灯 Pro 售价 199 元') &&
          (snap.trace || '').includes('搜索历史任务：台灯 199'),
          JSON.stringify({count1: /"count":\s*1/.test(tool), conclusion: (snap.conclusion || '').slice(0, 40),
                          trace: (snap.trace || '').includes('搜索历史任务：台灯 199')}));

    // 2) Multi-match search: 历史结论 → 甲 + 乙.
    from = calls.length;
    await submit('历史多词搜索任务：找所有历史结论');
    snap = await waitUi(ac, (s) => s.status === '已完成' && (s.conclusion || '').includes('多词检索'), 20000);
    tool = toolTexts(from).find((t) => t.includes('"count"')) || '';
    check('search_history("历史结论") matches both archived tasks (count 2)',
          /"count":\s*2/.test(tool) && tool.includes('历史任务甲') && tool.includes('历史任务乙') &&
          (snap.conclusion || '').includes('多词检索命中 2 条。') &&
          (snap.trace || '').includes('搜索历史任务：历史结论'),
          JSON.stringify({conclusion: (snap.conclusion || '').slice(0, 30)}));

    // 3) No-match search: count 0.
    from = calls.length;
    await submit('历史空搜索任务：找一个不存在的词');
    snap = await waitUi(ac, (s) => s.status === '已完成' && (s.conclusion || '').includes('空检索'), 20000);
    tool = toolTexts(from).find((t) => t.includes('"count"')) || '';
    check('search_history returns count 0 (with scanned) when nothing matches',
          /"count":\s*0/.test(tool) && /"scanned":\s*[1-9]/.test(tool) &&
          (snap.conclusion || '').includes('空检索命中 0 条。'),
          JSON.stringify({tool: tool.slice(0, 80)}));

    // 4) Isolated task: search_history is rejected and leaks nothing.
    from = calls.length;
    await ac.ev(`(() => {
      const iso = document.querySelector('#isolate-mode');
      iso.checked = true;
      iso.dispatchEvent(new Event('change', {bubbles: true}));
      const el = document.getElementById('intent');
      el.value = ${JSON.stringify('隔离历史搜索任务：查一下台灯价格')};
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.getElementById('start').click();
      return true;
    })()`);
    const isoAnswer = await waitFinal('F', 25000);
    tool = toolTexts(from).find((t) => t.includes('临时隔离') || t.includes('历史任务甲')) || '';
    check('an isolated/OTR task calling search_history is rejected with 临时隔离 and the tool result contains no historical data',
          isoAnswer.includes('隔离检索被拒绝') && tool.includes('临时隔离') &&
          !tool.includes('历史任务甲') && !tool.includes('星云台灯'),
          JSON.stringify({answer: isoAnswer.slice(0, 30), tool: tool.slice(0, 80)}));

    const failed = checks.filter((c) => !c.ok);
    log(`summary: ${checks.length - failed.length}/${checks.length} checks passed`);
    if (failed.length) throw new Error('failed checks: ' + failed.map((c) => c.name).join(' | '));
    exitCode = 0;
  } finally {
    try { if (ac) ac.close(); } catch (e) {}
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
    try { llm.closeAllConnections && llm.closeAllConnections(); llm.close(); } catch (e) {}
    try { site.closeAllConnections && site.closeAllConnections(); site.close(); } catch (e) {}
    await sleep(600);
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
  }
  process.exit(exitCode);
}

main().catch((e) => {
  console.error('[m8-historysearch-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
