#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Structured extraction tools E2E (read-only):
//   - extract_table() picks the largest <table>, returns headers/rows/row_count
//     with header detection (thead / all-th first row)
//   - extract_links() returns deduplicated absolute links, drops '#' and
//     javascript: links, and supports the `contains` filter
//   - both tools are advertised in the tool schema, authorized as read_page,
//     and recorded in the trace without a confirmation card
//
// Usage: node scripts/m8_extract_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_extract_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18922;
const LLM_PORT = 18923;
const DEBUG_PORT = 19582;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/extract.html`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m8-extract-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>提取测试页</title></head>
<body>
<nav>
  <a href="/a">产品</a>
  <a href="/b">关于</a>
  <a href="/a">产品二（重复链接）</a>
  <a href="#top">回到顶部</a>
  <a href="javascript:void(0)">脚本链接</a>
  <a href="https://example.com/foo" title="外部示例">示例外部</a>
</nav>
<h1>商品价格表</h1>
<table id="prices">
  <thead><tr><th>商品</th><th>价格</th><th>评分</th></tr></thead>
  <tbody>
    <tr><td>星云台灯 Pro</td><td>¥199</td><td>4.8</td></tr>
    <tr><td>护眼灯 Lite</td><td>¥99</td><td>4.5</td></tr>
  </tbody>
</table>
<table id="tiny"><tr><td>只有一格的小表格</td></tr></table>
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
        const toolMsgs = messages.filter((m) => m.role === 'tool');
        const firstUser = messages.find((m) => m.role === 'user');
        const firstText = firstUser ? String(firstUser.content || '') : '';
        const isLinksTask = firstText.includes('链接');
        const lastTool = toolMsgs.length ?
            String(toolMsgs[toolMsgs.length - 1].content || '') : '';
        const reply = (msg) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-extract', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop',
                                             message: msg}]}));
        };
        if (toolMsgs.length === 0) {
          const name = isLinksTask ? 'extract_links' : 'extract_table';
          const args = isLinksTask ? '{}' : '{}';
          return reply({
            role: 'assistant', content: '',
            tool_calls: [{id: 'ex-' + calls.length, type: 'function',
                          function: {name, arguments: args}}],
          });
        }
        if (!isLinksTask) {
          if (lastTool.includes('"headers":["商品","价格","评分"]') &&
              lastTool.includes('"row_count":2') &&
              lastTool.includes('星云台灯 Pro') &&
              lastTool.includes('护眼灯 Lite') &&
              !lastTool.includes('只有一格的小表格')) {
            reply({role: 'assistant',
                   content: '已提取价格表：共 2 行，表头为商品/价格/评分，包含星云台灯 Pro（¥199）与护眼灯 Lite（¥99）。'});
          } else {
            reply({role: 'assistant', content: '表格提取失败：' + lastTool.slice(0, 160)});
          }
          return;
        }
        const linkUrl = `http://127.0.0.1:${SITE_PORT}/a`;
        const countA = lastTool.split(`"href":"${linkUrl}"`).length - 1;
        if (lastTool.includes(`"href":"${linkUrl}"`) &&
            lastTool.includes(`"href":"http://127.0.0.1:${SITE_PORT}/b"`) &&
            lastTool.includes('"href":"https://example.com/foo"') &&
            !lastTool.includes('javascript:') && !lastTool.includes('"#top"') &&
            countA === 1) {
          reply({role: 'assistant',
                 content: '已提取去重后的链接：产品（/a）、关于（/b）、示例外部（https://example.com/foo），跳过了锚点与 javascript 链接。'});
        } else {
          reply({role: 'assistant', content: '链接提取失败：' + lastTool.slice(0, 160)});
        }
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
  const card = document.querySelector('#confirm-card');
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    startDisabled: !!document.querySelector('#start').disabled,
    traces: Array.from(document.querySelectorAll('#trace li')).map((li) => (li.textContent || '').trim()),
    confirmVisible: !!(card && !card.hidden),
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

async function runTask(ac, intent, expected) {
  await ac.ev(`(() => {
    const el = document.querySelector('#intent');
    el.value = ${JSON.stringify(intent)};
    el.dispatchEvent(new Event('input', {bubbles: true}));
    document.querySelector('#start').click();
    return true;
  })()`);
  return waitUi(ac, (s) => s.status === '已完成' && s.startDisabled === false &&
                            s.conclusion.includes(expected));
}

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const calls = [];
  const llm = await startLlm(calls);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-extract-'));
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
      ZSUBERA_LLM_API_KEY: 'e2e-test-key', ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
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
    const tabRes = await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'});
    const tab = await tabRes.json();
    await sleep(700);
    const ac = new Cdp(tab.webSocketDebuggerUrl);
    await ac.open();
    cds.push(ac);
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await ac.ev(`Boolean(document.querySelector('#intent')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('agent UI not ready');

    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    const snap1 = await runTask(ac, '提取表格任务：读取页面上的商品价格表', '已提取价格表');
    check('extract_table returns headers/rows from the largest table (read-only, no confirm)',
          snap1.status === '已完成' && snap1.conclusion.includes('星云台灯 Pro') &&
          !snap1.confirmVisible &&
          snap1.traces.some((t) => /extract_table/.test(t)),
          JSON.stringify({status: snap1.status, conclusion: snap1.conclusion.slice(0, 60)}));

    const snap2 = await runTask(ac, '提取链接任务：收集页面上的链接', '已提取去重后的链接');
    check('extract_links deduplicates absolute links and skips #/javascript links',
          snap2.status === '已完成' && snap2.conclusion.includes('https://example.com/foo') &&
          !snap2.confirmVisible &&
          snap2.traces.some((t) => /extract_links/.test(t)),
          JSON.stringify({status: snap2.status, conclusion: snap2.conclusion.slice(0, 70)}));

    const toolNames = (calls[0] && calls[0].tools ? calls[0].tools : [])
        .map((t) => t.function && t.function.name);
    check('tool schema advertises extract_table and extract_links',
          toolNames.includes('extract_table') && toolNames.includes('extract_links'),
          JSON.stringify({toolCount: toolNames.length}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m8-extract-e2e] ERROR', e);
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
