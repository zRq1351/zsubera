#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Multi-tab research board (0.30.0) E2E:
//   - the research board lists the window's normal http/https tabs (3 pages)
//     and excludes the chrome://agent tab;
//   - clicking 开始对比研究 with fewer than 2 checked pages refuses with
//     「至少选择 2 个页面（当前 0 个）」 and makes no model call;
//   - checking 2 pages updates 「已选 2/5 个页面（至少 2 个）」 and starting
//     composes a research task carrying both [1]/[2] titles + URLs, Markdown
//     comparison-table and source-citation requirements, but not the unselected
//     third page; the task completes.
//
// Usage: node scripts/m9_researchboard_e2e.mjs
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
const SITE_PORT = 19088;
const LLM_PORT = 19089;
const DEBUG_PORT = 19684;
const BASE = `http://127.0.0.1:${SITE_PORT}`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const TITLE_A = '研究页面 A：轻量笔记本';
const TITLE_B = '研究页面 B：专业笔记本';
const TITLE_C = '研究页面 C：游戏笔记本';
const URL_A = `${BASE}/a.html`;
const URL_B = `${BASE}/b.html`;
const URL_C = `${BASE}/c.html`;
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m9_researchboard_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const log = (...args) => console.log('[m9-researchboard-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const page = (title, body) => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1><p>${body}</p></body></html>`;

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      if (req.url.startsWith('/a.html')) {
        res.end(page(TITLE_A, '重量 1.2kg，续航 14 小时，适合随身携带。'));
      } else if (req.url.startsWith('/b.html')) {
        res.end(page(TITLE_B, '重量 1.8kg，续航 9 小时，独显适合设计渲染。'));
      } else {
        res.end(page(TITLE_C, '重量 2.6kg，续航 4 小时，高刷新率适合游戏。'));
      }
    });
    s.listen(SITE_PORT, '127.0.0.1', () => resolve(s));
  });
}

