'use strict';

// Minimal end-to-end integration test against the real Electron app + Rust agentd:
// launch -> configure model -> execute task -> confirm -> export audit.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const electronBinary = require('electron');
const canRun = process.platform === 'win32' && fs.existsSync(electronBinary);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startFakeProvider() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (!req.url.includes('/chat/completions')) {
        res.writeHead(404); res.end('not found'); return;
      }
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        let payload = {};
        try { payload = JSON.parse(body); } catch (err) {}
        const toolCount = (payload.messages || []).filter((m) => m.role === 'tool').length;
        let message;
        if (toolCount === 0) {
          message = {
            role: 'assistant', content: '',
            tool_calls: [{
              id: 'call_manual', type: 'function',
              function: {
                name: 'request_manual_action',
                arguments: JSON.stringify({
                  title: '填写并提交表单',
                  summary: '提交联系信息',
                  url: 'https://example.com',
                  impact: '向第三方页面发送数据，需你本人确认'
                })
              }
            }]
          };
        } else {
          message = {
            role: 'assistant',
            content: JSON.stringify({
              headline: '集成验证：写操作已交由人工确认并写入审计链',
              bullets: ['agentd 统一裁决动作与确认', '审计链落盘并可导出'],
              confidence: 0.95
            })
          };
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'fake', object: 'chat.completion', model: payload.model || 'fake',
          choices: [{ index: 0, message, finish_reason: 'stop' }]
        }));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function launchApp(dataDir, cdpPort) {
  const env = { ...process.env, ZSUBERA_DATA_DIR: dataDir };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const child = spawn(electronBinary, ['.', '--remote-debugging-port=' + cdpPort], {
    cwd: path.resolve(__dirname, '..'),
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stderr = '';
  if (child.stderr) child.stderr.on('data', (c) => { stderr = (stderr + String(c)).slice(-3000); });
  const deadline = Date.now() + 25000;
  let targets = null;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error('Electron 提前退出：' + stderr);
    try {
      targets = await (await fetch('http://127.0.0.1:' + cdpPort + '/json')).json();
      if (targets.some((t) => t.type === 'page' && /index\.html/.test(t.url))) break;
    } catch (err) {}
    await sleep(250);
  }
  if (!targets) throw new Error('CDP 未就绪：' + stderr);
  const page = targets.find((t) => t.type === 'page' && /index\.html/.test(t.url));
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  };
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const call = (method, params = {}) => new Promise((resolve) => {
    const id = ++seq;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
  await call('Runtime.enable');
  const evaluate = async (expression) => {
    const r = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.result && r.result.exceptionDetails) {
      const ex = r.result.exceptionDetails.exception || r.result.exceptionDetails;
      const err = new Error(ex.description || ex.value || r.result.exceptionDetails.text);
      err.cdp = true;
      throw err;
    }
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  return {
    child,
    evaluate,
    close() {
      try { ws.close(); } catch (err) {}
      try {
        if (process.platform === 'win32') spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
        else child.kill();
      } catch (err) {}
    }
  };
}

async function waitForTaskStatus(evaluate, taskId, expected, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await evaluate('window.zsubera.getState()');
    const task = (state.tasks || []).find((t) => t.id === taskId);
    if (task && task.status === expected) return { state, task };
    await sleep(250);
  }
  throw new Error('等待任务状态 ' + expected + ' 超时');
}

test('minimal integration: launch, configure, execute, confirm, export audit', { skip: !canRun }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-e2e-'));
  const provider = await startFakeProvider();
  const port = 8790 + Math.floor(Math.random() * 500);
  let app = null;
  try {
    app = await launchApp(dir, port);
    const info = await app.evaluate('window.zsubera.appInfo()');
    assert.equal(info.agentd_ok, true);
    assert.equal(info.agentd_protocol, '0.1');
    assert.ok(info.chromium);

    const baseUrl = 'http://127.0.0.1:' + provider.address().port + '/v1';
    const saved = await app.evaluate(`window.zsubera.saveSettings(${JSON.stringify({
      baseUrl, apiKey: 'integration-key', model: 'fake-model', maxRounds: 6, temperature: 0.2
    })})`);
    assert.equal(saved.baseUrl, baseUrl);
    assert.equal(saved.model, 'fake-model');

    const task = await app.evaluate("window.zsubera.startTask('帮我提交联系表单')");
    assert.ok(task.id);
    const waiting = await waitForTaskStatus(app.evaluate, task.id, 'awaiting_confirm');
    assert.ok(waiting.task.pending && waiting.task.pending.confirmation_id);
    assert.equal(waiting.task.pending.action.risk, 'write_cross_site');
    assert.equal(waiting.state.agentd_ok, true);

    const confirmed = await app.evaluate(`window.zsubera.confirmTask(${JSON.stringify(task.id)}, true)`);
    assert.equal(confirmed.status, 'done');

    const exported = await app.evaluate(`window.zsubera.exportAuditData(${JSON.stringify(task.id)})`);
    assert.equal(exported.product, 'Zsubera');
    assert.equal(exported.chain_ok, true);
    assert.ok(exported.records.length >= 1);
    const allow = exported.records.find((r) => r.decision === 'allow' && r.consent);
    assert.ok(allow, 'approved confirmation must be audited with consent');
    assert.equal(allow.consent.by, 'user');
    assert.equal(allow.consent.preview_hash.length, 64);
    assert.equal(exported.records[0].prev_hash, '0'.repeat(64));

    const auditFile = path.join(dir, 'agentd', 'audit.jsonl');
    const lines = fs.readFileSync(auditFile, 'utf8').trim().split('\n');
    assert.equal(lines.length, exported.records.length);
    assert.equal(JSON.parse(lines[lines.length - 1]).hash, exported.records[exported.records.length - 1].hash);
  } finally {
    if (app) app.close();
    await new Promise((resolve) => provider.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('agentd fail-closed: tampered audit file blocks task startup', { skip: !canRun }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-e2e-fail-'));
  const provider = await startFakeProvider();
  const port = 8790 + 500 + Math.floor(Math.random() * 500);
  let app = null;
  try {
    app = await launchApp(dir, port);
    const info = await app.evaluate('window.zsubera.appInfo()');
    assert.equal(info.agentd_ok, true);
    const baseUrl = 'http://127.0.0.1:' + provider.address().port + '/v1';
    const saved2 = await app.evaluate(`window.zsubera.saveSettings(${JSON.stringify({
      baseUrl, apiKey: 'integration-key', model: 'fake-model', maxRounds: 6, temperature: 0.2
    })})`);
    assert.equal(saved2.apiKey, 'integration-key');
    const task = await app.evaluate("window.zsubera.startTask('写操作已篡改审计')");
    await waitForTaskStatus(app.evaluate, task.id, 'awaiting_confirm');
    await app.evaluate(`window.zsubera.confirmTask(${JSON.stringify(task.id)}, true)`);
    await waitForTaskStatus(app.evaluate, task.id, 'done');
    app.close();
    app = null;
    await sleep(600);

    const auditFile = path.join(dir, 'agentd', 'audit.jsonl');
    const original = fs.readFileSync(auditFile, 'utf8');
    assert.ok(original.includes('committed'));
    fs.writeFileSync(auditFile, original.replace('committed', 'rejected'));

    app = await launchApp(dir, port + 1);
    const blocked = await app.evaluate('window.zsubera.getState()');
    assert.equal(blocked.agentd_ok, false);
    assert.match(blocked.agentd_error || '', /audit|chain|agentd/i);
    await assert.rejects(
      () => app.evaluate("window.zsubera.startTask('审计损坏后不应执行')"),
      (err) => /agentd|审计/i.test(err.message)
    );
    const state = await app.evaluate('window.zsubera.getState()');
    assert.equal(state.tasks.filter((t) => t.intent === '审计损坏后不应执行').length, 0);
  } finally {
    if (app) app.close();
    await new Promise((resolve) => provider.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
