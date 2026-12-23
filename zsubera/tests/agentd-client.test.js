'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  AgentdClient,
  AgentdUnavailableError,
  resolveAgentdBinary,
  resolvePolicyFile,
  buildAction,
  parseAmount,
  PROTOCOL_VERSION
} = require('../src/agentd-client');

const binary = resolveAgentdBinary();
const canRun = process.platform === 'win32' && !!binary;

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-agentd-'));
}

async function withClient(fn) {
  const dir = tempDir();
  const client = await AgentdClient.start({ dataDir: dir, binary });
  try {
    return await fn(client, dir);
  } finally {
    client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('buildAction maps tools to agentd v0.1 action schema', () => {
  const search = buildAction({ tool: 'web_search', args: { query: 'rust' }, stepSeq: 1 });
  assert.equal(search.type, 'call_api');
  assert.equal(search.risk, 'read');
  const open = buildAction({ tool: 'open_url', args: { url: 'https://example.com' }, stepSeq: 2 });
  assert.equal(open.type, 'navigate');
  assert.equal(open.risk, 'read');
  const manual = buildAction({
    tool: 'request_manual_action',
    args: { title: '提交订单', summary: '购买商品', impact: '金额 ¥299' },
    stepSeq: 3,
    riskInfo: { risk: 'funds_identity' },
    fields: ['动作：提交订单', '影响：金额 ¥299'],
    amount: parseAmount('金额 ¥299'),
    currency: 'CNY'
  });
  assert.equal(manual.type, 'click');
  assert.equal(manual.risk, 'funds_identity');
  assert.equal(manual.preview.amount, 299);
  assert.equal(manual.preview.currency, 'CNY');
  assert.ok(manual.target.selector);
  assert.equal(parseAmount('支付 1,280.50 元'), 1280.5);
  assert.equal(parseAmount('无需付款'), null);
});

test('agentd client authorizes, confirms and persists audit to disk', { skip: !canRun }, async () => {
  await withClient(async (client, dir) => {
    assert.equal(PROTOCOL_VERSION, '0.1');
    const session = await client.handshake('task-1', 'prof-1');
    assert.ok(session.session_id);
    const read = await client.authorize('task-1', buildAction({ tool: 'web_search', args: { query: 'rust' }, stepSeq: 1 }));
    assert.equal(read.decision, 'allow');
    const write = await client.authorize('task-1', buildAction({
      tool: 'request_manual_action',
      args: { title: '填写表单', summary: '提交联系信息', impact: '向第三方页面发送数据' },
      stepSeq: 2,
      riskInfo: { risk: 'write_cross_site' },
      fields: ['动作：填写表单', '影响：向第三方页面发送数据']
    }));
    assert.equal(write.decision, 'confirm');
    assert.ok(write.preview_id);
    const preview = await client.previewGet(write.preview_id);
    assert.ok(Array.isArray(preview.preview.fields));
    const resolved = await client.resolveConfirmation('task-1', write.preview_id, true);
    assert.equal(resolved.decision, 'allow');
    assert.ok(resolved.consent_id.startsWith('consent-'));
    const records = await client.auditQuery('task-1');
    assert.equal(records.length, 2);
    assert.equal(records[0].seq, 1);
    assert.equal(records[1].seq, 2);
    assert.equal(records[1].consent.by, 'user');
    assert.equal(records[1].consent.preview_hash.length, 64);
    assert.equal(records[1].prev_hash, records[0].hash);
    const auditFile = path.join(dir, 'agentd', 'audit.jsonl');
    assert.ok(fs.existsSync(auditFile));
    const lines = fs.readFileSync(auditFile, 'utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[1]).hash, records[1].hash);
  });
});

test('agentd client records terminal events and isolates sessions', { skip: !canRun }, async () => {
  await withClient(async (client) => {
    await client.handshake('task-a', 'prof-a');
    await client.handshake('task-b', 'prof-b');
    const a = await client.authorize('task-a', buildAction({ tool: 'open_url', args: { url: 'https://example.com' }, stepSeq: 1 }));
    assert.equal(a.decision, 'allow');
    await assert.rejects(() => client.authorize('task-c', buildAction({ tool: 'open_url', args: { url: 'https://example.com' }, stepSeq: 1 })), (err) => err.rpcCode === -32003);
    const event = await client.taskEvent('task-b', 'cancel', 'user_cancelled');
    assert.equal(event.recorded, true);
    const records = [...await client.auditQuery('task-a'), ...await client.auditQuery('task-b')].sort((x, y) => x.seq - y.seq);
    assert.equal(records.length, 2);
    assert.equal(records[0].task_id, 'task-a');
    assert.equal(records[1].task_id, 'task-b');
    assert.equal(records[1].type, 'task_cancel');
    assert.equal(records[1].prev_hash, records[0].hash);
  });
});

test('agentd refuses to start when existing audit chain is tampered', { skip: !canRun }, async () => {
  const dir = tempDir();
  try {
    const first = await AgentdClient.start({ dataDir: dir, binary });
    await first.handshake('task-x', 'prof-x');
    await first.authorize('task-x', buildAction({ tool: 'web_search', args: { query: 'q' }, stepSeq: 1 }));
    first.close();
    const file = path.join(dir, 'agentd', 'audit.jsonl');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('committed', 'rejected'));
    await assert.rejects(() => AgentdClient.start({ dataDir: dir, binary }), (err) => err instanceof AgentdUnavailableError);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('agentd startup fails closed on invalid binary or missing formal policy', { skip: !canRun }, async () => {
  const dir = tempDir();
  try {
    const badBinary = process.platform === 'win32' ? 'C:\\Windows\\System32\\cmd.exe' : '/bin/false';
    await assert.rejects(
      () => AgentdClient.start({ dataDir: dir, binary: badBinary, connectTimeoutMs: 2000 }),
      (err) => err instanceof AgentdUnavailableError
    );
    await assert.rejects(
      () => AgentdClient.start({ dataDir: dir, binary, policyFile: path.join(dir, 'no-such-policy.toml') }),
      (err) => err instanceof AgentdUnavailableError
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sidecar crash notifies owner and blocks authorization', { skip: !canRun }, async () => {
  const dir = tempDir();
  let closeReason = null;
  const client = await AgentdClient.start({
    dataDir: dir,
    binary,
    onUnexpectedClose: (reason) => { closeReason = reason; }
  });
  try {
    await client.handshake('task-crash', 'prof-crash');
    client.child.kill();
    const deadline = Date.now() + 4000;
    while (!closeReason && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.match(closeReason || '', /意外退出|断开|错误/);
    await assert.rejects(
      () => client.authorize('task-crash', buildAction({ tool: 'web_search', args: { query: 'q' }, stepSeq: 1 })),
      (err) => err instanceof AgentdUnavailableError
    );
  } finally {
    client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('formal policy.toml 500 CNY limit is enforced by agentd', { skip: !canRun }, async () => {
  const policyFile = resolvePolicyFile();
  assert.ok(fs.existsSync(policyFile), 'formal policy.toml must exist at workspace root');
  assert.match(fs.readFileSync(policyFile, 'utf8'), /max_single_amount_cny\s*=\s*500/);
  const dir = tempDir();
  const client = await AgentdClient.start({ dataDir: dir, binary, policyFile });
  try {
    await client.handshake('task-policy', 'prof-policy');
    const over = await client.authorize('task-policy', buildAction({
      tool: 'request_manual_action',
      args: { title: '支付订单', summary: '付款 800 元', impact: '金额 ¥800' },
      stepSeq: 1,
      riskInfo: { risk: 'funds_identity' },
      fields: ['动作：支付订单', '影响：金额 ¥800'],
      amount: 800,
      currency: 'CNY'
    }));
    assert.equal(over.decision, 'deny');
    assert.equal(over.reason, 'amount_exceeds_limit');
    const within = await client.authorize('task-policy', buildAction({
      tool: 'request_manual_action',
      args: { title: '支付订单', summary: '付款 400 元', impact: '金额 ¥400' },
      stepSeq: 2,
      riskInfo: { risk: 'funds_identity' },
      fields: ['动作：支付订单', '影响：金额 ¥400'],
      amount: 400,
      currency: 'CNY'
    }));
    assert.equal(within.decision, 'confirm');
  } finally {
    client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
