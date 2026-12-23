'use strict';

const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, ipcMain, dialog, shell, session, safeStorage, nativeTheme } = require('electron');
const { Store, nowIso } = require('./store');
const { TaskBrowser } = require('./web');
const { AgentRunner, chatCompletion } = require('./agent');
const { AgentdClient, AgentdUnavailableError, AuditWriteError, resolvePolicyFile } = require('./agentd-client');

let mainWindow = null;
let store = null;
let dataDir = null;
let agentd = null;
let agentdError = null;
const running = new Set();
const activeTasks = new Map();

function buildCodec() {
  let available = false;
  try {
    available = !!(safeStorage && safeStorage.isEncryptionAvailable && safeStorage.isEncryptionAvailable());
  } catch (err) {
    available = false;
  }
  return {
    available,
    encrypt(text) {
      if (!available) return String(text || '');
      return 'enc:' + safeStorage.encryptString(String(text || '')).toString('base64');
    },
    decrypt(value) {
      const raw = String(value || '');
      if (!available || !raw.startsWith('enc:')) return raw;
      return safeStorage.decryptString(Buffer.from(raw.slice(4), 'base64'));
    }
  };
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1000,
    minHeight: 680,
    show: false,
    backgroundColor: '#f4f0e7',
    title: 'Zsubera — 意图浏览器',
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true,
      spellcheck: false
    }
  });
  mainWindow.setMenuBarVisibility(false);
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) event.preventDefault();
  });
  mainWindow.loadFile(path.join(__dirname, 'ui', 'index.html'));
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function broadcast(task) {
  const payload = task && task.id ? store.publicTask(store.getTask(task.id) || task) : task;
  if (payload && payload.id) payload._audit_count = store.data.audit.length;
  for (const win of BrowserWindow.getAllWindows()) {
    if (win && !win.isDestroyed()) win.webContents.send('task:update', payload);
  }
}

function validateSettings(input) {
  const next = { ...input };
  if (next.baseUrl !== undefined) {
    const raw = String(next.baseUrl || '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(raw)) throw new Error('API Base URL 必须以 http:// 或 https:// 开头');
    next.baseUrl = raw;
  }
  if (next.maxRounds !== undefined) {
    const n = Number(next.maxRounds);
    if (!Number.isFinite(n) || n < 1 || n > 12) throw new Error('最大工具轮数需在 1 到 12 之间');
    next.maxRounds = Math.round(n);
  }
  if (next.temperature !== undefined) {
    const t = Number(next.temperature);
    if (!Number.isFinite(t) || t < 0 || t > 1.5) throw new Error('temperature 需在 0 到 1.5 之间');
    next.temperature = t;
  }
  return next;
}
function archiveAgentdAudit(reason) {
  const dir = path.join(dataDir, 'agentd');
  const file = path.join(dir, 'audit.jsonl');
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (fs.existsSync(file)) {
      fs.renameSync(file, path.join(dir, 'audit-archived-' + Date.now().toString(36) + '-' + reason + '.jsonl'));
    }
  } catch (err) {
    throw new AuditWriteError('归档审计日志失败：' + err.message);
  }
}

