#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Streamed model output (0.9.0) E2E:
//   - chat requests carry `stream: true` and the panel renders the assistant's
//     text incrementally: a partial stream card is visible with early chunks
//     BEFORE the final chunk arrives;
//   - after the turn completes the stream card hides and the conclusion shows
//     the complete streamed answer;
//   - streamed tool-call fragments (name/arguments split across deltas, plus
//     index/id) are reassembled into a real read_page call before it runs, and
//     the following turn's streamed text becomes the final conclusion.
//
// Usage: node scripts/m8_stream_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_stream_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18942;
const LLM_PORT = 18943;
const DEBUG_PORT = 19592;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m8-stream-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>流式测试页</title></head>
<body><h1>流式测试页</h1><p id="lead">这是流式输出测试页面：星云台灯 Pro 售价 199 元。</p></body></html>`;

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
        const toolTask = allUserText.includes('流式工具任务');
        const lastTool = tools.length ? String(tools[tools.length - 1].content || '') : '';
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
        const textDelta = (content) => ({choices: [{index: 0, delta: {content}}]});
        if (!toolTask) {
          // Text-only streamed answer: three chunks with pauses so the panel
          // visibly renders partial output before the final chunk.
          await sse([
            {data: textDelta('第一段：星云台灯'), delay: 380},
            {data: textDelta(' Pro 售价 199 元。'), delay: 380},
            {data: textDelta('\n结论完毕。'), delay: 120},
            {raw: 'data: [DONE]'},
          ]);
          return;
        }
        if (tools.length === 0) {
          // Streamed tool call: the function name and arguments arrive as
          // fragments spread over several deltas.
          await sse([
            {data: {choices: [{index: 0, delta: {tool_calls: [{
              index: 0, id: 'call_stream_1', type: 'function',
              function: {name: 'read_', arguments: ''},
            }]}}]}, delay: 120},
            {data: {choices: [{index: 0, delta: {tool_calls: [{
              index: 0, function: {name: 'page', arguments: '{'},
            }]}}]}, delay: 120},
            {data: {choices: [{index: 0, delta: {tool_calls: [{
              index: 0, function: {arguments: '}'},
            }]}}]}, delay: 120},
            {raw: 'data: [DONE]'},
          ]);
          return;
        }
        const ok = lastTool.includes('星云台灯');
        await sse([
          {data: textDelta('已读取页面：'), delay: 250},
          {data: textDelta('流式测试页'), delay: 250},
          {data: textDelta(ok ? '，工具调用成功。' : '，但工具结果异常。'), delay: 100},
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
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    streamHidden: document.querySelector('#stream-card').hidden,
    streamText: txt('#stream-text'),
    traceText: txt('#trace'),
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-stream-'));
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-stream',
      ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
      ZSUBERA_NO_SHELL_OPEN: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const chromeLogPath = path.join(os.tmpdir(), 'm8_stream_chrome.log');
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

    // 1) Text-only streamed answer with pauses between chunks.
    await startTask('流式回答任务：介绍星云台灯 Pro 的售价');
    let sawPartial = false;
    let sawGrow = false;
    let partialSample = '';
    let finalSnap = null;
    const deadline1 = Date.now() + 25000;
    while (Date.now() < deadline1) {
      const snap = await ac.ev(READ);
      if (!snap.streamHidden) {
        const t = snap.streamText || '';
        if (t.includes('第一段：星云台灯') && !t.includes('结论完毕')) {
          sawPartial = true;
          partialSample = t;
        }
        if (t.includes('第一段：星云台灯') && t.includes('Pro 售价 199 元。') &&
            !t.includes('结论完毕')) {
          sawGrow = true;
        }
      }
      if (snap.status === '已完成' || snap.status.includes('失败')) {
        finalSnap = snap;
        break;
      }
      await sleep(50);
    }
    const firstCall = calls[0] || {};
    check('chat request asks for SSE streaming (stream: true)',
          firstCall.stream === true,
          JSON.stringify({stream: firstCall.stream}));
    check('panel renders streamed text incrementally before the final chunk',
          sawPartial && sawGrow,
          JSON.stringify({sawPartial, sawGrow, sample: partialSample}));
    check('after completion the stream card hides and the conclusion holds the full text',
          !!finalSnap && finalSnap.status === '已完成' && finalSnap.streamHidden &&
          finalSnap.conclusion.includes('第一段：星云台灯 Pro 售价 199 元。') &&
          finalSnap.conclusion.includes('结论完毕。'),
          JSON.stringify({status: finalSnap && finalSnap.status,
                          hidden: finalSnap && finalSnap.streamHidden,
                          conclusion: finalSnap && finalSnap.conclusion.slice(0, 60)}));

    // 2) Streamed tool-call fragments -> real read_page call -> streamed answer.
    const callsBeforeToolTask = calls.length;
    await startTask('流式工具任务：读取当前页面');
    finalSnap = await waitUi(ac, (s) => s.status === '已完成' || s.status.includes('失败'), 25000, 120);
    const toolTaskCalls = calls.slice(callsBeforeToolTask);
    const assistantWithCall = toolTaskCalls
        .flatMap((c) => (c.messages || []).filter((m) => m.role === 'assistant'))
        .find((m) => Array.isArray(m.tool_calls) && m.tool_calls.length > 0);
    const streamedCall = assistantWithCall ? assistantWithCall.tool_calls[0] : null;
    const tailCall = toolTaskCalls[toolTaskCalls.length - 1] || {};
    const toolMsg = (tailCall.messages || []).filter((m) => m.role === 'tool').pop();
    const toolContent = toolMsg ? String(toolMsg.content || '') : '';
    check('streamed tool-call fragments are reassembled into a real read_page call',
          !!streamedCall && streamedCall.function &&
          streamedCall.function.name === 'read_page' &&
          streamedCall.function.arguments === '{}' &&
          String(streamedCall.id || '').length > 0,
          JSON.stringify({call: streamedCall && streamedCall.function}));
    check('streamed tool call executes (page snapshot returned to the model)',
          toolContent.includes('星云台灯 Pro 售价 199 元') &&
          (finalSnap.traceText || '').includes('read_page'),
          JSON.stringify({tool: toolContent.slice(0, 80)}));
    check('second turn streams its answer to the final conclusion',
          !!finalSnap && finalSnap.status === '已完成' && finalSnap.streamHidden &&
          finalSnap.conclusion.includes('已读取页面：流式测试页，工具调用成功。'),
          JSON.stringify({conclusion: finalSnap && finalSnap.conclusion.slice(0, 80),
                          status: finalSnap && finalSnap.status}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m8-stream-e2e] ERROR', e);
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
