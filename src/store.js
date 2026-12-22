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
    if (this.codec && Object.prototype.hasOwnProperty.call(this.data.settings, 'apiKey')) {
      this.saveSettings({ apiKey: this.data.settings.apiKey || '' });
    }
  }

  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.data.settings = { ...DEFAULT_SETTINGS, ...(parsed.settings || {}) };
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

  save() {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (err) {
      console.error('[store] save failed:', err.message);
    }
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
    this.save();
    return record;
  }

  verifyChain() {
    let prev = ZERO_HASH;
    let lastSeq = 0;
    for (const rec of this.data.audit) {
      if (rec.prev_hash !== prev) return false;
      if (rec.seq !== lastSeq + 1) return false;
      const body = { ...rec };
      delete body.hash;
      if (rec.hash !== sha256Json(body)) return false;
      prev = rec.hash;
      lastSeq = rec.seq;
    }
    return true;
  }

  publicTask(task) {
    const audit = this.data.audit.filter((r) => r.task_id === task.id);
    return { ...task, audit, chain_ok: this.verifyChain() };
  }

  auditFor(taskId) {
    return this.data.audit.filter((r) => r.task_id === taskId);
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