async function initAgentd() {
  agentdError = null;
  const dir = path.join(dataDir, 'agentd');
  const file = path.join(dir, 'audit.jsonl');
  if (store.data.audit.length && !fs.existsSync(file)) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'legacy-audit-' + Date.now().toString(36) + '.json'),
        JSON.stringify({ archived_at: nowIso(), reason: 'agentd-upgrade', records: store.data.audit }, null, 2),
        'utf8'
      );
      store.data.audit = [];
      store.save();
    } catch (err) {
      agentdError = '旧审计链归档失败：' + err.message;
      return;
    }
  }
  if (agentd) agentd.close();
  try {
    const policyFile = resolvePolicyFile();
    if (!fs.existsSync(policyFile)) {
      throw new AgentdUnavailableError('正式策略文件缺失：' + policyFile);
    }
    const client = await AgentdClient.start({
      dataDir,
      policyFile,
      onUnexpectedClose: (reason) => {
        if (agentd === client) {
          agentd = null;
          agentdError = reason;
          console.error('[agentd] unexpected exit:', reason);
        }
      }
    });
    try {
      const reconcile = store.reconcileAuditFromAuthoritative(client.auditFile);
      if (reconcile.recovered) {
        console.warn('[agentd] 已从权威审计链恢复同步副本', reconcile);
      }
    } catch (err) {
      client.close();
      throw err;
    }
    agentd = client;
  } catch (err) {
    agentd = null;
    agentdError = err.message || String(err);
    console.error('[agentd] startup failed:', agentdError);
  }
}

async function syncAgentdAudit(taskId) {
  if (!agentd) throw new AuditWriteError('agentd 未就绪，审计落盘失败');
  const records = await agentd.auditQuery(taskId);
  store.syncAuditRecords(taskId, records);
}

function publicState() {
  return {
    settings: store.getSettings(),
    tasks: store.listTasks().map((task) => store.publicTask(task)),
    chain_ok: store.verifyChain(),
    audit_count: store.data.audit.length,
    data_dir: dataDir,
    key_protected: !!(store.codec && store.codec.available),
    agentd_ok: !!agentd,
    agentd_error: agentdError
  };
}

async function resolveConfirmation(taskId, approved) {
  const task = store.getTask(taskId);
  if (!task) throw new Error('任务不存在或已过期');
  const pending = task.pending;
  if (!pending) throw new Error('该任务没有待确认的操作');
  const action = pending.action;
  const confirmationId = pending.confirmation_id || pending.preview_id;
  const addStep = (title, decision, reason, detail) => {
    task.steps.push({
      seq: task.steps.length + 1,
      title,
      action: 'manual_action',
      target: action.target || '—',
      risk: action.risk,
      decision,
      reason,
      detail,
      ms: 2
    });
  };
  const failClosed = (message) => {
    task.pending = null;
    task.audit_error = true;
    task.status = 'error';
    task.error = message;
    task.conclusion = {
      headline: '审计落盘失败，任务已阻止',
      bullets: ['批准/拒绝未能写入 agentd 审计链，没有执行任何动作。', message.slice(0, 300)],
      confidence: 0
    };
    if (!task.finished_at) task.finished_at = nowIso();
    task.profile_destroyed = true;
    try { store.save(); } catch (err) {}
    broadcast(store.publicTask(task));
    throw new AuditWriteError(message);
  };
  if (!agentd) {
    failClosed('agentd 策略服务不可用，确认已阻止');
  }
  let decision;
  try {
    decision = await agentd.resolveConfirmation(taskId, confirmationId, approved);
    await syncAgentdAudit(taskId);
  } catch (err) {
    failClosed('审计落盘失败，确认已阻止：' + err.message);
  }
  task.pending = null;
  const expired = decision.decision === 'deny' && decision.reason === 'confirmation_expired';
  const userRejected = decision.decision === 'deny' && decision.reason === 'user_rejected';
  if (decision.decision === 'deny' && !expired && !userRejected) {
    failClosed('策略层拒绝确认：' + decision.reason);
  }
  if (expired) {
    addStep('确认已过期', 'deny', 'confirmation_expired', '预览超过 120 秒，未执行任何操作');
    task.conclusion = {
      headline: '确认已过期，动作已取消',
      bullets: ['预览超过有效期，没有执行任何写操作。', '可重新发起任务，再次由策略层生成待确认动作。'],
      confidence: 0.99
    };
    task.status = 'aborted';
  } else if (userRejected) {
    addStep('人工确认：拒绝执行', 'deny', 'user_rejected', '用户拒绝，未执行写操作');
    task.conclusion = {
      headline: '已中止：未执行该操作',
      bullets: ['你拒绝了「' + pending.title + '」。', '拒绝结果已写入 agentd 审计链；没有任何写操作发生。'],
      confidence: 0.99
    };
    task.status = 'aborted';
  } else {
    addStep('人工确认：批准，为你打开目标页面', 'allow', 'ok', '仅打开页面由你完成最后一步，模型不会自动提交');
    task.open_url = pending.url || null;
    task.conclusion = {
      headline: '已确认：已为你打开目标页面',
      bullets: [
        '批准记录已带预览哈希写入 agentd 审计链。',
        '出于安全，模型不会自动执行提交或付款；请在页面中由你本人完成最后一步。'
      ],
      confidence: 0.97
    };
    task.status = 'done';
  }
  if (!task.finished_at) task.finished_at = nowIso();
  task.profile_destroyed = true;
  try {
    store.save();
  } catch (err) {
    failClosed('审计落盘失败，确认已阻止：' + err.message);
  }
  broadcast(store.publicTask(task));
  return store.publicTask(task);
}

