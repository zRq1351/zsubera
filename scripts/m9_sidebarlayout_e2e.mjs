#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Narrow sidebar task-view layout E2E (0.30.3):
//   - task flow order: composer -> confirm/plan/stream -> conclusion -> tools;
//   - at 360px secondary tool groups collapse by default (header-only rows),
//     smart suggestions stay expanded as compact chips, zero horizontal overflow;
//   - collapse toggles expand/collapse on click while header action buttons do
//     not toggle collapse;
//   - a completed conclusion sits directly under the composer and its 5-column
//     Markdown table renders as stacked labelled row cards (no crushed columns);
//   - resizing back to wide expands the secondary groups again.
//
// Usage: node scripts/m9_sidebarlayout_e2e.mjs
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
const SITE_PORT = 19320;
const LLM_PORT = 19321;
const DEBUG_PORT = 19735;
const BASE = `http://127.0.0.1:${SITE_PORT}`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m9_sidebarlayout_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const log = (...args) => console.log('[m9-sidebarlayout-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const CONCLUSION_MD = [
  '一句话结论：已整理当前推荐页的核心信息。',
  '',
  '| # | 标题 | UP主 | 发布时间 | 播放量 |',
  '| --- | --- | --- | --- | --- |',
  '| 1 | 周末适合观看的美食纪录片推荐 | 美食研究所 | 2026-12-20 | 1.2万 |',
  '| 2 | 冬季保暖穿搭与面料选购完整指南 | 生活实验室 | 2026-12-19 | 8,432 |',
  '| 3 | 新手也可以完成的桌面收纳改造 | 家居小助手 | 2026-12-18 | 5,601 |',
].join('\n');

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
              '<title>侧边栏布局测试页</title></head><body><h1>侧边栏布局测试页</h1>' +
              '<p>用于测试 360px 侧栏布局的普通页面。</p></body></html>');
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
      req.on('end', () => {
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({id: 'cmpl-sidebar', object: 'chat.completion',
                                choices: [{index: 0, finish_reason: 'stop',
                                           message: {role: 'assistant', content: CONCLUSION_MD}}]}));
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

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const llm = await startLlm();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m9-sidebar-'));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  log('launching chrome');
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync', '--window-size=1100,820',
    `--remote-debugging-port=${DEBUG_PORT}`, `${BASE}/index.html`,
  ], {
    env: {
      ...env,
      ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
      ZSUBERA_LLM_API_KEY: 'e2e-test-key', ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
      ZSUBERA_AGENTD_PATH: AGENTD, ZSUBERA_POLICY_FILE: POLICY,
      ZSUBERA_VAULT_TARGET: VAULT_TARGET, ZSUBERA_NO_SHELL_OPEN: '1',
    },
    stdio: 'ignore',
  });
  let exitCode = 1;
  let cdp = null;
  try {
    await waitDebug();
    await sleep(600);
    const tabRes = await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'});
    const tab = await tabRes.json();
    cdp = new Cdp(tab.webSocketDebuggerUrl);
    await cdp.open();
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await cdp.ev(`Boolean(document.querySelector('#intent')) && Boolean(document.querySelector('#template-memory-body')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(250);
    }
    if (!ready) throw new Error('agent UI not ready');
    // Skip onboarding if shown.
    await cdp.ev(`(() => { const o = document.querySelector('#onboarding-overlay'); if (o && !o.hidden) document.querySelector('#ob-skip').click(); return true; })()`);

    const results = [];
    const check = (name, ok, extra = '') => {
      results.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };

    // 1) DOM order: composer -> conclusion -> secondary tools, all ids intact.
    const order = await cdp.ev(`(() => {
      const view = document.getElementById('view-task');
      const ids = ['intent', 'confirm-card', 'plan-card', 'active-plan-card', 'stream-card',
                   'conclusion-card', 'trace-section', 'smart-suggestions', 'suggestion-chips',
                   'research-board', 'research-tab-list', 'template-memory-card', 'template-list',
                   'site-notes-list', 'global-notes-list', 'task-center', 'tc-queue-list'];
      const counts = Object.fromEntries(ids.map((id) => [id, document.querySelectorAll('#' + id).length]));
      const orderIds = ['intent', 'confirm-card', 'plan-card', 'active-plan-card', 'stream-card',
                        'conclusion-card', 'trace-section', 'smart-suggestions', 'research-board',
                        'template-memory-card', 'task-center'];
      const tops = orderIds.map((id) => view.querySelector('#' + id) ? Array.from(view.children).indexOf(view.querySelector('#' + id).closest('#view-task > *')) : -1);
      const direct = ['composer', 'confirm-card', 'plan-card', 'active-plan-card', 'stream-card',
                      'conclusion-card', 'trace-section', 'smart-suggestions', 'research-board',
                      'template-memory-card', 'task-center'].map((key) => {
        const el = key === 'composer' ? view.querySelector('.composer') : view.querySelector('#' + key);
        return el ? Array.from(view.children).indexOf(el) : -1;
      });
      return {counts, direct, sorted: direct.every((v, i) => v >= 0 && (i === 0 || v > direct[i - 1]))};
    })()`);
    const uniqueIds = Object.values(order.counts).every((n) => n === 1);
    check('task-first DOM order (composer -> conclusion/trace -> secondary tools) and all control IDs preserved once',
           order.sorted && uniqueIds, JSON.stringify({direct: order.direct, uniqueIds}));

    // 2) Narrow 360px defaults.
    await cdp.send('Emulation.setDeviceMetricsOverride', {width: 360, height: 760, deviceScaleFactor: 1, mobile: false});
    await sleep(600);
    const narrowDefault = await cdp.ev(`(() => {
      const stateOf = (id) => {
        const el = document.getElementById(id);
        const body = el.querySelector('.assist-body');
        const head = el.querySelector('.assist-head');
        return {collapsed: el.dataset.collapsed, bodyH: body ? body.getBoundingClientRect().height : -1,
                headH: head ? head.getBoundingClientRect().height : -1,
                cardW: el.getBoundingClientRect().width};
      };
      return {
        w: window.innerWidth,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        scrollHeight: document.documentElement.scrollHeight,
        smart: stateOf('smart-suggestions'),
        research: stateOf('research-board'),
        tmpl: stateOf('template-memory-card'),
        tc: stateOf('task-center'),
        summary: document.getElementById('template-memory-summary').textContent,
      };
    })()`);
    const narrowDefaultOk = narrowDefault.w === 360 && narrowDefault.overflow <= 1 &&
        narrowDefault.smart.collapsed === 'false' &&
        narrowDefault.research.collapsed === 'true' && narrowDefault.research.bodyH === 0 &&
        narrowDefault.tmpl.collapsed === 'true' && narrowDefault.tmpl.bodyH === 0 &&
        narrowDefault.tc.collapsed === 'true' && narrowDefault.tc.bodyH === 0 &&
        narrowDefault.tmpl.headH <= 36 &&
        narrowDefault.smart.cardW >= 330 && narrowDefault.smart.cardW <= 348 &&
        /^模板 \d+ · 站点 \d+ · 全局 \d+$/.test(narrowDefault.summary) &&
        narrowDefault.scrollHeight < 1500;
    check('360px narrow defaults: research/template-memory/task-center collapsed into <=36px headers, suggestions expanded, compact initial page height',
           narrowDefaultOk, JSON.stringify(narrowDefault));

    // 3) Toggle behavior.
    const toggleSnap = await cdp.ev(`(async () => {
      const card = document.getElementById('research-board');
      const btn = document.getElementById('research-board-toggle');
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      btn.click(); await sleep(80);
      const afterBtnOpen = card.dataset.collapsed === 'false' && card.querySelector('.assist-body').getBoundingClientRect().height > 0;
      document.getElementById('research-refresh-tabs').click(); await sleep(80);
      const stillOpenAfterActionBtn = card.dataset.collapsed === 'false';
      card.querySelector('h2').click(); await sleep(80);
      const closedByTitle = card.dataset.collapsed === 'true';
      return {afterBtnOpen, stillOpenAfterActionBtn, closedByTitle};
    })()`);
    check('collapse toggle and header click expand/collapse, header action button does not collapse card',
           toggleSnap.afterBtnOpen && toggleSnap.stillOpenAfterActionBtn && toggleSnap.closedByTitle,
           JSON.stringify(toggleSnap));

    // 4) Run a fake task with a 5-column Markdown table conclusion.
    await cdp.ev(`(() => {
      document.getElementById('intent').value = '整理当前页面信息';
      document.getElementById('start').click();
      return true;
    })()`);
    let done = null;
    for (let i = 0; i < 80; i++) {
      done = await cdp.ev(`(() => ({status: (document.getElementById('status')||{}).textContent || '',
          conclusionVisible: !document.getElementById('conclusion-card').hidden,
          tables: document.querySelectorAll('#conclusion table').length}))()`);
      if (done.status === '已完成' && done.conclusionVisible && done.tables === 1) break;
      await sleep(200);
    }
    await sleep(300);
    const tableLayout = await cdp.ev(`(() => {
      const comp = document.querySelector('.composer').getBoundingClientRect();
      const concCard = document.getElementById('conclusion-card');
      const conc = concCard.getBoundingClientRect();
      const smartTop = document.getElementById('smart-suggestions').getBoundingClientRect().top;
      const table = document.querySelector('#conclusion table');
      const thead = table.querySelector('thead');
      const tr = table.querySelector('tbody tr');
      const tds = Array.from(tr.querySelectorAll('td'));
      return {
        gapComposerToConclusion: Math.round(conc.top - comp.bottom),
        conclusionAboveTools: conc.bottom <= smartTop + 1,
        labels: tds.map((td) => td.dataset.label || ''),
        tableDisplay: getComputedStyle(table).display,
        theadDisplay: getComputedStyle(thead).display,
        trDisplay: getComputedStyle(tr).display,
        tdDisplay: getComputedStyle(tds[0]).display,
        beforeContent: getComputedStyle(tds[1], '::before').content,
        tableW: Math.round(table.getBoundingClientRect().width),
        rowW: Math.round(tr.getBoundingClientRect().width),
        rowH: Math.round(tr.getBoundingClientRect().height),
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    })()`);
    const expectedLabels = JSON.stringify(['#', '标题', 'UP主', '发布时间', '播放量']);
    check('conclusion sits directly under composer and 5-column table renders as labelled stacked cards in 360px without overflow',
           done && done.status === '已完成' && tableLayout.gapComposerToConclusion < 32 &&
           tableLayout.conclusionAboveTools &&
           JSON.stringify(tableLayout.labels) === expectedLabels &&
           tableLayout.tableDisplay === 'block' && tableLayout.theadDisplay === 'none' &&
           tableLayout.trDisplay === 'block' && tableLayout.tdDisplay === 'block' &&
           tableLayout.beforeContent !== 'none' && tableLayout.rowW >= 300 &&
           tableLayout.overflow <= 1,
           JSON.stringify(tableLayout));

    // 5) Wide resize expands groups, narrow restores defaults.
    await cdp.send('Emulation.setDeviceMetricsOverride', {width: 1100, height: 820, deviceScaleFactor: 1, mobile: false});
    await sleep(400);
    const wideExpanded = await cdp.ev(`['research-board', 'template-memory-card', 'task-center'].every((id) => document.getElementById(id).dataset.collapsed === 'false')`);
    await cdp.send('Emulation.setDeviceMetricsOverride', {width: 360, height: 760, deviceScaleFactor: 1, mobile: false});
    await sleep(400);
    const backNarrowCollapsed = await cdp.ev(`['research-board', 'template-memory-card', 'task-center'].every((id) => document.getElementById(id).dataset.collapsed === 'true')`);
    check('wide viewport expands secondary groups and returning to narrow restores compact collapsed defaults',
           wideExpanded && backNarrowCollapsed, JSON.stringify({wideExpanded, backNarrowCollapsed}));

    const allOk = results.every((r) => r.ok);
    log(`summary: ${results.filter((r) => r.ok).length}/${results.length} checks passed`);
    log(allOk ? 'E2E RESULT: PASS' : 'E2E RESULT: FAIL');
    exitCode = allOk ? 0 : 1;
  } catch (e) {
    console.error('[m9-sidebarlayout-e2e] ERROR', e);
    exitCode = 1;
  } finally {
    if (cdp) cdp.close();
    try { chrome.kill(); } catch (e) {}
    site.close();
    llm.close();
    await sleep(600);
    try { fs.rmSync(userDataDir, {recursive: true, force: true, maxRetries: 3}); } catch (e) {}
  }
  process.exit(exitCode);
}

main();
