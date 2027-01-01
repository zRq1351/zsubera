#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// agentd named-pipe RPC serialization E2E (0.30.10):
//   Reproduces the LeetCode-report failure where concurrent RPCs raced on the
//   single named pipe: RefreshAudit() fires a slow audit.query while the next
//   action.authorize is already in flight; two threads reading the same pipe
//   steal each other's response lines, so the policy decision comes back as
//   deny with an empty reason ("策略层拒绝执行 ... reason=") or the read fails
//   ("timed out or failed reading agentd response").
//   Uses a C# mock agentd that answers on worker threads: audit.query is
//   delayed (ZSUBERA_MOCK_AUDIT_DELAY_MS) and replies out of order. With the
//   per-client sequenced RPC runner every request/response pair is serialized:
//   every read_page is allowed and the task finishes normally.
//
// Usage: node scripts/m9_agentdrpc_e2e.mjs
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.ZSUBERA_CHROME ||
    path.join(REPO, 'chromium', 'src', 'out', 'Agent', 'chrome.exe');
const CSC = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m9_agentdrpc_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19012;
const LLM_PORT = 19013;
const DEBUG_PORT = 19782;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m9-agentdrpc-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const MOCK_AGENTD_CS = `
using System;
using System.IO;
using System.IO.Pipes;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

public static class MockAgentd {
    static readonly object WriteLock = new object();

    static void LogLine(string path, string text) {
        if (string.IsNullOrEmpty(path)) return;
        try { lock (WriteLock) { File.AppendAllText(path, text + "\\n"); } } catch {}
    }

    static void Send(StreamWriter writer, string json) {
        lock (writer) {
            try { writer.Write(json + "\\n"); writer.Flush(); } catch {}
        }
    }

    public static int Main(string[] args) {
        string pipe = null, audit = null;
        for (int i = 0; i < args.Length - 1; i++) {
            if (args[i] == "--pipe") pipe = args[++i];
            else if (args[i] == "--audit") audit = args[++i];
        }
        if (string.IsNullOrEmpty(pipe)) return 2;
        if (pipe.StartsWith("\\\\\\\\.\\\\pipe\\\\")) pipe = pipe.Substring(9);
        string logPath = Environment.GetEnvironmentVariable("ZSUBERA_MOCK_AGENTD_LOG");
        int auditDelay = 1200;
        int parsed;
        if (int.TryParse(Environment.GetEnvironmentVariable("ZSUBERA_MOCK_AUDIT_DELAY_MS"), out parsed)) auditDelay = parsed;

        using (var server = new NamedPipeServerStream(pipe, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous)) {
            LogLine(logPath, "start");
            server.WaitForConnection();
            var reader = new StreamReader(server, new UTF8Encoding(false));
            var writer = new StreamWriter(server, new UTF8Encoding(false));
            int sess = 0;
            string line;
            while ((line = reader.ReadLine()) != null) {
                string captured = line;
                // Answer each request on its own worker thread: fast responses
                // (action.authorize) overtake the slow audit.query reply, which
                // exposes any concurrent pipe reader/writer in the client.
                ThreadPool.QueueUserWorkItem(delegate(object state) {
                    string req = (string)state;
                    Match mid = Regex.Match(req, "\\"id\\"\\\\s*:\\\\s*(\\\\d+)");
                    Match mm = Regex.Match(req, "\\"method\\"\\\\s*:\\\\s*\\"([^\\"]+)\\"");
                    string id = mid.Success ? mid.Groups[1].Value : "null";
                    string method = mm.Success ? mm.Groups[1].Value : "";
                    string result;
                    if (method == "session.start") {
                        lock (typeof(MockAgentd)) { sess++; }
                        result = "{\\"session_id\\":\\"sess-" + sess.ToString("0000") + "\\"}";
                    } else if (method == "action.authorize") {
                        result = "{\\"decision\\":\\"allow\\",\\"reason\\":\\"ok\\"}";
                    } else if (method == "audit.query") {
                        if (auditDelay > 0) Thread.Sleep(auditDelay);
                        result = "{\\"records\\":[],\\"next_cursor\\":null}";
                    } else if (method == "confirmation.resolve") {
                        result = "{\\"decision\\":\\"allow\\",\\"consent_id\\":\\"consent-mock\\"}";
                    } else if (method == "health.ping") {
                        result = "{\\"status\\":\\"ok\\",\\"version\\":\\"0.1\\"}";
                    } else {
                        result = "{\\"ok\\":true}";
                    }
                    LogLine(logPath, method + " " + id);
                    Send(writer, "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":" + id + ",\\"result\\":" + result + "}");
                }, captured);
            }
        }
        return 0;
    }
}
`;

