#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Real end-to-end installUpdate helper flow E2E (0.30.6):
//   Local HTTP feed -> click #update-check -> click #update-install -> browser
//   downloads into UpdatesDir, verifies SHA-256, auto-sends installUpdate,
//   closes -> PowerShell helper runs mock Setup.exe -> restarts Zsubera.exe.
//
// Guards two real regressions:
//   - 0.26–0.30.5 CommandLine::FromString reordered -WindowStyle Hidden
//     -EncodedCommand into -windowstyle -encodedcommand Hidden (PS exit -196608).
//   - UI-thread base::WriteFile without ScopedAllowBlocking crashed on
//     thread_restrictions DCHECK during installUpdate.
// Also verifies failure path (mock Setup exit=7): helper still restarts browser
// launcher and writes install-last.log + install-failed.txt.
//
// Uses an isolated D: temp install dir copied from release/Zsubera-<ver>-win64
// staging dir and mock Setup/launcher exes that write only marker files inside
// that temp dir (no registry or shortcut modifications).
import {spawn, spawnSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const D_TMP = 'D:\\zsubera-test-temp';
fs.mkdirSync(D_TMP, {recursive: true});
const CSC = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
const FEED_PORT = 19415;

const log = (...args) => console.log('[m9-updateapply-e2e]', ...args);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MOCK_SETUP_CS = `
using System;
using System.IO;
using System.Threading;
public static class MockSetup {
    public static int Main(string[] args) {
        DirectoryInfo cur = new DirectoryInfo(Path.GetDirectoryName(System.Reflection.Assembly.GetExecutingAssembly().Location));
        while (cur != null && !File.Exists(Path.Combine(cur.FullName, "mock-install-root.txt"))) cur = cur.Parent;
        string root = cur != null ? cur.FullName : Path.GetDirectoryName(System.Reflection.Assembly.GetExecutingAssembly().Location);
        string cfg = File.Exists(Path.Combine(root, "mock-setup-config.txt")) ? File.ReadAllText(Path.Combine(root, "mock-setup-config.txt")).Trim() : "99.88.77|0|500";
        string[] parts = cfg.Split('|');
        string version = parts.Length > 0 ? parts[0] : "99.88.77";
        int exitCode = parts.Length > 1 ? int.Parse(parts[1]) : 0;
        int sleepMs = parts.Length > 2 ? int.Parse(parts[2]) : 500;
        File.WriteAllText(Path.Combine(root, "mock-setup-args.txt"), string.Join("\\n", args));
        Thread.Sleep(sleepMs);
        if (exitCode == 0) File.WriteAllText(Path.Combine(root, "VERSION"), version + "\\n");
        return exitCode;
    }
}
`;

const LAUNCHER_STUB_CS = `
using System;using System.IO;
public static class L { public static int Main(string[] args) { File.AppendAllText(Path.Combine(Path.GetDirectoryName(System.Reflection.Assembly.GetExecutingAssembly().Location), "restarted.log"), "restart\\n"); return 0; } }
`;

class Cdp {
  constructor(url) { this.url = url; this.id = 0; this.pending = new Map(); this.closed = false; }
  async open() {
    this.ws = new WebSocket(this.url);
    await new Promise((r, j) => { this.ws.addEventListener('open', r, {once: true}); this.ws.addEventListener('error', j, {once: true}); });
    this.ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) { this.pending.get(m.id)(m.result); this.pending.delete(m.id); }
    });
    this.ws.addEventListener('close', () => { this.closed = true; for (const r of this.pending.values()) r(null); this.pending.clear(); });
  }
  async ev(expression, timeoutMs = 3000) {
    if (this.closed) return undefined;
    const i = ++this.id;
    let timer = null;
    try {
      return await Promise.race([
        new Promise((res) => { this.pending.set(i, res); this.ws.send(JSON.stringify({id: i, method: 'Runtime.evaluate', params: {expression, returnByValue: true}})); }),
        new Promise((res) => { timer = setTimeout(() => res(undefined), timeoutMs); }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      this.pending.delete(i);
    }
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

async function launchChrome(installDir, userDataDir, tmpDir, debugPort) {
  spawn(path.join(installDir, 'chrome.exe'), [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', `--remote-debugging-port=${debugPort}`, 'about:blank',
  ], {
    env: {
      ...process.env, TEMP: tmpDir, TMP: tmpDir, TMPDIR: tmpDir,
      ZSUBERA_AGENTD_PATH: path.join(REPO, 'agentd', 'target', 'release', 'agentd.exe'),
      ZSUBERA_POLICY_FILE: path.join(REPO, 'policy.toml'), ZSUBERA_NO_SHELL_OPEN: '1',
    },
    stdio: 'ignore', detached: true,
  });
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`http://127.0.0.1:${debugPort}/json/version`, {signal: AbortSignal.timeout(1000)})).ok) break; } catch (e) {}
    await sleep(300);
  }
  const res = await fetch(`http://127.0.0.1:${debugPort}/json/new?` + encodeURIComponent('chrome://agent/#settings'), {method: 'PUT'});
  const tab = await res.json();
  await sleep(800);
  const cdp = new Cdp(tab.webSocketDebuggerUrl);
  await cdp.open();
  let ready = false;
  for (let i = 0; i < 60; i++) {
    ready = await cdp.ev(`Boolean(document.querySelector('#update-check')) && Boolean(document.querySelector('#update-feed-url')) && Boolean(document.querySelector('#view-settings')) && !document.querySelector('#view-settings').hidden`);
    if (ready) break;
    await sleep(300);
  }
  if (!ready) throw new Error('agent settings view did not become ready');
  return cdp;
}

