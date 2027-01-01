#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Reasoning ("thinking") live stream E2E (0.30.9):
//   - SSE `delta.reasoning_content` chunks are shown live in the panel's
//     stream card (#reasoning-block / #reasoning-text) BEFORE any content
//     chunk arrives, with the header switching 模型正在思考… -> 模型正在输出;
//   - when both reasoning and content are streaming, both blocks are visible;
//   - after completion the stream card hides, the conclusion holds only the
//     regular content (reasoning is never mixed into it), and the trace gets a
//     `think` entry 「思考过程（第 N 步）」 with the reasoning detail;
//   - alias fields `delta.reasoning` and `delta.thinking` are recognized too;
//   - reasoning of tool-call turns is streamed and traced per step, and is
//     never written back into the assistant message history;
//   - non-stream JSON `message.reasoning_content` also lands in the trace.
//
// Usage: node scripts/m9_reasoning_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m9_reasoning_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18962;
const LLM_PORT = 18963;
const DEBUG_PORT = 19712;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m9-reasoning-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>思考过程测试页</title></head>
<body><h1>思考过程测试页</h1><p id="lead">星云台灯 Pro 售价 199 元。</p></body></html>`;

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
      req.on('end', async () => {
        let parsed = {};
        try { parsed = JSON.parse(body); } catch (e) {}
        calls.push(parsed);
        const messages = parsed.messages || [];
        const allUserText = messages.filter((m) => m.role === 'user')
            .map((m) => String(m.content || '')).join('\n');
        const tools = messages.filter((m) => m.role === 'tool');
        const sse = async (chunks) => {
          res.writeHead(200, {'Content-Type': 'text/event-stream; charset=utf-8',
                              'Cache-Control': 'no-cache'});
          for (const chunk of chunks) {
            if (chunk.data) {
              res.write('data: ' + JSON.stringify(chunk.data) + '\n\n');
            } else if (chunk.raw) {
              res.write(chunk.raw + '\n\n');
            }
            await sleep(chunk.delay || 0);
          }
          res.end();
        };
        const delta = (d) => ({choices: [{index: 0, delta: d}]});

        if (allUserText.includes('非流式思考任务')) {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-m9-reasoning-json',
            object: 'chat.completion',
            choices: [{
              index: 0,
              message: {
                role: 'assistant',
                content: '非流式结论。',
                reasoning_content: '非流式思考过程。',
              },
              finish_reason: 'stop',
            }],
          }));
          return;
        }

        if (allUserText.includes('别名思考任务')) {
          await sse([
            {data: delta({reasoning: '别名推理一：'}), delay: 150},
            {data: delta({reasoning: '别名推理二。'}), delay: 150},
            {data: delta({content: '别名思考完成。'}), delay: 80},
            {raw: 'data: [DONE]'},
          ]);
          return;
        }

        if (allUserText.includes('思考工具任务')) {
          if (tools.length === 0) {
            await sse([
              {data: delta({reasoning_content: '需要先读取当前页面。'}), delay: 120},
              {data: delta({tool_calls: [{
                index: 0, id: 'call_think_read', type: 'function',
                function: {name: 'read_page', arguments: '{}'},
              }]}), delay: 120},
              {raw: 'data: [DONE]'},
            ]);
            return;
          }
          const lastTool = String(tools[tools.length - 1].content || '');
          const ok = lastTool.includes('星云台灯');
          await sse([
            {data: delta({thinking: '页面内容确认了售价。'}), delay: 120},
            {data: delta({content: ok ? '思考工具任务完成：199 元。' : '工具结果异常。'}), delay: 80},
            {raw: 'data: [DONE]'},
          ]);
          return;
        }

        // Default: 思考流任务 — reasoning first (two delayed chunks), then
        // regular content (two delayed chunks).
        await sse([
          {data: delta({reasoning_content: '先核对页面上的价格，'}), delay: 420},
          {data: delta({reasoning_content: '再组织最终结论。'}), delay: 420},
          {data: delta({content: '根据思考，'}), delay: 420},
          {data: delta({content: '星云台灯 Pro 售价 199 元。'}), delay: 120},
          {raw: 'data: [DONE]'},
        ]);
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

async function waitDebug() {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${D}/json/version`)).ok) return; } catch (e) {}
    await sleep(500);
  }
  throw new Error('DevTools endpoint did not come up');
}

