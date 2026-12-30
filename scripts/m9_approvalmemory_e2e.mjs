#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Approval memory (Unreleased, 0.29 batch #2) E2E:
//   - with strict policy on, the first write confirmation card on 127.0.0.1
//     shows 「该站点暂无历史审批记录」; approving records one approved entry in
//     <profile>/zsubera-agent-approval-memory.json;
//   - the next confirmation on the same host shows 「批准 1 次、拒绝 0 次（最近：
//     已批准）」; rejecting records a denied entry;
//   - 安全策略 -> 审批记忆 renders per-host stats 批准 1 / 拒绝 1 and survives a
//     page reload; the data backup export includes approval_memory (2 entries);
//   - 「设为禁止写入」 / 「设为始终确认」 append the host to the matching policy
//     textarea and update the effective policy matrix;
//   - 「清空审批记忆」 clears the list, the summary and the persisted file.
//
// Usage: node scripts/m9_approvalmemory_e2e.mjs
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.ZSUBERA_CHROME ||
    path.join(REPO, 'chromium', 'src', 'out', 'Agent', 'chrome.exe');
const AGENTD = path.join(REPO, 'agentd', 'target', 'release', 'agentd.exe');
const POLICY = path.join(REPO, 'policy.toml');
const SITE_PORT = 19038;
const LLM_PORT = 19039;
const DEBUG_PORT = 19677;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m9_approvalmemory_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const log = (...args) => console.log('[m9-approvalmemory-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>审批记忆测试页</title></head>
<body><h1>审批记忆测试页</h1><input id="q" placeholder="输入"><div id="out">未填写</div></body></html>`;

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(PAGE_HTML);
    });
    s.listen(SITE_PORT, '127.0.0.1', () => resolve(s));
  });
}

function startLlm() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) {
        res.writeHead(404); res.end(); return;
      }
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', async () => {
        let parsed = {};
        try { parsed = JSON.parse(body); } catch (e) {}
        const messages = parsed.messages || [];
        const tools = messages.filter((m) => m.role === 'tool');
        const reply = (msg) => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-approvalmemory', object: 'chat.completion',
                                  choices: [{index: 0,
                                             finish_reason: msg.tool_calls ? 'tool_calls' : 'stop',
                                             message: msg}]}));
        };
        await sleep(60);
        if (tools.length === 0 && messages.some((m) => m.role === 'user')) {
          reply({role: 'assistant', content: '', tool_calls: [{
            id: 'call-fill', type: 'function',
            function: {name: 'fill', arguments: JSON.stringify({selector: '#q', value: '审批记忆填写'})},
          }]});
          return;
        }
        reply({role: 'assistant', content: '任务完成：已处理。'});
      });
    });
    s.listen(LLM_PORT, '127.0.0.1', () => resolve(s));
  });
}

class Cdp {
  constructor(url) { this.url = url; this.id = 0; this.pending = new Map(); }
  async open() {
    this.ws = new WebSocket(this.url);
    await new Promise((res, rej) => {
      this.ws.addEventListener('open', res, {once: true});
      this.ws.addEventListener('error', () => rej(new Error('ws error')), {once: true});
    });
    this.ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const {resolve, reject} = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
      }
    });
    this.ws.addEventListener('close', () => {
      for (const {reject} of this.pending.values()) reject(new Error('CDP closed'));
      this.pending.clear();
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, {resolve, reject});
      this.ws.send(JSON.stringify({id, method, params}));
    });
  }
  async ev(expression) {
    const out = await this.send('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
    if (out.exceptionDetails) throw new Error('evaluate failed: ' + JSON.stringify(out.exceptionDetails).slice(0, 300));
    return out.result ? out.result.value : undefined;
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

async function waitDebug() {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${D}/json/version`)).ok) return; } catch (e) {}
    await sleep(400);
  }
  throw new Error('DevTools endpoint did not come up');
}

