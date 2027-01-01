#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Long-page paged read_page + find_in_page offset integration E2E (0.30.5):
//   - schema exposes optional offset / max_chars and pagination description;
//   - default read_page returns valid JSON with elements intact and pagination
//     metadata (text_total_chars / text_offset / text_chars_returned /
//     has_more_text / next_text_offset / scroll_y / page_height);
//   - read_page(offset=next_text_offset) resumes without overlap;
//   - jumping to tail reaches end marker with has_more_text=false;
//   - find_in_page matches[].index deep past the old 8KB byte cap can be fed
//     directly to read_page(offset) to read the surrounding text.
//
// Usage: node scripts/m9_readpage_e2e.mjs
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const D_TMP = 'D:\\zsubera-test-temp';
fs.mkdirSync(D_TMP, {recursive: true});
const CHROME = process.env.ZSUBERA_CHROME ||
    path.join(REPO, 'chromium', 'src', 'out', 'Agent', 'chrome.exe');
const AGENTD = process.env.ZSUBERA_AGENTD_PATH ||
    path.join(REPO, 'agentd', 'target', 'release', 'agentd.exe');
const POLICY = path.join(REPO, 'policy.toml');
const SITE_PORT = 19370;
const LLM_PORT = 19371;
const DEBUG_PORT = 19770;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m9_readpage_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const log = (...args) => console.log('[m9-readpage-e2e]', ...args);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function buildLongHtml() {
  const filler = '这是一段用于测试长页面分页读取的中文正文内容，用来确保字符数超过旧版八KB字节上限数倍。';
  let out = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>长分页测试文档</title></head><body>';
  out += '<p>UNIQUE_HEAD_MARK 文档开头第一段。</p>';
  for (let i = 0; i < 90; i++) {
    let block = `<p id="sec-${i}">SECTION_${i} `;
    for (let k = 0; k < 5; k++) block += filler + `（段${i}.${k}）`;
    if (i === 35) block += '【关键定位点 NEEDLE_MIDWAY_TOKEN 深部保修细则】';
    block += '</p>';
    out += block;
  }
  out += '<p>END_OF_DOCUMENT_MARKER_999 文档末尾落款。</p>';
  for (let j = 0; j < 25; j++) out += `<a href="http://127.0.0.1:${SITE_PORT}/link-${j}">链接按钮${j}</a> `;
  out += '</body></html>';
  return out;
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
  close() { try { this.ws.close(); } catch (e) {} }
}

