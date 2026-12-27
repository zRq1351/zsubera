#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// On-page agent presence (HUD pill + action highlight) E2E test:
//   - while a task runs, the controlled page shows a Shadow-DOM pill
//     (#__zsubera_hud__) with brand Zsubera, the live task status and the
//     step meta (第 N/M 步); it updates as the status changes
//   - before filling / clicking, the target element gets a transient
//     highlight box (#__zsubera_hl__) labelled 填写「…」 / 点击「…」
//   - both overlays are removed once the task ends
//   - the page still works normally and read_page text is not polluted by
//     the overlay (it lives outside <body>)
//
// Usage: node scripts/m2_pageux_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m2_pageux_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18829;
const LLM_PORT = 18830;
const DEBUG_PORT = 19551;
const START_URL = `http://127.0.0.1:${SITE_PORT}/start.html`;

const log = (...args) => console.log('[m2-pageux-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const START_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>页面体验测试页</title></head>
<body>
<h1>页面体验测试页</h1>
<input id="q" placeholder="输入">
<button id="go" type="button">提交</button>
<div id="out">未提交</div>
<script>
  document.getElementById('go').onclick = function() {
    document.getElementById('out').textContent =
        '已提交:' + document.getElementById('q').value;
  };
</script>
</body></html>`;

function startSiteServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(START_HTML);
    });
    server.listen(SITE_PORT, '127.0.0.1', () => resolve(server));
  });
}

function startFakeLlm() {
  const calls = [];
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
        const respond = (message, finishReason) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-m2-pageux',
            object: 'chat.completion',
            choices: [{index: 0, message, finish_reason: finishReason}],
          }));
        };
        const callTool = (name, args) => respond(
            {
              role: 'assistant',
              content: '',
              tool_calls: [{
                id: `call_${name}_${toolMsgs.length}`,
                type: 'function',
                function: {name, arguments: JSON.stringify(args || {})},
              }],
            },
            'tool_calls');

        if (toolMsgs.length === 0) {
          callTool('fill', {selector: '#q', value: '页面体验'});
          return;
        }
        if (toolMsgs.length === 1) {
          // Hold so the fill highlight and running HUD are observable.
          setTimeout(() => callTool('click', {selector: '#go'}), 600);
          return;
        }
        if (toolMsgs.length === 2) {
          setTimeout(() => callTool('read_page', {}), 600);
          return;
        }
        respond({role: 'assistant', content: '页面体验测试完成'}, 'stop');
      });
    });
    server.listen(LLM_PORT, '127.0.0.1', () => resolve({server, calls}));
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
      expression,
      returnByValue: true,
      awaitPromise: true,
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
    traceTitles: Array.from(document.querySelectorAll('#trace li')).map(
        (li) => ((li.querySelector('summary span:last-child') || {}).textContent || '')),
    auditItems: Array.from(document.querySelectorAll('#audit > li')).map(li => ({
      summary: (li.querySelector('summary') || {}).textContent || '',
      body: (li.querySelector('pre') || {}).textContent || '',
    })),
  };
})()`;

const PROBE_PAGE = `JSON.stringify((() => {
  const hud = document.getElementById('__zsubera_hud__');
  const hl = document.getElementById('__zsubera_hl__');
  const sr = hud && hud.shadowRoot;
  let status = '', meta = '', brand = '';
  if (sr) {
    const s = sr.getElementById('status');
    const m = sr.getElementById('meta');
    const b = sr.querySelector('.brand');
    status = s ? s.textContent : '';
    meta = m ? m.textContent : '';
    brand = b ? b.textContent : '';
  }
  const q = document.getElementById('q');
  const out = document.getElementById('out');
  return {
    hudPresent: !!hud, hudBrand: brand, hudStatus: status, hudMeta: meta,
    hl: hl ? (hl.textContent || '') : '',
    q: q ? q.value : null,
    out: out ? out.textContent : null,
  };
})())`;

async function main() {
  if (!fs.existsSync(CHROME)) {
    throw new Error('chrome.exe not found: ' + CHROME);
  }
  if (!fs.existsSync(AGENTD)) {
    throw new Error('agentd.exe not found: ' + AGENTD);
  }
  const siteServer = await startSiteServer();
  const {server: llmServer, calls} = await startFakeLlm();
  const userDataDir = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m2-pageux-')); process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} }); return d; })();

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
    // Page connection for live HUD/highlight probes.
    let pageTarget = null;
    for (let i = 0; i < 40; i++) {
      const list = await (await fetch(
          `http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
      pageTarget = list.find(
          (x) => x.type === 'page' && x.url.startsWith(`http://127.0.0.1:${SITE_PORT}/`));
      if (pageTarget) {
        break;
      }
      await sleep(200);
    }
    if (!pageTarget) {
      throw new Error('page target not found');
    }
    pageCdp = new CdpConnection(pageTarget.webSocketDebuggerUrl);
    await pageCdp.open();
    const probe = async () => JSON.parse(await pageCdp.evaluate(PROBE_PAGE));

    const targetRes = await fetch(
        `http://127.0.0.1:${DEBUG_PORT}/json/new?` +
        encodeURIComponent('chrome://agent/'),
        {method: 'PUT'});
    if (!targetRes.ok) {
      throw new Error('failed to open chrome://agent tab: ' + targetRes.status);
    }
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

    const before = await probe();
    check('no overlay exists on the page before a task starts',
          !before.hudPresent && before.hl === '',
          JSON.stringify(before));

    await cdp.evaluate(`(() => {
      document.querySelector('#tab-task').click();
      const el = document.querySelector('#intent');
      el.value = '页面体验测试：填写输入框并点击提交';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#start').click();
      return true;
    })()`);

    // Poll both surfaces while the task runs.
    const seen = {statuses: [], metas: [], brands: new Set(), hls: [],
                  hudSeen: false};
    let snap = null;
    let final = null;
    for (let i = 0; i < 400; i++) {
      await sleep(50);
      snap = await cdp.evaluate(READ_STATE);
      let p = null;
      try {
        p = await probe();
      } catch (e) {
        p = null;
      }
      if (p && p.hudPresent) {
        seen.hudSeen = true;
        if (p.hudStatus && seen.statuses[seen.statuses.length - 1] !== p.hudStatus) {
          seen.statuses.push(p.hudStatus);
        }
        if (p.hudMeta && seen.metas[seen.metas.length - 1] !== p.hudMeta) {
          seen.metas.push(p.hudMeta);
        }
        if (p.hudBrand) {
          seen.brands.add(p.hudBrand);
        }
      }
      if (p && p.hl && seen.hls[seen.hls.length - 1] !== p.hl) {
        seen.hls.push(p.hl);
      }
      if (snap.status === '已完成' || snap.status === '失败' ||
          snap.status === '已取消') {
        if (p) {
          final = p;
        }
        break;
      }
    }
    await sleep(1500);
    final = await probe();
    // A final-state badge (e.g. ✓ 已完成) lingers ~1.8s (page timers may be
    // throttled in a background tab), then removes the whole HUD by itself.
    for (let i = 0; i < 60 && final.hudPresent; i++) {
      await sleep(100);
      final = await probe();
    }
    snap = await cdp.evaluate(READ_STATE);
    log(`status=${snap.status} conclusion=${(snap.conclusion || '').slice(0, 40)}`);
    log('HUD statuses: ' + JSON.stringify(seen.statuses));
    log('HUD metas: ' + JSON.stringify(seen.metas));
    log('Highlights: ' + JSON.stringify(seen.hls));

    check('presence pill appears on the page while the task runs',
          seen.hudSeen && seen.brands.has('Zsubera') &&
          seen.metas.some((m) => /^第 \d+\/\d+ 步$/.test(m) || m === '准备中'),
          JSON.stringify({seen: seen.hudSeen, brands: [...seen.brands],
                          metas: seen.metas}));
    check('presence pill follows the live task status',
          seen.statuses.length >= 2 &&
          seen.statuses.some((s) => /模型思考中/.test(s)) &&
          seen.statuses.some((s) => /策略层|试运行|正在/.test(s)),
          JSON.stringify(seen.statuses));
    check('actions highlight the target element with a label (填写 / 点击)',
          seen.hls.some((h) => /填写/.test(h) && /页面体验/.test(h)) &&
          seen.hls.some((h) => /点击/.test(h) && /提交/.test(h)),
          JSON.stringify(seen.hls));
    check('page works normally and the task completes',
          snap.status === '已完成' &&
          /页面体验测试完成/.test(snap.conclusion) &&
          final.q === '页面体验' && final.out === '已提交:页面体验',
          JSON.stringify({q: final.q, out: final.out,
                          conclusion: snap.conclusion}));
    check('presence pill and highlight are removed after the task ends',
          !final.hudPresent && final.hl === '',
          JSON.stringify({hudPresent: final.hudPresent, hl: final.hl}));

    // Model-visible page text must not be polluted, and audits stay clean.
    const finalMsgs = calls.length ?
        (calls[calls.length - 1].messages || []).filter(
            (m) => m.role === 'tool') : [];
    let readText = '';
    try {
      readText = String(
          JSON.parse(String((finalMsgs[2] || {}).content || '{}')).text || '');
    } catch (e) {}
    const audit = snap.auditItems.map((a) => JSON.parse(a.body));
    check('read_page text is not polluted by the overlay; fill/click/read audited normally',
          readText.includes('已提交:页面体验') &&
          !readText.includes('Zsubera') &&
          audit.length === 3 &&
          audit.some((r) => r.type === 'fill' && r.risk === 'write_same_site' &&
              r.decision === 'allow') &&
          audit.some((r) => r.type === 'click' && r.risk === 'write_same_site' &&
              r.decision === 'allow') &&
          audit.some((r) => r.type === 'read_page' && r.decision === 'allow'),
          JSON.stringify({readHasHud: readText.includes('Zsubera'),
                          audit: audit.map((r) => [r.type, r.risk, r.decision])}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m2-pageux-e2e] ERROR', e);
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
    llmServer.close();
    await sleep(500);
  }
  process.exit(exitCode);
}

main();
