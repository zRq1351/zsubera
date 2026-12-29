#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Screenshot privacy masking (Unreleased) E2E:
//   - page has 3 visible sensitive inputs (password, name=cardnumber / 卡号
//     placeholder, 验证码 placeholder), 1 normal text input, 1 hidden input and
//     1 off-screen password input; all visible inputs have a magenta background
//     and transparent text (body white);
//   - fake LLM asks for screenshot_page, then receives the image_url data URL;
//   - the tool result reports masked_fields=3 (hidden + off-screen excluded) and
//     the note says 3 sensitive regions were auto-masked; trace records
//     「截图敏感输入已遮罩」;
//   - decoding the actual PNG: pure-black pixels (the 3 masks) are plentiful
//     and clearly outnumber the remaining magenta pixels (the normal input
//     stays visible, i.e. masking is targeted rather than covering the image).
//
// Usage: node scripts/m8_visionmask_e2e.mjs
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const REPO = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.ZSUBERA_CHROME ||
    path.join(REPO, 'chromium', 'src', 'out', 'Agent', 'chrome.exe');
const AGENTD = process.env.ZSUBERA_AGENTD_PATH ||
    path.join(REPO, 'agentd', 'target', 'release', 'agentd.exe');
const POLICY = path.join(REPO, 'policy.toml');
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_visionmask_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19110;
const LLM_PORT = 19111;
const DEBUG_PORT = 19663;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;

