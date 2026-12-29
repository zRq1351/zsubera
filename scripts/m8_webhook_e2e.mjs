#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// External notification webhook (Unreleased) E2E:
//   - Settings exposes #notify-webhook-url / #notify-save / #notify-status;
//     an invalid ftp:// URL is rejected with 通知地址必须是有效的 http/https 地址,
//     a valid http://127.0.0.1 URL saves (通知 Webhook 已保存) and survives a
//     settings reload (tab switch → getSettings);
//   - completing a foreground task POSTs a JSON event {source:"zsubera",
//     event:"task_completed", ok:true, title:任务已完成：…, detail includes the
//     conclusion, url: page URL} to the webhook;
//   - failing a foreground task (HTTP 400) POSTs event "task_failed" with
//     ok:false and detail including 模型调用失败 / HTTP 400;
//   - a page watch hit alert POSTs event "schedule_alert" with the watch title
//     and detail including 命中关键词「有货」.
//
// Usage: node scripts/m8_webhook_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_webhook_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19090;
const LLM_PORT = 19091;
const HOOK_PORT = 19092;
const DEBUG_PORT = 19659;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const HOOK_URL = `http://127.0.0.1:${HOOK_PORT}/hook`;

const log = (...args) => console.log('[m8-webhook-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Webhook 测试页</title></head>
<body><h1>Webhook 测试页</h1><p>到货状态：有货</p></body></html>`;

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
        const userText = (parsed.messages || []).filter((m) => m.role === 'user')
            .map((m) => typeof m.content === 'string' ? m.content : '').join('\n');
        await sleep(50);
        if (userText.includes('通知失败测试')) {
          res.writeHead(400, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({error: {message: 'mock bad request', type: 'invalid_request_error'}}));
          return;
        }
        const content = userText.includes('通知成功测试') ?
            '通知测试完成。' : '默认完成。';
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({id: 'cmpl-webhook', object: 'chat.completion',
            choices: [{index: 0, finish_reason: 'stop',
                       message: {role: 'assistant', content}}],
            usage: {prompt_tokens: 30, completion_tokens: 8, total_tokens: 38}}));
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
        hooks.push({method: req.method, url: req.url,
                    contentType: String(req.headers['content-type'] || ''), json});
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
  const val = (s) => { const el = q(s); return el ? el.value : ''; };
  return {
    settingsShown: q('#view-settings') ? !q('#view-settings').hidden : false,
    status: txt('#status'), conclusion: txt('#conclusion'), error: txt('#error'),
    notifyValue: val('#notify-webhook-url'), notifyStatus: txt('#notify-status'),
    onboardingShown: q('#onboarding-overlay') ? !q('#onboarding-overlay').hidden : false,
    schedCards: Array.from(document.querySelectorAll('#sched-list .sched-card'))
        .map((li) => ((li.querySelector('.sched-name') || {}).textContent || '').trim()),
    schedStatus: txt('#sched-status'),
  };
})()`;

async function waitUi(cdp, pred, timeoutMs = 15000, stepMs = 100) {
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
  const hooks = [];
  const llm = await startLlm();
  const webhook = await startWebhook(hooks);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-webhook-'));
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
      ZSUBERA_LLM_API_KEY: 'sk-e2e-webhook',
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
      ready = await ac.ev(`Boolean(document.querySelector('#notify-webhook-url')) && Boolean(document.querySelector('#start')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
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

    // Settings: validation + save + reload persistence.
    await ac.ev(`(() => { document.querySelector('#tab-settings').click(); return true; })()`);
    await waitUi(ac, (s) => s.settingsShown, 6000);
    await ac.ev(`(() => {
      const el = document.getElementById('notify-webhook-url');
      el.value = 'ftp://bad.example/hook';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.getElementById('notify-save').click();
      return true;
    })()`);
    snap = await waitUi(ac, (s) => s.notifyStatus.includes('通知地址必须是有效的 http/https 地址'), 6000);
    const invalidRejected = snap.notifyStatus.includes('通知地址必须是有效的 http/https 地址');
    await ac.ev(`(() => {
      const el = document.getElementById('notify-webhook-url');
      el.value = ${JSON.stringify(HOOK_URL)};
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.getElementById('notify-save').click();
      return true;
    })()`);
    snap = await waitUi(ac, (s) => s.notifyStatus.includes('通知 Webhook 已保存'), 6000);
    const savedOk = snap.notifyStatus.includes('通知 Webhook 已保存');
    // Tab switch → getSettings → field reloaded from the saved pref.
    await ac.ev(`(() => { document.querySelector('#tab-task').click(); return true; })()`);
    await sleep(200);
    await ac.ev(`(() => { document.querySelector('#tab-settings').click(); return true; })()`);
    await sleep(500);
    snap = await waitUi(ac, (s) => s.settingsShown && s.notifyValue === HOOK_URL, 6000);
    check('settings validates the webhook URL (ftp rejected), saves a valid http URL and restores it after reloading settings',
          invalidRejected && savedOk && snap.notifyValue === HOOK_URL &&
          hooks.length === 0,
          JSON.stringify({invalidRejected, savedOk, value: snap.notifyValue}));

    // Foreground successful task.
    await ac.ev(`(() => { document.querySelector('#tab-task').click(); return true; })()`);
    await sleep(200);
    const submit = async (intent) => {
      await ac.ev(`(() => {
        const el = document.getElementById('intent');
        el.value = ${JSON.stringify(intent)};
        el.dispatchEvent(new Event('input', {bubbles: true}));
        return true;
      })()`);
      await ac.ev(`(() => { document.getElementById('start').click(); return true; })()`);
    };
    await submit('通知成功测试：完成后通知我');
    snap = await waitUi(ac, (s) => s.status === '已完成' || s.status === '失败', 25000);
    const hookOk = await waitHook(hooks, (h) => h.json.event === 'task_completed');
    check('a completed foreground task POSTs a JSON task_completed webhook with title, conclusion detail, page URL and ok=true',
          snap.status === '已完成' && Boolean(hookOk) &&
          hookOk.method === 'POST' && hookOk.url === '/hook' &&
          hookOk.contentType.includes('application/json') &&
          hookOk.json.source === 'zsubera' && hookOk.json.ok === true &&
          hookOk.json.title === '任务已完成：通知成功测试：完成后通知我' &&
          String(hookOk.json.detail || '').includes('通知测试完成。') &&
          hookOk.json.url === PAGE_URL && Number(hookOk.json.at) > 0,
          JSON.stringify({status: snap.status, hook: hookOk && hookOk.json}));

    // Foreground failing task.
    const okCountBeforeFail = hooks.length;
    await submit('通知失败测试：应失败并通知');
    snap = await waitUi(ac, (s) => s.status === '失败', 25000);
    const hookFail = await waitHook(hooks, (h) => h.json.event === 'task_failed');
    check('a failed foreground task POSTs task_failed with ok=false and the error detail (模型调用失败 / HTTP 400)',
          snap.status === '失败' && Boolean(hookFail) &&
          hookFail.json.ok === false &&
          String(hookFail.json.title || '').includes('通知失败测试') &&
          String(hookFail.json.detail || '').includes('模型调用失败') &&
          String(hookFail.json.detail || '').includes('HTTP 400') &&
          hookFail.json.url === PAGE_URL && hooks.length === okCountBeforeFail + 1,
          JSON.stringify({status: snap.status, hook: hookFail && hookFail.json}));

    // Watch alert (AddAlert hook).
    await ac.ev(`(() => { document.querySelector('#tab-schedules').click(); return true; })()`);
    await sleep(250);
    await ac.ev(`(() => {
      const set = (id, v) => { const el = document.getElementById(id); el.value = v;
        el.dispatchEvent(new Event('input', {bubbles: true})); el.dispatchEvent(new Event('change', {bubbles: true})); };
      set('sched-kind', 'watch');
      set('sched-name', 'Webhook盯梢');
      set('sched-url', ${JSON.stringify(PAGE_URL)});
      set('sched-condition', 'contains');
      set('sched-keyword', '有货');
      set('sched-interval', '60');
      document.getElementById('sched-add').click();
      return true;
    })()`);
    snap = await waitUi(ac, (s) => s.schedCards.includes('Webhook盯梢'), 8000);
    await ac.ev(`(() => {
      const card = Array.from(document.querySelectorAll('#sched-list .sched-card'))
          .find((li) => ((li.querySelector('.sched-name') || {}).textContent || '').trim() === 'Webhook盯梢');
      if (!card) return false; card.querySelector('.sched-run').click(); return true;
    })()`);
    const hookAlert = await waitHook(hooks, (h) => h.json.event === 'schedule_alert', 20000);
    check('a page watch hit alert POSTs a schedule_alert webhook with the watch title and 命中关键词 detail',
          Boolean(hookAlert) &&
          hookAlert.json.ok === true &&
          String(hookAlert.json.title || '').includes('页面盯梢：Webhook盯梢') &&
          String(hookAlert.json.title || '').includes('命中关键词「有货」') &&
          String(hookAlert.json.detail || '').includes('命中关键词「有货」') &&
          hookAlert.json.url === PAGE_URL,
          JSON.stringify({hook: hookAlert && hookAlert.json, totalHooks: hooks.length}));
    const events = hooks.map((h) => h.json && h.json.event);
    check('all webhook deliveries are POST application/json JSON payloads with source=zsubera (exactly 3 events, no duplicates)',
          hooks.length === 3 && events.join(',') === 'task_completed,task_failed,schedule_alert' &&
          hooks.every((h) => h.method === 'POST' && h.contentType.includes('application/json') &&
              h.json && h.json.source === 'zsubera' && typeof h.json.at === 'number'),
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
  console.error('[m8-webhook-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
