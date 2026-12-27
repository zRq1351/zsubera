#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// End-of-task automatic report export E2E test:
//   - setting "任务结束后自动导出报告到下载目录" defaults to on
//   - when a task finishes, its Markdown report is written to the export dir
//     (ZSUBERA_EXPORT_DIR in tests; Downloads normally) without clicking any
//     button, and the UI shows 已自动导出：<path>
//   - turning the setting off persists and suppresses the automatic export,
//     while the manual 导出报告 button still works
//   - a cancelled task is auto-exported too (status 已取消 recorded)
//
// Usage: node scripts/m3_autoexport_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m3_autoexport_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18835;
const LLM_PORT = 18836;
const DEBUG_PORT = 19554;
const START_URL = `http://127.0.0.1:${SITE_PORT}/start.html`;

const log = (...args) => console.log('[m3-autoexport-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const START_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>自动导出测试页</title></head>
<body><h1>自动导出测试页</h1><p>这一页用于验证任务结束自动导出报告。</p></body></html>`;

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
        const userText = String(
            (messages.find((m) => m.role === 'user') || {}).content || '');
        const respond = (message) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-m3-autoexport',
            object: 'chat.completion',
            choices: [{index: 0, message, finish_reason: 'stop'}],
          }));
        };
        const callTool = (name, args) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-m3-autoexport',
            object: 'chat.completion',
            choices: [{
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: '',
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
          if (/取消自动导出/.test(userText)) {
            callTool('wait_for', {selector: '#never-appears', timeout_ms: 10000});
            return;
          }
          callTool('read_page', {});
          return;
        }
        if (/关闭自动导出/.test(userText)) {
          respond({role: 'assistant', content: '手动导出测试完成'});
          return;
        }
        respond({role: 'assistant', content: '自动导出测试完成'});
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
  const auto = document.querySelector('#auto-export');
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    exportStatus: txt('#export-status'),
    autoExportChecked: auto ? !!auto.checked : null,
    autoExportStatus: txt('#auto-export-status'),
    traceKinds: Array.from(document.querySelectorAll('#trace li .kind')).map(
        (el) => (el.textContent || '')),
  };
})()`;

async function waitFor(cdp, predicate, timeoutMs = 12000, stepMs = 120) {
  const deadline = Date.now() + timeoutMs;
  let snap = null;
  while (Date.now() < deadline) {
    snap = await cdp.evaluate(READ_STATE);
    if (predicate(snap)) {
      return snap;
    }
    await sleep(stepMs);
  }
  return snap;
}

async function setAutoExport(cdp, enabled) {
  await cdp.evaluate(`(() => {
    document.querySelector('#tab-settings').click();
    const box = document.querySelector('#auto-export');
    box.checked = ${enabled ? 'true' : 'false'};
    box.dispatchEvent(new Event('change', {bubbles: true}));
    document.querySelector('#auto-export-save').click();
    return true;
  })()`);
  const saved = await waitFor(
      cdp,
      (s) => s.autoExportStatus.includes('已保存') &&
          s.autoExportChecked === enabled,
      8000, 120);
  await cdp.evaluate(
      `(() => { document.querySelector('#tab-task').click(); return true; })()`);
  return saved;
}

async function runTask(cdp, intent, expectStatuses) {
  await cdp.evaluate(`(() => {
    document.querySelector('#tab-task').click();
    const el = document.querySelector('#intent');
    el.value = ${JSON.stringify(intent)};
    el.dispatchEvent(new Event('input', {bubbles: true}));
    document.querySelector('#start').click();
    return true;
  })()`);
  return waitFor(
      cdp, (s) => expectStatuses.includes(s.status), 20000, 120);
}

function reportsIn(dir) {
  return fs.readdirSync(dir).filter((f) => /^zsubera-report-.*\.md$/.test(f));
}

async function main() {
  if (!fs.existsSync(CHROME)) {
    throw new Error('chrome.exe not found: ' + CHROME);
  }
  if (!fs.existsSync(AGENTD)) {
    throw new Error('agentd.exe not found: ' + AGENTD);
  }
  const exportDir = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-autoexport-')); process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} }); return d; })();
  const siteServer = await startSiteServer();
  const {server: llmServer} = await startFakeLlm();
  const userDataDir =
      fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m3-autoexport-'));

  log('launching chrome with profile', userDataDir, 'export dir', exportDir);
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
      ZSUBERA_EXPORT_DIR: exportDir,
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

    // Settings: default on.
    await cdp.evaluate(
        `(() => { document.querySelector('#tab-settings').click(); return true; })()`);
    let snap = await waitFor(
        cdp, (s) => s.autoExportChecked !== null, 8000, 120);
    check('auto-export setting is shown and defaults to on',
          snap.autoExportChecked === true,
          JSON.stringify({checked: snap.autoExportChecked}));
    await cdp.evaluate(
        `(() => { document.querySelector('#tab-task').click(); return true; })()`);

    // ---- Task 1: completes -> auto exported ----
    await runTask(cdp, '自动导出测试：读取当前页面', ['已完成', '失败', '已取消']);
    // The report is written asynchronously on a worker thread; under heavy
    // sequential-suite load the callback can take a few seconds, so allow the
    // same 12s budget as the other waits in this suite.
    snap = await waitFor(
        cdp, (s) => s.status === '已完成' &&
            s.exportStatus.startsWith('已自动导出：'),
        12000, 120);
    const autoPath1 = snap.exportStatus.replace(/^已自动导出：/, '');
    const md1 = autoPath1 && fs.existsSync(autoPath1) ?
        fs.readFileSync(autoPath1, 'utf8') : '';
    log(`task1 auto path=${autoPath1}`);
    check('a finished task is auto-exported without clicking anything and the UI shows the path',
          snap.status === '已完成' &&
          /自动导出测试完成/.test(snap.conclusion || '') &&
          snap.exportStatus.startsWith('已自动导出：') &&
          autoPath1.startsWith(exportDir) &&
          /zsubera-report-task-\d+\.md$/.test(autoPath1) &&
          fs.existsSync(autoPath1),
          JSON.stringify({status: snap.status, exportStatus: snap.exportStatus}));
    check('the auto-exported report contains intent, conclusion, trace and audit',
          /# Zsubera 任务报告/.test(md1) &&
          /\*\*意图\*\*：自动导出测试：读取当前页面/.test(md1) &&
          /\*\*状态\*\*：已完成/.test(md1) &&
          /自动导出测试完成/.test(md1) &&
          /## 执行轨迹/.test(md1) &&
          /## 审计记录（agentd 哈希链）/.test(md1) &&
          /\| 1 \| read_page \| read \| allow \|/.test(md1),
          JSON.stringify({len: md1.length, hasAudit: /read_page \| read \| allow/.test(md1)}));

    // ---- Turn the setting off ----
    const savedOff = await setAutoExport(cdp, false);
    check('turning auto-export off saves and stays unchecked',
          savedOff.autoExportStatus.includes('已保存') &&
          savedOff.autoExportChecked === false,
          JSON.stringify({status: savedOff.autoExportStatus,
                          checked: savedOff.autoExportChecked}));

    // ---- Task 2: completes -> no auto export ----
    const filesBefore2 = reportsIn(exportDir).length;
    snap = await runTask(cdp, '关闭自动导出测试：读取当前页面',
                         ['已完成', '失败', '已取消']);
    await sleep(1500);
    snap = await cdp.evaluate(READ_STATE);
    const filesAfter2 = reportsIn(exportDir).length;
    log(`task2 status=${snap.status} exportStatus=${JSON.stringify(snap.exportStatus)} files ${filesBefore2}->${filesAfter2}`);
    check('with the setting off the task finishes without an automatic export',
          snap.status === '已完成' &&
          /手动导出测试完成/.test(snap.conclusion || '') &&
          snap.exportStatus === '' &&
          filesAfter2 === filesBefore2,
          JSON.stringify({status: snap.status, exportStatus: snap.exportStatus,
                          filesBefore2, filesAfter2}));

    // Manual export still works when auto is off.
    await cdp.evaluate(
        `(() => { document.querySelector('#export-report').click(); return true; })()`);
    snap = await waitFor(
        cdp, (s) => s.exportStatus.startsWith('已导出：') ||
            /失败/.test(s.exportStatus), 6000, 120);
    const manualPath = snap.exportStatus.replace(/^已导出：/, '');
    const mdManual = manualPath && fs.existsSync(manualPath) ?
        fs.readFileSync(manualPath, 'utf8') : '';
    check('the manual 导出报告 button still exports when auto-export is off',
          snap.exportStatus.startsWith('已导出：') &&
          fs.existsSync(manualPath) &&
          /手动导出测试完成/.test(mdManual) &&
          reportsIn(exportDir).length === filesBefore2 + 1,
          JSON.stringify({status: snap.exportStatus,
                          files: reportsIn(exportDir).length}));

    // ---- Turn the setting back on; cancelling a task also auto-exports ----
    const savedOn = await setAutoExport(cdp, true);
    await cdp.evaluate(`(() => {
      const el = document.querySelector('#intent');
      el.value = '取消自动导出测试：等待一个不会出现的元素';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.querySelector('#start').click();
      return true;
    })()`);
    // Wait until the wait_for tool is actually running, then cancel.
    await waitFor(
        cdp, (s) => s.status.includes('等待') || s.traceKinds.includes('action'),
        8000, 80);
    await cdp.evaluate(
        `(() => { document.querySelector('#cancel').click(); return true; })()`);
    snap = await waitFor(
        cdp, (s) => s.status === '已取消' &&
            s.exportStatus.startsWith('已自动导出：'),
        8000, 120);
    const autoPath3 = snap.exportStatus.replace(/^已自动导出：/, '');
    const md3 = autoPath3 && fs.existsSync(autoPath3) ?
        fs.readFileSync(autoPath3, 'utf8') : '';
    log(`task3 status=${snap.status} path=${autoPath3}`);
    check('a cancelled task is auto-exported as well (status 已取消 in the report)',
          savedOn.autoExportChecked === true &&
          snap.status === '已取消' &&
          snap.exportStatus.startsWith('已自动导出：') &&
          autoPath3 !== autoPath1 && fs.existsSync(autoPath3) &&
          /\*\*状态\*\*：已取消/.test(md3) &&
          /任务已取消/.test(md3),
          JSON.stringify({status: snap.status, exportStatus: snap.exportStatus}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m3-autoexport-e2e] ERROR', e);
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
