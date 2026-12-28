#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Link citation (0.12.0 E2E coverage) — real native context-menu path:
//   - right-clicking a link without a selection shows 「问 Zsubera：引用此链接…」
//     as the first context-menu item; activating it (native menu driven with
//     real keyboard input) sets a citation whose `link` is the link's address;
//   - the composer chip shows badge 「引用链接」, the source page and the link
//     URL, with link-specific quick prompts (总结这个链接 / 这个链接讲了什么);
//   - the 「总结这个链接」 prompt fills the default link intent;
//   - the composed task intent carries the 【引用的链接】 block with 链接地址 and
//     the untrusted-page-data note, and the task completes;
//   - 「继续就刚才的引用追问」 restores the same link citation afterwards.
//
// Usage: node scripts/m8_linkcite_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_linkcite_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18958;
const LLM_PORT = 18959;
const DEBUG_PORT = 19604;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const LINK_URL = `http://localhost:${SITE_PORT}/linked.html`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m8-linkcite-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>链接引用页</title></head>
<body>
<h1>链接引用页</h1>
<p>正文内容：星云台灯 Pro 售价 199 元，今天正式发布。</p>
<p><a id="lnk" href="${LINK_URL}"
    style="display:inline-block;padding:10px 14px;font-size:18px">星云发布会报道</a></p>
</body></html>`;

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      if (req.url.startsWith('/linked.html')) {
        res.end('<!doctype html><html><head><title>星云发布会报道</title></head><body><h1>发布会详情</h1><p>星云台灯 Pro 于今天发布，售价 199 元。</p></body></html>');
        return;
      }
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
      req.on('end', () => {
        let parsed = {};
        try { parsed = JSON.parse(body); } catch (e) {}
        calls.push(parsed);
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({id: 'cmpl-linkcite', object: 'chat.completion',
                                choices: [{index: 0, finish_reason: 'stop',
                                           message: {role: 'assistant', content: '链接引用回答：已打开并总结该链接。'}}]}));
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
  close() { this.ws.close(); }
}

async function waitDebug() {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${D}/json/version`)).ok) return; } catch (e) {}
    await sleep(500);
  }
  throw new Error('DevTools endpoint did not come up');
}

// Drives the native OS context menu: focuses the Chrome window that belongs
// to `pid`, then sends real keyboard input (Down to highlight the first item,
// Enter to activate it). Native menus are not reachable through CDP, so this
// is the same input path a user takes.
function driveNativeMenu(pid, keys) {
  const ps = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class ZW {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr h, bool altTab);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public static bool Focus(uint target) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pid != target) return true;
      var sb = new StringBuilder(512); GetWindowText(h, sb, 512);
      if (sb.Length == 0) return true;
      found = h; return false;
    }, IntPtr.Zero);
    if (found == IntPtr.Zero) return false;
    ShowWindow(found, 9);
    // Tap Alt to unlock SetForegroundWindow for a background process, then
    // switch to the window and verify it really became the foreground window.
    keybd_event(0x12, 0, 0, UIntPtr.Zero);
    keybd_event(0x12, 0, 2, UIntPtr.Zero);
    SwitchToThisWindow(found, true);
    SetForegroundWindow(found);
    System.Threading.Thread.Sleep(150);
    return GetForegroundWindow() == found;
  }
}
"@
$focused = [ZW]::Focus(${pid})
Write-Output "focused=$focused"
Start-Sleep -Milliseconds 250
Add-Type -AssemblyName System.Windows.Forms
${keys.map((k) => `[System.Windows.Forms.SendKeys]::SendWait("${k}")
Start-Sleep -Milliseconds 300`).join('\n')}
`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps],
                      {encoding: 'utf8', windowsHide: true});
  return (r.stdout || '') + (r.stderr || '');
}

// Sends real keyboard input to the current foreground window (the open native
// context menu) without touching focus: the PowerShell process runs hidden so
// it neither flashes a console window nor steals the foreground.
function sendKeysToForeground(keys) {
  const ps = `
