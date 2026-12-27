#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// M8 upload/download end-to-end test:
//   - upload(selector, path) attaches a local file after human approval
//   - download(url, path) saves the remote file to the approved absolute path
//   - user rejection of a download confirmation prevents the file from appearing
//   - a page-triggered download from a click is captured in downloads / trace
//   - site_policy=deny_write blocks download without a confirmation card
//
// Usage: node scripts/m8_uploaddownload_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_uploaddownload_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 18915;
const LLM_PORT = 18916;
const DEBUG_PORT = 19585;
const START_URL = `http://127.0.0.1:${SITE_PORT}/upload.html`;
const DOWNLOAD_URL = `http://127.0.0.1:${SITE_PORT}/download.txt`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m8-uploaddownload-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const UPLOAD_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>上传下载测试页</title></head>
<body><h1>上传下载测试页</h1>
<input id="file" type="file">
<button id="preview" type="button" onclick="document.getElementById('out').textContent='已选择:' + document.getElementById('file').files[0].name">显示文件名</button>
<a id="dl" href="/download.txt" download="page-download.txt">页面下载链接</a>
<div id="out">未选择</div>
</body></html>`;

const DOWNLOAD_BODY = 'Zsubera upload/download E2E payload 0.5.2\n';

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      const pathname = new URL(req.url, 'http://x').pathname;
      if (pathname === '/upload.html' || pathname === '/') {
        res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
        res.end(UPLOAD_HTML);
        return;
      }
      if (pathname === '/download.txt') {
        res.writeHead(200, {'Content-Type': 'text/plain; charset=utf-8',
                            'Content-Disposition': 'attachment; filename="zsubera-download.txt"'});
        res.end(DOWNLOAD_BODY);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    s.listen(SITE_PORT, '127.0.0.1', () => resolve(s));
  });
}

function startLlm(calls, state) {
  const sequences = [
    (s) => [{name: 'upload', args: {selector: '#file', path: s.uploadPath}}],
    (s) => [{name: 'download', args: {url: DOWNLOAD_URL, path: s.downloadPath}}],
    (s) => [{name: 'download', args: {url: DOWNLOAD_URL, path: s.rejectedPath}}],
    () => [{name: 'click', args: {selector: '#dl'}}],
    (s) => [{name: 'download', args: {url: DOWNLOAD_URL, path: s.deniedPath}}],
  ];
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
        const messages = parsed.messages || [];
        const toolMsgs = messages.filter((m) => m.role === 'tool');
        if (toolMsgs.length === 0) {
          state.taskIndex++;
        }
        const reply = (msg) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-ud', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop',
                                             message: msg}]}));
        };
        const call = (id, name, args) => ({
          role: 'assistant', content: '',
          tool_calls: [{id, type: 'function', function: {name, arguments: JSON.stringify(args)}}],
        });
        const seq = sequences[Math.min(state.taskIndex, sequences.length - 1)];
        if (toolMsgs.length < seq(state).length) {
          const next = seq(state)[toolMsgs.length];
          return reply(call(`ud-${state.taskIndex}-${toolMsgs.length}`, next.name, next.args));
        }
        const last = String(toolMsgs.length ? toolMsgs[toolMsgs.length - 1].content : '');
        const ok = !/^ERROR:/.test(last) && !/策略层拒绝|人工确认未通过|下载中断/.test(last);
        reply({role: 'assistant', content: ok ? '上传下载步骤完成' : '操作未执行或被拒绝'});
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

const listTargets = async () => (await (await fetch(`${D}/json/list`)).json());
async function waitDebug() {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${D}/json/version`)).ok) return; } catch (e) {}
    await sleep(500);
  }
  throw new Error('DevTools endpoint did not come up');
}

const READ = `(() => {
  const txt = (s) => (document.querySelector(s) || {}).textContent || '';
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    startDisabled: !!document.querySelector('#start').disabled,
    pending: Boolean(document.querySelector('#confirm-card') && !document.querySelector('#confirm-card').hidden),
    pendingSummary: txt('#confirm-summary'),
    traces: Array.from(document.querySelectorAll('#trace li')).map((li) => (li.textContent || '').trim()),
    downloads: Array.from(document.querySelectorAll('#downloads li')).map((li) => (li.textContent || '').trim()),
    policyStatus: txt('#policy-status'),
  };
})()`;

