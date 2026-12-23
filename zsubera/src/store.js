'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ZERO_HASH = '0'.repeat(64);

const DEFAULT_SETTINGS = {
  baseUrl: 'https://api.deepseek.com/v1',
  apiKey: '',
  model: 'deepseek-chat',
  maxRounds: 6,
  temperature: 0.2
};

function canonicalJson(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return JSON.stringify(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
  }
  return JSON.stringify(String(value));
}

function sha256Json(value) {
  return crypto.createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

function nowIso() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

class Store {
  constructor(dataDir, codec = null) {
    this.dir = dataDir;
    this.codec = codec;
    this.file = path.join(dataDir, 'data.json');
    this.data = { settings: { ...DEFAULT_SETTINGS }, tasks: [], audit: [] };
    fs.mkdirSync(dataDir, { recursive: true });
    this.load();
    if (this.codec && this.hasLegacyPlaintextKey) {
      this.saveSettings({ apiKey: this.data.settings.apiKey || '' });
    }
  }

  load() {
    this.hasLegacyPlaintextKey = false;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const rawSettings = parsed.settings || {};
      this.data.settings = { ...DEFAULT_SETTINGS, ...rawSettings };
      this.hasLegacyPlaintextKey =
        Object.prototype.hasOwnProperty.call(rawSettings, 'apiKey') &&
        !Object.prototype.hasOwnProperty.call(rawSettings, 'apiKeyEnc');
      this.data.tasks = Array.isArray(parsed.tasks) ? parsed.tasks : [];
      this.data.audit = Array.isArray(parsed.audit) ? parsed.audit : [];
    } catch (err) {
      // first run or unreadable file: keep defaults
    }
    if (this.data.tasks.length) {
      for (const task of this.data.tasks) {
        if (task.status === 'running') {
          task.status = 'error';
          task.conclusion = { headline: '上次任务被中断', bullets: ['应用在任务执行中退出，未完成的步骤没有继续执行。'], confidence: 0 };
        }
      }
    }
  }

  /**
   * Strict durable write: any failure propagates so callers can stop the task
   * instead of continuing with an unpersisted audit chain (fail-closed).
   */
  save() {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
  }

  getSettings() {
    const out = { ...this.data.settings };
    if (Object.prototype.hasOwnProperty.call(out, 'apiKeyEnc')) {
      try {
        out.apiKey = this.codec && this.codec.decrypt ? this.codec.decrypt(out.apiKeyEnc) : '';
      } catch (err) {
        out.apiKey = '';
      }
      delete out.apiKeyEnc;
    }
    return out;
  }

  saveSettings(patch) {
    const next = { ...this.data.settings };
    if (patch.baseUrl !== undefined) {
      next.baseUrl = String(patch.baseUrl || '').trim().replace(/\/+$/, '') || DEFAULT_SETTINGS.baseUrl;
    }
    if (patch.apiKey !== undefined) {
      const key = String(patch.apiKey || '').trim();
      if (this.codec && this.codec.encrypt) {
        delete next.apiKey;
        next.apiKeyEnc = key ? this.codec.encrypt(key) : '';
      } else {
        next.apiKey = key;
      }
    }
    if (patch.model !== undefined) {
      next.model = String(patch.model || '').trim() || DEFAULT_SETTINGS.model;
    }
    if (patch.maxRounds !== undefined) {
      next.maxRounds = Math.max(1, Math.min(12, Number(patch.maxRounds) || 6));
    }
    if (patch.temperature !== undefined) {
      next.temperature = Math.max(0, Math.min(1.5, Number(patch.temperature)));
    }
    this.data.settings = next;
    this.save();
    return this.getSettings();
  }

  clearHistory() {
    this.data.tasks = [];
    this.data.audit = [];
    this.save();
  }

  listTasks() {
    return this.data.tasks;
  }

  getTask(id) {
    return this.data.tasks.find((t) => t.id === id) || null;
  }

  createTask(intent) {
    const id = 'task-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 0x10000).toString(36).padStart(2, '0');
    const task = {
      id,
      intent,
      status: 'running',
      created_at: nowIso(),
      finished_at: null,
      profile: 'tmp-' + id.split('-').slice(-2).join('-'),
      profile_destroyed: false,
      steps: [],
      evidence: [],
      conclusion: null,
      pending: null,
      open_url: null,
      current_round: 0,
      error: null
    };
    this.data.tasks.unshift(task);
    if (this.data.tasks.length > 60) this.data.tasks.length = 60;
    this.save();
    return task;
  }

  appendAudit(entry) {
    const audit = this.data.audit;
    const seq = audit.length + 1;
    const prev = audit.length ? audit[audit.length - 1].hash : ZERO_HASH;
    const record = {
      seq,
      task_id: entry.task_id,
      action_id: entry.action_id,
      type: entry.type,
      target: String(entry.target || '').slice(0, 500),
      risk: entry.risk,
      decision: entry.decision,
      result: entry.result,
      prev_hash: prev,
      recorded_at: nowIso()
    };
    if (entry.consent) record.consent = entry.consent;
    record.hash = sha256Json(record);
    audit.push(record);
    try {
      this.save();
    } catch (err) {
      audit.pop();
      throw err;
    }
    return record;
  }

  verifyChainRecords(records) {
    let prev = ZERO_HASH;
    let lastSeq = 0;
    for (const rec of records) {
      if (!rec || rec.prev_hash !== prev) return false;
      if (rec.seq !== lastSeq + 1) return false;
      const body = { ...rec };
      delete body.hash;
      if (rec.hash !== sha256Json(body)) return false;
      prev = rec.hash;
      lastSeq = rec.seq;
    }
    return true;
  }

  verifyChain() {
    return this.verifyChainRecords(this.data.audit);
  }

  /**
   * Rebuild the synchronized display copy (data.json.audit) from agentd's
   * authoritative audit.jsonl. Fail closed if the authoritative chain is broken.
   */
  reconcileAuditFromAuthoritative(auditFile) {
    let records;
    try {
      const text = fs.readFileSync(auditFile, 'utf8').trim();
      records = text ? text.split(/\r?\n/).map((line) => JSON.parse(line)) : [];
    } catch (err) {
      throw new Error('权威审计链不可读：' + err.message);
    }
    if (!this.verifyChainRecords(records)) {
      throw new Error('权威审计链损坏，已阻止任务继续');
    }
    const same = records.length === this.data.audit.length &&
      records.every((rec, i) => rec.hash === this.data.audit[i].hash);
    if (same) {
      return { recovered: false, authoritative: records.length, local: this.data.audit.length };
    }
    const previous = this.data.audit;
    this.data.audit = records;
    try {
      this.save();
    } catch (err) {
      this.data.audit = previous;
      throw err;
    }
    return { recovered: true, authoritative: records.length, local: previous.length };
  }

  publicTask(task) {
    const audit = this.data.audit.filter((r) => r.task_id === task.id);
    return { ...task, audit, chain_ok: this.verifyChain() };
  }

  auditFor(taskId) {
    return this.data.audit.filter((r) => r.task_id === taskId);
  }

  /** Replace one task's audit records with the authoritative agentd chain. */
  syncAuditRecords(taskId, records) {
    const normalized = Array.isArray(records) ? records.map((r) => ({ ...r })) : [];
    const rest = this.data.audit.filter((r) => r.task_id !== taskId);
    const merged = [...rest, ...normalized].sort((a, b) => a.seq - b.seq);
    const previous = this.data.audit;
    this.data.audit = merged;
    if (!this.verifyChain()) {
      this.data.audit = previous;
      throw new Error('AUDIT_WRITE_FAILED: agentd 审计链与本地状态不一致');
    }
    this.save();
    return merged;
  }

  auditPayload(taskId, version = '0.2.2') {
    const task = this.getTask(String(taskId || ''));
    return {
      product: 'Zsubera',
      version,
      task_id: String(taskId || ''),
      intent: task ? task.intent : '',
      exported_at: nowIso(),
      chain_ok: this.verifyChain(),
      records: this.auditFor(String(taskId || ''))
    };
  }
}

module.exports = {
  Store,
  DEFAULT_SETTINGS,
  ZERO_HASH,
  canonicalJson,
  sha256Json,
  nowIso
};
