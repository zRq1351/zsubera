'use strict';

const net = require('net');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');

const PROTOCOL_VERSION = '0.1';
const DEFAULT_TIMEOUT_MS = 8000;
const MAX_LINE_BYTES = 1024 * 1024;

class AgentdUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AgentdUnavailableError';
    this.code = 'AGENTD_UNAVAILABLE';
  }
}

class AuditWriteError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AuditWriteError';
    this.code = 'AUDIT_WRITE_FAILED';
  }
}

function resolveAgentdBinary() {
  const override = process.env.ZSUBERA_AGENTD_BIN;
  const candidates = [];
  if (override) candidates.push(override);
  if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, 'agentd.exe'));
  const repoRoot = path.resolve(__dirname, '..', '..');
  candidates.push(path.join(repoRoot, 'agentd', 'target', 'release', 'agentd.exe'));
  candidates.push(path.join(repoRoot, 'agentd', 'target', 'debug', 'agentd.exe'));
  for (const candidate of candidates) {
    try {
      if (candidate && fs.statSync(candidate).isFile()) return candidate;
    } catch (err) {}
  }
  return null;
}

function resolvePolicyFile() {
  const override = process.env.ZSUBERA_POLICY_FILE;
  if (override) return override;
  if (process.resourcesPath) {
    const packaged = path.join(process.resourcesPath, 'policy.toml');
    if (fs.existsSync(packaged)) return packaged;
  }
  const repoRoot = path.resolve(__dirname, '..', '..');
  return path.join(repoRoot, 'policy.toml');
}

function parseAmount(text) {
  const source = String(text || '');
  const patterns = [
    /(?:¥|￥|CNY|人民币)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/i,
    /([0-9][0-9,]*(?:\.[0-9]{1,2})?)\s*(?:元|人民币)/
  ];
  for (const re of patterns) {
    const m = source.match(re);
    if (m) {
      const value = Number(m[1].replace(/,/g, ''));
      if (Number.isFinite(value) && value > 0) return value;
    }
  }
  return null;
}

/**
 * Map a high-level Electron tool/event into the v0.1 agentd Action schema.
 * agentd is the single authority for risk classification and policy decisions.
 */
function buildAction({ tool, args = {}, stepSeq = 1, riskInfo = null, fields = [], amount = null, currency = null }) {
  const id = 'act-' + String(stepSeq).padStart(4, '0');
  const target = { tab_id: 1, frame_id: 'main' };
  if (tool === 'web_search') {
    const query = String(args.query || '').trim();
    return {
      id, type: 'call_api', risk: 'read',
      target: { tab_id: 1, frame_id: 'search' },
      summary: '搜索：' + query
    };
  }
  if (tool === 'open_url') {
    return {
      id, type: 'navigate', risk: 'read',
      target,
      summary: '打开网页：' + String(args.url || '').slice(0, 300)
    };
  }
  if (tool === 'request_manual_action') {
    const risk = (riskInfo && riskInfo.risk) || 'write_cross_site';
    const summary = String(args.summary || args.title || '').trim() || '人工写操作';
    const effect = String(args.impact || summary).trim();
    const preview = {
      fields: fields.length ? fields : ['动作：' + String(args.title || summary)],
      amount: risk === 'funds_identity' ? (amount ?? parseAmount(effect) ?? 0) : null,
      currency: risk === 'funds_identity' ? (currency || 'CNY') : null
    };
    return {
      id, type: 'click', risk,
      target: { ...target, selector: '#zsubera-manual-action' },
      summary,
      expected_effect: effect,
      preview
    };
  }
  throw new Error('unsupported action tool: ' + tool);
}

