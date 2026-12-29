#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Vision / multimodal perception (Unreleased) E2E:
//   - screenshot_page is exposed to the model; calling it captures the
//     controlled tab viewport as PNG (<=1024x768) and attaches it as an
//     OpenAI-compatible user content array [{type:"text"},{type:"image_url"}] to
//     the next model request, ordered AFTER the tool result message;
//   - the attached data URL decodes to a valid PNG with plausible dimensions;
//   - a second screenshot_page call replaces the previous screenshot: history
//     contains exactly one image part, placed after the newest tool result;
//   - the final answers complete both tasks and the trace records the vision
//     attachment.
//
// Usage: node scripts/m8_vision_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_vision_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19040;
const LLM_PORT = 19041;
const DEBUG_PORT = 19647;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;

const log = (...args) => console.log('[m8-vision-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>视觉测试页</title>
<style>body{font-family:sans-serif;margin:24px}#box{width:220px;height:120px;background:#d9480f;color:#fff;padding:16px;border-radius:12px}</style></head>
<body><h1>视觉测试页</h1><p>本页包含一个明显的橙色方块，用于视觉截图测试。</p>
<div id="box">橙色方块 · Vision Target</div>
<img alt="测试图" width="120" height="60" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='120' height='60'%3E%3Crect width='120' height='60' fill='%231c7ed6'/%3E%3C/svg%3E">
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
    const counters = {};
    const s = http.createServer((req, res) => {
      if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) {
        res.writeHead(404); res.end(); return;
      }
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', async () => {
        let parsed = {};
        try { parsed = JSON.parse(body); } catch (e) {}
        const messages = parsed.messages || [];
        const allUserText = messages.map((m) => {
          if (m.role !== 'user') return '';
          if (typeof m.content === 'string') return m.content;
          if (Array.isArray(m.content)) {
            return m.content.filter((p) => p && p.type === 'text')
                .map((p) => String(p.text || '')).join('\n');
          }
          return '';
        }).join('\n');
        let kind = 'other';
        if (allUserText.includes('视觉测试一')) kind = 'one';
        else if (allUserText.includes('视觉测试二')) kind = 'two';
        counters[kind] = (counters[kind] || 0) + 1;
        const n = counters[kind];
        calls.push({kind, n, body: parsed});
        await sleep(80);
        const reply = (message, finish = 'stop') => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: `cmpl-vision-${kind}-${n}`, object: 'chat.completion',
              choices: [{index: 0, finish_reason: finish, message}],
              usage: {prompt_tokens: 50, completion_tokens: 10, total_tokens: 60}}));
        };
        const toolCall = (id) => reply({
          role: 'assistant', content: '',
          tool_calls: [{id, type: 'function', function: {name: 'screenshot_page', arguments: '{}'}}],
        }, 'tool_calls');
        if (kind === 'one') {
          if (n === 1) { toolCall('call_shot_1'); return; }
          reply({role: 'assistant', content: '视觉检查完成。'});
          return;
        }
        if (kind === 'two') {
          if (n === 1) { toolCall('call_shot_a'); return; }
          if (n === 2) { toolCall('call_shot_b'); return; }
          reply({role: 'assistant', content: '第二次截图完成。'});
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
  return {status: txt('#status'), conclusion: txt('#conclusion'), error: txt('#error'), trace: txt('#trace'),
          usageText: txt('#usage-text')};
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

function imageMessages(messages) {
  const out = [];
  messages.forEach((m, i) => {
    if (m.role !== 'user' || !Array.isArray(m.content)) return;
    const img = m.content.find((p) => p && p.type === 'image_url');
    if (img) out.push({index: i, message: m, image: img});
  });
  return out;
}

function parsePngFromDataUrl(url) {
  const prefix = 'data:image/png;base64,';
  if (typeof url !== 'string' || !url.startsWith(prefix)) return null;
  const buf = Buffer.from(url.slice(prefix.length), 'base64');
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (buf.length < 24 || sig.some((b, i) => buf[i] !== b)) return null;
  if (buf.toString('ascii', 12, 16) !== 'IHDR') return null;
  return {bytes: buf.length, base64Chars: url.length - prefix.length,
          width: buf.readUInt32BE(16), height: buf.readUInt32BE(20)};
}

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const calls = [];
  const llm = await startLlm(calls);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-vision-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync', '--window-size=1100,800',
    `--remote-debugging-port=${DEBUG_PORT}`, PAGE_URL,
  ], {
    env: {
      ...env,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'sk-e2e-vision',
      ZSUBERA_LLM_MODEL: 'zsubera-fake-vision-model',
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

    // 1) One screenshot_page tool call.
    await submit('视觉测试一：截图看看页面并总结');
    let snap = await waitUi(ac, (s) => s.status === '已完成' || s.status === '失败', 25000);
    const one = calls.filter((c) => c.kind === 'one');
    const req1 = one[0] && one[0].body;
    const req2 = one[1] && one[1].body;
    const tools = req1 && Array.isArray(req1.tools) ? req1.tools.map((t) => t.function && t.function.name) : [];
    const msgs = req2 ? (req2.messages || []) : [];
    const imgs = imageMessages(msgs);
    const png = imgs.length === 1 ? parsePngFromDataUrl(imgs[0].image.image_url && imgs[0].image.image_url.url) : null;
    const toolIdx = msgs.findIndex((m) => m.role === 'tool' && m.tool_call_id === 'call_shot_1');
    const toolMsg = toolIdx >= 0 ? msgs[toolIdx] : null;
    const textPart = imgs.length === 1 && Array.isArray(imgs[0].message.content) ?
        imgs[0].message.content.find((p) => p && p.type === 'text') : null;
    const tr = snap.trace || '';
    check('screenshot_page is in the tool list and a screenshot_page tool call completes',
          snap.status === '已完成' && (snap.conclusion || '').includes('视觉检查完成。') &&
          one.length === 2 && tools.includes('screenshot_page') &&
          toolMsg && String(toolMsg.content || '').includes('"attached":true'),
          JSON.stringify({status: snap.status, tools: tools.length, hasTool: tools.includes('screenshot_page'), toolIdx}));
    check('the next model request carries the screenshot as a user content array [text, image_url] after the tool result, with a valid PNG data URL (<=1024x768)',
          imgs.length === 1 && imgs[0].index === msgs.length - 1 && toolIdx >= 0 && imgs[0].index > toolIdx &&
          textPart && String(textPart.text || '').includes('视觉输入') &&
          String(textPart.text || '').includes('screenshot_page') &&
          Array.isArray(imgs[0].message.content) &&
          imgs[0].message.content[0].type === 'text' &&
          imgs[0].message.content[1].type === 'image_url' &&
          png && png.width > 0 && png.height > 0 &&
          png.width <= 1024 && png.height <= 768 && png.bytes > 1000 &&
          tr.includes('页面截图已附到下一条模型消息') && tr.includes('screenshot_page 成功') &&
          snap.usageText.includes('本次 输入 100 / 输出 20 tokens（共 120）'),
          JSON.stringify({imgs: imgs.length, index: imgs[0] && imgs[0].index, last: msgs.length - 1,
                          toolIdx, png, traceVision: tr.includes('页面截图已附到下一条模型消息')}));

    // 2) Two screenshot_page calls in one task: only the latest image remains.
    await submit('视觉测试二：页面变化后再截一次图并总结');
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status === '失败', 25000);
    const two = calls.filter((c) => c.kind === 'two');
    const req3 = two[2] && two[2].body;
    const msgs3 = req3 ? (req3.messages || []) : [];
    const imgs3 = imageMessages(msgs3);
    let imageParts = 0;
    for (const m of msgs3) {
      if (Array.isArray(m.content)) {
        imageParts += m.content.filter((p) => p && p.type === 'image_url').length;
      }
    }
    const toolIdxB = msgs3.findIndex((m) => m.role === 'tool' && m.tool_call_id === 'call_shot_b');
    const toolIdxA = msgs3.findIndex((m) => m.role === 'tool' && m.tool_call_id === 'call_shot_a');
    const png3 = imgs3.length === 1 ? parsePngFromDataUrl(imgs3[0].image.image_url && imgs3[0].image.image_url.url) : null;
    check('a second screenshot replaces the previous one: history has exactly one image message (after the newest tool result) and the task completes',
          snap.status === '已完成' && (snap.conclusion || '').includes('第二次截图完成。') &&
          two.length === 3 && imgs3.length === 1 && imageParts === 1 &&
          toolIdxA >= 0 && toolIdxB > toolIdxA &&
          imgs3[0].index === msgs3.length - 1 && imgs3[0].index > toolIdxB &&
          png3 && png3.width > 0 && png3.height > 0 && png3.width <= 1024 && png3.height <= 768 &&
          msgs3.some((m) => m.role === 'user' && typeof m.content === 'string' &&
              m.content.includes('视觉测试二')),
          JSON.stringify({status: snap.status, calls: two.length, imgs: imgs3.length, imageParts,
                          toolIdxA, toolIdxB, last: msgs3.length - 1, png3: png3 && {w: png3.width, h: png3.height}}));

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
  console.error('[m8-vision-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
