'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store, canonicalJson, sha256Json, ZERO_HASH } = require('../src/store');
const { normalizeUrl, parseBing, parseDuckDuckGo } = require('../src/web');
const { parseFinal, riskForManualAction } = require('../src/agent');

test('canonicalJson sorts keys and is deterministic', () => {
  const a = sha256Json({ b: 1, a: [true, 'x'] });
  const b = sha256Json({ a: [true, 'x'], b: 1 });
  assert.equal(a, b);
  assert.equal(canonicalJson({ z: 1, a: 2 }), '{"a":2,"z":1}');
});

test('store appends hash chain and tampering is detected', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-test-'));
  const store = new Store(dir);
  const task = store.createTask('test task');
  store.appendAudit({ task_id: task.id, action_id: 'act-0001', type: 'web_search', target: 'q', risk: 'read', decision: 'allow', result: 'committed' });
  store.appendAudit({ task_id: task.id, action_id: 'act-0002', type: 'open_url', target: 'https://example.com', risk: 'read', decision: 'allow', result: 'committed' });
  assert.equal(store.verifyChain(), true);
  assert.equal(store.data.audit[0].prev_hash, ZERO_HASH);
  assert.equal(store.data.audit[1].prev_hash, store.data.audit[0].hash);
  store.data.audit[1].decision = 'deny';
  assert.equal(store.verifyChain(), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('store persists tasks and settings across reopen', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-test-'));
  const store = new Store(dir);
  store.saveSettings({ apiKey: 'sk-test', model: 'demo-model', maxRounds: 99, temperature: -1 });
  const saved = store.getSettings();
  assert.equal(saved.apiKey, 'sk-test');
  assert.equal(saved.maxRounds, 12);
  assert.equal(saved.temperature, 0);
  store.createTask('persisted task');
  const again = new Store(dir);
  assert.equal(again.listTasks().length, 1);
  assert.equal(again.listTasks()[0].intent, 'persisted task');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('normalizeUrl adds scheme and rejects non-http schemes', () => {
  assert.equal(normalizeUrl('example.com'), 'https://example.com/');
  assert.throws(() => normalizeUrl('file:///c:/secret.txt'));
  assert.throws(() => normalizeUrl('javascript:alert(1)'));
});

test('search result parsers extract title, url and snippet', () => {
  const bing = '<li class="b_algo"><h2><a href="https://example.com/a">Hello <b>World</b></a></h2><p>Snippet &amp; more</p></li>';
  const parsed = parseBing(bing, 3);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].url, 'https://example.com/a');
  assert.equal(parsed[0].title, 'Hello World');
  assert.equal(parsed[0].snippet, 'Snippet & more');

  const ddg = '<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fx">DDG title</a><a class="result__snippet">DDG snippet</a>';
  const parsed2 = parseDuckDuckGo(ddg, 3);
  assert.equal(parsed2.length, 1);
  assert.equal(parsed2[0].url, 'https://example.org/x');
  assert.equal(parsed2[0].title, 'DDG title');
});

test('parseFinal handles structured JSON and plain text', () => {
  const parsed = parseFinal('{"headline":"结论","bullets":["一","二"],"confidence":0.9}\n\n来源：example');
  assert.equal(parsed.headline, '结论');
  assert.deepEqual(parsed.bullets, ['一', '二']);
  assert.equal(parsed.confidence, 0.9);
  const plain = parseFinal('第一行结论\n- 要点 A\n- 要点 B');
  assert.equal(plain.headline, '第一行结论');
  assert.equal(plain.bullets.length, 2);
});

test('manual actions are risk-classified deterministically', () => {
  assert.equal(riskForManualAction({ title: '提交订单', impact: '金额 ¥299' }).risk, 'funds_identity');
  assert.equal(riskForManualAction({ title: '填写联系表单', impact: '发送消息给客服' }).risk, 'write_cross_site');
});

test('store codec encrypts API key at rest and migrates legacy plaintext', () => {
  const codec = {
    available: true,
    encrypt: (text) => 'enc:' + Buffer.from(String(text), 'utf8').toString('base64'),
    decrypt: (value) => Buffer.from(String(value).slice(4), 'base64').toString('utf8')
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-codec-'));
  const store = new Store(dir, codec);
  store.saveSettings({ apiKey: 'sk-secret' });
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'data.json'), 'utf8'));
  assert.equal(raw.settings.apiKey, undefined);
  assert.ok(raw.settings.apiKeyEnc.startsWith('enc:'));
  assert.equal(store.getSettings().apiKey, 'sk-secret');

  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-legacy-'));
  fs.writeFileSync(path.join(dir2, 'data.json'), JSON.stringify({ settings: { apiKey: 'legacy-key' }, tasks: [], audit: [] }));
  const legacy = new Store(dir2, codec);
  const raw2 = JSON.parse(fs.readFileSync(path.join(dir2, 'data.json'), 'utf8'));
  assert.equal(raw2.settings.apiKey, undefined);
  assert.equal(legacy.getSettings().apiKey, 'legacy-key');

  // Reopening an encrypted store must preserve apiKeyEnc, not clear it.
  const reopened = new Store(dir, codec);
  assert.equal(reopened.getSettings().apiKey, 'sk-secret');
  const rawAgain = JSON.parse(fs.readFileSync(path.join(dir, 'data.json'), 'utf8'));
  assert.ok(rawAgain.settings.apiKeyEnc.startsWith('enc:'));

  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(dir2, { recursive: true, force: true });
});

test('store clearHistory keeps settings and empties tasks/audit', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-clear-'));
  const store = new Store(dir);
  store.saveSettings({ apiKey: 'k' });
  store.createTask('task');
  store.appendAudit({ task_id: 't', action_id: 'a', type: 'web_search', target: 'q', risk: 'read', decision: 'allow', result: 'committed' });
  store.clearHistory();
  assert.equal(store.listTasks().length, 0);
  assert.equal(store.data.audit.length, 0);
  assert.equal(store.getSettings().apiKey, 'k');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('chatCompletion maps cancel signal to CANCELLED error', async () => {
  const { chatCompletion } = require('../src/agent');
  const original = global.fetch;
  global.fetch = (_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener('abort', () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    });
  });
  try {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(
      () => chatCompletion({ baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'm' }, [{ role: 'user', content: 'hi' }], null, 5000, controller.signal),
      (err) => err.code === 'CANCELLED'
    );
  } finally {
    global.fetch = original;
  }
});