async function waitFor(cdp, pred, timeoutMs = 25000, stepMs = 150) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await cdp.ev(READ);
    if (pred(last)) return last;
    await sleep(stepMs);
  }
  return last;
}

async function runTask(ac, cdp, state, intent, confirmAction) {
  await ac.ev(`(() => {
    const el = document.querySelector('#intent');
    el.value = ${JSON.stringify(intent)};
    el.dispatchEvent(new Event('input', {bubbles: true}));
    document.querySelector('#start').click();
    return true;
  })()`);
  let confirmed = false;
  const deadline = Date.now() + 30000;
  let snap = null;
  while (Date.now() < deadline) {
    snap = await ac.ev(READ);
    if (confirmAction && snap.pending && !confirmed) {
      confirmed = true;
      await ac.ev(`(() => {
        const btn = document.querySelector('${confirmAction === 'approve' ? '#confirm-approve' : '#confirm-reject'}');
        if (btn) btn.click();
        return true;
      })()`);
    }
    if (snap.status === '已完成' || snap.status === '失败' || snap.status === '已取消') {
      if (!confirmAction || confirmed) break;
    }
    await sleep(150);
  }
  return {snap, confirmed};
}

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const calls = [];
  const state = {taskIndex: -1};
  const llm = await startLlm(calls, state);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-ud-'));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-ud-files-'));
  const uploadPath = path.join(workDir, 'upload-sample.txt');
  const downloadPath = path.join(workDir, 'downloaded.txt');
  const rejectedPath = path.join(workDir, 'rejected.txt');
  const deniedPath = path.join(workDir, 'denied.txt');
  fs.writeFileSync(uploadPath, 'Zsubera upload sample\n', 'utf8');
  Object.assign(state, {uploadPath, downloadPath, rejectedPath, deniedPath});
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  log('launching chrome with profile', userDataDir);
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, START_URL,
  ], {
    env: {
      ...env,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'e2e-test-key', ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
      ZSUBERA_NO_SHELL_OPEN: '1',
    },
    stdio: 'ignore',
  });
  let exitCode = 1;
  const cds = [];
  try {
    await waitDebug();
    let pageTarget = null;
    for (let i = 0; i < 60; i++) {
      pageTarget = (await listTargets()).find((t) => t.url.startsWith(START_URL));
      if (pageTarget) break;
      await sleep(250);
    }
    if (!pageTarget) throw new Error('page target not found');
    const page = new Cdp(pageTarget.webSocketDebuggerUrl);
    await page.open();
    cds.push(page);
    for (let i = 0; i < 40; i++) {
      if (await page.ev('document.readyState === "complete"')) break;
      await sleep(150);
    }
    const tabRes = await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'});
    const tab = await tabRes.json();
    await sleep(700);
    const ac = new Cdp(tab.webSocketDebuggerUrl);
    await ac.open();
    cds.push(ac);
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await ac.ev(`Boolean(document.querySelector('#intent')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('agent UI not ready');

    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    // 1) upload: approval -> file attached to <input type=file>
    const r1 = await runTask(ac, page, state, '上传本地示例文件', 'approve');
    const fileName = await page.ev(`(() => {
      const f = document.querySelector('#file').files;
      document.querySelector('#preview').click();
      return f.length ? f[0].name : '';
    })()`);
    const previewOut = await page.ev(`document.querySelector('#out').textContent`);
    check('upload attaches the local file after human approval',
          r1.snap.status === '已完成' && r1.confirmed && fileName === 'upload-sample.txt' &&
          previewOut.includes('已选择:upload-sample.txt'),
          JSON.stringify({status: r1.snap.status, fileName, previewOut}));
    check('upload approval and action are recorded in trace',
          r1.snap.traces.some((t) => /用户已批准执行/.test(t) && /上传本地文件/.test(t)) &&
          r1.snap.traces.some((t) => /upload/.test(t)),
          JSON.stringify(r1.snap.traces.filter((t) => /upload|批准/.test(t)).slice(0, 3)));

    // 2) explicit download: approval -> file saved at exact path
    const r2 = await runTask(ac, page, state, '下载示例文件到指定路径', 'approve');
    const dlOK = fs.existsSync(downloadPath) &&
        fs.readFileSync(downloadPath, 'utf8') === DOWNLOAD_BODY;
    check('download saves the remote file to the approved absolute path',
          r2.snap.status === '已完成' && r2.confirmed && dlOK &&
          r2.snap.traces.some((t) => /下载完成/.test(t)),
          JSON.stringify({status: r2.snap.status, exists: fs.existsSync(downloadPath)}));
    check('downloads card shows the saved file path',
          r2.snap.downloads.some((d) => d.includes('downloaded.txt')),
          JSON.stringify(r2.snap.downloads));
    check('download approval and action are recorded in trace',
          r2.snap.traces.some((t) => /用户已批准执行/.test(t) && /下载/.test(t)) &&
          r2.snap.traces.some((t) => /download/.test(t)),
          JSON.stringify(r2.snap.traces.filter((t) => /download|批准/.test(t)).slice(0, 3)));

    // 3) user rejection: file is not created
    const r3 = await runTask(ac, page, state, '下载被用户拒绝的测试文件', 'reject');
    check('user rejection blocks the download',
          r3.confirmed && !fs.existsSync(rejectedPath) &&
          r3.snap.traces.some((t) => /人工确认未通过|策略层拒绝/.test(t)),
          JSON.stringify({confirmed: r3.confirmed, exists: fs.existsSync(rejectedPath)}));

    // 4) passive download triggered by a page click
    const r4 = await runTask(ac, page, state, '点击页面下载链接', null);
    let r4b = null;
    for (let i = 0; i < 25; i++) {
      await sleep(300);
      r4b = await ac.ev(READ);
      if (r4b.downloads.some((d) => d.includes('page-download.txt'))) break;
    }
    check('page-triggered download is captured in downloads and trace',
          r4.snap.status === '已完成' &&
          r4b.downloads.some((d) => /zsubera-download|page-download/.test(d)) &&
          r4b.traces.some((t) => /download url=.*\/download\.txt|下载完成|开始下载/.test(t)),
          JSON.stringify({status: r4.snap.status, downloads: r4b.downloads}));

    // 5) deny_write site policy blocks download without confirmation
    await ac.ev(`(() => {
      document.querySelector('#tab-settings').click();
      const deny = document.querySelector('#policy-deny-hosts');
      deny.value = '127.0.0.1';
      document.querySelector('#policy-save').click();
      return true;
    })()`);
    let policySaved = false;
    for (let i = 0; i < 30; i++) {
      const s = await ac.ev(READ);
      if (s.policyStatus === '策略已保存') { policySaved = true; break; }
      await sleep(150);
    }
    await ac.ev(`document.querySelector('#tab-task').click()`);
    const r5 = await runTask(ac, page, state, '在禁止写入站点下载文件', null);
    check('site_policy deny_write blocks download without a confirmation card',
          policySaved && !fs.existsSync(deniedPath) && !r5.confirmed &&
          r5.snap.traces.some((t) => /decision=deny reason=site_policy_denied/.test(t)),
          JSON.stringify({policySaved, exists: fs.existsSync(deniedPath), confirmed: r5.confirmed}));

    const failed = checks.filter((c) => !c.ok);
    console.log(`[m8-uploaddownload-e2e] E2E RESULT: ${failed.length ? 'FAIL' : 'PASS'} ` +
                `(${checks.length - failed.length}/${checks.length})`);
    exitCode = failed.length ? 1 : 0;
  } catch (e) {
    console.error('[m8-uploaddownload-e2e] ERROR', e);
  } finally {
    for (const c of cds) { try { c.close(); } catch (e) {} }
    try { chrome.kill(); } catch (e) {}
    try { site.close(); } catch (e) {}
    try { llm.close(); } catch (e) {}
    try { fs.rmSync(userDataDir, {recursive: true, force: true, maxRetries: 2}); } catch (e) {}
    try { fs.rmSync(workDir, {recursive: true, force: true, maxRetries: 2}); } catch (e) {}
  }
  process.exit(exitCode);
}

main();
