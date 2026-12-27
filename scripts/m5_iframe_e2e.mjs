#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// iframe support E2E test (m5):
//   - snapshot lists controls inside same-origin iframes (and nested iframes)
//     with "zs:<id>" refs and frame:true; light-DOM controls keep CSS selectors
//   - the snapshot's iframes[] reports same-origin frames (accessible:true) and
//     cross-origin frames (accessible:false + src) without leaking cross-origin
//     content into the page text
//   - trusted click / fill work inside iframes (coordinates translated to the
//     top-level viewport), wait_for(text) and find_in_page see same-origin
//     iframe text, and the page text snapshot includes iframe content
//
// Usage: node scripts/m5_iframe_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m5_iframe_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18853;
const XSITE_PORT = 18854;
const LLM_PORT = 18855;
const DEBUG_PORT = 19559;
const ORIGIN = `http://127.0.0.1:${SITE_PORT}`;
const START_URL = `${ORIGIN}/start.html`;

const log = (...args) => console.log('[m5-iframe-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const INNER_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>内层同源框架</title></head>
<body>
<h2>内层同源框架</h2>
<label for="iq">内层备注</label>
<input id="iq" type="text" aria-label="内层备注" placeholder="填写内层备注">
<button id="isub" type="button">保存内层</button>
<div id="iout">内层未保存</div>
<script>
  document.getElementById('isub').addEventListener('click', function() {
    document.getElementById('iout').textContent =
        '内层已保存：' + document.getElementById('iq').value;
  });
</script>
</body></html>`;

const FRAME_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>同源框架页面</title></head>
<body>
<h2>同源 iframe 表单</h2>
<input id="fq" type="text" placeholder="iframe 内搜索">
<button id="fgo" type="button">查询</button>
<div id="fout">未查询</div>
<iframe id="inner" src="/inner.html" title="内层同源框架" width="420" height="160"></iframe>
<script>
  document.getElementById('fgo').addEventListener('click', function() {
    window.parent.__frameClicks = (window.parent.__frameClicks || 0) + 1;
    document.getElementById('fout').textContent =
        '框架结果：' + document.getElementById('fq').value;
  });
</script>
</body></html>`;

const START_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>iframe 支持测试页</title></head>
<body>
<h1>iframe 支持测试页</h1>
<p>普通输入框（light DOM）：<input id="light" placeholder="普通输入"></p>
<iframe id="same" src="/frame.html" title="同源表单" width="640" height="330"></iframe>
<iframe id="xsite" src="http://127.0.0.1:${XSITE_PORT}/xframe.html" title="跨域说明" width="520" height="120"></iframe>
</body></html>`;

const XFRAME_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>跨域框架页面</title></head>
<body><h2>跨域框架</h2><p>此内容来自另一个源（端口 ${XSITE_PORT}），不应出现在主页面快照正文中。</p>
<button id="xbtn" type="button">跨域按钮</button></body></html>`;

function serve(port, routes) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const pathname = new URL(req.url, 'http://x').pathname;
      const html = routes[pathname];
      if (!html) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(html);
    });
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