const READ = `(() => {
  const q = (s) => document.querySelector(s);
  const qa = (s) => Array.from(document.querySelectorAll(s));
  const txt = (s) => ((q(s) || {}).textContent || '').trim();
  const val = (s) => { const el = q(s); return el ? el.value : ''; };
  const rows = {};
  for (const el of qa('#policy-matrix .policy-matrix-row')) {
    rows[el.dataset['rule'] || ''] = {
      decision: ((el.querySelector('.policy-matrix-decision') || {}).dataset || {}).decision || '',
      detail: ((el.querySelector('.policy-matrix-detail') || {}).textContent || '').trim(),
    };
  }
  const memRows = qa('#approval-memory-list .approval-memory-row').map((el) => ({
    host: el.dataset['host'] || '',
    stats: ((el.querySelector('.approval-memory-stats') || {}).textContent || '').trim(),
    detail: ((el.querySelector('.approval-memory-detail') || {}).textContent || '').trim(),
  }));
  return {
    ready: Boolean(q('#start')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function',
    onboardingShown: q('#onboarding-overlay') ? !q('#onboarding-overlay').hidden : false,
    pendingShown: q('#confirm-card') ? !q('#confirm-card').hidden : false,
    confirmMemoryShown: q('#confirm-memory') ? !q('#confirm-memory').hidden : false,
    confirmMemory: txt('#confirm-memory'),
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    startDisabled: q('#start') ? q('#start').disabled : true,
    policyStatus: txt('#policy-status'),
    approvalSummary: txt('#approval-memory-summary'),
    approvalRows: memRows,
    approvalStatus: txt('#approval-memory-status'),
    confirmHosts: val('#policy-confirm-hosts'),
    denyHosts: val('#policy-deny-hosts'),
    rows,
    backupStatus: txt('#backup-status'),
  };
})()`;

async function waitUi(cdp, pred, timeoutMs = 15000, stepMs = 120) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await cdp.ev(READ);
    if (pred(last)) return last;
    await sleep(stepMs);
  }
  return last;
}

const readMemoryFile = (ud) => {
  try { return JSON.parse(fs.readFileSync(path.join(ud, 'Default', 'zsubera-agent-approval-memory.json'), 'utf8')); }
  catch (e) { return null; }
};