const READ = `(() => {
  const txt = (s) => (document.querySelector(s) || {}).textContent || '';
  const rb = document.querySelector('#reasoning-block');
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    streamHidden: document.querySelector('#stream-card').hidden,
    headText: txt('#stream-head-text'),
    reasoningHidden: rb ? rb.hidden : true,
    reasoningText: txt('#reasoning-text'),
    streamText: txt('#stream-text'),
    trace: Array.from(document.querySelectorAll('#trace li')).map((li) => ({
      kind: (li.querySelector('.kind') || {}).textContent || '',
      title: (li.querySelector('summary span:last-child') || {}).textContent || '',
      detail: (li.querySelector('pre') || {}).textContent || '',
    })),
  };
})()`;

async function waitUi(cdp, pred, timeoutMs = 25000, stepMs = 100) {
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m9-reasoning-'));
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-reasoning',
      ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
      ZSUBERA_NO_SHELL_OPEN: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const chromeLogPath = path.join(os.tmpdir(), 'm9_reasoning_chrome.log');
  const chromeLog = fs.createWriteStream(chromeLogPath);
  chrome.stdout.pipe(chromeLog);
  chrome.stderr.pipe(chromeLog);
  const cds = [];
  let exitCode = 1;
  try {
    await waitDebug();
    await sleep(600);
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

    // 1) Reasoning stream (reasoning_content) then content stream.
    const callsBeforeA = calls.length;
    await startTask('思考流任务：介绍星云台灯 Pro 的售价');
    let sawReasoningOnly = false;
    let sawBoth = false;
    let reasoningSample = '';
    let bothHead = '';
    let finalSnap = null;
    const deadlineA = Date.now() + 30000;
    while (Date.now() < deadlineA) {
      const snap = await ac.ev(READ);
      if (!snap.streamHidden && !snap.reasoningHidden &&
          snap.reasoningText.includes('先核对页面上的价格') &&
          !snap.reasoningText.includes('再组织最终结论') &&
          snap.streamText.trim() === '' &&
          snap.headText.includes('正在思考')) {
        sawReasoningOnly = true;
        reasoningSample = snap.reasoningText;
      }
      if (!snap.streamHidden && !snap.reasoningHidden &&
          snap.reasoningText.includes('再组织最终结论') &&
          snap.reasoningText.includes('先核对页面上的价格') &&
          snap.streamText.includes('根据思考') &&
          !snap.streamText.includes('199 元。') &&
          snap.headText === '模型正在输出') {
        sawBoth = true;
        bothHead = snap.headText;
      }
      if (snap.status === '已完成' || snap.status.includes('失败')) {
        finalSnap = snap;
        break;
      }
      await sleep(50);
    }
    const callA = calls.slice(callsBeforeA)[0] || {};
    check('chat request asks for SSE streaming (stream: true)',
          callA.stream === true, JSON.stringify({stream: callA.stream}));
    check('reasoning-only chunks render live in the 思考过程 block before content',
          sawReasoningOnly, JSON.stringify({sample: reasoningSample}));
    check('reasoning and content stream side by side (header switches to 模型正在输出)',
          sawBoth, JSON.stringify({head: bothHead}));
    const thinkA = (finalSnap ? finalSnap.trace : []).filter((t) => t.kind === 'think');
    check('completion hides stream card, keeps reasoning out of conclusion, records think trace',
          !!finalSnap && finalSnap.status === '已完成' && finalSnap.streamHidden &&
          finalSnap.headText === '模型正在输出' &&
          finalSnap.conclusion.includes('根据思考，星云台灯 Pro 售价 199 元。') &&
          !finalSnap.conclusion.includes('先核对页面上的价格') &&
          thinkA.length === 1 && thinkA[0].title.includes('思考过程') &&
          thinkA[0].detail.includes('先核对页面上的价格') &&
          thinkA[0].detail.includes('再组织最终结论'),
          JSON.stringify({status: finalSnap && finalSnap.status, think: thinkA}));

    // 2) Alias field `delta.reasoning`.
    await startTask('别名思考任务');
    finalSnap = await waitUi(ac, (s) => s.status === '已完成' || s.status.includes('失败'));
    const thinkAlias = (finalSnap ? finalSnap.trace : []).filter((t) => t.kind === 'think');
    check('alias delta.reasoning is traced as reasoning and excluded from conclusion',
          !!finalSnap && finalSnap.status === '已完成' &&
          finalSnap.conclusion.includes('别名思考完成。') &&
          !finalSnap.conclusion.includes('别名推理') &&
          thinkAlias.length === 1 && thinkAlias[0].detail.includes('别名推理一：') &&
          thinkAlias[0].detail.includes('别名推理二。'),
          JSON.stringify({think: thinkAlias, conclusion: finalSnap && finalSnap.conclusion}));

    // 3) Tool-call turns: reasoning per step + alias `delta.thinking`.
    const callsBeforeTool = calls.length;
    await startTask('思考工具任务：读取当前页面');
    finalSnap = await waitUi(ac, (s) => s.status === '已完成' || s.status.includes('失败'));
    const toolCalls = calls.slice(callsBeforeTool);
    const toolContent = (() => {
      const tail = toolCalls[toolCalls.length - 1] || {};
      const tm = (tail.messages || []).filter((m) => m.role === 'tool').pop();
      return tm ? String(tm.content || '') : '';
    })();
    const toolMessagesJson = JSON.stringify(toolCalls.flatMap((c) => c.messages || []));
    const thinkTool = (finalSnap ? finalSnap.trace : []).filter((t) => t.kind === 'think');
    check('tool-call task streams reasoning per step and executes the tool',
          !!finalSnap && finalSnap.status === '已完成' &&
          finalSnap.conclusion.includes('思考工具任务完成：199 元。') &&
          toolContent.includes('星云台灯') &&
          thinkTool.length === 2 &&
          thinkTool[0].detail.includes('需要先读取当前页面') &&
          thinkTool[1].detail.includes('页面内容确认了售价'),
          JSON.stringify({think: thinkTool.map((t) => t.detail),
                          tool: toolContent.slice(0, 60),
                          conclusion: finalSnap && finalSnap.conclusion}));
    check('reasoning is never written back into the assistant message history',
          !toolMessagesJson.includes('需要先读取当前页面') &&
          !toolMessagesJson.includes('页面内容确认了售价'),
          '');

    // 4) Non-stream JSON response carrying message.reasoning_content.
    await startTask('非流式思考任务');
    finalSnap = await waitUi(ac, (s) => s.status === '已完成' || s.status.includes('失败'));
    const thinkJson = (finalSnap ? finalSnap.trace : []).filter((t) => t.kind === 'think');
    check('non-stream JSON message.reasoning_content is traced',
          !!finalSnap && finalSnap.status === '已完成' &&
          finalSnap.conclusion.includes('非流式结论。') &&
          thinkJson.length === 1 && thinkJson[0].detail.includes('非流式思考过程。'),
          JSON.stringify({think: thinkJson}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m9-reasoning-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    for (const c of cds) { try { c.close(); } catch (e) {} }
    try { chrome.kill(); } catch (e) {}
    site.close();
    llm.close();
    await sleep(700);
    if (process.env.ZSUBERA_KEEP_TMP) {
      log('kept profile:', userDataDir);
    } else {
      try { fs.rmSync(userDataDir, {recursive: true, force: true, maxRetries: 3}); } catch (e) {}
    }
  }
  process.exit(exitCode);
}

main();
