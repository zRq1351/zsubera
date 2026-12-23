'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store, sha256Json, nowIso, ZERO_HASH } = require('../src/store');
const { searchWeb, normalizePageData, normalizeUrl } = require('../src/web');
const { AgentRunner, chatCompletion, parseFinal } = require('../src/agent');
const { AuditWriteError } = require('../src/agentd-client');

function makeHarness({ failAuditWrite = false, failTaskEvent = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-failure-'));
  const store = new Store(dir);
  const task = store.createTask('异常场景验证');
  const chain = [];
  const append = (taskId, actionId, type, risk, decision, result) => {
    const record = {
      seq: chain.length + 1,
      task_id: taskId,
      action_id: actionId,
      type,
      target: 'tab:1/frame:main',
      risk,
      decision,
      result,
      prev_hash: chain.length ? chain[chain.length - 1].hash : ZERO_HASH,
      recorded_at: nowIso()
    };
    record.hash = sha256Json(record);
    chain.push(record);
  };
  const agentd = {
    authorize: async (taskId, action) => {
      if (failAuditWrite) return { decision: 'deny', reason: 'audit_write_failed' };
      append(taskId, action.id, action.type, action.risk, 'allow', 'committed');
      return { decision: 'allow', reason: 'ok' };
    },
    auditQuery: async () => chain.slice(),
    taskEvent: async (taskId, event, reason) => {
      if (failTaskEvent) return { recorded: false, reason: 'audit_write_failed' };
      append(taskId, 'task-' + event, 'task_' + event, 'read', 'deny', event === 'cancel' ? 'aborted' : 'failed');
      return { recorded: true };
    }
  };
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  return { dir, store, task, agentd, chain, append, cleanup };
}

function withFetch(impl, fn) {
  const original = global.fetch;
  global.fetch = impl;
  return Promise.resolve().then(fn).finally(() => { global.fetch = original; });
}

function jsonResponse(status, body, contentType = 'application/json') {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    headers: { get: () => contentType }
  };
}

test('searchWeb fails closed on timeout and unreachable search backends', async () => {
  await withFetch(() => Promise.reject(Object.assign(new Error('aborted'), { name: 'TimeoutError' })), async () => {
    await assert.rejects(() => searchWeb('rust vs go'), (err) => /搜索服务不可用/.test(err.message) && /timeout/.test(err.message));
  });
  await withFetch(() => Promise.resolve(jsonResponse(503, 'unavailable', 'text/plain')), async () => {
    await assert.rejects(() => searchWeb('rust vs go'), (err) => /搜索服务不可用/.test(err.message) && /Bing HTTP 503/.test(err.message));
  });
});

test('toolSearch records failure step and terminal audit without crashing', async () => {
  const h = makeHarness();
  const emitted = [];
  const runner = new AgentRunner({
    store: h.store, task: h.task, settings: {},
    browser: null, agentd: h.agentd, emit: (t) => emitted.push(t.status)
  });
  try {
    await withFetch(() => Promise.resolve(jsonResponse(502, 'bad gateway', 'text/plain')), async () => {
      const result = await runner.toolSearch({ query: '不存在的搜索源' });
      assert.ok(result.error);
      assert.equal(h.task.steps[0].reason, 'search_failed');
      assert.equal(h.task.steps[0].decision, 'deny');
      assert.equal(h.chain.length, 2);
      assert.equal(h.chain[0].type, 'call_api');
      assert.equal(h.chain[1].type, 'task_error');
      assert.equal(h.chain[1].result, 'failed');
      assert.equal(h.chain[1].prev_hash, h.chain[0].hash);
      assert.equal(h.store.verifyChain(), true);
      assert.ok(emitted.length >= 1);
    });
  } finally {
    h.cleanup();
  }
});

test('page extraction normalizes malformed results and rejects invalid URLs', () => {
  assert.equal(normalizePageData(null, 'https://example.com/').text, '');
  assert.equal(normalizePageData(null, 'https://example.com/').title, 'https://example.com/');
  const partial = normalizePageData({ title: '标题', text: 123 }, 'https://example.com/');
  assert.equal(partial.title, '标题');
  assert.equal(partial.text, '123');
  assert.equal(normalizePageData({ url: null }, 'https://example.com/').url, 'https://example.com/');
  assert.throws(() => normalizeUrl('file:///c:/windows/win.ini'));
});

test('toolOpenUrl records open_failed on browser extraction error', async () => {
  const h = makeHarness();
  const runner = new AgentRunner({
    store: h.store, task: h.task, settings: {},
    browser: { open: async () => { throw new Error('渲染进程崩溃'); } },
    agentd: h.agentd, emit: () => {}
  });
  try {
    const result = await runner.toolOpenUrl({ url: 'https://example.com/broken' });
    assert.match(result.error, /渲染进程崩溃/);
    assert.equal(h.task.steps[0].reason, 'open_failed');
    assert.equal(h.chain.length, 2);
    assert.equal(h.chain[1].type, 'task_error');
    assert.equal(h.store.verifyChain(), true);
  } finally {
    h.cleanup();
  }
});