async function clickUpdateFlow(cdp, feedUrl) {
  await cdp.ev(`(() => { const el = document.querySelector('#update-feed-url'); el.value = ${JSON.stringify(feedUrl)}; el.dispatchEvent(new Event('input', {bubbles: true})); return true; })()`);
  await sleep(1200);
  await cdp.ev(`document.querySelector('#update-check').click(), true`);
  for (let i = 0; i < 30; i++) {
    await sleep(300);
    const r = await cdp.ev(`(() => { const b = document.querySelector('#update-install'); const s = document.querySelector('#update-status'); return JSON.stringify({visible: Boolean(b && !b.hidden), error: Boolean(s && s.classList.contains('error')), status: s ? s.textContent : ''}); })()`);
    let st = {};
    try { st = JSON.parse(r.result.value); } catch (e) {}
    if (st.visible || st.error) break;
  }
  await cdp.ev(`(() => { const b = document.querySelector('#update-install'); if (b && !b.hidden) b.click(); return true; })()`);
  await sleep(300);
  cdp.close();
}

async function killTestChrome(installDir) {
  spawnSync('pwsh.exe', ['-NoProfile', '-Command',
    `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" -ErrorAction SilentlyContinue | ` +
    `Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith('${installDir.replace(/\\/g, '\\\\')}\\', [System.StringComparison]::OrdinalIgnoreCase) } | ` +
    `ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`], {stdio: 'ignore'});
}

