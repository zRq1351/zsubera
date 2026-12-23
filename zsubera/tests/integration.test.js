'use strict';

// End-to-end integration against the real Electron app + Rust agentd:
// launch -> configure model -> execute task -> confirm/reject -> audit export,
// plus fail-closed scenarios (tampered audit, sync copy conflict, sidecar crash, startup failure).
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
let portSeed = 8790;
function nextPort() {
  portSeed += 13;
  return portSeed + Math.floor(Math.random() * 8);
}

function startFakeProvider(manualArgs = {
  title: '填写并提交表单',
  summary: '提交联系信息',
  url: 'https://example.com',
  impact: '向第三方页面发送数据，需你本人确认'
}) {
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
                arguments: JSON.stringify(manualArgs)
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

async function launchApp(dataDir, cdpPort, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv, ZSUBERA_DATA_DIR: dataDir };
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

async function waitForState(evaluate, predicate, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await evaluate('window.zsubera.getState()');
    if (predicate(state)) return state;
    await sleep(150);
  }
  throw new Error('等待应用状态超时');
}

async function configureAndStart(app, provider, intent = '帮我提交联系表单') {
  const baseUrl = 'http://127.0.0.1:' + provider.address().port + '/v1';
  const saved = await app.evaluate(`window.zsubera.saveSettings(${JSON.stringify({
    baseUrl, apiKey: 'integration-key', model: 'fake-model', maxRounds: 6, temperature: 0.2
  })})`);
  assert.equal(saved.baseUrl, baseUrl);
  return app.evaluate(`window.zsubera.startTask(${JSON.stringify(intent)})`);
}

