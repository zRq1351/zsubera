#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// agentd broken-pipe self-healing E2E (0.31.5):
//   A mock agentd accepts the first pipe connection and immediately disconnects
//   and exits (so the browser's session.start write fails with
//   "failed to write to agentd pipe"), then behaves normally on every later
//   launch. The browser must reset the dead client, launch a fresh agentd,
//   retry session.start once and finish the task; a following task must reuse
//   the healthy agentd without another restart.
//
// Usage: node scripts/m9_agentdrestart_e2e.mjs
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.ZSUBERA_CHROME ||
    path.join(REPO, 'chromium', 'src', 'out', 'Agent', 'chrome.exe');
const CSC = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m9_agentdrestart_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19112;
const LLM_PORT = 19113;
const DEBUG_PORT = 19882;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m9-agentdrestart-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const MOCK_AGENTD_CS = `
using System;
using System.IO;
using System.IO.Pipes;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

public static class MockAgentd {
    static void Log(string path, string text) {
        if (string.IsNullOrEmpty(path)) return;
        try { File.AppendAllText(path, text + "\\n"); } catch {}
    }
    public static int Main(string[] args) {
        string pipe = null;
        for (int i = 0; i < args.Length - 1; i++) {
            if (args[i] == "--pipe") pipe = args[++i];
        }
        if (string.IsNullOrEmpty(pipe)) return 2;
        if (pipe.StartsWith("\\\\\\\\.\\\\pipe\\\\")) pipe = pipe.Substring(9);
        string logPath = Environment.GetEnvironmentVariable("ZSUBERA_MOCK_AGENTD_LOG");
        string flag = Environment.GetEnvironmentVariable("ZSUBERA_MOCK_AGENTD_FAIL_ONCE_FLAG");
        bool failOnce = false;
        if (!string.IsNullOrEmpty(flag)) {
            try {
                if (!File.Exists(flag)) { File.WriteAllText(flag, "1"); failOnce = true; }
            } catch {}
        }
        Log(logPath, "launch failOnce=" + (failOnce ? "1" : "0"));
        using (var server = new NamedPipeServerStream(pipe, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous)) {
            server.WaitForConnection();
            if (failOnce) {
                Log(logPath, "connected-then-disconnect");
                try { server.Disconnect(); } catch {}
                // Keep the process alive briefly so the browser sees a write
                // failure (not an exit-code suffix) deterministically.
                Thread.Sleep(80);
                return 7;
            }
            Log(logPath, "connected");
            var reader = new StreamReader(server, new UTF8Encoding(false));
            var writer = new StreamWriter(server, new UTF8Encoding(false));
            writer.AutoFlush = true;
            int sess = 0;
            string line;
            while ((line = reader.ReadLine()) != null) {
                Match mid = Regex.Match(line, "\\"id\\"\\\\s*:\\\\s*(\\\\d+)");
                Match mm = Regex.Match(line, "\\"method\\"\\\\s*:\\\\s*\\"([^\\"]+)\\"");
                string id = mid.Success ? mid.Groups[1].Value : "null";
                string method = mm.Success ? mm.Groups[1].Value : "";
                string result;
                if (method == "session.start") {
                    sess++;
                    result = "{\\"session_id\\":\\"sess-" + sess.ToString("0000") + "\\"}";
                } else if (method == "action.authorize") {
                    result = "{\\"decision\\":\\"allow\\",\\"reason\\":\\"ok\\"}";
                } else if (method == "audit.query") {
                    result = "{\\"records\\":[],\\"next_cursor\\":null}";
                } else if (method == "confirmation.resolve") {
                    result = "{\\"decision\\":\\"allow\\",\\"consent_id\\":\\"consent-mock\\"}";
                } else if (method == "health.ping") {
                    result = "{\\"status\\":\\"ok\\",\\"version\\":\\"0.1\\"}";
                } else {
                    result = "{\\"ok\\":true}";
                }
                Log(logPath, method + " " + id);
                lock (writer) {
                    try { writer.Write("{\\"jsonrpc\\":\\"2.0\\",\\"id\\":" + id + ",\\"result\\":" + result + "}\\n"); } catch {}
                }
            }
        }
        return 0;
    }
}
`;

const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>重启恢复测试页</title></head>
<body><h1>重启恢复测试页</h1><p>用于 agentd 断线自愈测试的页面。</p></body></html>`;

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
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
        const messages = parsed.messages || [];
        const allUserText = messages.filter((m) => m.role === 'user')
            .map((m) => String(m.content || '')).join('\n');
        const tools = messages.filter((m) => m.role === 'tool');
        const reply = (msg) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-agentdrestart', object: 'chat.completion',
                                  choices: [{index: 0, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop',
                                             message: msg}]}));
        };
        if (tools.length === 0) {
          reply({role: 'assistant', content: '', tool_calls: [{
            id: 'tk-read', type: 'function',
            function: {name: 'read_page', arguments: '{}'},
          }]});
          return;
        }
        reply({role: 'assistant', content: allUserText.includes('第二次任务')
            ? '第二次任务完成。' : '重启恢复测试完成。'});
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
      for (const {reject} of this.pending.values()) reject(new Error('CDP closed'));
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
  close() { try { this.ws.close(); } catch (e) {} }
}

async function waitDebug() {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${D}/json/version`)).ok) return; } catch (e) {}
    await sleep(500);
  }
  throw new Error('DevTools endpoint did not come up');
}