async function main() {
  const guard = setTimeout(() => { log('GLOBAL TIMEOUT'); process.exit(3); }, 150000);
  const base = fs.mkdtempSync(path.join(D_TMP, 'm9-updateapply-'));
  const installDir = path.join(base, 'install');
  const userDataDir = path.join(installDir, 'UserData');
  const tmpDir = path.join(base, 'temp');
  const updatesDir = path.join(userDataDir, 'Default', 'zsubera-updates');
  fs.mkdirSync(installDir, {recursive: true});
  fs.mkdirSync(updatesDir, {recursive: true});
  fs.mkdirSync(tmpDir, {recursive: true});
  fs.writeFileSync(path.join(installDir, 'mock-install-root.txt'), '1');

  const ver = fs.readFileSync(path.join(REPO, 'VERSION'), 'utf8').trim();
  const stageDir = path.join(REPO, 'release', `Zsubera-${ver}-win64`);
  if (!fs.existsSync(path.join(stageDir, 'chrome.exe'))) throw new Error('staged runtime missing: ' + stageDir);
  spawnSync('robocopy.exe', [stageDir, installDir, '/E', '/R:1', '/W:1', '/XJ', '/NFL', '/NDL', '/NJH', '/NJS', '/NP']);
  fs.writeFileSync(path.join(installDir, 'VERSION'), '0.30.5-old\n');
  spawnSync('icacls.exe', [installDir, '/grant', '*S-1-15-2-1:(OI)(CI)(RX)', '*S-1-15-2-2:(OI)(CI)(RX)', '/T', '/C', '/Q'], {stdio: 'ignore'});

  const setupCs = path.join(base, 'MockSetup.cs');
  const setupBin = path.join(base, 'mock-setup-bin.exe');
  fs.writeFileSync(setupCs, MOCK_SETUP_CS);
  fs.writeFileSync(path.join(base, 'LauncherStub.cs'), LAUNCHER_STUB_CS);
  spawnSync(CSC, ['/nologo', '/target:winexe', `/out:${setupBin}`, setupCs], {encoding: 'utf8'});
  spawnSync(CSC, ['/nologo', '/target:winexe', `/out:${path.join(installDir, 'Zsubera.exe')}`, path.join(base, 'LauncherStub.cs')], {encoding: 'utf8'});

  const setupBytes = fs.readFileSync(setupBin);
  const sha = crypto.createHash('sha256').update(setupBytes).digest('hex');
  let feedVersion = '99.88.77';
  const server = http.createServer((req, res) => {
    if (req.url && req.url.startsWith('/feed')) {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({version: feedVersion, notes: 'E2E update',
                              url: `http://127.0.0.1:${FEED_PORT}/Zsubera-${feedVersion}-win64-Setup.exe`,
                              sha256: sha, size: setupBytes.length}));
      return;
    }
    if (req.url && req.url.includes('Setup.exe')) {
      res.writeHead(200, {'Content-Type': 'application/octet-stream', 'Content-Length': setupBytes.length});
      res.end(setupBytes);
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(FEED_PORT, '127.0.0.1', r));

  const results = [];
  const check = (name, ok, extra = '') => {
    results.push({name, ok: Boolean(ok)});
    log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
  };
  const restartCount = () => fs.existsSync(path.join(installDir, 'restarted.log')) ?
      fs.readFileSync(path.join(installDir, 'restarted.log'), 'utf8').split(/\r?\n/).filter(Boolean).length : 0;

  try {
    // Scenario A: success (exit 0).
    fs.writeFileSync(path.join(installDir, 'mock-setup-config.txt'), '99.88.77|0|600');
    const cdpA = await launchChrome(installDir, userDataDir, tmpDir, 19851);
    await clickUpdateFlow(cdpA, `http://127.0.0.1:${FEED_PORT}/feed.json`);
    const setupADst = path.join(updatesDir, 'Zsubera-99.88.77-win64-Setup.exe');
    let verA = '';
    for (let i = 0; i < 100; i++) {
      await sleep(300);
      verA = fs.existsSync(path.join(installDir, 'VERSION')) ? fs.readFileSync(path.join(installDir, 'VERSION'), 'utf8').trim() : '';
      if (verA === '99.88.77' && restartCount() >= 1 && !fs.existsSync(setupADst)) break;
    }
    await sleep(500);
    const argsA = fs.existsSync(path.join(installDir, 'mock-setup-args.txt')) ?
        fs.readFileSync(path.join(installDir, 'mock-setup-args.txt'), 'utf8').split(/\r?\n/) : [];
    const dirArg = (argsA.find((a) => a.startsWith('/DIR=')) || '').slice(5).replace(/^"|"$/g, '');

    check('A: helper launched mock Setup with /S and exact /DIR target',
          argsA.some((a) => a === '/S') && dirArg.toLowerCase() === installDir.toLowerCase(),
          JSON.stringify({argsA, expectedDir: installDir}));
    check('A: VERSION updated to 99.88.77 and downloaded Setup.exe deleted',
          verA === '99.88.77' && !fs.existsSync(setupADst), JSON.stringify({verA}));
    check('A: browser restarted via Zsubera.exe, no failure markers/logs',
          restartCount() === 1 && !fs.existsSync(path.join(updatesDir, 'install-failed.txt')) && !fs.existsSync(path.join(updatesDir, 'install-last.log')),
          JSON.stringify({restarts: restartCount()}));

    // Scenario B: exit 7 -> still restart + failure logs.
    feedVersion = '99.88.88';
    fs.writeFileSync(path.join(installDir, 'mock-setup-config.txt'), '99.88.88|7|400');
    const setupBDst = path.join(updatesDir, 'Zsubera-99.88.88-win64-Setup.exe');
    const cdpB = await launchChrome(installDir, userDataDir, tmpDir, 19852);
    await clickUpdateFlow(cdpB, `http://127.0.0.1:${FEED_PORT}/feed.json`);
    for (let i = 0; i < 100; i++) {
      await sleep(300);
      if (restartCount() >= 2 && fs.existsSync(path.join(updatesDir, 'install-failed.txt'))) break;
    }
    await sleep(500);
    const logB = fs.existsSync(path.join(updatesDir, 'install-last.log')) ? fs.readFileSync(path.join(updatesDir, 'install-last.log'), 'utf8') : '';
    const markB = fs.existsSync(path.join(updatesDir, 'install-failed.txt')) ? fs.readFileSync(path.join(updatesDir, 'install-failed.txt'), 'utf8') : '';
    const verB = fs.readFileSync(path.join(installDir, 'VERSION'), 'utf8').trim();

    check('B: exit=7 still restarts Zsubera.exe so user is never stranded',
          restartCount() === 2, JSON.stringify({restarts: restartCount()}));
    check('B: keeps VERSION and Setup, writes install-last.log and install-failed.txt',
          verB === '99.88.77' && fs.existsSync(setupBDst) && logB.includes('setup exit=7') && markB.includes('exit=7'),
          JSON.stringify({verB, logB: logB.slice(-160), markB}));

    const allOk = results.every((r) => r.ok);
    log(`E2E RESULT: ${allOk ? 'PASS' : 'FAIL'} (${results.filter((r) => r.ok).length}/${results.length})`);
    clearTimeout(guard);
    server.close();
    await killTestChrome(installDir);
    await sleep(600);
    try { fs.rmSync(base, {recursive: true, force: true, maxRetries: 5}); } catch (e) {}
    process.exit(allOk ? 0 : 1);
  } catch (e) {
    console.error('[m9-updateapply-e2e] ERROR', e);
    clearTimeout(guard);
    try { server.close(); } catch (e2) {}
    await killTestChrome(installDir);
    process.exit(1);
  }
}

main();
