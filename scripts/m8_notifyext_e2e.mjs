#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Extended notification webhook coverage (Unreleased) E2E:
//   - webhook configured in settings + strict policy on (every write needs
//     confirmation);
//   - a successful background task posts event "background_completed" (ok=true,
//     title 后台任务已完成：…, detail includes conclusion 后台完成。, url "");
//   - a foreground task whose fill needs confirmation posts "action_required"
//     while the confirmation card is pending (ok=false, title 需要你确认操作：…,
//     detail has reason/effect, url = page URL); after clicking 拒绝 the task
//     finishes and posts "task_completed";
//   - a failing background task (HTTP 400) posts "background_failed" with
//     ok=false, title 后台任务结束（失败）：… and detail including 模型调用失败 /
//     HTTP 400;
//   - exactly those four events are delivered in order, no duplicates.
//
// Usage: node scripts/m8_notifyext_e2e.mjs
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.ZSUBERA_CHROME ||
    path.join(REPO, 'chromium', 'src', 'out', 'Agent', 'chrome.exe');
const AGENTD = process.env.ZSUBERA_AGENTD_PATH ||
    path.join(REPO, 'agentd', 'target', 'release', 'agentd.exe');
const POLICY = path.join(REPO, 'policy.toml');
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_notifyext_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19140;
const LLM_PORT = 19141;
const HOOK_PORT = 19142;
const DEBUG_PORT = 19669;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const HOOK_URL = `http://127.0.0.1:${HOOK_PORT}/hook`;

const log = (...args) => console.log('[m8-notifyext-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>通知扩展测试页</title></head>
<body><h1>通知扩展测试页</h1><input id="q" placeholder="输入"><div id="out">未提交</div></body></html>`;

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
        const msgs = parsed.messages || [];
        const toolMsgs = msgs.filter((m) => m.role === 'tool');
        const userText = String(((msgs.find((m) => m.role === 'user')) || {}).content || '');
        await sleep(50);
        const json = (obj, status = 200) => {
          res.writeHead(status, {'Content-Type': 'application/json'});
          res.end(JSON.stringify(obj));
        };
        if (userText.includes('后台失败通知测试')) {
          json({error: {message: 'mock background failure', type: 'invalid_request_error'}}, 400);
          return;
        }
        if (userText.includes('确认通知测试')) {
          if (toolMsgs.length === 0) {
            json({id: 'cmpl-confirm', object: 'chat.completion',
                  choices: [{index: 0, finish_reason: 'tool_calls',
                             message: {role: 'assistant', content: '',
                                       tool_calls: [{id: 'call_fill_confirm', type: 'function',
                                           function: {name: 'fill',
                                                      arguments: JSON.stringify({selector: '#q', value: 'abc'})}}]}}],
                  usage: {prompt_tokens: 20, completion_tokens: 10, total_tokens: 30}});
            return;
          }
          json({id: 'cmpl-confirm2', object: 'chat.completion',
                choices: [{index: 0, finish_reason: 'stop',
                           message: {role: 'assistant', content: '确认测试结束。'}}],
                usage: {prompt_tokens: 30, completion_tokens: 12, total_tokens: 42}});
          return;
        }
        json({id: 'cmpl-bg', object: 'chat.completion',
              choices: [{index: 0, finish_reason: 'stop',
                         message: {role: 'assistant', content: '后台完成。'}}],
              usage: {prompt_tokens: 10, completion_tokens: 5, total_tokens: 15}});
      });
    });
    s.listen(LLM_PORT, '127.0.0.1', () => resolve(s));
  });
}

function startWebhook(hooks) {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        let json = null;
        try { json = JSON.parse(body); } catch (e) {}
        hooks.push({method: req.method, json});
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end('{"ok":true}');
      });
    });
    s.listen(HOOK_PORT, '127.0.0.1', () => resolve(s));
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
      for (const {reject} of this.pending.values()) reject(new Error('CDP websocket closed'));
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
  const txt = (s) => (document.querySelector(s) || {}).textContent || '';
  const q = (s) => document.querySelector(s);
  return {
    status: txt('#status'), conclusion: txt('#conclusion'), pending: q('#confirm-card') ? !q('#confirm-card').hidden : false,
    bgHidden: q('#background-card') ? q('#background-card').hidden : true,
    bgStatus: txt('#bg-status'), bgIntent: txt('#bg-intent'), bgConclusion: txt('#bg-conclusion'),
    policyStatus: txt('#policy-status'), notifyStatus: txt('#notify-status'),
    onboardingShown: q('#onboarding-overlay') ? !q('#onboarding-overlay').hidden : false,
  };
})()`;

async function waitUi(cdp, pred, timeoutMs = 20000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await cdp.ev(READ);
    if (pred(last)) return last;
    await sleep(stepMs);
  }
  return last;
}