function startFakeLlm() {
  const calls = [];
  const state = {};
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) {
        res.writeHead(404);
        res.end();
        return;
      }
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        let parsed = {};
        try {
          parsed = JSON.parse(body);
        } catch (e) {}
        calls.push(parsed);
        const messages = parsed.messages || [];
        const toolMsgs = messages.filter((m) => m.role === 'tool');
        const contentOf = (i) => String((toolMsgs[i] || {}).content || '');
        const isError = (i) => contentOf(i).startsWith('ERROR');
        const parseSnap = (i) => {
          try {
            return JSON.parse(contentOf(i));
          } catch (e) {
            return {};
          }
        };
        const respond = (content) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-m5-iframe',
            object: 'chat.completion',
            choices: [{index: 0,
                       message: {role: 'assistant', content},
                       finish_reason: 'stop'}],
          }));
        };
        const callTool = (name, args) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-m5-iframe',
            object: 'chat.completion',
            choices: [{
              index: 0, finish_reason: 'tool_calls',
              message: {
                role: 'assistant', content: '',
                tool_calls: [{
                  id: `call_${name}_${toolMsgs.length}`,
                  type: 'function',
                  function: {name, arguments: JSON.stringify(args || {})},
                }],
              },
            }],
          }));
        };

        if (toolMsgs.length === 0) {
          callTool('read_page', {});
          return;
        }
        if (toolMsgs.length === 1) {
          const els = parseSnap(0).elements || [];
          const q = els.find((e) => e.tag === 'input' &&
              String(e.text).includes('iframe 内搜索'));
          const go = els.find((e) => e.tag === 'button' &&
              String(e.text).trim() === '查询');
          state.qSel = q && q.selector;
          state.goSel = go && go.selector;
          if (!q || !go) {
            respond('缺少 iframe 控件：' + JSON.stringify(els.map((e) => e.tag + ':' + e.text)));
            return;
          }
          callTool('fill', {selector: q.selector, value: '跨域验证'});
          return;
        }
        if (toolMsgs.length === 2) {
          callTool('click', {selector: state.goSel});
          return;
        }
        if (toolMsgs.length === 3) {
          callTool('wait_for', {text: '框架结果：', timeout_ms: 3000});
          return;
        }
        if (toolMsgs.length === 4) {
          callTool('read_page', {});
          return;
        }
        if (toolMsgs.length === 5) {
          const els = parseSnap(4).elements || [];
          const note = els.find((e) => e.tag === 'input' &&
              String(e.text).includes('内层备注'));
          const save = els.find((e) => e.tag === 'button' &&
              String(e.text).trim() === '保存内层');
          state.noteSel = note && note.selector;
          state.saveSel = save && save.selector;
          if (!note || !save) {
            respond('缺少内层 iframe 控件：' + JSON.stringify(els.map((e) => e.tag + ':' + e.text)));
            return;
          }
          callTool('fill', {selector: note.selector, value: '已验证'});
          return;
        }
        if (toolMsgs.length === 6) {
          callTool('click', {selector: state.saveSel});
          return;
        }
        if (toolMsgs.length === 7) {
          callTool('find_in_page', {text: '内层已保存：'});
          return;
        }
        if (toolMsgs.length === 8) {
          const ok = !isError(1) && !isError(2) && !isError(3) &&
              !isError(5) && !isError(6);
          respond(ok ?
              'iframe 操作完成：框架结果：跨域验证，内层已保存：已验证' :
              ('iframe 操作失败：' + [1, 2, 3, 5, 6].map(
                  (i) => contentOf(i).slice(0, 70)).join(' | ')));
          return;
        }
        respond('iframe 结束');
      });
    });
    server.listen(LLM_PORT, '127.0.0.1', () => resolve({server, calls, state}));
  });
}

async function waitForDebugger() {
  for (let i = 0; i < 80; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
      if (res.ok) {
        return;
      }
    } catch (e) {
      // not up yet
    }
    await sleep(500);
  }
  throw new Error('Chrome DevTools endpoint did not come up');
}

class CdpConnection {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
  }
  async open() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, {once: true});
      this.ws.addEventListener('error', () => reject(new Error('ws error')), {
        once: true,
      });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const {resolve, reject} = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) {
          reject(new Error(JSON.stringify(msg.error)));
        } else {
          resolve(msg.result);
        }
      }
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, {resolve, reject});
      this.ws.send(JSON.stringify({id, method, params}));
    });
  }
  async evaluate(expression) {
    const out = await this.send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true,
    });
    if (out.exceptionDetails) {
      throw new Error('evaluate failed: ' +
                      JSON.stringify(out.exceptionDetails).slice(0, 400));
    }
    return out.result ? out.result.value : undefined;
  }
  close() {
    this.ws.close();
  }
}

const READ_STATE = `(() => {
  const txt = (sel) => (document.querySelector(sel) || {}).textContent || '';
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    auditItems: Array.from(document.querySelectorAll('#audit > li')).map(li => {
      try { return JSON.parse((li.querySelector('pre') || {}).textContent || '{}'); }
      catch (e) { return {}; }
    }),
    traceItems: Array.from(document.querySelectorAll('#trace li')).map(li => ({
      kind: (li.querySelector('.kind') || {}).textContent || '',
      title: (li.querySelector('summary span:last-child') || {}).textContent || '',
    })),
  };
})()`;

const PROBE_PAGE = `JSON.stringify((() => {
  const same = document.getElementById('same');
  const sdoc = same && same.contentDocument;
  const sdocF = sdoc && sdoc.getElementById('fq');
  const sdocOut = sdoc && sdoc.getElementById('fout');
  const inner = sdoc && sdoc.getElementById('inner');
  const idoc = inner && inner.contentDocument;
  const idocQ = idoc && idoc.getElementById('iq');
  const idocOut = idoc && idoc.getElementById('iout');
  return {
    fq: sdocF ? sdocF.value : null,
    fout: sdocOut ? sdocOut.textContent : null,
    frameClicks: window.__frameClicks || 0,
    iq: idocQ ? idocQ.value : null,
    iout: idocOut ? idocOut.textContent : null,
    light: (document.getElementById('light') || {}).value || '',
  };
})())`;