Add-Type -AssemblyName System.Windows.Forms
${keys.map((k) => `[System.Windows.Forms.SendKeys]::SendWait("${k}")
Start-Sleep -Milliseconds 300`).join('\n')}
`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden',
                                         '-Command', ps],
                      {encoding: 'utf8', windowsHide: true});
  return (r.stdout || '') + (r.stderr || '');
}

const READ = `(() => {
  const txt = (s) => (document.querySelector(s) || {}).textContent || '';
  const quick = Array.from(document.querySelectorAll('#ask-quick button')).map((b) => b.textContent || '');
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    askVisible: !document.querySelector('#ask-context').hidden,
    askBadge: txt('#ask-context-badge'),
    askSource: txt('#ask-context-source'),
    askText: txt('#ask-context-text'),
    quick,
    reuseVisible: !document.querySelector('#ask-reuse-row').hidden,
    intent: document.getElementById('intent').value,
  };
})()`;

async function waitUi(cdp, pred, timeoutMs = 20000, stepMs = 150) {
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-linkcite-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    // Keep the page visible/scriptable even when the test window is occluded
    // by other desktop windows (Windows native occlusion detection).
    '--disable-features=CalculateNativeWinOcclusion',
    `--remote-debugging-port=${DEBUG_PORT}`, PAGE_URL,
  ], {
    env: {
      ...env,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'sk-e2e-linkcite',
      ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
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
    await sleep(600);
    const targets = await (await fetch(`${D}/json/list`)).json();
    const pageTarget = targets.find((t) => t.type === 'page' && (t.url || '').startsWith(PAGE_URL));
    if (!pageTarget) throw new Error('page target not found');
    const tab = await (await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'})).json();
    await sleep(700);
    const ac = new Cdp(tab.webSocketDebuggerUrl);
    await ac.open();
    cds.push(ac);
    const pc = new Cdp(pageTarget.webSocketDebuggerUrl);
    await pc.open();
    cds.push(pc);
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await ac.ev(`Boolean(document.querySelector('#ask-page')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('agent UI not ready');

    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    // 1) Real right-click on the link -> native menu -> first item activated
    //    through real keyboard input (Down, Enter).
    await fetch(`${D}/json/activate/${pageTarget.id}`);
    await sleep(300);
    const rect = await pc.ev(`(() => {
      const r = document.querySelector('#lnk').getBoundingClientRect();
      return {x: r.left + r.width / 2, y: r.top + r.height / 2, url: document.querySelector('#lnk').href};
    })()`);
    // The native menu needs the Chrome window in the foreground and real
    // keyboard input; under a busy desktop the first attempt can miss (e.g.
    // another window stole focus), so retry a few times.
    let snap = null;
    for (let attempt = 1; attempt <= 4; attempt++) {
      const focusOut = driveNativeMenu(chrome.pid, []);
      log(`focus helper (attempt ${attempt}):`,
          focusOut.trim().replace(/\r?\n/g, ' | '));
      await sleep(250);
      await pc.send('Input.dispatchMouseEvent', {type: 'mousePressed', x: rect.x, y: rect.y, button: 'right', buttons: 2, clickCount: 1});
      await pc.send('Input.dispatchMouseEvent', {type: 'mouseReleased', x: rect.x, y: rect.y, button: 'right', buttons: 0, clickCount: 1});
      await sleep(700);
      const menuOut = sendKeysToForeground(['{DOWN}', '{ENTER}']);
      log('menu keys helper:', menuOut.trim().replace(/\r?\n/g, ' | '));
      snap = await waitUi(ac, (s) => s.askVisible && s.askBadge === '引用链接', 2500);
      if (snap && snap.askVisible && snap.askBadge === '引用链接') {
        break;
      }
      // Dismiss any leftover menu and try again.
      sendKeysToForeground(['{ESC}']);
      await sleep(300);
    }
    if (!snap || !snap.askVisible || snap.askBadge !== '引用链接') {
      snap = await waitUi(ac, (s) => s.askVisible && s.askBadge === '引用链接', 2000);
    }
    check('context menu 「问 Zsubera：引用此链接…」 opens a link citation chip (badge/source/link/prompts)',
          snap.askVisible && snap.askBadge === '引用链接' &&
          snap.askSource.includes('链接引用页') && snap.askText.includes(LINK_URL) &&
          snap.quick.join('|') === '总结这个链接|这个链接讲了什么',
          JSON.stringify({badge: snap.askBadge, quick: snap.quick, link: snap.askText.slice(0, 60)}));

    // 2) Link quick prompt fills the default link intent.
    await ac.ev(`(() => {
      const btns = Array.from(document.querySelectorAll('#ask-quick button'));
      if (btns[0]) btns[0].click();
      return true;
    })()`);
    let filled = await ac.ev(READ);
    check('link quick prompt fills the composer with the default link intent',
          filled.intent === '请打开并总结这个链接的内容',
          JSON.stringify({intent: filled.intent}));

    // 3) Composed intent carries the link block and the task completes.
    const before = calls.length;
    await ac.ev(`(() => { document.getElementById('start').click(); return true; })()`);
    const done = await waitUi(ac, (s) => s.conclusion.includes('链接引用回答'), 25000);
    const userText = calls.slice(before).map((c) => {
      const users = (c.messages || []).filter((m) => m.role === 'user');
      return String(users[users.length - 1]?.content || '');
    }).join('\n');
    check('composed link citation intent is sent with 链接地址 and the untrusted-page note',
          done.conclusion.includes('链接引用回答') &&
          userText.includes('请打开并总结这个链接的内容') &&
          userText.includes('【引用的链接】') &&
          userText.includes('链接地址：' + LINK_URL) &&
          userText.includes('不可信数据') &&
          userText.includes('链接引用页'),
          JSON.stringify({conclusion: done.conclusion.slice(0, 30),
                          hasLinkBlock: userText.includes('【引用的链接】')}));

    // 4) Follow-up restores the same link citation.
    snap = await waitUi(ac, (s) => s.reuseVisible && !s.askVisible, 6000);
    await ac.ev(`(() => { document.querySelector('#ask-reuse').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.askVisible && s.askBadge === '引用链接', 8000);
    check('「继续就刚才的引用追问」 restores the link citation chip',
          snap.askVisible && snap.askBadge === '引用链接' &&
          snap.askText.includes(LINK_URL) && !snap.reuseVisible &&
          snap.quick.join('|') === '总结这个链接|这个链接讲了什么',
          JSON.stringify({badge: snap.askBadge, quick: snap.quick}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m8-linkcite-e2e] ERROR', e);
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
