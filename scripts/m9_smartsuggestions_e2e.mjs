#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Smart page suggestions (0.30.0) E2E:
//   - opening chrome://agent on an article tab auto-runs the local page
//     insights scan (no model call) and shows #page-insights-summary +
//     #suggestion-chips for summarize / extract_table / analyze_price /
//     extract_links (max 4);
//   - clicking the extract_table suggestion starts a task with the preset
//     prompt (no manual typing) and the task finishes;
//   - navigating that tab to a form page and clicking 刷新建议 re-analyzes it:
//     summary shows the form page title and 输入项, chips include fill_form and
//     remember_site, and table/price chips are gone.
//
// Usage: node scripts/m9_smartsuggestions_e2e.mjs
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
const SITE_PORT = 19078;
const LLM_PORT = 19079;
const DEBUG_PORT = 19683;
const BASE = `http://127.0.0.1:${SITE_PORT}`;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const ARTICLE_URL = `${BASE}/article.html`;
const FORM_URL = `${BASE}/form.html`;
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m9_smartsuggestions_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const log = (...args) => console.log('[m9-smartsuggestions-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PARAS = [
  '这是一篇用于验证页面智能建议的测试文章。文章会包含足够多的中文正文，以便页面结构统计能够识别出这是一个内容较长的页面。',
  '第一节介绍产品定位：它面向需要长时间办公与设计的用户，强调色彩准确、接口丰富以及支架调节便利，适合多任务办公场景。',
  '第二节列出实测数据：在标准亮度下功耗稳定，屏幕均匀度良好，USB-C 接口可以同时传输画面与供电，桌面线材更简洁。',
  '最后提醒读者：页面中的商品与价格均为演示数据，仅用于验证智能建议是否能识别表格、价格、链接与页面语言。',
];
const LINKS = ['选购指南', '对比评测', '售后服务', '配送说明', '常见问题', '联系我们']
    .map((t, i) => `<a href="/help/${i + 1}.html">${t}</a>`).join(' ');