async function main() {
  if (!fs.existsSync(CHROME)) {
    throw new Error('chrome.exe not found: ' + CHROME);
  }
  if (!fs.existsSync(AGENTD)) {
    throw new Error('agentd.exe not found: ' + AGENTD);
  }
  const siteServer = await serve(SITE_PORT, {
    '/start.html': START_HTML,
    '/frame.html': FRAME_HTML,
    '/inner.html': INNER_HTML,
  });
  const xsiteServer = await serve(XSITE_PORT, {'/xframe.html': XFRAME_HTML});
  const {server: llmServer, calls, state: llmState} = await startFakeLlm();
  const userDataDir = (() => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m5-iframe-'));
  process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} });
  return d;
})();

  log('launching chrome with profile', userDataDir);
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`,
    START_URL,
  ], {
    env: {
      ...process.env,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'e2e-test-key',
      ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: AGENTD,
      ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
    },
    stdio: 'ignore',
  });

  let exitCode = 1;
  let cdp = null;
  let pageCdp = null;
  try {
    await waitForDebugger();
    let pageTarget = null;
    for (let i = 0; i < 40; i++) {
      const list = await (await fetch(
          `http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
      pageTarget = list.find(
          (x) => x.type === 'page' && x.url.startsWith(`${ORIGIN}/`));
      if (pageTarget) {
        break;
      }
      await sleep(250);
    }
    if (!pageTarget) {
      throw new Error('page target not found');
    }
    pageCdp = new CdpConnection(pageTarget.webSocketDebuggerUrl);
    await pageCdp.open();
    const probe = async () => JSON.parse(await pageCdp.evaluate(PROBE_PAGE));
    // Wait until the same-origin iframe chain has loaded.
    for (let i = 0; i < 40; i++) {
      const p = await probe();
      if (p.fout === '未查询' && p.iout === '内层未保存') {
        break;
      }
      await sleep(200);
    }

    const targetRes = await fetch(
        `http://127.0.0.1:${DEBUG_PORT}/json/new?` +
        encodeURIComponent('chrome://agent/'),
        {method: 'PUT'});
    const target = await targetRes.json();
    await sleep(800);
    cdp = new CdpConnection(target.webSocketDebuggerUrl);
    await cdp.open();
    await cdp.send('Runtime.enable');
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await cdp.evaluate(
          `Boolean(document.querySelector('#intent')) && ` +
          `typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) {
        break;
      }
      await sleep(500);
    }
    if (!ready) {
      throw new Error('chrome://agent WebUI did not become ready');
    }

    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok), extra});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    await cdp.evaluate(`(() => {
      document.querySelector('#tab-task').click();
      const iso = document.querySelector('#isolate-mode');
      if (iso) { iso.checked = false; iso.dispatchEvent(new Event('change', {bubbles: true})); }
      const pm = document.querySelector('#plan-mode');
      if (pm) { pm.checked = false; pm.dispatchEvent(new Event('change', {bubbles: true})); }
      const el = document.querySelector('#intent');
      el.value = '请在页面里的同源 iframe 表单中搜索「跨域验证」并点击查询；然后在内层框架的备注框填入「已验证」并点击保存内层，最后告诉我两个结果。';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#start').click();
      return true;
    })()`);

    let snap = null;
    for (let i = 0; i < 250; i++) {
      await sleep(120);
      snap = await cdp.evaluate(READ_STATE);
      if (snap.status === '已完成' || snap.status === '失败' ||
          snap.status === '已取消') {
        await sleep(500);
        snap = await cdp.evaluate(READ_STATE);
        break;
      }
    }
    log(`task: status=${snap.status} conclusion=${(snap.conclusion || '').slice(0, 100)}`);

    const secondMsgs = (calls[1] || {}).messages || [];
    const toolMsgs = secondMsgs.filter((m) => m.role === 'tool');
    // Tool results for later steps are only present in the final LLM request.
    const lastToolMsgs = ((calls[calls.length - 1] || {}).messages || [])
        .filter((m) => m.role === 'tool');
    let snapshot = {};
    try {
      snapshot = JSON.parse(String((toolMsgs[0] || {}).content || '{}'));
    } catch (e) {}
    const els = snapshot.elements || [];
    const frames = Array.isArray(snapshot.iframes) ? snapshot.iframes : [];
    const frameEls = els.filter((e) => e.frame === true && /^zs:\d+$/.test(e.selector || ''));
    const lightEl = els.find((e) => e.selector === '#light');
    log('snapshot tags: ' + JSON.stringify(els.map((e) => `${e.tag}:${e.text}${e.frame ? '(frame)' : ''}${e.shadow ? '(shadow)' : ''}`)));
    log('iframes: ' + JSON.stringify(frames));
    check('snapshot lists controls of same-origin iframes (incl. nested) with frame:true zs refs and hides the Zsubera HUD',
          frameEls.length >= 4 &&
          els.some((e) => e.tag === 'input' && e.frame === true &&
                    /iframe 内搜索/.test(e.text || '') && /^zs:\d+$/.test(e.selector)) &&
          els.some((e) => e.tag === 'button' && e.frame === true &&
                    (e.text || '').trim() === '查询' && /^zs:\d+$/.test(e.selector)) &&
          els.some((e) => e.tag === 'input' && e.frame === true &&
                    /内层备注/.test(e.text || '') && /^zs:\d+$/.test(e.selector)) &&
          els.some((e) => e.tag === 'button' && e.frame === true &&
                    (e.text || '').trim() === '保存内层' && /^zs:\d+$/.test(e.selector)) &&
          Boolean(lightEl) &&
          !els.some((e) => (e.text || '').trim() === '停止' || (e.text || '').trim() === '去确认') &&
          !els.some((e) => /zsubera/i.test(e.selector || '')),
          JSON.stringify({frameCount: frameEls.length,
                          selectors: llmState,
                          light: lightEl && lightEl.selector}));
    const sameFrame = frames.find((f) => f.title === '同源表单');
    const crossFrame = frames.find((f) => /xframe\.html/.test(f.src || ''));
    const text0 = String(snapshot.text || '');
    check('iframes[] reports accessible same-origin vs inaccessible cross-origin frames; cross-origin text is not in the snapshot',
          sameFrame && sameFrame.accessible === true &&
          crossFrame && crossFrame.accessible === false &&
          crossFrame.title === '跨域说明' &&
          /xframe\.html/.test(crossFrame.src || '') &&
          text0.includes('同源 iframe 表单') &&
          !text0.includes('跨域框架') &&
          !els.some((e) => (e.text || '').includes('跨域按钮')),
          JSON.stringify({sameFrame, crossFrame,
                          hasSameText: text0.includes('同源 iframe 表单'),
                          hasCrossText: text0.includes('跨域框架')}));

    const page = await probe();
    log('page state: ' + JSON.stringify(page));
    check('trusted fill + click work inside a same-origin iframe',
          page.fq === '跨域验证' && page.fout === '框架结果：跨域验证' &&
          page.frameClicks >= 1,
          JSON.stringify({fq: page.fq, fout: page.fout, clicks: page.frameClicks}));
    check('fill + click work inside a nested (second-level) iframe',
          page.iq === '已验证' && page.iout === '内层已保存：已验证',
          JSON.stringify({iq: page.iq, iout: page.iout}));

    const waitTool = String((lastToolMsgs[3] || {}).content || '');
    const findTool = String((lastToolMsgs[7] || {}).content || '');
    let waitFound = false;
    let findFound = false;
    try {
      waitFound = JSON.parse(waitTool).found === true;
      const fj = JSON.parse(findTool);
      findFound = fj.ok === true && (fj.total_matches || 0) >= 1 &&
          (fj.matches || []).some(
              (m) => String(m.match || '').includes('内层已保存：') &&
                  String(m.after || '').includes('已验证'));
    } catch (e) {}
    let thirdSnap = {};
    try {
      thirdSnap = JSON.parse(String((lastToolMsgs[4] || {}).content || '{}'));
    } catch (e) {}
    const text3 = String(thirdSnap.text || '');
    log(`waitTool=${waitTool.slice(0, 120)} findTool=${findTool.slice(0, 160)}`);
    check('wait_for(text) and snapshot text see outer/nested iframe results; find_in_page finds nested iframe text',
          waitFound && findFound &&
          text3.includes('框架结果：跨域验证'),
          JSON.stringify({waitFound, findFound,
                          textHasFrame: text3.includes('框架结果：跨域验证')}));

    const fillAudit = snap.auditItems.filter((r) => r.type === 'fill');
    const clickAudit = snap.auditItems.filter((r) => r.type === 'click');
    check('task completes, audits allow both writes in iframes, light DOM untouched',
          snap.status === '已完成' &&
          /框架结果：跨域验证/.test(snap.conclusion || '') &&
          /内层已保存：已验证/.test(snap.conclusion || '') &&
          page.light === '' &&
          fillAudit.length === 2 && fillAudit.every((r) => r.decision === 'allow') &&
          clickAudit.length === 2 && clickAudit.every((r) => r.decision === 'allow'),
          JSON.stringify({status: snap.status, light: page.light,
                          audit: snap.auditItems.map(
                              (r) => `${r.type}/${r.risk}/${r.decision}`)}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m5-iframe-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    try {
      if (pageCdp) {
        pageCdp.close();
      }
      if (cdp) {
        cdp.close();
      }
    } catch (e) {}
    try {
      chrome.kill();
    } catch (e) {}
    siteServer.close();
    xsiteServer.close();
    llmServer.close();
    await sleep(500);
  }
  process.exit(exitCode);
}

main();