function startLlm(requests) {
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
        requests.push(parsed);
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({id: 'cmpl-research', object: 'chat.completion',
                                choices: [{index: 0, finish_reason: 'stop',
                                           message: {role: 'assistant', content: '对比研究完成：A 与 B 的差异如下。'}}]}));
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
  const txt = (s) => ((q(s) || {}).textContent || '').trim();
  const tabs = Array.from(document.querySelectorAll('#research-tab-list .research-tab')).map((el) => {
    const box = el.querySelector('.research-tab-checkbox');
    return {
      title: ((el.querySelector('.research-tab-title') || {}).textContent || '').trim(),
      url: (box && box.dataset['url']) || '',
      checked: Boolean(box && box.checked),
    };
  });
  return {
    ready: Boolean(q('#research-start')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function',
    onboardingShown: q('#onboarding-overlay') ? !q('#onboarding-overlay').hidden : false,
    researchStatus: txt('#research-status'),
    tabs,
    startDisabled: q('#research-start') ? q('#research-start').disabled : true,
    intent: q('#intent') ? q('#intent').value : '',
    conclusion: txt('#conclusion'),
    status: txt('#status'),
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

const lastUserText = (req) => (req.messages || []).filter((m) => m.role === 'user')
    .map((m) => String(m.content || '')).join('\n');

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const requests = [];
  const llm = await startLlm(requests);
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m9-research-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  Object.assign(env, {
    ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
    ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
    ZSUBERA_LLM_API_KEY: '[REDACTED]',
    ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
    ZSUBERA_VAULT_TARGET: VAULT_TARGET,
    ZSUBERA_NO_SHELL_OPEN: '1',
  });
  const chrome = spawn(CHROME, [
    `--user-data-dir=${ud}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, URL_A,
  ], {env, stdio: 'ignore'});
  let ac = null;
  let exitCode = 1;
  try {
    await waitDebug();
    await fetch(`${D}/json/new?` + encodeURIComponent(URL_B), {method: 'PUT'});
    await fetch(`${D}/json/new?` + encodeURIComponent(URL_C), {method: 'PUT'});
    await sleep(900);
    const tab = await (await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'})).json();
    await sleep(900);
    ac = new Cdp(tab.webSocketDebuggerUrl);
    await ac.open();
    let ready = false;
    for (let i = 0; i < 80; i++) {
      ready = await ac.ev(`Boolean(document.querySelector('#research-tab-list')) && Boolean(document.querySelector('#research-start')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('agent UI not ready');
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

    // 1) Open-tabs list.
    await ac.ev(`(() => { document.querySelector('#research-refresh-tabs').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.tabs.length >= 3 &&
        [TITLE_A, TITLE_B, TITLE_C].every((t) => s.tabs.some((x) => x.title === t)), 10000);
    const urls = snap.tabs.map((t) => t.url);
    check('research board lists the 3 normal http/https tabs (titles + URLs) and excludes the chrome://agent tab',
          snap.tabs.length === 3 &&
          snap.tabs.some((t) => t.title === TITLE_A && t.url === URL_A) &&
          snap.tabs.some((t) => t.title === TITLE_B && t.url === URL_B) &&
          snap.tabs.some((t) => t.title === TITLE_C && t.url === URL_C) &&
          !urls.some((u) => u.startsWith('chrome://')) &&
          snap.researchStatus.includes('已选 0/5 个页面'),
          JSON.stringify({tabs: snap.tabs, status: snap.researchStatus}));

    // 2) Start with 0 selected refused.
    await ac.ev(`(() => { document.querySelector('#research-start').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.researchStatus.includes('至少选择 2 个页面'), 4000);
    await sleep(300);
    check('clicking 开始对比研究 with 0 selected refuses with 「至少选择 2 个页面（当前 0 个）」 and makes no model call',
          snap.researchStatus === '至少选择 2 个页面（当前 0 个）' && requests.length === 0,
          JSON.stringify({status: snap.researchStatus, requests: requests.length}));

    // 3) Select A and B, start research task.
    await ac.ev(`(() => {
      const boxes = Array.from(document.querySelectorAll('#research-tab-list .research-tab-checkbox'));
      for (const url of [${JSON.stringify(URL_A)}, ${JSON.stringify(URL_B)}]) {
        const box = boxes.find((b) => b.dataset['url'] === url);
        if (box) { box.checked = true; box.dispatchEvent(new Event('change', {bubbles: true})); }
      }
      return true;
    })()`);
    snap = await waitUi(ac, (s) => s.tabs.filter((t) => t.checked).length === 2 &&
        s.researchStatus.includes('已选 2/5 个页面'), 4000);
    const selectedOk = snap.tabs.filter((t) => t.checked).length === 2 &&
        snap.researchStatus === '已选 2/5 个页面（至少 2 个）';
    await ac.ev(`(() => { document.querySelector('#research-start').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.conclusion.includes('对比研究完成：A 与 B 的差异如下'), 20000);
    const req = requests.find((r) => lastUserText(r).includes('请对以下 2 个页面做对比研究'));
    const prompt = req ? lastUserText(req) : '';
    check('selecting 2 pages shows 「已选 2/5 个页面（至少 2 个）」; starting composes the research task with [1]/[2] titles+URLs, comparison-table and citation requirements (C excluded) and it completes',
          selectedOk && Boolean(req) &&
          prompt.includes('请对以下 2 个页面做对比研究（这是研究者发起的多来源研究任务）：') &&
          prompt.includes(`[1] 《${TITLE_A}》 ${URL_A}`) &&
          prompt.includes(`[2] 《${TITLE_B}》 ${URL_B}`) &&
          prompt.includes('Markdown 对比表格') &&
          prompt.includes('来源编号') &&
          prompt.includes('不要编造') &&
          !prompt.includes(TITLE_C) && !prompt.includes(URL_C) &&
          snap.intent.includes(`《${TITLE_A}》`) &&
          snap.conclusion.includes('对比研究完成'),
          JSON.stringify({selectedOk, hasA: prompt.includes(TITLE_A), hasB: prompt.includes(TITLE_B),
                          hasC: prompt.includes(TITLE_C), conclusion: snap.conclusion.slice(0, 50)}));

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
    for (let i = 0; i < 4; i++) {
      try { fs.rmSync(ud, {recursive: true, force: true, maxRetries: 2}); break; } catch (e) { await sleep(300); }
    }
  }
  process.exit(exitCode);
}

main().catch((e) => {
  console.error('[m9-researchboard-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
