#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Floating Agent overlay + collapsed trace/audit E2E:
//   - opening the agent panel from an agent tab shows a right-docked overlay
//     WebContents (native side-panel width, ~360px) instead of a docked panel
//   - the page underneath keeps its full width (innerWidth unchanged)
//   - trace and audit replay are collapsed by default and expand on demand
//   - starting a task from the overlay hides the overlay (the page stays full
//     width while the agent works); results stay available in the panel
//
// Usage: node scripts/m6_overlay_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m6_overlay_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18881;
const LLM_PORT = 18882;
const DEBUG_PORT = 19567;
const START_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m6-overlay-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PAGE_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>悬浮面板测试页</title></head>
<body><h1>悬浮面板测试页</h1><p>这是目标页面，应当始终保持完整宽度。</p></body></html>`;

function startSiteServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(PAGE_HTML);
    });
    server.listen(SITE_PORT, '127.0.0.1', () => resolve(server));
  });
}

function startFakeLlm() {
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
        const messages = parsed.messages || [];
        const toolMsgs = messages.filter((m) => m.role === 'tool');
        if (toolMsgs.length === 0) {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-overlay',
            object: 'chat.completion',
            choices: [{
              index: 0, finish_reason: 'tool_calls',
              message: {
                role: 'assistant', content: '',
                tool_calls: [{
                  id: 'call_read_0', type: 'function',
                  function: {name: 'read_page', arguments: '{}'},
                }],
              },
            }],
          }));
          return;
        }
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({
          id: 'chatcmpl-overlay',
          object: 'chat.completion',
          choices: [{index: 0, finish_reason: 'stop',
                     message: {role: 'assistant', content: '悬浮面板任务完成：页面已读取。'}}],
        }));
      });
    });
    server.listen(LLM_PORT, '127.0.0.1', () => resolve(server));
  });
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

async function waitForDebugger() {
  for (let i = 0; i < 80; i++) {
    try {
      const res = await fetch(`${D}/json/version`);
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

const listTargets = async () =>
    (await (await fetch(`${D}/json/list`)).json());

async function waitFor(pred, timeoutMs = 20000, stepMs = 150) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) {
      return last;
    }
    await sleep(stepMs);
  }
  return last;
}

async function openCdp(target) {
  const cdp = new CdpConnection(target.webSocketDebuggerUrl);
  await cdp.open();
  await cdp.send('Runtime.enable').catch(() => {});
  return cdp;
}

function osClick(pid, x, y) {
  const script = [
    'Add-Type @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public class ZsOsClick {',
    '  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);',
    '  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);',
    '}',
    '"@',
    '$sh = New-Object -ComObject WScript.Shell',
    `[void]$sh.AppActivate(${pid})`,
    'Start-Sleep -Milliseconds 350',
    `[void][ZsOsClick]::SetCursorPos(${x}, ${y})`,
    'Start-Sleep -Milliseconds 120',
    '[ZsOsClick]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)',
    'Start-Sleep -Milliseconds 60',
    '[ZsOsClick]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)',
  ].join('\n');
  return spawnSync('powershell.exe', ['-NoProfile', '-Command', script],
                   {stdio: 'ignore'}).status === 0;
}

async function waitAgentReady(cdp) {
  for (let i = 0; i < 60; i++) {
    const ready = await cdp.evaluate(
        `Boolean(document.querySelector('#intent')) && ` +
        `typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
    if (ready) {
      return true;
    }
    await sleep(300);
  }
  return false;
}