const READ = `(() => {
  const txt = (s) => (document.querySelector(s) || {}).textContent || '';
  return {status: txt('#status'), conclusion: txt('#conclusion'), trace: txt('#trace')};
})()`;

async function waitUi(cdp, pred, timeoutMs = 30000, stepMs = 120) {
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
  if (!fs.existsSync(CSC)) throw new Error('csc.exe not found');
  const mockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m9-agentdrestart-'));
  const mockCs = path.join(mockDir, 'MockAgentd.cs');
  const mockExe = path.join(mockDir, 'agentd-mock.exe');
  const mockLog = path.join(mockDir, 'mock-agentd.log');
  const flag = path.join(mockDir, 'fail-once.flag');
  fs.writeFileSync(mockCs, MOCK_AGENTD_CS, 'utf8');
  const build = spawnSync(CSC, ['/nologo', '/codepage:65001', '/target:winexe',
    '/out:' + mockExe, mockCs], {encoding: 'utf8'});
  if (build.status !== 0) {
    throw new Error('mock agentd compile failed: ' + (build.stderr || build.stdout));
  }
  const site = await startSite();
  const calls = [];
  const llm = await startLlm(calls);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m9-agentdrestart-prof-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, PAGE_URL,
  ], {
    env: {
      ...env,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'sk-e2e-agentdrestart',
      ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: mockExe,
      ZSUBERA_MOCK_AGENTD_LOG: mockLog,
      ZSUBERA_MOCK_AGENTD_FAIL_ONCE_FLAG: flag,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
      ZSUBERA_NO_SHELL_OPEN: '1',
    },
    stdio: 'ignore',
  });
  let ac = null;
  let exitCode = 1;
  try {
    await waitDebug();
    await sleep(600);
    const tab = await (await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'})).json();
    await sleep(800);
    ac = new Cdp(tab.webSocketDebuggerUrl);
    await ac.open();
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await ac.ev(`Boolean(document.querySelector('#start')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('agent UI not ready');
    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };
    const startTask = async (intent) => {
      await ac.ev(`(() => {
        const el = document.getElementById('intent');
        el.value = ${JSON.stringify(intent)};
        el.dispatchEvent(new Event('input', {bubbles: true}));
        document.getElementById('start').click();
        return true;
      })()`);
    };

    await startTask('agentd 重启恢复测试：读取当前页面');
    let snap = await waitUi(ac, (s) => s.status === '已完成' || s.status.includes('失败'));
    const log1 = fs.existsSync(mockLog) ? fs.readFileSync(mockLog, 'utf8') : '';
    check('first launch dies after connect; browser restarts agentd, retries session.start and finishes the task',
          snap.status === '已完成' && snap.conclusion.includes('重启恢复测试完成。') &&
          snap.trace.includes('策略进程连接中断，重启 agentd 并重试建立会话') &&
          snap.trace.includes('已重启 agentd 并重新连接命名管道') &&
          snap.trace.includes('策略会话已建立') &&
          log1.includes('launch failOnce=1') && log1.includes('connected-then-disconnect') &&
          log1.includes('launch failOnce=0') && log1.includes('session.start'),
          JSON.stringify({status: snap.status, conclusion: snap.conclusion.slice(0, 40),
                          launches: (log1.match(/launch/g) || []).length,
                          retryTrace: snap.trace.includes('已重启 agentd 并重新连接命名管道')}));

    await startTask('第二次任务：再读取一次当前页面');
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status.includes('失败'));
    const log2 = fs.existsSync(mockLog) ? fs.readFileSync(mockLog, 'utf8') : '';
    check('following task reuses the healthy agentd without another restart',
          snap.status === '已完成' && snap.conclusion.includes('第二次任务完成。') &&
          !snap.trace.includes('策略进程连接中断') &&
          (log2.match(/launch/g) || []).length === 2,
          JSON.stringify({status: snap.status, launches: (log2.match(/launch/g) || []).length,
                          traceRestart: snap.trace.includes('策略进程连接中断')}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m9-agentdrestart-e2e] ERROR', e && e.stack ? e.stack : e);
    exitCode = 1;
  } finally {
    try { if (ac) ac.close(); } catch (e) {}
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
    try { llm.closeAllConnections && llm.closeAllConnections(); llm.close(); } catch (e) {}
    try { site.closeAllConnections && site.closeAllConnections(); site.close(); } catch (e) {}
    await sleep(600);
    if (!process.env.ZSUBERA_KEEP_TMP) {
      for (const dir of [userDataDir, mockDir]) {
        try { fs.rmSync(dir, {recursive: true, force: true, maxRetries: 3}); } catch (e) {}
      }
    }
  }
  process.exit(exitCode);
}

main();