test('minimal integration: launch, configure, execute, confirm, export audit', { skip: !canRun }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-e2e-'));
  const provider = await startFakeProvider();
  let app = null;
  try {
    app = await launchApp(dir, nextPort());
    const info = await app.evaluate('window.zsubera.appInfo()');
    assert.equal(info.agentd_ok, true);
    assert.equal(info.agentd_protocol, '0.1');
    assert.ok(info.chromium);
    assert.ok(fs.existsSync(info.policy_file));
    assert.match(fs.readFileSync(info.policy_file, 'utf8'), /max_single_amount_cny\s*=\s*500/);

    const task = await configureAndStart(app, provider);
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

test('rejected confirmation is audited and aborts without executing the action', { skip: !canRun }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-e2e-reject-'));
  const provider = await startFakeProvider();
  let app = null;
  try {
    app = await launchApp(dir, nextPort());
    const task = await configureAndStart(app, provider, '拒绝这个写操作');
    await waitForTaskStatus(app.evaluate, task.id, 'awaiting_confirm');
    const rejected = await app.evaluate(`window.zsubera.confirmTask(${JSON.stringify(task.id)}, false)`);
    assert.equal(rejected.status, 'aborted');
    assert.match(rejected.conclusion.headline, /已中止/);
    assert.equal(rejected.pending, null);
    assert.equal(rejected.open_url, null);

    const exported = await app.evaluate(`window.zsubera.exportAuditData(${JSON.stringify(task.id)})`);
    assert.equal(exported.chain_ok, true);
    const last = exported.records[exported.records.length - 1];
    assert.equal(last.decision, 'deny');
    assert.equal(last.result, 'rejected');
    assert.equal(last.consent.by, 'user');
    assert.equal(last.consent.preview_hash.length, 64);

    const lines = fs.readFileSync(path.join(dir, 'agentd', 'audit.jsonl'), 'utf8').trim().split('\n');
    assert.equal(lines.length, exported.records.length);
    assert.equal(JSON.parse(lines[lines.length - 1]).hash, last.hash);
  } finally {
    if (app) app.close();
    await new Promise((resolve) => provider.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('formal policy.toml is enforced by agentd (500 CNY limit)', { skip: !canRun }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-e2e-policy-'));
  const provider = await startFakeProvider({
    title: '支付并提交订单',
    summary: '提交订单并付款',
    url: 'https://example.com',
    impact: '订单金额 ¥800，需你本人确认'
  });
  let app = null;
  try {
    app = await launchApp(dir, nextPort());
    const task = await configureAndStart(app, provider, '帮我下单付款 800 元');
    await waitForTaskStatus(app.evaluate, task.id, 'done');
    const exported = await app.evaluate(`window.zsubera.exportAuditData(${JSON.stringify(task.id)})`);
    assert.equal(exported.chain_ok, true);
    assert.ok(exported.records.some((r) => r.decision === 'deny' && r.risk === 'funds_identity'));
    const state = await app.evaluate('window.zsubera.getState()');
    const doneTask = state.tasks.find((t) => t.id === task.id);
    assert.equal(doneTask.pending, null, 'over-limit action must not raise a confirmation card');
    assert.ok(doneTask.steps.some((s) => s.reason === 'amount_exceeds_limit'));
  } finally {
    if (app) app.close();
    await new Promise((resolve) => provider.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sync audit copy conflict recovers from authoritative chain on restart', { skip: !canRun }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-e2e-sync-'));
  const provider = await startFakeProvider();
  const port = nextPort();
  let app = null;
  try {
    app = await launchApp(dir, port);
    const task = await configureAndStart(app, provider, '生成权威审计链');
    await waitForTaskStatus(app.evaluate, task.id, 'awaiting_confirm');
    await app.evaluate(`window.zsubera.confirmTask(${JSON.stringify(task.id)}, true)`);
    await waitForTaskStatus(app.evaluate, task.id, 'done');
    app.close();
    app = null;
    await sleep(600);

    const authoritative = fs.readFileSync(path.join(dir, 'agentd', 'audit.jsonl'), 'utf8').trim().split('\n');
    assert.ok(authoritative.length >= 1);

    // Corrupt the synchronized display copy: drop the last record and tamper another.
    const dataFile = path.join(dir, 'data.json');
    const data = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    data.audit = data.audit.slice(0, -1);
    if (data.audit[0]) data.audit[0].decision = 'deny';
    fs.writeFileSync(dataFile, JSON.stringify(data, null, 2), 'utf8');

    app = await launchApp(dir, port + 3);
    const state = await app.evaluate('window.zsubera.getState()');
    assert.equal(state.agentd_ok, true);
    assert.equal(state.chain_ok, true);
    assert.equal(state.audit_count, authoritative.length);
    const exported = await app.evaluate(`window.zsubera.exportAuditData(${JSON.stringify(task.id)})`);
    assert.equal(exported.chain_ok, true);
    assert.equal(exported.records.length, authoritative.length);
    assert.equal(exported.records[exported.records.length - 1].hash, JSON.parse(authoritative[authoritative.length - 1]).hash);
  } finally {
    if (app) app.close();
    await new Promise((resolve) => provider.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('agentd fail-closed: tampered audit file blocks task startup', { skip: !canRun }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-e2e-fail-'));
  const provider = await startFakeProvider();
  const port = nextPort();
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

    app = await launchApp(dir, port + 3);
    const blocked = await app.evaluate('window.zsubera.getState()');
    assert.equal(blocked.agentd_ok, false);
    assert.match(blocked.agentd_error || '', /audit|chain|agentd|审计/i);
    await app.evaluate("window.zsubera.saveSettings({ apiKey: '' })");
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

test('sidecar crash fail-closed: killed agentd process blocks new tasks', { skip: !canRun }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-e2e-crash-'));
  const provider = await startFakeProvider();
  let app = null;
  try {
    app = await launchApp(dir, nextPort());
    const info = await app.evaluate('window.zsubera.appInfo()');
    assert.equal(info.agentd_ok, true);
    assert.ok(info.agentd_pid > 0);
    await configureAndStart(app, provider, '崩溃前准备');

    process.kill(info.agentd_pid);
    const afterCrash = await waitForState(app.evaluate, (s) => s.agentd_ok === false);
    assert.match(afterCrash.agentd_error || '', /agentd|意外退出|断开/i);
    await assert.rejects(
      () => app.evaluate("window.zsubera.startTask('sidecar 崩溃后不应执行')"),
      (err) => /agentd|审计/i.test(err.message)
    );
    const state = await app.evaluate('window.zsubera.getState()');
    assert.equal(state.tasks.filter((t) => t.intent === 'sidecar 崩溃后不应执行').length, 0);
  } finally {
    if (app) app.close();
    await new Promise((resolve) => provider.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('startup failure: invalid agentd binary blocks tasks', { skip: !canRun }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-e2e-startfail-'));
  const provider = await startFakeProvider();
  const badBinary = 'C:\\Windows\\System32\\cmd.exe';
  let app = null;
  try {
    app = await launchApp(dir, nextPort(), { ZSUBERA_AGENTD_BIN: badBinary });
    const state = await app.evaluate('window.zsubera.getState()');
    assert.equal(state.agentd_ok, false);
    assert.match(state.agentd_error || '', /agentd|策略服务|健康检查/i);
    const baseUrl = 'http://127.0.0.1:' + provider.address().port + '/v1';
    await app.evaluate(`window.zsubera.saveSettings(${JSON.stringify({
      baseUrl, apiKey: 'integration-key', model: 'fake-model'
    })})`);
    await assert.rejects(
      () => app.evaluate("window.zsubera.startTask('启动失败后不应执行')"),
      (err) => /agentd|审计/i.test(err.message)
    );
    const after = await app.evaluate('window.zsubera.getState()');
    assert.equal(after.tasks.filter((t) => t.intent === '启动失败后不应执行').length, 0);
  } finally {
    if (app) app.close();
    await new Promise((resolve) => provider.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