async function main() {
  const html = buildLongHtml();
  const site = http.createServer((req, res) => {
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    res.end(html);
  });
  await new Promise((r) => site.listen(SITE_PORT, '127.0.0.1', r));

  const obs = {parseOk: [], toolContents: []};
  let firstTools = null;
  const parseTool = (m) => {
    try {
      const j = JSON.parse(String(m.content || ''));
      obs.parseOk.push(true);
      obs.toolContents.push(j);
      return j;
    } catch (e) {
      obs.parseOk.push(false);
      return null;
    }
  };
  const callTool = (id, name, args) => ({
    role: 'assistant', content: '',
    tool_calls: [{id, type: 'function', function: {name, arguments: JSON.stringify(args)}}],
  });

  const llm = http.createServer((req, res) => {
    if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) {
      res.writeHead(404); res.end(); return;
    }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      if (!firstTools) firstTools = parsed.tools || [];
      const messages = parsed.messages || [];
      const toolMsgs = messages.filter((m) => m.role === 'tool');
      let message;
      if (toolMsgs.length === 0) {
        message = callTool('c1', 'read_page', {});
      } else if (toolMsgs.length === 1) {
        const first = parseTool(toolMsgs[0]);
        obs.first = first;
        message = first ? callTool('c2', 'read_page', {offset: first.next_text_offset, max_chars: 5000})
                        : {role: 'assistant', content: '读取失败'};
      } else if (toolMsgs.length === 2) {
        const second = parseTool(toolMsgs[1]);
        obs.second = second;
        const tailOffset = obs.first ? Math.max(0, obs.first.text_total_chars - 1200) : 0;
        message = callTool('c3', 'read_page', {offset: tailOffset, max_chars: 2000});
      } else if (toolMsgs.length === 3) {
        obs.tail = parseTool(toolMsgs[2]);
        message = callTool('c4', 'find_in_page', {text: 'NEEDLE_MIDWAY_TOKEN', context_chars: 60});
      } else if (toolMsgs.length === 4) {
        const f = parseTool(toolMsgs[3]);
        obs.find = f;
        const idx = f && f.matches && f.matches[0] ? f.matches[0].index : 0;
        obs.findIndex = idx;
        message = callTool('c5', 'read_page', {offset: Math.max(0, idx - 60), max_chars: 600});
      } else {
        obs.around = parseTool(toolMsgs[4]);
        message = {role: 'assistant', content: '长分页与定位读取完成：已读取全文多段与深部关键词上下文。'};
      }
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({id: 'cmpl-pg', object: 'chat.completion',
                              choices: [{index: 0, finish_reason: message.tool_calls ? 'tool_calls' : 'stop', message}]}));
    });
  });
  await new Promise((r) => llm.listen(LLM_PORT, '127.0.0.1', r));

  const userDataDir = fs.mkdtempSync(path.join(D_TMP, 'm9-readpage-profile-'));
  const exportDir = fs.mkdtempSync(path.join(D_TMP, 'm9-readpage-export-'));
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, `http://127.0.0.1:${SITE_PORT}/doc.html`,
  ], {
    env: {
      ...process.env, TEMP: D_TMP, TMP: D_TMP, TMPDIR: D_TMP,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'e2e-key', ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET, ZSUBERA_EXPORT_DIR: exportDir,
      ZSUBERA_NO_SHELL_OPEN: '1',
    },
    stdio: 'ignore',
  });

  let exitCode = 1;
  let cdp = null;
  const results = [];
  try {
    for (let i = 0; i < 80; i++) {
      try { if ((await fetch(`${D}/json/version`)).ok) break; } catch (e) {}
      await sleep(350);
    }
    await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'});
    await sleep(1200);
    const tabs = await (await fetch(`${D}/json/list`)).json();
    const target = tabs.find((t) => String(t.url).startsWith('chrome://agent'));
    cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.open();
    for (let i = 0; i < 60; i++) {
      if (await cdp.ev(`Boolean(document.querySelector('#start')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`)) break;
      await sleep(250);
    }
    await cdp.ev(`(() => { const o = document.querySelector('#onboarding-overlay'); if (o && !o.hidden) document.querySelector('#ob-skip').click(); return true; })()`);

    const check = (name, ok, extra = '') => {
      results.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    await cdp.ev(`(() => { document.querySelector('#intent').value = '分页读取长文档并定位关键词'; document.querySelector('#start').click(); return true; })()`);
    const t0 = Date.now();
    let status = '';
    while (Date.now() - t0 < 60000) {
      status = await cdp.ev(`document.getElementById('status').textContent`);
      if (['已完成', '失败', '已取消'].includes(status)) break;
      await sleep(200);
    }
    const conclusion = await cdp.ev(`document.getElementById('conclusion').textContent`);

    const rpTool = (firstTools || []).find((t) => t.function && t.function.name === 'read_page');
    const fipTool = (firstTools || []).find((t) => t.function && t.function.name === 'find_in_page');
    const props = rpTool && rpTool.function && rpTool.function.parameters && rpTool.function.parameters.properties || {};
    check('read_page schema exposes optional integer offset/max_chars and find_in_page docs reference offset',
          Boolean(props.offset && props.offset.type === 'integer' && props.max_chars && props.max_chars.type === 'integer') &&
          !(rpTool.function.parameters.required || []).length &&
          /offset/.test(fipTool.function.description || ''),
          JSON.stringify({props: Object.keys(props), required: rpTool ? rpTool.function.parameters.required : null}));

    const f = obs.first;
    check('default read_page returns valid JSON with elements array intact and pagination metadata',
          Boolean(f) && obs.parseOk[0] === true && f.text_total_chars > 20000 &&
          f.text_chars_returned < f.text_total_chars / 2 &&
          f.has_more_text === true && f.text_chars_returned > 0 &&
          f.next_text_offset === f.text_chars_returned &&
          Array.isArray(f.elements) && f.elements.length > 0 &&
          f.text.includes('UNIQUE_HEAD_MARK') && !f.text.includes('END_OF_DOCUMENT_MARKER_999'),
          JSON.stringify(f ? {total: f.text_total_chars, returned: f.text_chars_returned, next: f.next_text_offset, hasMore: f.has_more_text, elements: f.elements ? f.elements.length : -1} : null));

    const s = obs.second;
    check('read_page(offset=next_text_offset) resumes at exact offset without head overlap',
          Boolean(s) && s.text_offset === (f ? f.next_text_offset : -1) &&
          s.text && s.text.length > 500 && !s.text.includes('UNIQUE_HEAD_MARK'),
          JSON.stringify(s ? {off: s.text_offset, expected: f ? f.next_text_offset : -1, len: s.text ? s.text.length : 0} : null));

    const t = obs.tail;
    check('read_page at tail offset reaches document end marker and omits has_more_text/next_text_offset when done (scroll metadata numeric)',
          Boolean(t) && t.text.includes('END_OF_DOCUMENT_MARKER_999') &&
          t.has_more_text === undefined && !('next_text_offset' in t) &&
          typeof t.scroll_y === 'number' &&
          typeof t.page_height === 'number' && typeof t.viewport_height === 'number',
          JSON.stringify(t ? {hasMore: t.has_more_text, off: t.text_offset,
                             hasNext: 'next_text_offset' in t,
                             hasEndMark: t.text.includes('END_OF_DOCUMENT_MARKER_999')} : null));

    const ar = obs.around;
    check('find_in_page index deep past old 8KB cap feeds read_page offset to read surrounding text, all tool results valid JSON',
          status === '已完成' && conclusion.includes('长分页与定位读取完成') &&
          obs.parseOk.length === 5 && obs.parseOk.every(Boolean) &&
          Boolean(f) && !f.text.includes('NEEDLE_MIDWAY_TOKEN') &&
          obs.findIndex > f.text_chars_returned &&
          Boolean(ar) && ar.text.includes('NEEDLE_MIDWAY_TOKEN'),
          JSON.stringify({status, findIndex: obs.findIndex, parseOk: obs.parseOk, aroundHasNeedle: Boolean(ar && ar.text.includes('NEEDLE_MIDWAY_TOKEN'))}));

    const allOk = results.every((r) => r.ok);
    log(`E2E RESULT: ${allOk ? 'PASS' : 'FAIL'} (${results.filter((r) => r.ok).length}/${results.length})`);
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m9-readpage-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    if (cdp) cdp.close();
    try { chrome.kill(); } catch (e) {}
    site.close();
    llm.close();
    await sleep(800);
    try { fs.rmSync(userDataDir, {recursive: true, force: true, maxRetries: 3}); } catch (e) {}
    try { fs.rmSync(exportDir, {recursive: true, force: true, maxRetries: 3}); } catch (e) {}
  }
  process.exit(exitCode);
}

main();
