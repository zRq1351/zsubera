#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Custom report export directory E2E:
//   - the report settings panel shows the effective default export directory
//     (system Downloads) and accepts a custom absolute directory
//   - after saving a custom directory, automatic end-of-task export and the
//     manual 导出报告 button both write into that directory
//   - a relative path is rejected with a clear error and nothing changes
//
// Usage: node scripts/m3_reportdir_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m3_reportdir_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18863;
const LLM_PORT = 18864;
const DEBUG_PORT = 19562;
const START_URL = `http://127.0.0.1:${SITE_PORT}/start.html`;

const log = (...args) => console.log('[m3-reportdir-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const START_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>报告目录测试页</title></head>
<body><h1>报告目录测试页</h1><p>这一页用于验证自定义报告导出目录。</p></body></html>`;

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
            id: 'chatcmpl-reportdir',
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
          id: 'chatcmpl-reportdir',
          object: 'chat.completion',
          choices: [{index: 0, finish_reason: 'stop',
                     message: {role: 'assistant',
                               content: '报告目录测试完成'}}],
        }));
      });
    });
    server.listen(LLM_PORT, '127.0.0.1', () => resolve(server));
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
  const dir = document.querySelector('#report-export-dir');
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    exportStatus: txt('#export-status'),
    autoExportStatus: txt('#auto-export-status'),
    autoExportChecked: !!(document.querySelector('#auto-export') || {}).checked,
    dirValue: dir ? dir.value : null,
    hint: txt('#report-export-hint'),
  };
})()`;

async function waitFor(cdp, pred, timeoutMs = 10000, stepMs = 120) {
  const deadline = Date.now() + timeoutMs;
  let snap = null;
  while (Date.now() < deadline) {
    snap = await cdp.evaluate(READ_STATE);
    if (pred(snap)) {
      return snap;
    }
    await sleep(stepMs);
  }
  return snap;
}

async function main() {
  if (!fs.existsSync(CHROME)) {
    throw new Error('chrome.exe not found: ' + CHROME);
  }
  if (!fs.existsSync(AGENTD)) {
    throw new Error('agentd.exe not found: ' + AGENTD);
  }
  const customDir = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-custom-reports-')); process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} }); return d; })();
  const siteServer = await startSiteServer();
  const llmServer = await startFakeLlm();
  const userDataDir =
      fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m3-reportdir-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  // Resolve the folder to open without spawning a real Explorer window.
  env.ZSUBERA_NO_SHELL_OPEN = '1';

  log('launching chrome with profile', userDataDir, 'custom dir', customDir);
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
      ...env,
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
  try {
    await waitForDebugger();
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
    const openSettings = async () => {
      await cdp.evaluate(
          `(() => { document.querySelector('#tab-settings').click(); return true; })()`);
      await sleep(400);
    };
    const openTask = async () => {
      await cdp.evaluate(
          `(() => { document.querySelector('#tab-task').click(); return true; })()`);
      await sleep(150);
    };
    const saveReportSettings = async (dirValue) => {
      await openSettings();
      await cdp.evaluate(`(() => {
        const el = document.querySelector('#report-export-dir');
        el.value = ${JSON.stringify(dirValue)};
        el.dispatchEvent(new Event('input', {bubbles: true}));
        document.querySelector('#auto-export-save').click();
        return true;
      })()`);
      return waitFor(
          cdp, (s) => /已保存|失败|必须|非法|过长/.test(s.autoExportStatus || ''),
          6000, 120);
    };
    const runTask = async (intent) => {
      await openTask();
      await cdp.evaluate(`(() => {
        const iso = document.querySelector('#isolate-mode');
        if (iso) { iso.checked = false; iso.dispatchEvent(new Event('change', {bubbles: true})); }
        const pm = document.querySelector('#plan-mode');
        if (pm) { pm.checked = false; pm.dispatchEvent(new Event('change', {bubbles: true})); }
        const el = document.querySelector('#intent');
        el.value = ${JSON.stringify(intent)};
        el.dispatchEvent(new Event('input', {bubbles: true}));
        document.querySelector('#start').click();
        return true;
      })()`);
      return waitFor(
          cdp, (s) => s.status === '已完成' || s.status === '失败' ||
              s.status === '已取消', 20000, 120);
    };

    // 1) Default hint shows the system Downloads directory.
    await openSettings();
    let snap = await waitFor(cdp, (s) => s.autoExportChecked !== null, 8000, 120);
    log('default hint: ' + snap.hint);
    check('report panel shows the default effective export directory (system Downloads)',
          snap.autoExportChecked === true && snap.dirValue === '' &&
          snap.hint.includes('当前生效的自动导出目录') &&
          /downloads/i.test(snap.hint),
          JSON.stringify({hint: snap.hint, dirValue: snap.dirValue}));

    // 2) Save a custom absolute directory.
    snap = await saveReportSettings(customDir);
    snap = await waitFor(cdp, (s) => s.hint.includes(customDir), 5000, 120);
    log('custom hint: ' + snap.hint);
    check('saving a custom absolute directory updates the setting and effective-dir hint',
          /已保存/.test(snap.autoExportStatus || '') &&
          snap.hint.includes(customDir) &&
          snap.dirValue === customDir,
          JSON.stringify({status: snap.autoExportStatus, hint: snap.hint}));

    // 3) Task 1 -> automatic export into the custom directory.
    let done = await runTask('报告目录测试任务一：读取当前页面');
    snap = await waitFor(
        cdp, (s) => s.exportStatus.startsWith('已自动导出：'), 6000, 120);
    const autoPath = String(snap.exportStatus || '').replace(/^已自动导出：/, '');
    log(`task1 status=${done.status} autoPath=${autoPath}`);
    check('automatic end-of-task export writes into the custom directory',
          done.status === '已完成' &&
          /报告目录测试完成/.test(done.conclusion || '') &&
          autoPath.startsWith(customDir) &&
          fs.existsSync(autoPath) &&
          /zsubera-report-task-\d+\.md$/.test(autoPath),
          JSON.stringify({status: done.status, autoPath}));

    // 4) Task 2 -> manual export also targets the custom directory.
    done = await runTask('报告目录测试任务二：读取当前页面');
    await cdp.evaluate(
        `(() => { document.querySelector('#export-report').click(); return true; })()`);
    snap = await waitFor(
        cdp, (s) => s.exportStatus.startsWith('已导出：') ||
            /失败|错误/.test(s.exportStatus || ''), 6000, 120);
    const manualPath = String(snap.exportStatus || '').replace(/^已导出：/, '');
    const files = fs.readdirSync(customDir).filter((f) => f.endsWith('.md'));
    log(`task2 status=${done.status} manualPath=${manualPath} files=${files.length}`);
    check('the manual 导出报告 button also writes into the custom directory',
          done.status === '已完成' &&
          snap.exportStatus.startsWith('已导出：') &&
          manualPath.startsWith(customDir) && fs.existsSync(manualPath) &&
          files.length === 2,
          JSON.stringify({exportStatus: snap.exportStatus, files}));

    // 5) Relative path is rejected, previous setting remains.
    const before = snap.hint;
    snap = await saveReportSettings('relative\\reports');
    await sleep(500);
    snap = await cdp.evaluate(READ_STATE);
    log('after invalid save: ' + JSON.stringify(snap.autoExportStatus));
    check('a relative export directory is rejected without changing the setting',
          /绝对路径/.test(snap.autoExportStatus || '') &&
          snap.hint === before,
          JSON.stringify({status: snap.autoExportStatus, hint: snap.hint}));

    // 6) 「打开所在文件夹」 resolves the directory of the last exported report.
    await openTask();
    await cdp.evaluate(
        `(() => { document.querySelector('#open-export-folder').click(); return true; })()`);
    snap = await waitFor(
        cdp, (s) => /已在资源管理器中打开：|无法打开|暂不支持/.test(s.exportStatus || ''),
        6000, 120);
    log('open folder: ' + JSON.stringify(snap.exportStatus));
    check('「打开所在文件夹」 opens the directory of the last exported report',
          snap.exportStatus === '已在资源管理器中打开：' + customDir,
          JSON.stringify({exportStatus: snap.exportStatus, expected: customDir}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m3-reportdir-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    try {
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
