#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// M1 end-to-end test: read-only "open three pages, compare, conclude" task.
//
// Launches the locally built Chromium (out/Agent/chrome.exe) with a local
// static store site and a deterministic OpenAI-compatible stub LLM, opens
// chrome://agent, starts a task, and checks:
//   - conclusion is rendered in the WebUI
//   - trace items are expandable (<details>)
//   - agentd audit log recorded the read-only authorizations
//
// Usage: node scripts/m1_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m1_e2e';
// Isolate the OS credential vault from the user's real key and other E2E runs.
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});
const SITES_DIR = path.join(REPO, 'product', 'web', 'sites');

const SITE_PORT = Number(process.env.ZSUBERA_E2E_SITE_PORT || 18787);
const LLM_PORT = Number(process.env.ZSUBERA_E2E_LLM_PORT || 18788);
const DEBUG_PORT = 19333;

const PAGES = ['24f.html', '27q.html', '32u.html'].map(
    (name) => `http://127.0.0.1:${SITE_PORT}/sites/shop/p/${name}`);
const INTENT = `比较这三个页面的价格，告诉我哪个最划算：\n${PAGES.join('\n')}`;

const log = (...args) => console.log('[m1-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function startSiteServer() {
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
  };
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      if (!urlPath.startsWith('/sites/')) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      const rel = urlPath.slice('/sites/'.length);
      const file = path.normalize(path.join(SITES_DIR, rel));
      if (!file.startsWith(SITES_DIR) || !fs.existsSync(file)) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': types[path.extname(file)] || 'application/octet-stream',
      });
      fs.createReadStream(file).pipe(res);
    });
    server.listen(SITE_PORT, '127.0.0.1', () => resolve(server));
  });
}

function startFakeLlm() {
  let callCount = 0;
  const calls = [];
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) {
        res.writeHead(404);
        res.end();
        return;
      }
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        callCount += 1;
        const parsed = JSON.parse(body);
        calls.push(parsed);
        const messages = parsed.messages || [];
        const firstUser =
            (messages.find((m) => m.role === 'user') || {}).content || '';
        const urls =
            [...firstUser.matchAll(/https?:\/\/[^\s,，;；]+/g)].map(
                (m) => m[0]);
        const toolMessages = messages.filter((m) => m.role === 'tool');

        let message;
        if (toolMessages.length === 0) {
          message = {
            role: 'assistant',
            content: '',
            tool_calls: urls.map((url, index) => ({
              id: `call_${index + 1}`,
              type: 'function',
              function: {name: 'open_url', arguments: JSON.stringify({url})},
            })),
          };
        } else {
          const rows = toolMessages.map((m) => {
            try {
              const page = JSON.parse(m.content);
              const priceMatch = (page.text || '').match(/¥\s*([\d,]+)/);
              return {
                title: page.title || '?',
                url: page.url || '?',
                price: priceMatch ? Number(priceMatch[1].replace(/,/g, '')) : null,
              };
            } catch (e) {
              return {title: '?', url: '?', price: null};
            }
          });
          const valid = rows.filter((r) => r.price !== null);
          valid.sort((a, b) => a.price - b.price);
          const lines = rows.map((r) => {
            const price = r.price === null ? '未知' : `¥${r.price}`;
            return `- ${r.title}：${price}（${r.url}）`;
          });
          const best = valid[0];
          message = {
            role: 'assistant',
            content: `结论：${best ? best.title : '无法判断'} 最便宜（¥${
                best ? best.price : '?'}）。\n` + lines.join('\n'),
          };
        }
        const payload = JSON.stringify({
          id: `chatcmpl-${callCount}`,
          object: 'chat.completion',
          choices: [{
            index: 0,
            message,
            finish_reason: message.tool_calls ? 'tool_calls' : 'stop',
          }],
        });
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(payload);
      });
    });
    server.listen(LLM_PORT, '127.0.0.1', () => resolve({server, calls}));
  });
}

async function waitForDebugger() {
  for (let i = 0; i < 120; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
      if (res.ok) {
        return await res.json();
      }
    } catch (e) {
      // not up yet
    }
    await sleep(500);
  }
  throw new Error('Chrome DevTools endpoint did not come up');
}

class CdpConnection {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
  }
  async open() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, {once: true});
      this.ws.addEventListener('error', (e) => reject(new Error('ws error')), {
        once: true,
      });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const {resolve, reject} = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) {
          reject(new Error(JSON.stringify(msg.error)));
        } else {
          resolve(msg.result);
        }
      }
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, {resolve, reject});
      this.ws.send(JSON.stringify({id, method, params}));
    });
  }
  async evaluate(expression) {
    const out = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (out.exceptionDetails) {
      throw new Error('evaluate failed: ' + JSON.stringify(out.exceptionDetails));
    }
    return out.result ? out.result.value : undefined;
  }
  close() {
    this.ws.close();
  }
}

