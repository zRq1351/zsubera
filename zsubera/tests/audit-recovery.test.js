'use strict';

// Authoritative (agentd/audit.jsonl) vs synchronized (data.json.audit) conflict recovery.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store, sha256Json, ZERO_HASH } = require('../src/store');

function makeAuthoritativeChain(count, taskId = 'task-auth') {
  const records = [];
  let prev = ZERO_HASH;
  for (let i = 1; i <= count; i += 1) {
    const rec = {
      seq: i,
      task_id: taskId,
      action_id: 'act-' + String(i).padStart(4, '0'),
      type: i % 2 ? 'call_api' : 'click',
      target: 'https://example.com/' + i,
      risk: i % 2 ? 'read' : 'write_cross_site',
      decision: i % 2 ? 'allow' : 'deny',
      result: i % 2 ? 'committed' : 'rejected',
      prev_hash: prev,
      recorded_at: '2026-12-23T00:00:0' + i + 'Z'
    };
    rec.hash = sha256Json(rec);
    prev = rec.hash;
    records.push(rec);
  }
  return records;
}

function writeAuthoritative(auditFile, records) {
  fs.mkdirSync(path.dirname(auditFile), { recursive: true });
  fs.writeFileSync(auditFile, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-recover-'));
  const store = new Store(dir);
  const auditFile = path.join(dir, 'agentd', 'audit.jsonl');
  return {
    dir,
    store,
    auditFile,
    cleanup() { fs.rmSync(dir, { recursive: true, force: true }); }
  };
}

test('reconcile recovers when synchronized copy is tampered but authoritative chain is intact', () => {
  const ctx = setup();
  try {
    const authoritative = makeAuthoritativeChain(3);
    writeAuthoritative(ctx.auditFile, authoritative);
    const stale = authoritative.slice(0, 2).map((r) => ({ ...r }));
    stale[1].decision = 'allow'; // tampered display copy
    ctx.store.data.audit = stale;
    ctx.store.save();

    const result = ctx.store.reconcileAuditFromAuthoritative(ctx.auditFile);
    assert.equal(result.recovered, true);
    assert.equal(result.authoritative, 3);
    assert.equal(result.local, 2);
    assert.deepEqual(ctx.store.data.audit.map((r) => r.hash), authoritative.map((r) => r.hash));
    assert.equal(ctx.store.verifyChain(), true);

    const reopened = new Store(ctx.dir);
    assert.equal(reopened.verifyChain(), true);
    assert.equal(reopened.data.audit.length, 3);
    assert.equal(reopened.auditFor('task-auth').length, 3);
  } finally {
    ctx.cleanup();
  }
});

test('reconcile recovers when synchronized copy is missing authoritative records', () => {
  const ctx = setup();
  try {
    const authoritative = makeAuthoritativeChain(4, 'task-a');
    writeAuthoritative(ctx.auditFile, authoritative);
    ctx.store.data.audit = [];
    ctx.store.save();

    const result = ctx.store.reconcileAuditFromAuthoritative(ctx.auditFile);
    assert.equal(result.recovered, true);
    assert.equal(result.authoritative, 4);
    assert.equal(result.local, 0);
    assert.equal(ctx.store.verifyChain(), true);
    assert.equal(ctx.store.auditPayload('task-a').records.length, 4);
  } finally {
    ctx.cleanup();
  }
});

test('reconcile is a no-op when synchronized copy already matches authoritative chain', () => {
  const ctx = setup();
  try {
    const authoritative = makeAuthoritativeChain(2);
    writeAuthoritative(ctx.auditFile, authoritative);
    ctx.store.data.audit = authoritative.map((r) => ({ ...r }));
    ctx.store.save();

    const result = ctx.store.reconcileAuditFromAuthoritative(ctx.auditFile);
    assert.equal(result.recovered, false);
    assert.equal(result.authoritative, 2);
    assert.equal(result.local, 2);
    assert.equal(ctx.store.verifyChain(), true);
  } finally {
    ctx.cleanup();
  }
});

test('reconcile fails closed when authoritative chain is tampered', () => {
  const ctx = setup();
  try {
    const authoritative = makeAuthoritativeChain(3);
    authoritative[1].target = 'https://tampered.example/';
    writeAuthoritative(ctx.auditFile, authoritative);
    const original = authoritative.slice(0, 1).map((r) => ({ ...r }));
    ctx.store.data.audit = original;
    ctx.store.save();

    assert.throws(
      () => ctx.store.reconcileAuditFromAuthoritative(ctx.auditFile),
      /权威审计链损坏/
    );
    assert.deepEqual(ctx.store.data.audit.map((r) => r.hash), original.map((r) => r.hash));
    assert.equal(ctx.store.verifyChain(), true);
  } finally {
    ctx.cleanup();
  }
});

test('reconcile fails closed when authoritative audit file is missing or unreadable', () => {
  const ctx = setup();
  try {
    assert.throws(
      () => ctx.store.reconcileAuditFromAuthoritative(ctx.auditFile),
      /权威审计链不可读/
    );
    fs.mkdirSync(path.dirname(ctx.auditFile), { recursive: true });
    fs.writeFileSync(ctx.auditFile, '{not-json}\n', 'utf8');
    assert.throws(
      () => ctx.store.reconcileAuditFromAuthoritative(ctx.auditFile),
      /权威审计链不可读/
    );
  } finally {
    ctx.cleanup();
  }
});
