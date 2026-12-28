#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Task templates (0.10.0) E2E:
//   - the composer's template row starts empty with a hint;
//   - 「保存当前意图为模板」 saves the typed intent as a chip (text clipped,
//     full intent in the tooltip) and reports success;
//   - saving the same intent again dedupes (still one chip); a second, newer
//     template is placed first;
//   - templates persist to <profile>/zsubera-agent-templates.json;
//   - reloading chrome://agent restores the chips; clicking one fills the
//     composer with the full template text;
//   - deleting chips down to zero restores the empty hint and updates the file.
//
// Usage: node scripts/m8_templates_e2e.mjs
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.ZSUBERA_CHROME ||
    path.join(REPO, 'chromium', 'src', 'out', 'Agent', 'chrome.exe');
const AGENTD = process.env.ZSUBERA_AGENTD_PATH ||
    path.join(REPO, 'agentd', 'target', 'release', 'agentd.exe');
const POLICY = path.join(REPO, 'policy.toml');
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_templates_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const LLM_PORT = 18949;
const DEBUG_PORT = 19595;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const T1 = '模板任务：比较三款台灯的价格并推荐性价比最高的一款，说明理由';
const T2 = '模板任务：总结今天的热榜新闻';

const log = (...args) => console.log('[m8-templates-e2e]', ...args);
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
  close() { this.ws.close(); }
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
  const chips = Array.from(document.querySelectorAll('#template-list .template-chip')).map((b) => ({
    text: b.textContent || '',
    title: b.title || '',
  }));
  return {
    status: txt('#template-status'),
    listText: txt('#template-list'),
    chips,
    intent: document.getElementById('intent') ? document.getElementById('intent').value : '',
    ready: Boolean(document.querySelector('#template-save')),
  };
})()`;

async function waitUi(cdp, pred, timeoutMs = 15000, stepMs = 120) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await cdp.ev(READ).catch(() => null);
    if (last && pred(last)) return last;
    await sleep(stepMs);
  }
  return last;
}

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-templates-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, 'about:blank',
  ], {
    env: {
      ...env,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'sk-e2e-templates',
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
    let snap = await waitUi(ac, (s) => s.ready, 20000);
    if (!snap || !snap.ready) throw new Error('agent UI not ready');

    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };
    const setIntent = async (value) => ac.ev(`(() => {
      const el = document.getElementById('intent');
      el.value = ${JSON.stringify(value)};
      el.dispatchEvent(new Event('input', {bubbles: true}));
      return true;
    })()`);
    const clickSave = async () => ac.ev(`(() => { document.querySelector('#template-save').click(); return true; })()`);
    const tmplFile = path.join(userDataDir, 'Default', 'zsubera-agent-templates.json');
    const waitFile = async (pred, timeoutMs = 6000) => {
      const deadline = Date.now() + timeoutMs;
      let content = '';
      while (Date.now() < deadline) {
        if (fs.existsSync(tmplFile)) {
          content = fs.readFileSync(tmplFile, 'utf8');
          try { if (pred(JSON.parse(content))) return content; } catch (e) {}
        }
        await sleep(150);
      }
      return content;
    };

    // 1) Empty state.
    check('template row starts empty with a hint and the save button',
          snap.chips.length === 0 && snap.listText.includes('暂无模板'),
          JSON.stringify({listText: snap.listText.slice(0, 30)}));

    // 2) Save T1.
    await setIntent(T1);
    await clickSave();
    snap = await waitUi(ac, (s) => s.chips.length === 1);
    check('「保存当前意图为模板」 creates a chip (clipped label, full intent in tooltip)',
          snap.chips.length === 1 && snap.chips[0].title === T1 &&
          snap.chips[0].text.endsWith('…') && snap.status.includes('已保存为模板'),
          JSON.stringify({chip: snap.chips[0], status: snap.status}));

    // 3) Duplicate save dedupes.
    await clickSave();
    await sleep(400);
    snap = await ac.ev(READ);
    check('saving the same intent again dedupes (still one chip)',
          snap.chips.length === 1 && snap.chips[0].title === T1,
          JSON.stringify({n: snap.chips.length}));

    // 4) Second template goes first and both persist to disk.
    await setIntent(T2);
    await clickSave();
    snap = await waitUi(ac, (s) => s.chips.length === 2);
    const fileContent = await waitFile((j) => j.version === 1 &&
        (j.templates || []).length === 2 &&
        j.templates[0].text === T2 && j.templates[1].text === T1);
    let parsed = null;
    try { parsed = JSON.parse(fileContent); } catch (e) {}
    check('newer template is placed first and both persist to zsubera-agent-templates.json',
          snap.chips.length === 2 && snap.chips[0].title === T2 && snap.chips[1].title === T1 &&
          !!parsed && parsed.version === 1 && parsed.templates.length === 2 &&
          parsed.templates[0].text === T2 && parsed.templates[1].text === T1,
          parsed ? `file entries=${parsed.templates.length}` : 'file missing/incomplete');

    // 5) Reload restores chips from state; clicking a chip fills the composer.
    await setIntent('');
    await ac.ev(`(() => { location.reload(); return true; })()`);
    await sleep(900);
    snap = await waitUi(ac, (s) => s.ready && s.chips.length === 2, 20000);
    await ac.ev(`(() => {
      Array.from(document.querySelectorAll('#template-list .template-chip'))[1].click();
      return true;
    })()`);
    const afterClick = await ac.ev(READ);
    check('reload keeps the template chips and clicking one fills the composer with the full intent',
          snap.chips.length === 2 && afterClick.intent === T1 &&
          afterClick.status.includes('已填入模板'),
          JSON.stringify({intent: afterClick.intent.slice(0, 30), status: afterClick.status}));

    // 6) Delete all templates -> empty hint returns and the file is updated.
    await ac.ev(`(() => { document.querySelector('#template-list .template-del').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.chips.length === 1);
    const oneLeft = snap.chips[0] && snap.chips[0].title === T1;
    await ac.ev(`(() => { document.querySelector('#template-list .template-del').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.chips.length === 0 && s.listText.includes('暂无模板'));
    const emptyFile = await waitFile((j) => Array.isArray(j.templates) && j.templates.length === 0);
    let emptyParsed = null;
    try { emptyParsed = JSON.parse(emptyFile); } catch (e) {}
    check('deleting chips restores the empty hint and persists the empty list',
          oneLeft && snap.chips.length === 0 && snap.listText.includes('暂无模板') &&
          !!emptyParsed && Array.isArray(emptyParsed.templates) && emptyParsed.templates.length === 0,
          JSON.stringify({oneLeft, chips: snap.chips.length}));

    const allOk = checks.every((c) => c.ok);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m8-templates-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    if (ac) { try { ac.close(); } catch (e) {} }
    try { chrome.kill(); } catch (e) {}
    await sleep(700);
    try { fs.rmSync(userDataDir, {recursive: true, force: true, maxRetries: 3}); } catch (e) {}
  }
  process.exit(exitCode);
}

main();