class AgentdClient {
  constructor({ socket, child, pipe, token, auditFile, binary, onUnexpectedClose = null }) {
    this.socket = socket;
    this.child = child;
    this.pipe = pipe;
    this.token = token;
    this.auditFile = auditFile;
    this.binary = binary;
    this.onUnexpectedClose = onUnexpectedClose;
    this.notifiedClose = false;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.closed = false;
    this.stderr = '';

    socket.setEncoding('utf8');
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => {
      this._failAll(new AgentdUnavailableError('agentd 管道已断开'));
      this._notifyUnexpectedClose('agentd 管道已断开');
    });
    socket.on('error', (err) => {
      this._failAll(new AgentdUnavailableError('agentd 管道错误：' + err.message));
      this._notifyUnexpectedClose('agentd 管道错误：' + err.message);
    });
    if (child && child.stderr) {
      child.stderr.on('data', (chunk) => {
        this.stderr = (this.stderr + String(chunk)).slice(-2000);
      });
    }
    if (child) {
      child.on('exit', (code) => {
        this._failAll(new AgentdUnavailableError('agentd 进程退出（code=' + code + '）'));
        this._notifyUnexpectedClose('agentd 进程意外退出（code=' + code + '）');
      });
    }
  }

  _notifyUnexpectedClose(reason) {
    if (this.closed || this.notifiedClose) return;
    this.notifiedClose = true;
    if (typeof this.onUnexpectedClose === 'function') this.onUnexpectedClose(reason);
  }

  static async start({ dataDir, binary = null, policyFile = null, connectTimeoutMs = 5000, onUnexpectedClose = null }) {
    const exe = binary || resolveAgentdBinary();
    if (!exe) {
      throw new AgentdUnavailableError('未找到 agentd 策略服务二进制，任务已阻止');
    }
    const pipe = '\\\\.\\pipe\\zsubera-' + process.pid + '-' + crypto.randomBytes(6).toString('hex');
    const token = crypto.randomBytes(16).toString('hex');
    const auditFile = path.join(dataDir, 'agentd', 'audit.jsonl');
    fs.mkdirSync(path.dirname(auditFile), { recursive: true });
    const args = ['--pipe', pipe, '--token', token, '--audit', auditFile];
    if (policyFile) args.push('--policy', policyFile);
    const child = spawn(exe, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let spawnError = null;
    let childExited = null;
    let stderr = '';
    child.once('error', (err) => { spawnError = err; });
    child.once('exit', (code) => { childExited = code; });
    if (child.stderr) child.stderr.on('data', (chunk) => { stderr = (stderr + String(chunk)).slice(-600); });
    const deadline = Date.now() + connectTimeoutMs;
    let socket = null;
    while (Date.now() < deadline) {
      if (spawnError || childExited !== null) break;
      try {
        socket = await new Promise((resolve, reject) => {
          const candidate = net.connect(pipe);
          const onError = (err) => { candidate.destroy(); reject(err); };
          candidate.once('connect', () => { candidate.removeListener('error', onError); resolve(candidate); });
          candidate.once('error', onError);
        });
        break;
      } catch (err) {
        await new Promise((r) => setTimeout(r, 80));
      }
    }
    if (!socket) {
      try { child.kill(); } catch (err) {}
      const detail = spawnError ? spawnError.message : stderr.trim() || (childExited !== null ? 'exit=' + childExited : 'timeout');
      throw new AgentdUnavailableError('无法启动 agentd 策略服务：' + detail);
    }
    const client = new AgentdClient({ socket, child, pipe, token, auditFile, binary: exe, onUnexpectedClose });
    try {
      const health = await client.request('health.ping', {}, 3000);
      if (!health || health.status !== 'ok') throw new Error('health.ping 未返回 ok');
    } catch (err) {
      client.close();
      throw new AgentdUnavailableError('agentd 健康检查失败：' + err.message);
    }
    return client;
  }

  _onData(chunk) {
    this.buffer += chunk;
    if (this.buffer.length > MAX_LINE_BYTES * 2) {
      this._failAll(new AgentdUnavailableError('agentd 响应帧过大'));
      return;
    }
    let idx;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch (err) { continue; }
      const entry = this.pending.get(msg.id);
      if (!entry) continue;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || 'agentd RPC 错误');
        err.rpcCode = msg.error.code;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
    }
  }

  _failAll(err) {
    if (this.closed && this.pending.size === 0) return;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  request(method, params = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
    if (this.closed) return Promise.reject(new AgentdUnavailableError('agentd 已关闭'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new AgentdUnavailableError('agentd 请求超时：' + method));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      const frame = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
      this.socket.write(frame, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(new AgentdUnavailableError('agentd 写入失败：' + err.message));
        }
      });
    });
  }

  handshake(taskId, profileId) {
    return this.request('session.start', {
      task_id: taskId,
      profile_id: profileId,
      protocol_version: PROTOCOL_VERSION,
      token: this.token
    });
  }

  authorize(taskId, action) {
    return this.request('action.authorize', { task_id: taskId, action });
  }

  resolveConfirmation(taskId, confirmationId, approved) {
    return this.request('confirmation.resolve', {
      task_id: taskId,
      confirmation_id: confirmationId,
      approved: Boolean(approved)
    });
  }

  previewGet(previewId) {
    return this.request('preview.get', { preview_id: previewId });
  }

  async auditQuery(taskId, limit = 200) {
    const result = await this.request('audit.query', { task_id: taskId, limit });
    return Array.isArray(result && result.records) ? result.records : [];
  }

  taskEvent(taskId, event, reason = '') {
    return this.request('task.event', { task_id: taskId, event, reason });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this._failAll(new AgentdUnavailableError('agentd 已关闭'));
    try { this.socket.destroy(); } catch (err) {}
    try { if (this.child) this.child.kill(); } catch (err) {}
  }
}

module.exports = {
  AgentdClient,
  AgentdUnavailableError,
  AuditWriteError,
  resolveAgentdBinary,
  resolvePolicyFile,
  buildAction,
  parseAmount,
  PROTOCOL_VERSION
};
