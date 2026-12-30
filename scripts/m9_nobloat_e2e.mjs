#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Retired Omnibox Everywhere ("Search with Zsubera from anywhere") E2E:
//   - launching with --enable-features=OmniboxEverywhere and the taskbar
//     shortcut switch --omnibox-everywhere must fall back to a normal browser
//     window showing the new tab page, never an overlay/FRE window;
//   - the new tab page must not surface the search-from-anywhere promo;
//   - chrome://settings/search must not render the Omnibox Everywhere section.
//
// Usage: node scripts/m9_nobloat_e2e.mjs
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.ZSUBERA_CHROME ||
    path.join(REPO, 'chromium', 'src', 'out', 'Agent', 'chrome.exe');
const DEBUG_PORT = 19720;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m9_nobloat_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const log = (...args) => console.log('[m9-nobloat-e2e]', ...args);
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

const listTargets = async () => (await (await fetch(`${D}/json/list`)).json());
async function waitDebug() {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${D}/json/version`)).ok) return; } catch (e) {}
    await sleep(400);
  }
  throw new Error('DevTools endpoint did not come up');
}

const HELPERS = `
  const deepText = (root) => {
    let out = '';
    const walk = (n) => {
      if (!n) return;
      if (n.nodeType === Node.TEXT_NODE) { out += n.textContent + '\\n'; return; }
      if (n.shadowRoot) walk(n.shadowRoot);
      for (const c of n.childNodes || []) walk(c);
    };
    walk(root);
    return out;
  };
  const deepAll = (root, pred, acc = []) => {
    if (root.nodeType === Node.ELEMENT_NODE && pred(root)) acc.push(root);
    if (root.shadowRoot) deepAll(root.shadowRoot, pred, acc);
    for (const c of root.children || []) deepAll(c, pred, acc);
    return acc;
  };
`;

async function waitForPage(cdp, params, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      last = await cdp.ev(`(() => { ${HELPERS}
        return {
          text: deepText(document),
          ntpApps: deepAll(document, (el) => el.tagName === 'NTP-APP').length,
          settingsUis: deepAll(document, (el) => el.tagName === 'SETTINGS-UI').length,
        };
      })()`);
      if (params(last)) return last;
    } catch (e) {}
    await sleep(250);
  }
  return last;
}

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m9-nobloat-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  log('launching chrome with forced OmniboxEverywhere feature + taskbar switch');
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    '--enable-features=OmniboxEverywhere', '--omnibox-everywhere',
    `--remote-debugging-port=${DEBUG_PORT}`,
  ], {
    env: {...env, ZSUBERA_NO_SHELL_OPEN: '1'},
    stdio: 'ignore',
  });
  let exitCode = 1;
  const cds = [];
  try {
    await waitDebug();
    let ntpTarget = null;
    for (let i = 0; i < 80; i++) {
      const targets = await listTargets();
      ntpTarget = targets.find((t) => t.type === 'page' && /^chrome:\/\/newtab\/?/.test(t.url));
      if (ntpTarget) break;
      await sleep(250);
    }
    const targets = await listTargets();
    const overlayTargets = targets.filter((t) => /omnibox[-_]everywhere/i.test(t.url));
    let checkCount = 0;
    const check = (name, ok, extra = '') => {
      checkCount++;
      results.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };
    const results = [];

    check('pinned-shortcut launch falls back to a normal new tab page instead of exiting or showing an overlay',
          Boolean(ntpTarget) && overlayTargets.length === 0,
          JSON.stringify({ntpTarget: ntpTarget ? ntpTarget.url : null,
                          overlayTargets: overlayTargets.map((t) => t.url)}));
    check('no chrome://omnibox-everywhere target is created even when the feature is forced on',
          overlayTargets.length === 0,
          JSON.stringify(overlayTargets.map((t) => t.url)));

    let ntpState = null;
    if (ntpTarget) {
      const nc = new Cdp(ntpTarget.webSocketDebuggerUrl);
      await nc.open();
      cds.push(nc);
      ntpState = await waitForPage(nc,
          (s) => s.ntpApps > 0 && s.text.trim().length > 20);
      await sleep(1500);
      ntpState = await nc.ev(`(() => { ${HELPERS}
        const text = deepText(document);
        const promoHosts = deepAll(document, (el) => el.tagName === 'INDIVIDUAL-PROMOS');
        const activePromos = promoHosts.filter((el) => el.shadowRoot &&
            el.shadowRoot.querySelector('#promo')).length;
        const banned = [
          'Search with Zsubera from anywhere',
          'Search faster from anywhere',
          'from Windows taskbar',
          '从 Windows 任务栏打开',
          'search-spark-custom',
        ];
        return {
          text,
          ntpApps: deepAll(document, (el) => el.tagName === 'NTP-APP').length,
          activePromos,
          found: banned.filter((s) => text.includes(s)),
        };
      })()`);
    }
    check('new tab page does not surface the "Search with Zsubera from anywhere" promo',
          Boolean(ntpState) && ntpState.ntpApps > 0 && ntpState.found.length === 0,
          JSON.stringify({found: ntpState ? ntpState.found : null,
                          activePromos: ntpState ? ntpState.activePromos : null}));

    const settingsRes = await fetch(`${D}/json/new?` + encodeURIComponent('chrome://settings/search'), {method: 'PUT'});
    const settingsTarget = await settingsRes.json();
    const sc = new Cdp(settingsTarget.webSocketDebuggerUrl);
    await sc.open();
    cds.push(sc);
    await waitForPage(sc, (s) => s.settingsUis > 0 && s.text.trim().length > 200);
    await sleep(800);
    const settingsState = await sc.ev(`(() => { ${HELPERS}
      const text = deepText(document);
      const sections = deepAll(document,
          (el) => el.tagName === 'SETTINGS-OMNIBOX-EVERYWHERE-SECTION' ||
                  el.id === 'omniboxEverywhere');
      const banned = [
        'Search from desktop',
        'Show search with Zsubera in Windows taskbar',
        'Windows taskbar',
        '任务栏',
      ];
      return {
        sections: sections.length,
        found: banned.filter((s) => text.includes(s)),
      };
    })()`);
    check('chrome://settings/search hides the Omnibox Everywhere / taskbar section',
          settingsState && settingsState.sections === 0 && settingsState.found.length === 0,
          JSON.stringify(settingsState));

    const allOk = results.every((c) => c.ok);
    log(`E2E RESULT: ${allOk ? 'PASS' : 'FAIL'} (${results.filter((c) => c.ok).length}/${results.length})`);
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m9-nobloat-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    for (const c of cds) { try { c.close(); } catch (e) {} }
    try { chrome.kill(); } catch (e) {}
    await sleep(600);
    try { fs.rmSync(userDataDir, {recursive: true, force: true, maxRetries: 3}); } catch (e) {}
  }
  process.exit(exitCode);
}

main();
