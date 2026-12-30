#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Native Chrome alignment (Unreleased, 0.26.1) E2E:
//   - wide task view uses the native Chrome palette/typography: 56px toolbar,
//     22px/500 title, underlined active tab, pill buttons (20px), 4px inputs;
//   - settings view is a two-column chrome://settings layout: 240px sticky nav
//     (first item active) + 680px centered card column; card 8px radius/20px
//     padding, 16px/500 section titles;
//   - clicking a nav item scrolls to the section and moves the selected pill;
//   - at 400px (floating panel width) the toolbar is 48px, #open-panel hides,
//     the settings nav becomes a horizontal scroll strip, cards fit the
//     viewport and the document has no horizontal overflow (including long
//     URLs/code in the update panel);
//   - narrow task view also has no horizontal overflow and its tabs fit.
//
// Usage: node scripts/m8_nativeui_e2e.mjs
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.ZSUBERA_CHROME ||
    path.join(REPO, 'chromium', 'src', 'out', 'Agent', 'chrome.exe');
const DEBUG_PORT = 19680;
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m8-nativeui-e2e]', ...args);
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
  const style = (s, p) => { const el = q(s); return el ? getComputedStyle(el)[p] : ''; };
  const rect = (s) => { const el = q(s); if (!el) return [0, 0, 0, 0];
    const r = el.getBoundingClientRect();
    return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]; };
  const after = (s, p) => { const el = q(s); return el ? getComputedStyle(el, '::after')[p] : ''; };
  return {
    w: innerWidth, h: innerHeight,
    docOverflow: document.documentElement.scrollWidth - innerWidth,
    headerH: Math.round(rect('header')[3]),
    titleSize: style('h1', 'fontSize'),
    titleWeight: style('h1', 'fontWeight'),
    titleFont: style('body', 'fontFamily'),
    bodyFontSize: style('body', 'fontSize'),
    pageBg: style('body', 'backgroundColor'),
    tabUnderline: after('.tab.active', 'backgroundColor'),
    tabRect: rect('.tab.active'),
    tabsRight: rect('.tabs')[0] + rect('.tabs')[2],
    openPanelDisplay: style('#open-panel', 'display'),
    inputRadius: style('#intent', 'borderRadius'),
    inputHeight: Math.round(rect('#intent')[3]),
    buttonRadius: style('#start', 'borderRadius'),
    buttonHeight: Math.round(rect('#start')[3]),
    viewSettingsShown: q('#view-settings') ? !q('#view-settings').hidden : false,
    settingsDisplay: style('#view-settings', 'display'),
    settingsCols: style('#view-settings', 'gridTemplateColumns'),
    settingsGap: style('#view-settings', 'columnGap'),
    navRect: rect('#settings-nav'),
    navPosition: style('#settings-nav', 'position'),
    navFlexDirection: style('#settings-nav', 'flexDirection'),
    navScrollable: (() => { const el = q('#settings-nav'); return el ? el.scrollWidth > el.clientWidth + 1 : false; })(),
    navCount: qa('.settings-nav-item[data-section]').length,
    chromeSettingsHref: (() => { const a = q('#open-chrome-settings'); return a ? a.getAttribute('href') : ''; })(),
    navActive: qa('.settings-nav-item.active').map((a) => a.dataset['section'] || ''),
    navFirstH: qa('.settings-nav-item')[0] ? Math.round(qa('.settings-nav-item')[0].getBoundingClientRect().height) : 0,
    navActiveBg: style('.settings-nav-item.active', 'backgroundColor'),
    panelRect: rect('#settings-llm'),
    panelRadius: style('#settings-llm', 'borderRadius'),
    panelPadding: style('#settings-llm', 'padding'),
    panelBg: style('#settings-llm', 'backgroundColor'),
    settingsH2Size: style('#settings-llm h2', 'fontSize'),
    settingsH2Weight: style('#settings-llm h2', 'fontWeight'),
    settingsInputRadius: style('#llm-model', 'borderRadius'),
    settingsInputHeight: Math.round(rect('#llm-model')[3]),
    saveButtonRadius: style('#settings-save', 'borderRadius'),
    policyTop: Math.round(rect('#policy-panel')[1]),
    policyVisible: (() => { const r = rect('#policy-panel'); return r[1] >= 0 && r[1] < innerHeight; })(),
    scrollY: Math.round(scrollY),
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-nativeui-'));
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, 'about:blank',
  ], {
    env: {ZSUBERA_NO_SHELL_OPEN: '1', PATH: process.env.PATH, TEMP: process.env.TEMP,
          TMP: process.env.TMP, SystemRoot: process.env.SystemRoot, USERPROFILE: process.env.USERPROFILE},
    stdio: 'ignore',
  });
  let c = null;
  let ctrlCdp = null;
  let settingsCdp = null;
  let exitCode = 1;
  try {
    await waitDebug();
    await sleep(600);
    const blankTab = (await (await fetch(`${D}/json/list`)).json())
        .find((t) => t.type === 'page' && t.url === 'about:blank');
    const tab = await (await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'})).json();
    await sleep(700);
    c = new Cdp(tab.webSocketDebuggerUrl);
    await c.open();
    await c.send('Emulation.setDeviceMetricsOverride', {width: 1280, height: 860, deviceScaleFactor: 1, mobile: false});
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await c.ev(`Boolean(document.querySelector('#tab-settings')) && Boolean(document.querySelector('.settings-nav-item'))`);
      if (ready) break;
      await sleep(250);
    }
    if (!ready) throw new Error('agent UI not ready');
    const onboarding = await c.ev(`(() => { const o = document.querySelector('#onboarding-overlay'); if (o && !o.hidden) { document.querySelector('#ob-skip').click(); return true; } return false; })()`);
    if (onboarding) {
      await waitUi(c, (s) => true, 300);
      await sleep(300);
    }
    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    // 0) Ctrl+, opens the native Chrome settings page (restored entry).
    let settingsUrl = '';
    let settingsLoaded = false;
    if (blankTab) {
      ctrlCdp = new Cdp(blankTab.webSocketDebuggerUrl);
      await ctrlCdp.open();
      await ctrlCdp.send('Page.bringToFront');
      const key = {modifiers: 2, key: ',', code: 'Comma', windowsVirtualKeyCode: 188, nativeVirtualKeyCode: 188};
      await ctrlCdp.send('Input.dispatchKeyEvent', {type: 'rawKeyDown', ...key});
      await ctrlCdp.send('Input.dispatchKeyEvent', {type: 'keyUp', ...key});
      for (let i = 0; i < 50; i++) {
        const list = await (await fetch(`${D}/json/list`)).json();
        const target = list.find((t) => t.type === 'page' && t.url.startsWith('chrome://settings'));
        if (target) {
          settingsUrl = target.url;
          settingsCdp = new Cdp(target.webSocketDebuggerUrl);
          await settingsCdp.open();
          for (let j = 0; j < 25; j++) {
            try {
              settingsLoaded = await settingsCdp.ev(`Boolean(document.querySelector('settings-ui'))`);
            } catch (e) { settingsLoaded = false; }
            if (settingsLoaded) break;
            await sleep(200);
          }
          break;
        }
        await sleep(150);
      }
    }
    check('Ctrl+, opens the native Chrome settings page chrome://settings/ (app-menu Settings entry restored)',
          settingsUrl.startsWith('chrome://settings') && settingsLoaded,
          JSON.stringify({url: settingsUrl, settingsLoaded}));
    await c.send('Page.bringToFront');
    await sleep(300);

    // 1) Wide task view follows native Chrome toolbar/control metrics.
    let snap = await waitUi(c, (s) => s.headerH === 56);
    const taskOk = snap.headerH === 56 && snap.titleSize === '22px' &&
        snap.titleWeight === '500' && /Segoe UI/i.test(snap.titleFont) &&
        snap.bodyFontSize === '13px' && snap.docOverflow <= 1 &&
        snap.tabUnderline !== 'rgba(0, 0, 0, 0)' &&
        snap.buttonRadius === '20px' && snap.inputRadius === '4px' &&
        snap.inputHeight >= 40 && snap.openPanelDisplay !== 'none';
    check('wide task view uses the native Chrome toolbar/typography/control metrics (56px bar, 22px/500 title, Segoe UI, underlined tab, pill buttons, 4px inputs)',
          taskOk, JSON.stringify({headerH: snap.headerH, titleSize: snap.titleSize, titleWeight: snap.titleWeight,
                                  font: snap.titleFont.slice(0, 40), underline: snap.tabUnderline,
                                  buttonRadius: snap.buttonRadius, inputRadius: snap.inputRadius,
                                  inputHeight: snap.inputHeight, overflow: snap.docOverflow}));

    // 2) Wide settings: chrome://settings two-column layout.
    await c.ev(`(() => { document.querySelector('#tab-settings').click(); window.scrollTo(0, 0); return true; })()`);
    snap = await waitUi(c, (s) => s.viewSettingsShown && s.settingsDisplay === 'grid' && s.panelRect[2] > 0);
    const cols = String(snap.settingsCols).split(/\s+/).filter(Boolean);
    const settingsOk = snap.viewSettingsShown && snap.settingsDisplay === 'grid' &&
        cols.length === 2 && cols[0] === '240px' && cols[1] === '680px' &&
        snap.settingsGap === '48px' && snap.navPosition === 'sticky' &&
        snap.navRect[2] === 240 && snap.navCount === 12 &&
        snap.chromeSettingsHref === 'chrome://settings' &&
        JSON.stringify(snap.navActive) === '["settings-llm"]' && snap.navFirstH === 40 &&
        snap.navActiveBg !== 'rgba(0, 0, 0, 0)' &&
        snap.panelRect[2] === 680 && snap.panelRadius === '8px' &&
        snap.panelPadding === '20px' && snap.panelBg !== 'rgba(0, 0, 0, 0)' &&
        snap.settingsH2Size === '16px' && snap.settingsH2Weight === '500' &&
        snap.settingsInputRadius === '4px' && snap.settingsInputHeight === 40 &&
        snap.saveButtonRadius === '20px';
    check('wide settings view uses the native settings two-column layout (240px sticky nav with selected pill + centered 680px cards, 8px radius/20px padding, 16px/500 headings)',
          settingsOk, JSON.stringify({cols: snap.settingsCols, gap: snap.settingsGap, nav: snap.navRect,
                                      navActive: snap.navActive, panel: snap.panelRect, panelBg: snap.panelBg,
                                      h2: snap.settingsH2Size + '/' + snap.settingsH2Weight,
                                      input: snap.settingsInputHeight + '/' + snap.settingsInputRadius}));

    // 3) Nav click scrolls to the section and moves the active pill.
    await c.ev(`(() => { document.querySelector('.settings-nav-item[data-section="policy-panel"]').click(); return true; })()`);
    snap = await waitUi(c, (s) => JSON.stringify(s.navActive) === '["policy-panel"]' && s.policyVisible && s.policyTop < 300, 6000);
    const navOk = JSON.stringify(snap.navActive) === '["policy-panel"]' &&
        snap.policyVisible && snap.policyTop >= 0 && snap.policyTop < 300 && snap.scrollY > 500;
    check('clicking a settings nav item scrolls the matching section into view and moves the selected pill',
          navOk, JSON.stringify({active: snap.navActive, policyTop: snap.policyTop, scrollY: snap.scrollY}));

    // 4) Narrow (400px floating panel) settings layout.
    await c.send('Emulation.setDeviceMetricsOverride', {width: 400, height: 720, deviceScaleFactor: 1, mobile: false});
    await sleep(500);
    await c.ev(`(() => { document.querySelector('#tab-settings').click(); window.scrollTo(0, 0); return true; })()`);
    await sleep(400);
    snap = await waitUi(c, (s) => s.w === 400 && s.settingsDisplay === 'grid' && s.panelRect[2] <= 380);
    const narrowCols = String(snap.settingsCols).split(/\s+/).filter(Boolean);
    const narrowSettingsOk = snap.headerH === 48 && snap.openPanelDisplay === 'none' &&
        snap.docOverflow <= 1 && narrowCols.length === 1 &&
        snap.navFlexDirection === 'row' && snap.navScrollable &&
        snap.navRect[2] <= 380 && snap.navFirstH === 32 &&
        snap.panelRect[2] <= 360 && snap.panelRadius === '8px' &&
        snap.tabsRight <= 400;
    check('narrow settings view collapses the nav into a horizontal scroll strip, fits cards to 400px with 48px toolbar and zero horizontal overflow',
          narrowSettingsOk, JSON.stringify({w: snap.w, headerH: snap.headerH, overflow: snap.docOverflow,
                                           cols: snap.settingsCols, navDir: snap.navFlexDirection,
                                           navScrollable: snap.navScrollable, navRect: snap.navRect,
                                           panel: snap.panelRect, navFirstH: snap.navFirstH,
                                           tabsRight: snap.tabsRight}));

    // 5) Narrow task view fits too.
    await c.ev(`(() => { document.querySelector('#tab-task').click(); window.scrollTo(0, 0); return true; })()`);
    await sleep(350);
    snap = await waitUi(c, (s) => !s.viewSettingsShown);
    const narrowTaskOk = snap.headerH === 48 && snap.openPanelDisplay === 'none' &&
        snap.docOverflow <= 1 && snap.tabsRight <= 400 &&
        snap.buttonRadius === '20px' && snap.inputRadius === '4px';
    check('narrow task view has 48px toolbar, fits its tabs/controls in 400px and has no horizontal overflow',
          narrowTaskOk, JSON.stringify({headerH: snap.headerH, overflow: snap.docOverflow,
                                        tabsRight: snap.tabsRight, buttonRadius: snap.buttonRadius,
                                        inputRadius: snap.inputRadius}));

    const failed = checks.filter((x) => !x.ok);
    log(`summary: ${checks.length - failed.length}/${checks.length} checks passed`);
    if (failed.length) throw new Error('failed checks: ' + failed.map((x) => x.name).join(' | '));
    exitCode = 0;
  } finally {
    try { if (settingsCdp) settingsCdp.close(); } catch (e) {}
    try { if (ctrlCdp) ctrlCdp.close(); } catch (e) {}
    try { if (c) c.close(); } catch (e) {}
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
    await sleep(500);
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
  }
  process.exit(exitCode);
}

main().catch((e) => {
  console.error('[m8-nativeui-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