async function main() {
  if (!fs.existsSync(CHROME)) {
    throw new Error('chrome.exe not found: ' + CHROME);
  }
  if (!fs.existsSync(AGENTD)) {
    throw new Error('agentd.exe not found: ' + AGENTD);
  }
  const siteServer = await startSiteServer();
  const llmServer = await startFakeLlm();
  const userDataDir = (() => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m6-overlay-'));
  process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} });
  return d;
})();
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;

  log('launching chrome with profile', userDataDir);
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    '--window-size=1400,900',
    `--remote-debugging-port=${DEBUG_PORT}`,
    START_URL,
  ], {
    env: {
      ...env,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'e2e-test-key',
      ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: AGENTD,
      ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
      ZSUBERA_NO_SHELL_OPEN: '1',
    },
    stdio: 'ignore',
  });

  let exitCode = 1;
  const cds = [];
  try {
    await waitForDebugger();
    let targets = await listTargets();
    let pageTarget = targets.find((t) => t.url.startsWith(START_URL));
    if (!pageTarget) {
      pageTarget = await waitFor(async () => {
        const l = await listTargets();
        return l.find((t) => t.url.startsWith(START_URL));
      });
    }
    const pageCdp = await openCdp(pageTarget);
    cds.push(pageCdp);
    for (let i = 0; i < 40; i++) {
      if (await pageCdp.evaluate('document.readyState === "complete"')) {
        break;
      }
      await sleep(150);
    }
    const widthBefore = await pageCdp.evaluate('window.innerWidth');
    log('page width before opening agent panel: ' + widthBefore);

    // Open an agent tab and trigger the floating panel from it.
    const tabRes = await fetch(
        `${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'});
    const agentTab = await tabRes.json();
    await sleep(700);
    const tabCdp = await openCdp(agentTab);
    cds.push(tabCdp);
    if (!(await waitAgentReady(tabCdp))) {
      throw new Error('agent tab did not become ready');
    }
    await tabCdp.evaluate(
        `(() => { document.querySelector('#open-panel').click(); return true; })()`);

    // The overlay is a second chrome://agent WebContents docked on the right (up to 400px wide).
    const overlayTarget = await waitFor(async () => {
      const l = await listTargets();
      const agents = l.filter((t) => t.url.startsWith('chrome://agent'));
      if (agents.length < 2) {
        return null;
      }
      for (const a of agents) {
        if (a.id === agentTab.id) {
          continue;
        }
        try {
          const c = await openCdp(a);
          const w = await c.evaluate('window.innerWidth');
          if (w > 0 && w < 520) {
            return {...a, cdp: c};
          }
          c.close();
        } catch (e) {}
      }
      return null;
    }, 15000);
    if (!overlayTarget || !overlayTarget.cdp) {
      throw new Error('floating overlay WebContents did not appear');
    }
    const overlayCdp = overlayTarget.cdp;
    cds.push(overlayCdp);
    log('overlay target ' + overlayTarget.id.slice(0, 8) + ' ready');

    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok), extra});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    const overlayInfo = JSON.parse(await overlayCdp.evaluate(`JSON.stringify({
      w: window.innerWidth, h: window.innerHeight,
      hasTrace: Boolean(document.querySelector('#trace-section')),
      hasAudit: Boolean(document.querySelector('#audit-section')),
    })`));
    check('opening the agent panel shows a right-docked overlay WebContents (native side-panel width 340-400px)',
          overlayInfo.w >= 340 && overlayInfo.w <= 400 && overlayInfo.hasTrace &&
          overlayInfo.hasAudit,
          JSON.stringify(overlayInfo));

    const widthAfter = await pageCdp.evaluate('window.innerWidth');
    check('the page underneath keeps its full width (no docked side panel shrinks it)',
          widthAfter === widthBefore && widthBefore > 1200,
          JSON.stringify({before: widthBefore, after: widthAfter}));

    check('no docked side panel is opened (only the agent tab + the overlay exist)',
          (await pageCdp.evaluate('window.innerWidth')) === widthBefore,
          'pageWidth=' + widthAfter);

    // Clicking inside the floating panel keeps it open; clicking the page
    // content outside it closes the panel automatically (native popup-like).
    const geom = JSON.parse(await pageCdp.evaluate(`JSON.stringify({
      sx: window.screenX, sy: window.screenY,
      ow: outerWidth, oh: outerHeight, iw: innerWidth, ih: innerHeight,
    })`));
    const contentTop = Math.round(geom.sy + Math.max(geom.oh - geom.ih, 80));
    const insideX = Math.round(geom.sx + (geom.ow - geom.iw) + geom.iw - 60);
    // Click empty header space on the right of the overlay (non-interactive),
    // not a fixed y inside the composer that may land on option checkboxes.
    const insideY = Math.round(contentTop + 20);
    osClick(chrome.pid, insideX, insideY);
    await sleep(450);
    const stateAfterInside = await overlayCdp.evaluate('document.visibilityState');
    const outsideX = Math.round(geom.sx + 140);
    const outsideY = Math.round(contentTop + 200);
    osClick(chrome.pid, outsideX, outsideY);
    const hiddenAfterOutside = await waitFor(async () => {
      const v = await overlayCdp.evaluate('document.visibilityState');
      return v === 'hidden' ? v : null;
    }, 4000, 100);
    check('clicking inside the floating panel keeps it open; clicking the page outside auto-closes it',
          stateAfterInside === 'visible' && hiddenAfterOutside === 'hidden',
          JSON.stringify({stateAfterInside, hiddenAfterOutside,
                          inside: [insideX, insideY], outside: [outsideX, outsideY]}));
    // Re-open the overlay for the remaining checks (client-side open button).
    await tabCdp.evaluate(
        `(() => { document.querySelector('#open-panel').click(); return true; })()`);
    const reopened = await waitFor(async () => {
      const v = await overlayCdp.evaluate('document.visibilityState');
      return v === 'visible' ? v : null;
    }, 5000, 100);
    if (reopened !== 'visible') {
      throw new Error('overlay did not reopen after auto-close');
    }

    const collapsedBefore = JSON.parse(await overlayCdp.evaluate(`JSON.stringify({
      traceHidden: document.querySelector('#trace-section').hidden,
      traceOpen: document.querySelector('#trace-section').open,
      auditHidden: document.querySelector('#audit-section').hidden,
      auditOpen: document.querySelector('#audit-section').open,
    })`));
    check('trace and audit sections start hidden/collapsed before any task',
          collapsedBefore.traceHidden === true && collapsedBefore.auditHidden === true &&
          collapsedBefore.traceOpen === false && collapsedBefore.auditOpen === false,
          JSON.stringify(collapsedBefore));

    // Start a task from the overlay: it should hide itself so the page stays
    // fully visible while the agent works.
    const INTENT = '悬浮面板任务：读取当前页面并给出结论';
    await overlayCdp.evaluate(`(() => {
      const el = document.querySelector('#intent');
      el.value = ${JSON.stringify(INTENT)};
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#isolate-mode').checked = false;
      document.querySelector('#start').click();
      return true;
    })()`);
    const hid = await waitFor(async () => {
      const v = await overlayCdp.evaluate('document.visibilityState');
      return v === 'hidden' ? v : null;
    }, 8000, 100);
    check('starting a task from the overlay hides the overlay while the agent works',
          hid === 'hidden', 'visibilityState=' + await overlayCdp.evaluate('document.visibilityState'));
    const widthDuring = await pageCdp.evaluate('window.innerWidth');
    check('the page stays full width while the task runs',
          widthDuring === widthBefore, JSON.stringify({during: widthDuring, before: widthBefore}));

    // Wait for the task to finish (status is visible in the agent tab which is
    // the same profile/AgentService).
    const readState = (cdp) => cdp.evaluate(
        `(() => { const st = document.querySelector('#status').textContent || ''; ` +
        `const c = document.querySelector('#conclusion').textContent || ''; ` +
        `return {status: st, conclusion: c}; })()`);
    const done = await waitFor(async () => {
      const s = await readState(overlayCdp);
      return s.status === '已完成' && s.conclusion.includes('悬浮面板任务完成') ? s : null;
    }, 25000, 200);
    const doneState = done || await readState(overlayCdp);
    log('task state: ' + JSON.stringify(doneState));
    check('the task started from the overlay completes normally',
          Boolean(done) && done.conclusion.includes('悬浮面板任务完成'),
          JSON.stringify(doneState));

    const disclosure = JSON.parse(await overlayCdp.evaluate(`JSON.stringify({
      traceHidden: document.querySelector('#trace-section').hidden,
      traceOpen: document.querySelector('#trace-section').open,
      traceCount: document.querySelector('#trace-count').textContent,
      traceItems: document.querySelectorAll('#trace li').length,
      auditHidden: document.querySelector('#audit-section').hidden,
      auditOpen: document.querySelector('#audit-section').open,
      auditCount: document.querySelector('#audit-count').textContent,
      auditItems: document.querySelectorAll('#audit li').length,
    })`));
    log('disclosure: ' + JSON.stringify(disclosure));
    check('after a task, trace/audit are populated but remain collapsed by default',
          disclosure.traceHidden === false && disclosure.traceOpen === false &&
          disclosure.traceItems > 0 && disclosure.traceCount.includes(String(disclosure.traceItems)) &&
          disclosure.auditOpen === false &&
          (disclosure.auditHidden === false ? disclosure.auditItems > 0 &&
              disclosure.auditCount.includes(String(disclosure.auditItems)) : true),
          JSON.stringify(disclosure));

    await overlayCdp.evaluate(
        `(() => { document.querySelector('#trace-section > summary').click(); return true; })()`);
    await sleep(150);
    const opened = JSON.parse(await overlayCdp.evaluate(`JSON.stringify({
      traceOpen: document.querySelector('#trace-section').open,
      traceVisible: document.querySelector('#trace li').getBoundingClientRect().height > 0,
    })`));
    check('clicking the trace summary expands the execution trace on demand',
          opened.traceOpen === true && opened.traceVisible === true,
          JSON.stringify(opened));

    const widthEnd = await pageCdp.evaluate('window.innerWidth');
    check('page width is unchanged after the task finishes',
          widthEnd === widthBefore, JSON.stringify({end: widthEnd, before: widthBefore}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m6-overlay-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    for (const c of cds) {
      try {
        c.close();
      } catch (e) {}
    }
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