async function startTask(taskId) {
  const task = store.getTask(taskId);
  if (!task) return;
  const controller = new AbortController();
  const browser = new TaskBrowser(taskId);
  activeTasks.set(taskId, { controller, browser });
  try {
    const settings = store.getSettings();
    const runner = new AgentRunner({
      store,
      task,
      settings,
      browser,
      agentd,
      cancelSignal: controller.signal,
      emit: (pub) => {
        broadcast(typeof pub === 'string' ? store.publicTask(task) : pub);
      }
    });
    await runner.run();
  } catch (err) {
    if (err && err.code === 'AUDIT_WRITE_FAILED') {
      task.status = 'error';
      task.audit_error = true;
      if (!task.conclusion) {
        task.conclusion = { headline: '审计落盘失败，任务已阻止', bullets: [String(err.message || err).slice(0, 300)], confidence: 0 };
      }
    } else if (controller.signal.aborted) {
      task.status = 'aborted';
      task.conclusion = { headline: '任务已取消', bullets: ['任务已中止，未完成的步骤不会继续。'], confidence: 0.99 };
    } else {
      task.status = 'error';
      task.conclusion = { headline: '任务执行失败', bullets: [String(err.message || err).slice(0, 300)], confidence: 0 };
    }
    store.save();
    broadcast(store.publicTask(task));
  } finally {
    activeTasks.delete(taskId);
    running.delete(taskId);
  }
}