test('chatCompletion handles HTTP errors, malformed JSON, empty choices and timeout', async () => {
  const settings = { baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k', model: 'm' };
  const messages = [{ role: 'user', content: 'hi' }];
  await withFetch(() => Promise.resolve(jsonResponse(500, { error: { message: 'model overloaded' } })), async () => {
    await assert.rejects(() => chatCompletion(settings, messages), (err) => /500/.test(err.message) && /model overloaded/.test(err.message));
  });
  await withFetch(() => Promise.resolve(jsonResponse(200, '<html>not json</html>', 'text/html')), async () => {
    await assert.rejects(() => chatCompletion(settings, messages), (err) => /无法解析/.test(err.message));
  });
  await withFetch(() => Promise.resolve(jsonResponse(200, { choices: [] })), async () => {
    await assert.rejects(() => chatCompletion(settings, messages), (err) => /模型返回为空/.test(err.message));
  });
  await withFetch((_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  }), async () => {
    await assert.rejects(() => chatCompletion(settings, messages, null, 30), (err) => /模型请求超时/.test(err.message));
  });
});

test('AgentRunner survives invalid tool arguments and empty model content', async () => {
  const h = makeHarness();
  let calls = 0;
  let toolReply = '';
  const settings = { baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k', model: 'm', maxRounds: 4, temperature: 0.2 };
  await withFetch((_url, options) => {
    const payload = JSON.parse(options.body);
    const toolMsgs = payload.messages.filter((m) => m.role === 'tool');
    if (toolMsgs.length) toolReply = toolMsgs[0].content;
    calls += 1;
    if (calls === 1) {
      return Promise.resolve(jsonResponse(200, {
        choices: [{ message: { role: 'assistant', content: '', tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'web_search', arguments: '{broken json' } }
        ] } }]
      }));
    }
    return Promise.resolve(jsonResponse(200, {
      choices: [{ message: { role: 'assistant', content: '{"headline":"模型未给出结构化结论时的兜底","bullets":["一"],"confidence":0.5}' } }]
    }));
  }, async () => {
    const runner = new AgentRunner({
      store: h.store, task: h.task, settings,
      browser: null, agentd: h.agentd, emit: () => {}
    });
    await runner.run();
    assert.equal(h.task.status, 'done');
    assert.equal(calls, 2);
    assert.match(toolReply, /缺少 query/);
    assert.equal(parseFinal('{"headline":"兜底"}').headline, '兜底');
  });
  h.cleanup();
});

test('audit write failure blocks task before any tool executes', async () => {
  const h = makeHarness({ failAuditWrite: true });
  let modelCalls = 0;
  await withFetch(() => {
    modelCalls += 1;
    return Promise.resolve(jsonResponse(200, {
      choices: [{ message: { role: 'assistant', content: '', tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'web_search', arguments: '{"query":"test"}' } }
      ] } }]
    }));
  }, async () => {
    const runner = new AgentRunner({
      store: h.store, task: h.task,
      settings: { baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k', model: 'm', maxRounds: 3 },
      browser: null, agentd: h.agentd, emit: () => {}
    });
    await assert.rejects(() => runner.run(), (err) => err instanceof AuditWriteError);
    assert.equal(modelCalls, 1);
    assert.equal(h.chain.length, 0);
    assert.equal(h.task.audit_error, true);
    assert.equal(h.task.status, 'error');
    assert.match(h.task.conclusion.headline, /审计落盘失败/);
  });
  h.cleanup();
});

test('failed terminal audit event blocks task after search failure', async () => {
  const h = makeHarness({ failTaskEvent: true });
  let modelCalls = 0;
  await withFetch(() => { modelCalls += 1; return Promise.resolve(jsonResponse(503, 'down', 'text/plain')); }, async () => {
    const runner = new AgentRunner({
      store: h.store, task: h.task,
      settings: { baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k', model: 'm', maxRounds: 3 },
      browser: null, agentd: h.agentd, emit: () => {}
    });
    await assert.rejects(() => runner.run(), (err) => err instanceof AuditWriteError);
    assert.equal(modelCalls, 1);
    assert.equal(h.task.status, 'error');
    assert.equal(h.task.audit_error, true);
    assert.match(h.task.error, /AUDIT_WRITE_FAILED|审计落盘失败/);
    assert.match(h.task.conclusion.headline, /审计落盘失败/);
  });
  h.cleanup();
});

test('Store.save propagates disk write errors (no silent audit loss)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-diskfail-'));
  const store = new Store(dir);
  store.createTask('t');
  store.appendAudit({ task_id: 't', action_id: 'act-0001', type: 'call_api', target: 'q', risk: 'read', decision: 'allow', result: 'committed' });
  const originalSave = fs.writeFileSync;
  fs.writeFileSync = () => { throw new Error('ENOSPC: no space left on device'); };
  try {
    assert.throws(() => store.appendAudit({ task_id: 't', action_id: 'act-0002', type: 'call_api', target: 'q', risk: 'read', decision: 'allow', result: 'committed' }), /ENOSPC/);
    assert.equal(store.data.audit.length, 1); // failed durable write rolls back the in-memory append
  } finally {
    fs.writeFileSync = originalSave;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