async function waitMemoryFile(ud, count, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = readMemoryFile(ud);
    if (last && Array.isArray(last.entries) && last.entries.length === count) return last;
    await sleep(120);
  }
  return last;
}

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const llm = await startLlm();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m9-approvalmem-'));
  const exportsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m9-approvalmem-exp-'));
  const env = {...process.env};
  Object.assign(env, {
    ZSUBERA_EXPORT_DIR: exportsDir,
    ZSUBERA_AGENTD_PATH: AGENTD,
    ZSUBERA_POLICY_FILE: POLICY,
    ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
    ZSUBERA_LLM_API_KEY: '[REDACTED]',
    ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
    ZSUBERA_VAULT_TARGET: VAULT_TARGET,
    ZSUBERA_NO_SHELL_OPEN: '1',
  });
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, PAGE_URL,
  ], {env, stdio: 'ignore'});
  let ac = null;
  let exitCode = 1;
  try {
    await waitDebug();
    await sleep(700);
    const tab = await (await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'})).json();
    await sleep(900);
    ac = new Cdp(tab.webSocketDebuggerUrl);
    await ac.open();
    const ensureReady = async () => {
      for (let i = 0; i < 80; i++) {
        const ok = await ac.ev(`Boolean(document.querySelector('#policy-matrix')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
        if (ok) return true;
        await sleep(300);
      }
      return false;
    };
    if (!(await ensureReady())) throw new Error('agent UI not ready');
    let snap = await ac.ev(READ);
    if (snap.onboardingShown) {
      await ac.ev(`(() => { const b = document.querySelector('#ob-skip'); if (b) b.click(); return true; })()`);
      await waitUi(ac, (s) => !s.onboardingShown, 5000);
    }
    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };
    const openSettings = async () => {
      await ac.ev(`(() => { document.querySelector('#tab-settings').click(); return true; })()`);
      await sleep(400);
    };
    const openTask = async () => {
      await ac.ev(`(() => { document.querySelector('#tab-task').click(); return true; })()`);
      await sleep(150);
    };
    const startTask = async (intent) => {
      await openTask();
      await ac.ev(`(() => {
        const iso = document.querySelector('#isolate-mode');
        if (iso) { iso.checked = false; iso.dispatchEvent(new Event('change', {bubbles: true})); }
        const pm = document.querySelector('#plan-mode');
        if (pm) { pm.checked = false; pm.dispatchEvent(new Event('change', {bubbles: true})); }
        const el = document.querySelector('#intent');
        el.value = ${JSON.stringify(intent)};
        el.dispatchEvent(new Event('input', {bubbles: true}));
        document.querySelector('#start').click();
        return true;
      })()`);
    };
    const waitConfirm = async () => waitUi(ac, (s) => s.pendingShown && s.startDisabled, 20000);
    const waitDone = async () => waitUi(ac, (s) => !s.pendingShown && !s.startDisabled &&
        (s.conclusion.includes('任务完成') || s.status.includes('已完成')), 20000);

    // 0) Empty approval memory initially.
    await openSettings();
    snap = await waitUi(ac, (s) => s.approvalSummary.includes('暂无记录'), 6000);
    check('安全策略 -> 审批记忆 starts empty (summary 暂无记录, no rows)',
          snap.approvalSummary.includes('暂无记录') && snap.approvalRows.length === 0,
          JSON.stringify([snap.approvalSummary, snap.approvalRows.length]));

    // Enable strict policy so a same-site fill needs confirmation.
    await ac.ev(`(() => { const el = document.querySelector('#policy-strict'); el.checked = true;
      el.dispatchEvent(new Event('change', {bubbles: true}));
      document.querySelector('#policy-save').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.policyStatus === '策略已保存', 8000);
    check('strict policy saved (all writes need confirmation)', snap.policyStatus === '策略已保存',
          snap.policyStatus);

    // 1) First confirmation: no history yet -> approve.
    await startTask('审批记忆任务一：第一次填写');
    snap = await waitConfirm();
    const firstCard = snap.confirmMemory;
    const firstCardOk = snap.pendingShown && snap.confirmMemoryShown &&
        snap.confirmMemory.includes('该站点暂无历史审批记录');
    await ac.ev(`(() => { document.querySelector('#confirm-approve').click(); return true; })()`);
    snap = await waitDone();
    const file1 = await waitMemoryFile(userDataDir, 1);
    check('first confirmation card shows no prior approval history; approving records an approved entry (127.0.0.1 / fill) and completes the task',
          firstCardOk && file1 && file1.entries.length === 1 &&
          file1.entries[0].decision === 'approved' && file1.entries[0].host === '127.0.0.1' &&
          file1.entries[0].tool === 'fill' && file1.entries[0].summary.includes('填写 input'),
          JSON.stringify({card: firstCard, firstCardOk, file: file1}));

    // 2) Second confirmation on the same host: history hint shows 1 approved.
    await startTask('审批记忆任务二：第二次填写');
    snap = await waitConfirm();
    const secondCardOk = snap.pendingShown &&
        snap.confirmMemory.includes('此前批准 1 次、拒绝 0 次') &&
        snap.confirmMemory.includes('最近：已批准');
    await ac.ev(`(() => { document.querySelector('#confirm-reject').click(); return true; })()`);
    snap = await waitDone();
    const file2 = await waitMemoryFile(userDataDir, 2);
    check('second confirmation on the same host shows 「此前批准 1 次、拒绝 0 次（最近：已批准）」; rejecting records a denied entry',
          secondCardOk && file2 && file2.entries.length === 2 &&
          file2.entries[0].decision === 'denied' && file2.entries[1].decision === 'approved',
          JSON.stringify({card: snap.confirmMemory, secondCardOk, decisions: (file2 ? file2.entries : []).map((e) => e.decision)}));

    // 3) Settings panel shows per-host stats after state push; reload persists.
    await openSettings();
    snap = await waitUi(ac, (s) => s.approvalRows.length === 1 &&
        s.approvalRows[0].stats === '批准 1 / 拒绝 1', 8000);
    const panelOk = snap.approvalSummary.includes('共 2 条') &&
        snap.approvalSummary.includes('覆盖 1 个站点') &&
        snap.approvalSummary.includes('批准 1 次 / 拒绝 1 次') &&
        snap.approvalRows.length === 1 && snap.approvalRows[0].host === '127.0.0.1' &&
        snap.approvalRows[0].stats === '批准 1 / 拒绝 1' &&
        snap.approvalRows[0].detail.includes('最近：已拒绝');
    check('settings 审批记忆 panel aggregates by host: 共 2 条 / 覆盖 1 个站点 / 批准 1 次 拒绝 1 次, row 批准 1 / 拒绝 1, 最近：已拒绝',
          panelOk, JSON.stringify({summary: snap.approvalSummary, rows: snap.approvalRows}));

    await ac.send('Page.reload');
    await sleep(1200);
    if (!(await ensureReady())) throw new Error('agent UI not ready after reload');
    await openSettings();
    snap = await waitUi(ac, (s) => s.approvalSummary.includes('共 2 条'), 8000);
    check('approval memory survives a page reload (read back from zsubera-agent-approval-memory.json)',
          snap.approvalSummary.includes('共 2 条') && snap.approvalRows.length === 1 &&
          snap.approvalRows[0].stats === '批准 1 / 拒绝 1',
          JSON.stringify([snap.approvalSummary, snap.approvalRows]));

    // 4) Backup export includes approval_memory (2 entries).
    await ac.ev(`(() => { document.querySelector('#backup-export').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.backupStatus.includes('已导出'), 10000);
    let backup = null;
    for (let i = 0; i < 20 && !backup; i++) {
      const f = fs.readdirSync(exportsDir).find((n) => n.startsWith('zsubera-agent-backup-'));
      if (f) {
        try { backup = JSON.parse(fs.readFileSync(path.join(exportsDir, f), 'utf8')); } catch (e) {}
      }
      if (!backup) await sleep(150);
    }
    check('data backup export includes approval_memory with both entries (denied newest, approved older)',
          Boolean(backup) && Array.isArray(backup.approval_memory) &&
          backup.approval_memory.length === 2 &&
          backup.approval_memory[0].decision === 'denied' &&
          backup.approval_memory[1].decision === 'approved',
          JSON.stringify({status: snap.backupStatus, count: backup ? (backup.approval_memory || []).length : -1}));

    // 5) One-click tighten buttons append the host to policy lists and refresh the matrix.
    await ac.ev(`(() => { const b = document.querySelector('.approval-host-deny'); if (b) b.click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.denyHosts.includes('127.0.0.1') &&
        s.rows.deny_hosts && s.rows.deny_hosts.decision === 'deny', 4000);
    const denyOk = snap.denyHosts.split(/\\r?\\n/).includes('127.0.0.1') &&
        snap.rows.deny_hosts.decision === 'deny' &&
        snap.approvalStatus.includes('禁止写入名单');
    await ac.ev(`(() => { const b = document.querySelector('.approval-host-confirm'); if (b) b.click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.confirmHosts.includes('127.0.0.1') &&
        s.rows.confirm_hosts && s.rows.confirm_hosts.decision === 'confirm', 4000);
    const confirmOk = snap.confirmHosts.split(/\\r?\\n/).includes('127.0.0.1') &&
        snap.rows.confirm_hosts.decision === 'confirm' &&
        snap.approvalStatus.includes('始终确认名单');
    check('审批记忆 host buttons append 127.0.0.1 to 禁止写入 / 始终确认 textareas and update the policy matrix rows',
          denyOk && confirmOk,
          JSON.stringify({denyHosts: snap.denyHosts, confirmHosts: snap.confirmHosts,
                          denyRow: snap.rows.deny_hosts, confirmRow: snap.rows.confirm_hosts,
                          status: snap.approvalStatus}));

    // 6) Clear approval memory.
    await ac.ev(`(() => { document.querySelector('#approval-memory-clear').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.approvalStatus === '已清空审批记忆' &&
        s.approvalRows.length === 0 && s.approvalSummary.includes('暂无记录'), 8000);
    const fileEmpty = await waitMemoryFile(userDataDir, 0);
    check('清空审批记忆 clears the list, summary and persisted file (entries [])',
          snap.approvalStatus === '已清空审批记忆' && snap.approvalRows.length === 0 &&
          snap.approvalSummary.includes('暂无记录') &&
          fileEmpty && Array.isArray(fileEmpty.entries) && fileEmpty.entries.length === 0,
          JSON.stringify({status: snap.approvalStatus, summary: snap.approvalSummary, file: fileEmpty}));

    const failed = checks.filter((c) => !c.ok);
    log(`summary: ${checks.length - failed.length}/${checks.length} checks passed`);
    if (failed.length) throw new Error('failed checks: ' + failed.map((c) => c.name).join(' | '));
    exitCode = 0;
  } finally {
    try { if (ac) ac.close(); } catch (e) {}
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
    try { site.close(); llm.close(); } catch (e) {}
    await sleep(500);
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
    for (const d of [userDataDir, exportsDir]) {
      for (let i = 0; i < 4; i++) {
        try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); break; } catch (e) { await sleep(300); }
      }
    }
  }
  process.exit(exitCode);
}

main().catch((e) => {
  console.error('[m9-approvalmemory-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