function registerIpc() {
  ipcMain.handle('state:get', () => publicState());

  ipcMain.handle('settings:save', (_event, patch) => {
    const validated = validateSettings(patch && typeof patch === 'object' ? patch : {});
    const settings = store.saveSettings(validated);
    broadcast(null);
    return settings;
  });

  ipcMain.handle('provider:test', async (_event, candidate) => {
    try {
      const merged = { ...store.getSettings(), ...(candidate || {}) };
      const validated = validateSettings(merged);
      if (!validated.apiKey) return { ok: false, error: '请先填写 API Key' };
      const reply = await chatCompletion(validated, [{ role: 'user', content: 'Reply with exactly: OK' }], null, 25000);
      const text = String(reply.content || '').trim().slice(0, 80);
      return { ok: true, reply: text || 'OK' };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });

  ipcMain.handle('tasks:start', async (_event, intent) => {
    const clean = String(intent || '').trim();
    if (!clean) throw new Error('请输入你的目标');
    if (clean.length > 600) throw new Error('目标太长，请控制在 600 字以内');
    if (!agentd) {
      throw new AgentdUnavailableError('agentd 策略服务不可用，任务已阻止' + (agentdError ? '：' + agentdError : ''));
    }
    const settings = store.getSettings();
    if (!settings.apiKey) throw new Error('还没有配置模型 API Key，请先打开设置');
    const task = store.createTask(clean);
    try {
      await agentd.handshake(task.id, task.profile);
    } catch (err) {
      task.status = 'error';
      task.audit_error = true;
      task.error = 'agentd 会话建立失败，任务已阻止：' + err.message;
      task.conclusion = { headline: '审计落盘失败，任务已阻止', bullets: [task.error], confidence: 0 };
      task.finished_at = nowIso();
      task.profile_destroyed = true;
      store.save();
      broadcast(store.publicTask(task));
      throw new AuditWriteError(task.error);
    }
    const pub = store.publicTask(task);
    running.add(task.id);
    broadcast(pub);
    startTask(task.id).catch((err) => console.error('[tasks] background failure:', err));
    return pub;
  });

  ipcMain.handle('tasks:cancel', async (_event, taskId) => {
    const id = String(taskId || '');
    const entry = activeTasks.get(id);
    if (entry) {
      try {
        entry.controller.abort();
      } catch (err) {}
      try {
        if (entry.browser) entry.browser.close();
      } catch (err) {}
    }
    const task = store.getTask(id);
    if (task && agentd) {
      try {
        await agentd.taskEvent(id, 'cancel', 'user_cancelled');
        await syncAgentdAudit(id);
      } catch (err) {
        console.error('[tasks] cancel audit failed:', err.message);
      }
    }
    return task ? store.publicTask(task) : null;
  });

  ipcMain.handle('data:clear', async () => {
    if (agentd) { agentd.close(); agentd = null; }
    archiveAgentdAudit('clear');
    store.clearHistory();
    await initAgentd();
    broadcast(null);
    return publicState();
  });

  ipcMain.handle('tasks:confirm', (_event, payload) => {
    const { id, approved } = payload || {};
    return resolveConfirmation(String(id || ''), Boolean(approved));
  });
  ipcMain.handle('audit:export', async (_event, taskId) => {
    const task = store.getTask(String(taskId || ''));
    if (!task) throw new Error('任务不存在');
    const result = await dialog.showSaveDialog(mainWindow, {
      title: '导出审计日志',
      defaultPath: 'zsubera-audit-' + task.id + '.json',
      filters: [{ name: 'JSON', extensions: ['json'] }]
    });
    if (result.canceled || !result.filePath) return { ok: false, canceled: true };
    const payload = store.auditPayload(task.id, app.getVersion());
    fs.writeFileSync(result.filePath, JSON.stringify(payload, null, 2), 'utf8');
    return { ok: true, path: result.filePath };
  });

  ipcMain.handle('audit:exportData', (_event, taskId) => {
    const task = store.getTask(String(taskId || ''));
    if (!task) throw new Error('任务不存在');
    return store.auditPayload(task.id, app.getVersion());
  });

  ipcMain.handle('app:openExternal', async (_event, url) => {
    const target = String(url || '');
    if (!/^https?:\/\//i.test(target)) throw new Error('只能打开 http/https 链接');
    await shell.openExternal(target);
    return true;
  });

  ipcMain.handle('app:info', () => ({
    name: 'Zsubera',
    version: app.getVersion(),
    electron: process.versions.electron,
    chromium: process.versions.chrome,
    node: process.versions.node,
    agentd_protocol: '0.1',
    agentd_ok: !!agentd,
    agentd_pid: agentd && agentd.child ? agentd.child.pid : null,
    policy_file: resolvePolicyFile(),
    license: 'MIT'
  }));
}

app.whenReady().then(async () => {
  try { app.setAppUserModelId('com.zsubera.browser'); } catch (err) {}
  try { nativeTheme.themeSource = 'light'; } catch (err) {}
  dataDir = process.env.ZSUBERA_DATA_DIR || app.getPath('userData');
  const codec = buildCodec();
  store = new Store(dataDir, codec);
  await initAgentd();
  registerIpc();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  if (agentd) { agentd.close(); agentd = null; }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