const log = (...args) => console.log('[m8-visionmask-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>截图遮罩测试页</title>
<style>
body{margin:0;background:#ffffff;color:transparent;font-size:16px}
input{position:absolute;left:40px;width:200px;height:30px;background:#ff00ff !important;color:transparent;border:0;padding:0;font-size:16px}
</style></head>
<body><p style="position:absolute;left:40px;top:8px">截图遮罩测试页</p>
<input id="pwd" type="password" value="s3cret-pass" style="top:40px" aria-label="密码">
<input id="card" name="cardnumber" placeholder="卡号" value="4111111111111111" style="top:90px">
<input id="otp" placeholder="验证码" value="123456" style="top:140px">
<input id="q" type="text" placeholder="搜索" value="hello" style="top:190px">
<input id="hidden" type="hidden" name="token" value="abc">
<input id="offscreen" type="password" value="offscreen-secret" style="top:-200px" aria-label="密码">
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
      req.on('end', async () => {
        let parsed = {};
        try { parsed = JSON.parse(body); } catch (e) {}
        calls.push(parsed);
        await sleep(60);
        const reply = (message, finish = 'stop') => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-visionmask', object: 'chat.completion',
              choices: [{index: 0, finish_reason: finish, message}],
              usage: {prompt_tokens: 50, completion_tokens: 10, total_tokens: 60}}));
        };
        if (calls.length === 1) {
          reply({role: 'assistant', content: '', tool_calls: [{id: 'call_mask_1', type: 'function',
              function: {name: 'screenshot_page', arguments: '{}'}}]}, 'tool_calls');
          return;
        }
        reply({role: 'assistant', content: '遮罩测试完成。'});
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
  return {status: txt('#status'), conclusion: txt('#conclusion'), error: txt('#error'), trace: txt('#trace')};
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

function decodePng(buf) {
  if (buf.length < 8 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return null;
  let pos = 8, width = 0, height = 0, bitDepth = 0, colorType = 0;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const dataStart = pos + 8;
    if (type === 'IHDR') {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
    } else if (type === 'IDAT') {
      idat.push(buf.subarray(dataStart, dataStart + len));
    } else if (type === 'IEND') {
      break;
    }
    pos = dataStart + len + 4;
  }
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) return null;
  const bpp = colorType === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const pixels = Buffer.alloc(height * stride);
  let rp = 0;
  const paeth = (a, b, c) => {
    const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : (pb <= pc ? b : c);
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[rp++];
    const rowStart = y * stride;
    const prevStart = (y - 1) * stride;
    for (let x = 0; x < stride; x++) {
      const rawByte = raw[rp++];
      const a = x >= bpp ? pixels[rowStart + x - bpp] : 0;
      const b = y > 0 ? pixels[prevStart + x] : 0;
      const c = (x >= bpp && y > 0) ? pixels[prevStart + x - bpp] : 0;
      let val;
      if (filter === 0) val = rawByte;
      else if (filter === 1) val = (rawByte + a) & 0xff;
      else if (filter === 2) val = (rawByte + b) & 0xff;
      else if (filter === 3) val = (rawByte + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (rawByte + paeth(a, b, c)) & 0xff;
      else throw new Error('unsupported PNG filter ' + filter);
      pixels[rowStart + x] = val;
    }
  }
  return {width, height, bpp, stride, pixels};
}

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const calls = [];
  const llm = await startLlm(calls);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-visionmask-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync', '--window-size=900,650',
    `--remote-debugging-port=${DEBUG_PORT}`, PAGE_URL,
  ], {
    env: {
      ...env,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'sk-e2e-visionmask',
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
    await ac.ev(`(() => {
      const el = document.getElementById('intent');
      el.value = '截图隐私测试：截图看看页面并总结';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      return true;
    })()`);
    await ac.ev(`(() => { document.getElementById('start').click(); return true; })()`);
    const snap = await waitUi(ac, (s) => s.status === '已完成' || s.status === '失败', 25000);
    const req2 = calls[1];
    const msgs = req2 ? (req2.messages || []) : [];
    const toolMsg = msgs.find((m) => m.role === 'tool' && m.tool_call_id === 'call_mask_1');
    let result = null;
    try { result = JSON.parse(toolMsg && toolMsg.content); } catch (e) {}
    const tr = snap.trace || '';
    check('screenshot_page reports masked_fields=3 (visible password/card/otp only; hidden & off-screen excluded), updates the note and records the masking trace',
          snap.status === '已完成' && (snap.conclusion || '').includes('遮罩测试完成。') &&
          result && result.ok === true && result.attached === true &&
          result.masked_fields === 3 &&
          String(result.note || '').includes('已自动遮罩 3 处敏感输入区域') &&
          tr.includes('截图敏感输入已遮罩') && tr.includes('自动遮罩 3 处敏感输入区域') &&
          tr.includes('screenshot_page 成功'),
          JSON.stringify({status: snap.status, masked: result && result.masked_fields, note: result && String(result.note || '').slice(0, 40)}));

    // Decode the attached PNG and verify black masks over the 3 sensitive
    // inputs while the normal input's magenta background remains visible.
    const imgMsg = msgs.find((m) => m.role === 'user' && Array.isArray(m.content) &&
        m.content.some((p) => p && p.type === 'image_url'));
    const imgPart = imgMsg && imgMsg.content.find((p) => p && p.type === 'image_url');
    const url = imgPart && imgPart.image_url && imgPart.image_url.url;
    let png = null;
    if (typeof url === 'string' && url.startsWith('data:image/png;base64,')) {
      png = decodePng(Buffer.from(url.slice('data:image/png;base64,'.length), 'base64'));
    }
    let black = 0, magenta = 0;
    if (png) {
      for (let i = 0; i + 2 < png.pixels.length; i += png.bpp) {
        const r = png.pixels[i], g = png.pixels[i + 1], b = png.pixels[i + 2];
        if (r <= 8 && g <= 8 && b <= 8) black++;
        else if (r >= 240 && g <= 15 && b >= 240) magenta++;
      }
    }
    check('the attached PNG actually has solid black masks over the 3 sensitive inputs while the normal input stays magenta (targeted masking)',
          Boolean(png) && png.width > 0 && png.height > 0 &&
          black > 2000 && magenta > 400 &&
          black > magenta * 1.8 && black < magenta * 4.5,
          JSON.stringify({png: png && {w: png.width, h: png.height}, black, magenta,
                          ratio: magenta ? Number((black / magenta).toFixed(2)) : null}));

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
  console.error('[m8-visionmask-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