async function main() {
  if (!fs.existsSync(CHROME)) {
    throw new Error('chrome.exe not found: ' + CHROME);
  }
  if (!fs.existsSync(AGENTD)) {
    throw new Error('agentd.exe not found: ' + AGENTD);
  }

  const siteServer = await startSiteServer();
  const {server: llmServer, calls: llmCalls} = await startFakeLlm();
  const userDataDir = (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m1-e2e-')); process.on('exit', () => { try { fs.rmSync(d, {recursive: true, force: true, maxRetries: 2}); } catch (e) {} }); return d; })();

  log('launching chrome with profile', userDataDir);
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`,
    PAGES[0],
  ], {
    env: {
      ...process.env,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'e2e-test-key',
      ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: AGENTD,
      ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET,
    },
    stdio: 'ignore',
  });

  let exitCode = 1;
  let cdp = null;
  try {
    await waitForDebugger();

    const targetRes = await fetch(
        `http://127.0.0.1:${DEBUG_PORT}/json/new?` +
        encodeURIComponent('chrome://agent/'),
        {method: 'PUT'});
    if (!targetRes.ok) {
      throw new Error('failed to open chrome://agent tab: ' + targetRes.status);
    }
    const target = await targetRes.json();
    log('opened chrome://agent target', target.id);
    await sleep(800);

    cdp = new CdpConnection(target.webSocketDebuggerUrl);
    await cdp.open();
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    // Wait for the WebUI page and its bindings.
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await cdp.evaluate(
          `Boolean(document.querySelector('#intent')) && ` +
          `typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) {
        break;
      }
      await sleep(500);
    }
    if (!ready) {
      throw new Error('chrome://agent WebUI did not become ready');
    }
    const title = await cdp.evaluate(`document.title`);
    log('WebUI ready, title =', title);

    // Drive the UI exactly like a user: fill the intent and click start.
    await cdp.evaluate(
        `(() => { const el = document.querySelector('#intent');
                  el.value = ${JSON.stringify(INTENT)};
                  document.querySelector('#start').click(); return true; })()`);

    // Poll until the task finishes (conclusion shown / error shown).
    let result = null;
    for (let i = 0; i < 180; i++) {
      result = await cdp.evaluate(`(() => {
        const status = (document.querySelector('#status') || {}).textContent || '';
        const conclusion = (document.querySelector('#conclusion') || {}).textContent || '';
        const card = document.querySelector('#conclusion-card');
        const traceItems = Array.from(document.querySelectorAll('#trace li')).map(li => ({
          kind: (li.querySelector('.kind') || {}).textContent || '',
          title: (li.querySelector('summary span:last-child') || {}).textContent || '',
          detail: (li.querySelector('pre') || {}).textContent || '',
          expanded: (li.querySelector('details') || {}).open === true,
        }));
        const startDisabled = document.querySelector('#start').disabled;
        return {status, conclusion, conclusionShown: card ? !card.hidden : false, traceItems, startDisabled};
      })()`);
      if (result && (result.status === '已完成' || result.status === '失败' || result.status === '已取消')) {
        break;
      }
      await sleep(500);
    }
    log('final status =', result && result.status);
    log('conclusion =', result && result.conclusion);
    log('trace items =', result && result.traceItems.map(t => `${t.kind}:${t.title}`).join(' | '));
    if (result) {
      for (const t of result.traceItems) {
        if (t.kind === 'error' || t.kind === 'result' || t.kind === 'model') {
          log(`detail[${t.kind}] =`, (t.detail || '').slice(0, 400));
        }
      }
    }

    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok), extra});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    check('task finished without error', result && result.status === '已完成',
          result && result.status);
    check('conclusion rendered in UI',
          result && result.conclusionShown &&
              /24F|27Q|32U/.test(result.conclusion) &&
              /最便宜|最划算/.test(result.conclusion));
    const actions = result ? result.traceItems.filter(
        (t) => t.kind === 'action' && t.title === 'open_url') : [];
    check('opened three pages via CDP', actions.length === 3,
          `open_url trace items = ${actions.length}`);
    check('policy layer allowed every read',
          result && result.traceItems.filter((t) => t.kind === 'policy').length === 3);
    check('trace is expandable (<details> with body)',
          result && result.traceItems.length >= 6 &&
              result.traceItems.some((t) => t.expanded && t.detail.length > 0));
    check('fake LLM was called with tool schema',
          llmCalls.length >= 2 && Array.isArray(llmCalls[0].tools) &&
              llmCalls[0].tools.length >= 2,
          `calls=${llmCalls.length}`);

    // agentd audit log lives next to the Default profile inside user data dir.
    const auditCandidates = [
      path.join(userDataDir, 'Default', 'zsubera-agentd-audit.jsonl'),
      path.join(userDataDir, 'zsubera-agentd-audit.jsonl'),
    ];
    const auditFile = auditCandidates.find((p) => fs.existsSync(p));
    let auditRecords = [];
    if (auditFile) {
      auditRecords = fs.readFileSync(auditFile, 'utf8')
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => JSON.parse(line));
    }
    const allowCount = auditRecords.filter(
        (r) => r.decision === 'allow' || (r.record && r.record.decision === 'allow')).length;
    check('agentd audit log exists with allow records', Boolean(auditFile) && allowCount >= 3,
          `file=${auditFile || 'missing'}, records=${auditRecords.length}, allow=${allowCount}`);

    // Phase 2: the native side panel surface (chrome://agent in SidePanel).
    // Clicking "在侧栏打开" on the tab page creates a second chrome://agent
    // WebUI instance hosted in the browser-process side panel.
    await cdp.evaluate(
        `(() => { document.querySelector('#open-panel').click(); return true; })()`);
    let panelTarget = null;
    for (let i = 0; i < 30 && !panelTarget; i++) {
      await sleep(300);
      const list = await (await fetch(
          `http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
      panelTarget = list.find(
          (x) => x.url === 'chrome://agent/' && x.id !== target.id) || null;
    }
    check('side panel WebUI (chrome://agent) loaded', Boolean(panelTarget));

    if (panelTarget) {
      // Activate the original shop tab so the side panel controls it instead of
      // the chrome://agent tab.
      const list = await (await fetch(
          `http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
      const pageTab = list.find((x) => x.type === 'page');
      if (pageTab) {
        await fetch(
            `http://127.0.0.1:${DEBUG_PORT}/json/activate/${pageTab.id}`);
        await sleep(500);
      }
      const panelCdp = new CdpConnection(panelTarget.webSocketDebuggerUrl);
      await panelCdp.open();
      await panelCdp.send('Runtime.enable');
      let panelReady = false;
      for (let i = 0; i < 40; i++) {
        panelReady = await panelCdp.evaluate(
            `Boolean(document.querySelector('#intent')) && ` +
            `typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
        if (panelReady) {
          break;
        }
        await sleep(300);
      }
      check('side panel WebUI ready', panelReady);

      let panelResult = null;
      if (panelReady) {
        const callCountBefore = llmCalls.length;
        const auditLinesBefore = auditFile && fs.existsSync(auditFile) ?
            fs.readFileSync(auditFile, 'utf8').split(/\r?\n/).filter(Boolean).length : 0;
        await panelCdp.evaluate(
            `(() => { const el = document.querySelector('#intent');
                      el.value = ${JSON.stringify(INTENT)};
                      document.querySelector('#start').click(); return true; })()`);
        for (let i = 0; i < 180; i++) {
          panelResult = await panelCdp.evaluate(`(() => {
            const status = (document.querySelector('#status') || {}).textContent || '';
            const conclusion = (document.querySelector('#conclusion') || {}).textContent || '';
            const actions = Array.from(document.querySelectorAll('#trace li'))
              .filter(li => ((li.querySelector('summary span:last-child') || {}).textContent || '') === 'open_url').length;
            return {status, conclusion, actions};
          })()`);
          if (panelResult && (panelResult.status === '已完成' || panelResult.status === '失败')) {
            break;
          }
          await sleep(500);
        }
        log('side panel status =', panelResult && panelResult.status);
        log('side panel conclusion =', panelResult && panelResult.conclusion);
        check('side panel task finished in side panel surface',
              panelResult && panelResult.status === '已完成' &&
                  /最便宜|最划算/.test(panelResult.conclusion || '') &&
                  panelResult.actions === 3,
              `actions=${panelResult && panelResult.actions}`);
        check('side panel task used model + agentd again',
              llmCalls.length > callCountBefore &&
                  auditFile && fs.existsSync(auditFile) &&
                  fs.readFileSync(auditFile, 'utf8').split(/\r?\n/).filter(Boolean).length >
                      auditLinesBefore);
      }
      panelCdp.close();
    }

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m1-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    try {
      if (cdp) {
        cdp.close();
      }
    } catch (e) {}
    try {
      chrome.kill();
    } catch (e) {}
    siteServer.close();
    llmServer.close();
    await sleep(500);
    if (exitCode === 0) {
      try {
        fs.rmSync(userDataDir, {recursive: true, force: true});
      } catch (e) {}
    }
  }
  process.exit(exitCode);
}

main();
