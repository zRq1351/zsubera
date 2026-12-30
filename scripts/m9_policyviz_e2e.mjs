#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Policy visualization & simulator (Unreleased, 0.29 batch #1) E2E:
//   - 安全策略 panel renders #policy-matrix with 7 rows (read/write_same/
//     write_cross/funds_identity/confirm_hosts/deny_hosts/read_only) with
//     default decisions allow/preview/confirm/confirm/off/off/off;
//   - #policy-test-host + #policy-test-action + #policy-test-run simulate
//     decisions from current form values (unsaved edits included): confirm
//     host match, deny host match (subdomain), deny > confirm precedence, read
//     bypasses site lists, defaults for same/cross/funds;
//   - strict checkbox updates both matrix and same-site simulation;
//   - saving normalizes a pasted URL into a hostname, persists after reload,
//     and matrix/simulator reflect the saved rules;
//   - enabling 只读模式 marks the matrix row 已开启 and simulator denies all
//     writes while reads stay allowed.
//
// Usage: node scripts/m9_policyviz_e2e.mjs
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.ZSUBERA_CHROME ||
    path.join(REPO, 'chromium', 'src', 'out', 'Agent', 'chrome.exe');
const DEBUG_PORT = 19675;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const log = (...args) => console.log('[m9-policyviz-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
    await sleep(500);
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
      label: ((el.querySelector('.policy-matrix-decision') || {}).textContent || '').trim(),
      name: ((el.querySelector('.policy-matrix-name') || {}).textContent || '').trim(),
      detail: ((el.querySelector('.policy-matrix-detail') || {}).textContent || '').trim(),
    };
  }
  const result = q('#policy-test-result');
  return {
    viewSettingsShown: q('#view-settings') ? !q('#view-settings').hidden : false,
    rows,
    rowCount: qa('#policy-matrix .policy-matrix-row').length,
    policySummary: txt('#policy-summary'),
    policyStatus: txt('#policy-status'),
    confirmHosts: val('#policy-confirm-hosts'),
    denyHosts: val('#policy-deny-hosts'),
    strictChecked: q('#policy-strict') ? q('#policy-strict').checked : false,
    testHost: val('#policy-test-host'),
    testAction: val('#policy-test-action'),
    testResult: txt('#policy-test-result'),
    testDecision: result ? (result.dataset['decision'] || '') : '',
    readOnlyChecked: q('#read-only-mode') ? q('#read-only-mode').checked : false,
    readOnlyStatus: txt('#read-only-status'),
    onboardingShown: q('#onboarding-overlay') ? !q('#onboarding-overlay').hidden : false,
  };
})()`;

async function waitUi(cdp, pred, timeoutMs = 8000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await cdp.ev(READ);
    if (pred(last)) return last;
    await sleep(stepMs);
  }
  return last;
}

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m9-policyviz-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  Object.assign(env, {
    TEMP: 'D:\\zsubera-test-temp', TMP: 'D:\\zsubera-test-temp',
    ZSUBERA_AGENTD_PATH: path.join(REPO, 'agentd', 'target', 'release', 'agentd.exe'),
    ZSUBERA_POLICY_FILE: path.join(REPO, 'policy.toml'),
    ZSUBERA_LLM_BASE_URL: 'http://127.0.0.1:9/v1',
    ZSUBERA_LLM_API_KEY: 'sk-e2e-policyviz',
    ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
    ZSUBERA_VAULT_TARGET: 'Zsubera/LLM-API-Key-E2E/m9_policyviz_e2e',
    ZSUBERA_NO_SHELL_OPEN: '1',
  });
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, 'about:blank',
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
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await ac.ev(`Boolean(document.querySelector('#policy-matrix')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('agent UI not ready');
    let snap = await ac.ev(READ);
    if (snap.onboardingShown) {
      await ac.ev(`(() => { const b = document.querySelector('#ob-skip'); if (b) b.click(); return true; })()`);
      await waitUi(ac, (s) => !s.onboardingShown, 5000);
    }
    await ac.ev(`(() => { document.querySelector('#tab-settings').click(); return true; })()`);
    await sleep(300);
    const openPolicy = async () => {
      await ac.ev(`(() => { const n = document.querySelector('.settings-nav-item[data-section="policy-panel"]'); if (n) n.click(); return true; })()`);
      await sleep(150);
    };
    const setVal = async (id, value, eventName = 'input') => {
      await ac.ev(`(() => { const el = document.getElementById(${JSON.stringify(id)}); el.value = ${JSON.stringify(value)};
        el.dispatchEvent(new Event(${JSON.stringify(eventName)}, {bubbles: true})); return true; })()`);
    };
    const setChecked = async (id, checked) => {
      await ac.ev(`(() => { const el = document.getElementById(${JSON.stringify(id)}); el.checked = ${checked ? 'true' : 'false'};
        el.dispatchEvent(new Event('change', {bubbles: true})); return true; })()`);
    };
    const simulate = async (host, action) => {
      await setVal('policy-test-host', host, 'input');
      await setVal('policy-test-action', action, 'change');
      await ac.ev(`(() => { document.getElementById('policy-test-run').click(); return true; })()`);
      await sleep(80);
      return ac.ev(READ);
    };
    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    // 1) Default matrix + simulator initial hint.
    snap = await waitUi(ac, (s) => s.viewSettingsShown && s.rowCount === 7, 8000);
    const r0 = snap.rows;
    check('安全策略 panel renders #policy-matrix with 7 rows at defaults: read allow, same-site preview, cross/funds confirm, host lists off, read-only off; simulator shows input prompt',
          snap.rowCount === 7 &&
          r0.read && r0.read.decision === 'allow' && r0.read.label === '允许' &&
          r0.write_same && r0.write_same.decision === 'preview' && r0.write_same.label === '预览后放行' &&
          r0.write_cross && r0.write_cross.decision === 'confirm' &&
          r0.funds_identity && r0.funds_identity.decision === 'confirm' &&
          r0.confirm_hosts && r0.confirm_hosts.decision === 'off' && r0.confirm_hosts.label === '未配置' &&
          r0.deny_hosts && r0.deny_hosts.decision === 'off' && r0.deny_hosts.label === '未配置' &&
          r0.read_only && r0.read_only.decision === 'off' && r0.read_only.label === '未开启' &&
          snap.testResult === '请输入站点主机名或网址' && snap.testDecision === '',
          JSON.stringify({rowCount: snap.rowCount, rows: Object.keys(r0).map((k) => [k, r0[k].decision, r0[k].label]),
                          testResult: snap.testResult}));

    // 2) Simulator with unsaved form rules, subdomains, precedence, read bypass.
    await setVal('policy-confirm-hosts', 'shop.example.com');
    await setVal('policy-deny-hosts', 'bank.example.com');
    snap = await waitUi(ac, (s) => s.rows.confirm_hosts.decision === 'confirm' &&
        s.rows.deny_hosts.decision === 'deny', 3000);
    const shop = await simulate('https://shop.example.com/item?x=1', 'write_same');
    const bank = await simulate('sub.bank.example.com', 'write_cross');
    const bankRead = await simulate('sub.bank.example.com', 'read');
    const otherSame = await simulate('other.example.org', 'write_same');
    const otherCross = await simulate('other.example.org', 'write_cross');
    const otherFunds = await simulate('other.example.org', 'funds_identity');
    await setVal('policy-deny-hosts', 'bank.example.com\nshop.example.com');
    const overlap = await simulate('shop.example.com', 'write_same');
    await setVal('policy-deny-hosts', 'bank.example.com');
    check('simulator uses current unsaved form rules: confirm-host match (URL normalized) needs 人工确认, deny-host + subdomain denies writes, read bypasses deny list, defaults for other/same/cross/funds, and deny takes precedence over confirm',
          snap.rows.confirm_hosts.label === '需要人工确认' &&
          snap.rows.confirm_hosts.detail.includes('shop.example.com') &&
          snap.rows.deny_hosts.label === '直接拒绝' &&
          shop.testDecision === 'confirm' && shop.testResult.includes('判定：需要人工确认') &&
          shop.testResult.includes('命中「始终需要人工确认」站点规则：shop.example.com') &&
          bank.testDecision === 'deny' &&
          bank.testResult.includes('命中「禁止写入」站点规则：bank.example.com') &&
          bankRead.testDecision === 'allow' &&
          bankRead.testResult.includes('默认策略：只读操作直接放行') &&
          otherSame.testDecision === 'preview' &&
          otherSame.testResult.includes('同站普通写操作附预览后放行') &&
          otherCross.testDecision === 'confirm' &&
          otherCross.testResult.includes('跨站写操作需要人工确认') &&
          otherFunds.testDecision === 'confirm' &&
          otherFunds.testResult.includes('资金/身份类操作需要人工确认') &&
          otherFunds.testResult.includes('¥500 直接拒绝') &&
          overlap.testDecision === 'deny' &&
          overlap.testResult.includes('命中「禁止写入」站点规则：shop.example.com'),
          JSON.stringify({shop: [shop.testDecision, shop.testResult], bank: [bank.testDecision, bank.testResult],
                          bankRead: [bankRead.testDecision, bankRead.testResult],
                          otherSame: [otherSame.testDecision, otherSame.testResult],
                          otherCross: [otherCross.testDecision, otherCross.testResult],
                          otherFunds: [otherFunds.testDecision, otherFunds.testResult],
                          overlap: [overlap.testDecision, overlap.testResult]}));

    // 3) Strict mode toggles matrix + simulator.
    await setChecked('policy-strict', true);
    snap = await waitUi(ac, (s) => s.rows.write_same.decision === 'confirm' &&
        s.rows.write_same.label === '需要人工确认', 3000);
    const strictSame = await simulate('other.example.org', 'write_same');
    await setChecked('policy-strict', false);
    const nonStrictSnap = await waitUi(ac, (s) => s.rows.write_same.decision === 'preview' &&
        s.rows.write_same.label === '预览后放行', 3000);
    const nonStrictSame = await simulate('other.example.org', 'write_same');
    check('toggling policy-strict updates the matrix write_same row and simulator: strict needs 人工确认 with 严格模式 reason, unchecked restores 预览后放行',
          snap.rows.write_same.decision === 'confirm' &&
          strictSame.testDecision === 'confirm' &&
          strictSame.testResult.includes('已开启严格模式：同站普通写操作需要人工确认') &&
          nonStrictSnap.rows.write_same.decision === 'preview' &&
          nonStrictSame.testDecision === 'preview' &&
          nonStrictSame.testResult.includes('同站普通写操作附预览后放行'),
          JSON.stringify({strict: [snap.rows.write_same.decision, strictSame.testDecision, strictSame.testResult],
                          normal: [nonStrictSnap.rows.write_same.decision, nonStrictSame.testDecision, nonStrictSame.testResult]}));

    // 4) Save normalizes pasted URL and survives reload.
    await setVal('policy-confirm-hosts', 'https://shop.example.com/item');
    await setVal('policy-deny-hosts', 'bank.example.com');
    await setChecked('policy-strict', false);
    await ac.ev(`(() => { document.getElementById('policy-save').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.policyStatus === '策略已保存' &&
        s.confirmHosts === 'shop.example.com' &&
        s.rows.confirm_hosts.decision === 'confirm', 8000);
    await ac.send('Page.enable');
    await ac.send('Page.reload', {ignoreCache: true});
    await sleep(1200);
    for (let i = 0; i < 60; i++) {
      const ok = await ac.ev(`Boolean(document.querySelector('#policy-matrix')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ok) break;
      await sleep(300);
    }
    snap = await ac.ev(READ);
    if (snap.onboardingShown) {
      await ac.ev(`(() => { const b = document.querySelector('#ob-skip'); if (b) b.click(); return true; })()`);
      await waitUi(ac, (s) => !s.onboardingShown, 5000);
    }
    await ac.ev(`(() => { document.querySelector('#tab-settings').click(); return true; })()`);
    await openPolicy();
    snap = await waitUi(ac, (s) => s.confirmHosts === 'shop.example.com' &&
        s.denyHosts === 'bank.example.com' &&
        s.rows.confirm_hosts.decision === 'confirm' &&
        s.rows.deny_hosts.decision === 'deny', 8000);
    const savedShop = await simulate('shop.example.com', 'write_same');
    const savedBank = await simulate('bank.example.com', 'write_same');
    check('saving policy normalizes a pasted URL into shop.example.com, persists after reload, and the matrix/simulator use the saved confirm+deny rules',
          snap.confirmHosts === 'shop.example.com' && snap.denyHosts === 'bank.example.com' &&
          snap.rows.confirm_hosts.decision === 'confirm' &&
          snap.rows.confirm_hosts.detail.includes('shop.example.com') &&
          snap.rows.deny_hosts.decision === 'deny' &&
          snap.rows.deny_hosts.detail.includes('bank.example.com') &&
          snap.policySummary.includes('始终确认 1 个站点') && snap.policySummary.includes('禁止写入 1 个站点') &&
          savedShop.testDecision === 'confirm' &&
          savedShop.testResult.includes('命中「始终需要人工确认」站点规则：shop.example.com') &&
          savedBank.testDecision === 'deny' &&
          savedBank.testResult.includes('命中「禁止写入」站点规则：bank.example.com'),
          JSON.stringify({confirm: snap.confirmHosts, deny: snap.denyHosts,
                          summary: snap.policySummary,
                          shop: [savedShop.testDecision, savedShop.testResult],
                          bank: [savedBank.testDecision, savedBank.testResult]}));

    // 5) Read-only mode matrix + simulation.
    await setChecked('read-only-mode', true);
    await ac.ev(`(() => { document.getElementById('read-only-save').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.readOnlyStatus.includes('只读模式已开启') &&
        s.rows.read_only.decision === 'deny' && s.rows.read_only.label === '已开启', 8000);
    const roWrite = await simulate('other.example.org', 'write_same');
    const roRead = await simulate('other.example.org', 'read');
    check('enabling 只读模式 updates the matrix read_only row to 已开启 and denies all writes in the simulator (只读模式已开启), while reads stay 允许',
          snap.rows.read_only.decision === 'deny' && snap.rows.read_only.label === '已开启' &&
          snap.readOnlyChecked === true &&
          roWrite.testDecision === 'deny' &&
          roWrite.testResult.includes('判定：直接拒绝') &&
          roWrite.testResult.includes('只读模式已开启：所有写操作直接拒绝') &&
          roRead.testDecision === 'allow' &&
          roRead.testResult.includes('默认策略：只读操作直接放行'),
          JSON.stringify({row: snap.rows.read_only, write: [roWrite.testDecision, roWrite.testResult],
                          read: [roRead.testDecision, roRead.testResult]}));

    const failed = checks.filter((c) => !c.ok);
    log(`summary: ${checks.length - failed.length}/${checks.length} checks passed`);
    if (failed.length) throw new Error('failed checks: ' + failed.map((c) => c.name).join(' | '));
    exitCode = 0;
  } finally {
    try { if (ac) ac.close(); } catch (e) {}
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
    await sleep(600);
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
  }
  process.exit(exitCode);
}

main().catch((e) => {
  console.error('[m9-policyviz-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