const ARTICLES = [
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>智能建议测试文章</title></head><body>',
  '<h1>智能建议测试文章</h1><h2>价格与规格</h2>',
  PARAS.map((p) => `<p>${p}</p>`).join(''),
  '<table><tr><th>型号</th><th>价格</th></tr><tr><td>A</td><td>¥1,299</td></tr><tr><td>B</td><td>¥2,499</td></tr></table>',
  '<p>现在下单仅需 ¥1,299，加入购物车即可享受优惠。</p>',
  LINKS,
  '</body></html>',
].join('');
const FORM_HTML = [
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>智能建议表单页</title></head><body>',
  '<h1>智能建议表单页</h1>',
  `<p>${PARAS[0]}${PARAS[1]}</p>`,
  '<form><input name="name" placeholder="姓名"><input type="email" name="email" placeholder="邮箱">',
  '<textarea name="note" placeholder="备注"></textarea><button type="submit">提交</button></form>',
  '</body></html>',
].join('');

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(req.url.startsWith('/article') ? ARTICLES : FORM_HTML);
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
        const userText = (parsed.messages || []).filter((m) => m.role === 'user')
            .map((m) => String(m.content || '')).join('\n');
        let replyText = '已完成页面任务。';
        if (userText.includes('请提取当前页面中的表格数据')) {
          replyText = '已提取表格并对比：A 型号 ¥1,299，B 型号 ¥2,499。';
        }
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({id: 'cmpl-suggest', object: 'chat.completion',
                                choices: [{index: 0, finish_reason: 'stop',
                                           message: {role: 'assistant', content: replyText}}]}));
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
  const chips = Array.from(document.querySelectorAll('#suggestion-chips .suggestion-chip')).map((el) => ({
    action: el.dataset['action'] || '',
    label: ((el.querySelector('strong') || {}).textContent || '').trim(),
    reason: ((el.querySelector('span') || {}).textContent || '').trim(),
  }));
  return {
    ready: Boolean(q('#start')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function',
    onboardingShown: q('#onboarding-overlay') ? !q('#onboarding-overlay').hidden : false,
    insightsSummary: txt('#page-insights-summary'),
    chips,
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    startDisabled: q('#start') ? q('#start').disabled : true,
    intent: q('#intent') ? q('#intent').value : '',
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

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const requests = [];
  const llm = await startLlm(requests);
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m9-suggest-'));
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
    `--remote-debugging-port=${DEBUG_PORT}`, ARTICLE_URL,
  ], {env, stdio: 'ignore'});
  let ac = null;
  let pageCdp = null;
  let exitCode = 1;
  try {
    await waitDebug();
    await sleep(700);
    const tab = await (await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'})).json();
    await sleep(900);
    ac = new Cdp(tab.webSocketDebuggerUrl);
    await ac.open();
    let ready = false;
    for (let i = 0; i < 80; i++) {
      ready = await ac.ev(`Boolean(document.querySelector('#suggestion-chips')) && Boolean(document.querySelector('#page-insights-summary')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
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

    // 1) Auto analysis of the article tab.
    snap = await waitUi(ac, (s) => s.insightsSummary.includes('智能建议测试文章') && s.chips.length >= 3, 12000);
    const actions = snap.chips.map((c) => c.action);
    const hasCore = ['summarize', 'extract_table', 'analyze_price', 'extract_links']
        .every((a) => actions.includes(a));
    check('article tab is analyzed locally on open (no model call): summary shows title/表格/价格 and chips include summarize, extract_table, analyze_price, extract_links (max 4)',
          snap.insightsSummary.includes('智能建议测试文章') &&
          snap.insightsSummary.includes('表格 1') &&
          snap.insightsSummary.includes('价格') &&
          snap.insightsSummary.includes('链接') &&
          hasCore && snap.chips.length <= 4 && requests.length === 0,
          JSON.stringify({summary: snap.insightsSummary, actions, requests: requests.length}));

    // 2) Click the extract_table chip -> preset prompt task starts and finishes.
    await ac.ev(`(() => { const b = document.querySelector('.suggestion-chip[data-action="extract_table"]'); if (b) b.click(); return Boolean(b); })()`);
    snap = await waitUi(ac, (s) => !s.startDisabled && s.conclusion.includes('已提取表格并对比'), 20000);
    const reqText = requests.length ? (requests[0].messages || []).filter((m) => m.role === 'user')
        .map((m) => String(m.content || '')).join('\n') : '';
    check('clicking the 提取表格 suggestion starts a task with the preset prompt and the task completes',
          requests.length >= 1 &&
          reqText.includes('请提取当前页面中的表格数据') &&
          snap.intent.includes('请提取当前页面中的表格数据') &&
          snap.conclusion.includes('已提取表格并对比'),
          JSON.stringify({requests: requests.length, conclusion: snap.conclusion.slice(0, 60)}));

    // 3) Navigate the normal tab to the form page and refresh suggestions.
    const pages = await (await fetch(`${D}/json/list`)).json();
    const articleTarget = pages.find((p) => p.type === 'page' && String(p.url).includes('article.html'));
    if (!articleTarget) throw new Error('article tab target not found');
    pageCdp = new Cdp(articleTarget.webSocketDebuggerUrl);
    await pageCdp.open();
    await pageCdp.send('Page.navigate', {url: FORM_URL});
    await sleep(1400);
    pageCdp.close(); pageCdp = null;
    await ac.ev(`(() => { document.querySelector('#page-insights-refresh').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.insightsSummary.includes('智能建议表单页') && s.chips.some((c) => c.action === 'fill_form'), 12000);
    const formActions = snap.chips.map((c) => c.action);
    check('after navigating to the form page, 刷新建议 re-analyzes it: summary shows 输入项/语言 and chips include fill_form + remember_site while table/price/link chips are gone',
          snap.insightsSummary.includes('智能建议表单页') &&
          snap.insightsSummary.includes('输入项 3') &&
          snap.insightsSummary.includes('语言 zh-cn') &&
          formActions.includes('fill_form') &&
          formActions.includes('remember_site') &&
          !formActions.includes('extract_table') &&
          !formActions.includes('analyze_price') &&
          !formActions.includes('extract_links') &&
          snap.chips.length <= 4,
          JSON.stringify({summary: snap.insightsSummary, formActions}));

    const failed = checks.filter((c) => !c.ok);
    log(`summary: ${checks.length - failed.length}/${checks.length} checks passed`);
    if (failed.length) throw new Error('failed checks: ' + failed.map((c) => c.name).join(' | '));
    exitCode = 0;
  } finally {
    try { if (pageCdp) pageCdp.close(); } catch (e) {}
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
  console.error('[m9-smartsuggestions-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
