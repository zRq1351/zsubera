#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Task report export (Markdown) end-to-end test:
//   - after a task finishes, 「导出报告（Markdown）」 writes a Markdown report
//     (metadata, conclusion, trace sections, audit hash table) to
//     $ZSUBERA_EXPORT_DIR (here a temp dir) and shows the path in the UI
//   - a failed/cancelled-free second task archives the first one; clicking the
//     archived session chip switches to the read-only history view, and the
//     export button then exports that archived session (session_id path)
//   - report contents are verified on disk (UTF-8)
//
// Usage: node scripts/m3_export_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m3_export_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18819;
const LLM_PORT = 18820;
const DEBUG_PORT = 19546;
const START_URL = `http://127.0.0.1:${SITE_PORT}/start.html`;

const log = (...args) => console.log('[m3-export-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const START_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>M3 导出测试页</title></head>
<body><h1>M3 导出测试页</h1>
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
        const intent = String((messages.find((m) => m.role === 'user') || {})
                                  .content || '');
        const respond = (message, finishReason) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-m3-export',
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

        if (intent.includes('第二个')) {
          if (toolMsgs.length === 0) {
            callTool('read_page', {});
            return;
          }
          respond({role: 'assistant', content: '第二个任务完成'}, 'stop');
          return;
        }
        if (toolMsgs.length === 0) {
          callTool('open_url', {url: START_URL});
          return;
        }
        if (toolMsgs.length === 1) {
          callTool('fill', {selector: '#q', value: '导出测试'});
          return;
        }
        if (toolMsgs.length === 2) {
          callTool('read_page', {});
          return;
        }
        respond(
            {role: 'assistant', content: '导出测试完成：已填写「导出测试」'}, 'stop');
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
  const exportRow = document.querySelector('#export-row');
  const traceItems = Array.from(document.querySelectorAll('#trace li')).map(li => ({
    kind: (li.querySelector('.kind') || {}).textContent || '',
    title: (li.querySelector('summary span:last-child') || {}).textContent || '',
  }));
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    export: {
      rowShown: exportRow ? !exportRow.hidden : false,
      status: txt('#export-status'),
      disabled: (document.querySelector('#export-report') || {}).disabled,
    },
    historyBannerShown: !(document.querySelector('#history-banner') || {}).hidden,
    sessionChips: Array.from(document.querySelectorAll('#session-strip .session-chip')).map(
        (c) => (c.textContent || '').trim()),
    traceKinds: traceItems.map((t) => t.kind),
  };
})()`;

async function runTask(cdp, intent) {
  await cdp.evaluate(`(() => {
    document.querySelector('#tab-task').click();
    const el = document.querySelector('#intent');
    el.value = ${JSON.stringify(intent)};
    el.dispatchEvent(new Event('input', {bubbles: true}));
    document.querySelector('#start').click();
    return true;
  })()`);
  let snap = null;
  for (let i = 0; i < 200; i++) {
    await sleep(250);
    snap = await cdp.evaluate(READ_STATE);
    if (snap.status === '已完成' || snap.status === '失败' ||
        snap.status === '已取消') {
      await sleep(600);
      snap = await cdp.evaluate(READ_STATE);
      break;
    }
  }
  return snap;
}

async function exportReport(cdp) {
  await cdp.evaluate(
      `(() => { document.querySelector('#export-report').click(); return true; })()`);
  let snap = null;
  for (let i = 0; i < 60; i++) {
    await sleep(200);
    snap = await cdp.evaluate(READ_STATE);
    if (snap.export.status.startsWith('已导出：') ||
        snap.export.status === '写入报告文件失败' ||
        snap.export.status === '未找到该任务的归档记录') {
      break;
    }
  }
  return snap.export;
}

async function main() {
  if (!fs.existsSync(CHROME)) {
    throw new Error('chrome.exe not found: ' + CHROME);
  }
  if (!fs.existsSync(AGENTD)) {
    throw new Error('agentd.exe not found: ' + AGENTD);
  }
  const exportDir = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-exports-')); process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} }); return d; })();
  const siteServer = await startSiteServer();
  const llmServer = await startFakeLlm();
  const userDataDir = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m3-export-')); process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} }); return d; })();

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
          `Boolean(document.querySelector('#export-report')) && ` +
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

    const idle = await cdp.evaluate(READ_STATE);
    check('export row is hidden before any task has run',
          !idle.export.rowShown, JSON.stringify(idle.export));

    // ---- Task 1: open_url + fill (preview) + read_page -> conclusion ----
    const t1 = await runTask(cdp, '导出测试任务：填写输入框并给结论');
    log(`task1 status=${t1.status} conclusion=${t1.conclusion}`);

    const exp1 = await exportReport(cdp);
    log(`export1 status=${exp1.status}`);
    const path1 = exp1.status.replace(/^已导出：/, '');
    const md1 = exp1.status.startsWith('已导出：') && fs.existsSync(path1) ?
        fs.readFileSync(path1, 'utf8') : '';
    check('export button becomes visible after a task and reports the file path',
          t1.export.rowShown && exp1.status.startsWith('已导出：') &&
          path1.startsWith(exportDir) &&
          path.basename(path1).startsWith('zsubera-report-task-') &&
          path1.endsWith('.md'),
          JSON.stringify({path: path1}));

    check('report contains metadata, conclusion, trace sections and audit table',
          md1.includes('# Zsubera 任务报告') &&
          /意图\*\*：导出测试任务/.test(md1) &&
          md1.includes('**状态**：已完成') &&
          /模型步数\*\*：4\/14/.test(md1) &&
          /工具调用\*\*：3 次/.test(md1) &&
          md1.includes('导出测试完成：已填写「导出测试」') &&
          md1.includes('## 执行轨迹') &&
          md1.includes('### 1. status · 开始任务') &&
          /status · 开始任务/.test(md1) &&
          md1.includes('action · fill') &&
          md1.includes('## 审计记录（agentd 哈希链）') &&
          md1.includes('| 类型 | 风险 | 决策 | 授权 | 结果 |') &&
          /｜?.*\| fill \| write_same_site \| allow \| system \| committed \| [0-9a-f]{12} \|/.test(md1) &&
          /\| navigate \| read \| allow \| — \| committed \|/.test(md1),
          JSON.stringify({len: md1.length,
                          hasFill: /\| fill \| write_same_site \| allow \| system \|/.test(md1)}));

    // ---- Task 2 archives task 1; history view export uses session_id ----
    const t2 = await runTask(cdp, '第二个任务：读取页面后给结论');
    log(`task2 status=${t2.status} conclusion=${t2.conclusion}`);
    // Export the live (second) task first so we can tell the two reports apart.
    const expLive = await exportReport(cdp);
    const pathLive = expLive.status.replace(/^已导出：/, '');
    const mdLive = expLive.status.startsWith('已导出：') && fs.existsSync(pathLive) ?
        fs.readFileSync(pathLive, 'utf8') : '';
    const clickFirstChip = await cdp.evaluate(`(() => {
      const chips = Array.from(document.querySelectorAll('#session-strip .session-chip'));
      const target = chips.find((c) => /导出测试任务/.test(c.textContent || ''));
      if (!target) return false;
      target.click();
      return true;
    })()`);
    await sleep(500);
    const history = await cdp.evaluate(READ_STATE);
    log(`history view: banner=${history.historyBannerShown} conclusion=${history.conclusion}`);
    const exp2 = await exportReport(cdp);
    const path2 = exp2.status.replace(/^已导出：/, '');
    const md2 = exp2.status.startsWith('已导出：') && fs.existsSync(path2) ?
        fs.readFileSync(path2, 'utf8') : '';
    check('a second task archives the first; clicking its chip opens the history view',
          clickFirstChip && history.historyBannerShown &&
          history.conclusion.includes('导出测试完成') &&
          history.export.rowShown && history.export.status === '',
          JSON.stringify({banner: history.historyBannerShown,
                          exportStatus: history.export.status}));
    check('exporting from the history view writes the archived session report',
          exp2.status.startsWith('已导出：') && fs.existsSync(path2) &&
          path2 === path1 && path2 !== pathLive &&
          md2.includes('导出测试任务') &&
          md2.includes('导出测试完成：已填写「导出测试」') &&
          md2.includes('action · fill') &&
          md2.includes('| fill | write_same_site | allow | system |') &&
          !md2.includes('第二个任务完成'),
          JSON.stringify({path: path2, len: md2.length}));

    check('the live export of the second task is its own report file',
          expLive.status.startsWith('已导出：') &&
          pathLive.startsWith(exportDir) && pathLive !== path1 &&
          mdLive.includes('第二个任务：读取页面后给结论') &&
          mdLive.includes('第二个任务完成') &&
          !mdLive.includes('导出测试任务'),
          JSON.stringify({livePath: pathLive, len: mdLive.length}));

    const files = fs.readdirSync(exportDir).filter((f) => f.endsWith('.md'));
    check('export directory contains one markdown report per exported task',
          files.length === 2, JSON.stringify(files));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m3-export-e2e] ERROR', e);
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