const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>RPC 并发测试页</title></head>
<body><h1>RPC 并发测试页</h1><p id="lead">策略管道串行测试。</p></body></html>`;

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
        const tools = messages.filter((m) => m.role === 'tool');
        const finish = (text) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-m9-agentdrpc', object: 'chat.completion',
            choices: [{index: 0, message: {role: 'assistant', content: text}, finish_reason: 'stop'}],
          }));
        };
        if (tools.length < 2) {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({
            id: 'chatcmpl-m9-agentdrpc', object: 'chat.completion',
            choices: [{
              index: 0,
              message: {
                role: 'assistant', content: '',
                tool_calls: [{
                  id: 'call_rpc_' + (tools.length + 1), type: 'function',
                  function: {name: 'read_page', arguments: '{}'},
                }],
              },
              finish_reason: 'tool_calls',
            }],
          }));
          return;
        }
        finish('RPC 串行完成。');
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
      for (const {reject} of this.pending.values()) {
        reject(new Error('CDP websocket closed (browser exited or crashed)'));
      }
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

const READ = `(() => {
  const txt = (s) => (document.querySelector(s) || {}).textContent || '';
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    trace: Array.from(document.querySelectorAll('#trace li')).map((li) => ({
      kind: (li.querySelector('.kind') || {}).textContent || '',
      title: (li.querySelector('summary span:last-child') || {}).textContent || '',
      detail: (li.querySelector('pre') || {}).textContent || '',
    })),
  };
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
  const mockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m9-agentdrpc-'));
  const mockCs = path.join(mockDir, 'MockAgentd.cs');
  const mockExe = path.join(mockDir, 'agentd-mock.exe');
  const mockLog = path.join(mockDir, 'mock-agentd.log');
  fs.writeFileSync(mockCs, MOCK_AGENTD_CS, 'utf8');
  const build = spawnSync(CSC, ['/nologo', '/codepage:65001', '/target:winexe',
    '/out:' + mockExe, mockCs], {encoding: 'utf8'});
  if (build.status !== 0) {
    throw new Error('mock agentd compile failed: ' + (build.stderr || build.stdout));
  }

  const site = await startSite();
  const calls = [];
  const llm = await startLlm(calls);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m9-agentdrpc-prof-'));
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-agentdrpc',
      ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: mockExe,
      ZSUBERA_MOCK_AGENTD_LOG: mockLog,
      ZSUBERA_MOCK_AUDIT_DELAY_MS: '1200',
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
      ZSUBERA_NO_SHELL_OPEN: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const chromeLogPath = path.join(os.tmpdir(), 'm9_agentdrpc_chrome.log');
  const chromeLog = fs.createWriteStream(chromeLogPath);
  chrome.stdout.pipe(chromeLog);
  chrome.stderr.pipe(chromeLog);
  const cds = [];
  let exitCode = 1;
  try {
    await waitDebug();
    await sleep(600);
    const tab = await (await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'})).json();
    await sleep(800);
    const ac = new Cdp(tab.webSocketDebuggerUrl);
    await ac.open();
    cds.push(ac);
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

    await ac.ev(`(() => {
      const el = document.getElementById('intent');
      el.value = ${JSON.stringify('RPC 并发测试任务：读取当前页面两次')};
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.getElementById('start').click();
      return true;
    })()`);
    const snap = await waitUi(ac, (s) => s.status === '已完成' || s.status.includes('失败'));
    const trace = snap ? snap.trace : [];
    const policyAllows = trace.filter((t) => t.kind === 'policy' && t.title === '策略层放行' &&
        t.detail.includes('decision=allow'));
    const policyDenies = trace.filter((t) => t.title.includes('策略层拒绝执行') ||
        t.title.includes('人工确认未通过'));
    const rpcErrors = trace.filter((t) => t.title.includes('策略层调用失败') ||
        t.detail.includes('timed out or failed reading agentd response'));
    const mockLines = fs.existsSync(mockLog) ? fs.readFileSync(mockLog, 'utf8').split('\n').filter(Boolean) : [];
    check('slow audit.query racing action.authorize no longer corrupts policy decisions',
          !!snap && snap.status === '已完成' &&
          policyAllows.length === 2 && policyDenies.length === 0 &&
          snap.conclusion.includes('RPC 串行完成。'),
          JSON.stringify({status: snap && snap.status,
                          allows: policyAllows.length,
                          denies: policyDenies.map((t) => t.detail),
                          conclusion: snap && snap.conclusion}));
    check('no agentd RPC failure surfaces in the task trace',
          rpcErrors.length === 0,
          JSON.stringify({errors: rpcErrors.map((t) => t.detail.slice(0, 80))}));
    check('mock agentd served both slow audit.query and policy authorize calls',
          mockLines.some((l) => l.startsWith('audit.query')) &&
          mockLines.filter((l) => l.startsWith('action.authorize')).length === 2,
          JSON.stringify({lines: mockLines.slice(0, 12)}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m9-agentdrpc-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    for (const c of cds) { try { c.close(); } catch (e) {} }
    try { chrome.kill(); } catch (e) {}
    site.close();
    llm.close();
    await sleep(700);
    for (const dir of [userDataDir, mockDir]) {
      if (process.env.ZSUBERA_KEEP_TMP) {
        log('kept dir:', dir);
      } else {
        try { fs.rmSync(dir, {recursive: true, force: true, maxRetries: 3}); } catch (e) {}
      }
    }
  }
  process.exit(exitCode);
}

main();