async function waitHook(hooks, pred, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = hooks.find((h) => h.json && (() => { try { return pred(h); } catch (e) { return false; } })());
    if (hit) return hit;
    await sleep(150);
  }
  return null;
}

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const llm = await startLlm();
  const hooks = [];
  const webhook = await startWebhook(hooks);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-notifyext-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, PAGE_URL,
  ], {
    env: {
      ...env,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'sk-e2e-notifyext',
      ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
      ZSUBERA_NO_SHELL_OPEN: '1',
    },
    stdio: 'ignore',
  });
  let ac = null;
  let exitCode = 1;
  try {
    await waitDebug();
    await sleep(600);
    const tab = await (await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'})).json();
    await sleep(800);
    ac = new Cdp(tab.webSocketDebuggerUrl);
    await ac.open();
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await ac.ev(`Boolean(document.querySelector('#notify-webhook-url')) && Boolean(document.querySelector('#policy-strict')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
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

    // Configure webhook + strict policy (all writes need confirmation).
    await ac.ev(`(() => { document.querySelector('#tab-settings').click(); return true; })()`);
    await sleep(300);
    await ac.ev(`(() => {
      const el = document.getElementById('notify-webhook-url');
      el.value = ${JSON.stringify(HOOK_URL)};
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.getElementById('notify-save').click();
      return true;
    })()`);
    await waitUi(ac, (s) => s.notifyStatus.includes('通知 Webhook 已保存'), 6000);
    await ac.ev(`(() => {
      const s = document.querySelector('#policy-strict');
      s.checked = true; s.dispatchEvent(new Event('change', {bubbles: true}));
      document.querySelector('#policy-save').click();
      return true;
    })()`);
    await waitUi(ac, (s) => /已保存/.test(s.policyStatus), 8000);
    await ac.ev(`(() => { document.querySelector('#tab-task').click(); return true; })()`);
    await sleep(250);
    const setIntent = async (intent) => {
      await ac.ev(`(() => {
        const el = document.getElementById('intent');
        el.value = ${JSON.stringify(intent)};
        el.dispatchEvent(new Event('input', {bubbles: true}));
        return true;
      })()`);
    };

    // 1) Successful background task.
    await setIntent('后台任务通知测试：完成后通知');
    await ac.ev(`(() => { document.getElementById('run-background').click(); return true; })()`);
    snap = await waitUi(ac, (s) => !s.bgHidden && s.bgConclusion.includes('后台完成。'), 30000);
    const hookBgOk = await waitHook(hooks, (h) => h.json.event === 'background_completed');
    check('a completed background task posts background_completed once with intent title, conclusion detail and empty url',
          Boolean(hookBgOk) && hookBgOk.method === 'POST' &&
          hookBgOk.json.source === 'zsubera' && hookBgOk.json.ok === true &&
          hookBgOk.json.title === '后台任务已完成：后台任务通知测试：完成后通' &&
          String(hookBgOk.json.detail || '').includes('后台完成。') &&
          hookBgOk.json.url === '' &&
          hooks.filter((h) => h.json && h.json.event === 'background_completed').length === 1,
          JSON.stringify({hook: hookBgOk && hookBgOk.json, bgConclusion: snap.bgConclusion.slice(0, 40)}));

    // 2) Foreground task needing confirmation (strict policy).
    await setIntent('确认通知测试：填写输入框');
    await ac.ev(`(() => { document.getElementById('start').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.pending, 25000);
    const hookAction = await waitHook(hooks, (h) => h.json.event === 'action_required');
    check('a pending manual confirmation posts action_required (ok=false, 需要你确认操作 title, reason/effect detail, page URL) while the card is shown',
          snap.pending && Boolean(hookAction) &&
          hookAction.json.ok === false &&
          String(hookAction.json.title || '').startsWith('需要你确认操作：') &&
          String(hookAction.json.title || '').length > '需要你确认操作：'.length &&
          String(hookAction.json.detail || '').trim().length > 0 &&
          hookAction.json.url === PAGE_URL,
          JSON.stringify({pending: snap.pending, hook: hookAction && hookAction.json}));
    // Reject the confirmation so the task can finish; a task_completed event follows.
    await ac.ev(`(() => { document.querySelector('#confirm-reject').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status === '失败', 25000);
    const hookDone = await waitHook(hooks, (h) => h.json.event === 'task_completed' &&
        String(h.json.title || '').includes('确认通知测试'));
    check('rejecting the confirmation lets the task finish and posts task_completed for it',
          snap.status === '已完成' && (snap.conclusion || '').includes('确认测试结束。') &&
          Boolean(hookDone) && hookDone.json.ok === true &&
          hookDone.json.title === '任务已完成：确认通知测试：填写输入框',
          JSON.stringify({status: snap.status, hook: hookDone && hookDone.json}));

    // 3) Failing background task.
    await setIntent('后台失败通知测试：应失败');
    await ac.ev(`(() => { document.getElementById('run-background').click(); return true; })()`);
    const hookBgFail = await waitHook(hooks, (h) => h.json.event === 'background_failed', 30000);
    check('a failed background task posts background_failed with ok=false, 后台任务结束（失败） title and HTTP 400 detail',
          Boolean(hookBgFail) &&
          hookBgFail.json.ok === false &&
          hookBgFail.json.title === '后台任务结束（失败）：后台失败通知测试：应失败' &&
          String(hookBgFail.json.detail || '').includes('模型调用失败') &&
          String(hookBgFail.json.detail || '').includes('HTTP 400') &&
          hookBgFail.json.url === '',
          JSON.stringify({hook: hookBgFail && hookBgFail.json}));

    const events = hooks.map((h) => h.json && h.json.event);
    check('exactly the four expected events are delivered in order with no duplicates',
          hooks.length === 4 &&
          events.join(',') === 'background_completed,action_required,task_completed,background_failed',
          JSON.stringify({events}));

    const failed = checks.filter((c) => !c.ok);
    log(`summary: ${checks.length - failed.length}/${checks.length} checks passed`);
    if (failed.length) throw new Error('failed checks: ' + failed.map((c) => c.name).join(' | '));
    exitCode = 0;
  } finally {
    try { if (ac) ac.close(); } catch (e) {}
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
    try { llm.closeAllConnections && llm.closeAllConnections(); llm.close(); } catch (e) {}
    try { site.closeAllConnections && site.closeAllConnections(); site.close(); } catch (e) {}
    try { webhook.closeAllConnections && webhook.closeAllConnections(); webhook.close(); } catch (e) {}
    await sleep(600);
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
  }
  process.exit(exitCode);
}

main().catch((e) => {
  console.error('[m8-notifyext-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
