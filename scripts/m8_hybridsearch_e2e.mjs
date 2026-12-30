#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Hybrid memory search (Unreleased, 0.28 batch #3) E2E:
//   - the memory hub has #memory-hybrid unchecked by default; keyword search
//     stays strict AND (27Q 银色 -> site note only; 银色显示 -> no match);
//   - enabling hybrid search recalls partial matches (27Q 银色 -> exact site
//     note ranked above history that only matches 27Q) with .memory-score
//     relevance labels/tooltips (exact vs 近似/部分匹配 + matched tokens);
//   - fuzzy query 银色显示 recalls the site note by character-bigram
//     similarity without exact token hits; 预算 27Q ranks the exact history
//     first with global/site partial matches; hybrid combines with scope
//     filters; disabling hybrid restores strict keyword results;
//   - the search_memory tool accepts mode=hybrid: returns mode=hybrid with
//     score/exact/similarity/matched_tokens for the fuzzy query while default
//     keyword returns 0 matches for the same query;
//   - invalid mode is rejected (invalid mode for search_memory (use keyword or
//     hybrid)); the prompt/tool schema exposed to the model documents mode=hybrid.
//
// Usage: node scripts/m8_hybridsearch_e2e.mjs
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
const VAULT_TARGET = 'Zsubera/LLM-API-Key-E2E/m8_hybridsearch_e2e';
try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
process.on('exit', () => {
  try { spawnSync('cmdkey', ['/delete:' + VAULT_TARGET], {stdio: 'ignore'}); } catch (e) {}
});

const SITE_PORT = 19220;
const LLM_PORT = 19221;
const DEBUG_PORT = 19674;
const D = `http://127.0.0.1:${DEBUG_PORT}`;
const PAGE_URL = `http://127.0.0.1:${SITE_PORT}/page.html`;
const log = (...args) => console.log('[m8-hybridsearch-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>混合检索测试页</title></head>
<body><h1>混合检索测试页</h1><p>普通页面。</p></body></html>`;

function startSite() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(PAGE_HTML);
    });
    s.listen(SITE_PORT, '127.0.0.1', () => resolve(s));
  });
}

function startLlm(bodies, toolResults, counters) {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) {
        res.writeHead(404); res.end(); return;
      }
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', async () => {
        bodies.push(body);
        let parsed = {};
        try { parsed = JSON.parse(body); } catch (e) {}
        const msgs = parsed.messages || [];
        for (const m of msgs) {
          if (m.role === 'tool' && m.tool_call_id) {
            try { toolResults[m.tool_call_id] = JSON.parse(m.content); }
            catch (e) { toolResults[m.tool_call_id] = {raw: m.content}; }
          }
        }
        const users = msgs.filter((m) => m.role === 'user');
        const lastUser = String(((users[users.length - 1]) || {}).content || '');
        await sleep(40);
        const reply = (message, finish = 'stop') => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({id: 'cmpl-hybrid-' + bodies.length,
              object: 'chat.completion',
              choices: [{index: 0, finish_reason: finish, message}],
              usage: {prompt_tokens: 50, completion_tokens: 12, total_tokens: 62}}));
        };
        const toolCall = (id, name, argsObj) => reply({
          role: 'assistant', content: '',
          tool_calls: [{id, type: 'function',
              function: {name, arguments: JSON.stringify(argsObj)}}],
        }, 'tool_calls');
        if (lastUser.includes('执行混合检索测试任务')) {
          counters.taskN = (counters.taskN || 0) + 1;
          const n = counters.taskN;
          if (n === 1) {
            toolCall('call_hybrid', 'search_memory', {query: '银色显示', mode: 'hybrid'});
            return;
          }
          if (n === 2) {
            toolCall('call_keyword', 'search_memory', {query: '银色显示'});
            return;
          }
          if (n === 3) {
            toolCall('call_badmode', 'search_memory', {query: '银色显示', mode: 'bogus'});
            return;
          }
          reply({role: 'assistant', content: '混合检索任务完成：已对比混合与关键词模式。'});
          return;
        }
        reply({role: 'assistant', content: '默认完成。'});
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
    await sleep(500);
  }
  throw new Error('DevTools endpoint did not come up');
}

const READ = `(() => {
  const q = (s) => document.querySelector(s);
  const qa = (s) => Array.from(document.querySelectorAll(s));
  const txt = (s) => ((q(s) || {}).textContent || '').trim();
  return {
    viewSettingsShown: q('#view-settings') ? !q('#view-settings').hidden : false,
    memorySummary: txt('#memory-summary'),
    memoryFilterStatus: txt('#memory-filter-status'),
    memoryHybridChecked: q('#memory-hybrid') ? q('#memory-hybrid').checked : false,
    memoryItems: qa('#memory-results .memory-item').map((li) => ({
      type: li.dataset['type'] || '',
      id: li.dataset['id'] || '',
      text: (li.textContent || '').replace(/\\s+/g, ' ').trim(),
      score: ((li.querySelector('.memory-score') || {}).textContent || '').trim(),
      scoreTitle: (li.querySelector('.memory-score') || {}).title || '',
    })),
    memoryEmpty: ((q('#memory-results .memory-empty') || {}).textContent || '').trim(),
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    error: txt('#error'),
    trace: txt('#trace'),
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
  if (!fs.existsSync(AGENTD)) throw new Error('agentd.exe not found');
  const site = await startSite();
  const bodies = [];
  const toolResults = {};
  const counters = {};
  const llm = await startLlm(bodies, toolResults, counters);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-hybrid-'));
  const defaultDir = path.join(userDataDir, 'Default');
  fs.mkdirSync(defaultDir, {recursive: true});
  const now = Date.now();
  const G1 = '偏好：回答先给三句话结论，预算 500 元';
  const G2 = '排版偏好：使用简洁表格';
  const S1 = '型号偏好：27Q 显示器只考虑银色';
  const S2 = '文档偏好：先给 TL;DR 摘要';
  const H1_INTENT = '查询 27Q 显示器价格与预算';
  const H1_CONCLUSION = '27Q 售价 2399 元，高于预算 500 元';
  fs.writeFileSync(path.join(defaultDir, 'zsubera-agent-global-notes.json'),
      JSON.stringify({version: 1, notes: [
        {id: 'g1', note: G1, created_at: now - 30000},
        {id: 'g2', note: G2, created_at: now - 20000},
      ]}));
  fs.writeFileSync(path.join(defaultDir, 'zsubera-agent-site-notes.json'),
      JSON.stringify({version: 1, notes: [
        {id: 's1', origin: 'https://shop.example.com', note: S1, created_at: now - 15000},
        {id: 's2', origin: 'https://docs.example.com', note: S2, created_at: now - 10000},
      ]}));
  fs.writeFileSync(path.join(defaultDir, 'zsubera-agent-sessions.json'),
      JSON.stringify({version: 1, sessions: [
        {id: 'h1', intent: H1_INTENT, status: '已完成', conclusion: H1_CONCLUSION,
         error: '', created_at: now - 5000},
        {id: 'h2', intent: '整理文档摘要', status: '失败', conclusion: '',
         error: '页面加载超时', created_at: now - 4000},
      ]}));
  const env = {...process.env};
  delete env.ZSUBERA_EXPORT_DIR;
  Object.assign(env, {
    TEMP: 'D:\\zsubera-test-temp', TMP: 'D:\\zsubera-test-temp',
    ZSUBERA_AGENTD_PATH: AGENTD,
    ZSUBERA_POLICY_FILE: POLICY,
    ZSUBERA_LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}/v1`,
    ZSUBERA_LLM_API_KEY: 'sk-e2e-hybridsearch',
    ZSUBERA_LLM_MODEL: 'zsubera-fake-model',
    ZSUBERA_VAULT_TARGET: VAULT_TARGET,
    ZSUBERA_NO_SHELL_OPEN: '1',
  });
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, PAGE_URL,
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
      ready = await ac.ev(`Boolean(document.querySelector('#memory-hybrid')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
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
    await waitUi(ac, (s) => s.viewSettingsShown && s.memorySummary.includes('全局记忆 2/10') &&
        s.memoryItems.length === 6, 8000);
    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };
    const setSearch = async (q) => {
      await ac.ev(`(() => { const el = document.getElementById('memory-search'); el.value = ${JSON.stringify(q)};
        el.dispatchEvent(new Event('input', {bubbles: true})); return true; })()`);
    };
    const setHybrid = async (on) => {
      await ac.ev(`(() => { const el = document.getElementById('memory-hybrid'); el.checked = ${on ? 'true' : 'false'};
        el.dispatchEvent(new Event('change', {bubbles: true})); return true; })()`);
    };
    const clickMemoryFilter = async (scope) => {
      await ac.ev(`(() => { const b = document.querySelector('.memory-filter[data-memory-filter="${scope}"]'); if (b) b.click(); return true; })()`);
    };
    const scoreNum = (item) => Number((String(item.score || '').replace(/[^0-9.]/g, '')) || '0');

    // 1) Keyword default strict AND.
    const sDefault = await ac.ev(READ);
    await setSearch('27Q 银色');
    const k1 = await waitUi(ac, (s) => s.memoryItems.length === 1 && s.memoryItems[0].id === 's1', 3000);
    await setSearch('银色显示');
    const k2 = await waitUi(ac, (s) => s.memoryItems.length === 0 &&
        s.memoryEmpty.includes('没有匹配「银色显示」'), 3000);
    await setSearch('');
    await waitUi(ac, (s) => s.memoryItems.length === 6, 3000);
    check('default is strict keyword AND: #memory-hybrid starts unchecked; 27Q 银色 returns only site s1 without score labels, and 银色显示 returns no match',
          sDefault.memoryHybridChecked === false &&
          k1.memoryItems.length === 1 && k1.memoryItems[0].id === 's1' &&
          k1.memoryItems[0].score === '' &&
          k2.memoryItems.length === 0 && k2.memoryEmpty.includes('没有匹配「银色显示」'),
          JSON.stringify({checked: sDefault.memoryHybridChecked, k1: k1.memoryItems.map((i) => i.id),
                          k2: k2.memoryEmpty}));

    // 2) Hybrid partial recall + ranking + score labels.
    await setHybrid(true);
    await setSearch('27Q 银色');
    const h1 = await waitUi(ac, (s) => s.memoryItems.length === 2 &&
        s.memoryItems[0].id === 's1' && s.memoryItems[1].id === 'h1' &&
        s.memoryItems.every((i) => i.score.includes('相关度')), 3000);
    check('hybrid 27Q 银色 recalls the exact site note s1 first and history h1 (partial 27Q match) second, both with 相关度 score labels; s1 tooltip says 关键词全部命中 while h1 says 近似/部分匹配 with token 27q',
          h1.memoryHybridChecked === true &&
          h1.memoryItems.length === 2 &&
          h1.memoryItems[0].id === 's1' && h1.memoryItems[1].id === 'h1' &&
          h1.memoryItems[0].score.startsWith('相关度 ') &&
          h1.memoryItems[1].score.startsWith('相关度 ') &&
          scoreNum(h1.memoryItems[0]) > scoreNum(h1.memoryItems[1]) &&
          h1.memoryItems[0].scoreTitle.includes('关键词全部命中') &&
          h1.memoryItems[1].scoreTitle.includes('近似/部分匹配') &&
          h1.memoryItems[1].scoreTitle.includes('27q') &&
          h1.memoryFilterStatus === '匹配 2 条',
          JSON.stringify({items: h1.memoryItems.map((i) => [i.id, i.score, i.scoreTitle]),
                          status: h1.memoryFilterStatus}));

    // 3) Fuzzy bigram recall, exact-first multi-scope ranking, scope combo,
    //    and toggling hybrid off restores keyword behavior.
    await setSearch('银色显示');
    const f1 = await waitUi(ac, (s) => s.memoryItems.length === 1 &&
        s.memoryItems[0].id === 's1' && s.memoryItems[0].scoreTitle.includes('近似/部分匹配'), 3000);
    await setSearch('预算 27Q');
    const f2 = await waitUi(ac, (s) => s.memoryItems.length === 3 &&
        s.memoryItems[0].id === 'h1' && s.memoryItems.every((i) => i.score.startsWith('相关度 ')), 3000);
    const f2ids = f2.memoryItems.map((i) => i.id).sort().join(',');
    await clickMemoryFilter('site');
    const f3 = await waitUi(ac, (s) => s.memoryItems.length === 1 && s.memoryItems[0].id === 's1', 3000);
    await clickMemoryFilter('global');
    const f4 = await waitUi(ac, (s) => s.memoryItems.length === 1 && s.memoryItems[0].id === 'g1', 3000);
    await clickMemoryFilter('all');
    await setSearch('27Q 银色');
    await setHybrid(false);
    const f5 = await waitUi(ac, (s) => s.memoryItems.length === 1 &&
        s.memoryItems[0].id === 's1' && s.memoryItems[0].score === '', 3000);
    await setSearch('');
    const f6 = await waitUi(ac, (s) => s.memoryItems.length === 6, 3000);
    check('hybrid fuzzy 银色显示 recalls site s1 by bigram similarity (近似/部分匹配); 预算 27Q ranks exact history h1 first with partial global/site items; scope filters combine; turning hybrid off restores strict keyword results',
          f1.memoryItems.length === 1 && f1.memoryItems[0].id === 's1' &&
          f1.memoryItems[0].scoreTitle.includes('近似/部分匹配') &&
          f1.memoryItems[0].scoreTitle.includes('词元：（无）') &&
          f2.memoryItems.length === 3 && f2.memoryItems[0].id === 'h1' &&
          f2ids === 'g1,h1,s1' &&
          f2.memoryItems[0].scoreTitle.includes('关键词全部命中') &&
          f3.memoryItems.length === 1 && f3.memoryItems[0].id === 's1' &&
          f4.memoryItems.length === 1 && f4.memoryItems[0].id === 'g1' &&
          f5.memoryItems.length === 1 && f5.memoryItems[0].id === 's1' && f5.memoryItems[0].score === '' &&
          f6.memoryItems.length === 6,
          JSON.stringify({f1: f1.memoryItems.map((i) => [i.id, i.scoreTitle]),
                          f2: f2.memoryItems.map((i) => [i.id, i.scoreTitle]),
                          f3: f3.memoryItems.map((i) => i.id), f4: f4.memoryItems.map((i) => i.id),
                          f5: f5.memoryItems.map((i) => [i.id, i.score]), f6: f6.memoryItems.length}));

    // 4/5) search_memory tool mode hybrid vs keyword vs invalid mode via fake LLM task.
    await ac.ev(`(() => { document.querySelector('#tab-task').click(); return true; })()`);
    await ac.ev(`(() => {
      const el = document.getElementById('intent');
      el.value = '执行混合检索测试任务：请对比混合检索和关键词检索';
      el.dispatchEvent(new Event('input', {bubbles: true}));
      document.getElementById('start').click();
      return true;
    })()`);
    const done = await waitUi(ac, (s) => s.status === '已完成' || s.status === '失败', 30000);
    const rHybrid = toolResults['call_hybrid'];
    const rKeyword = toolResults['call_keyword'];
    const rBad = toolResults['call_badmode'];
    const firstBody = bodies.length ? bodies[0] : '';
    check('search_memory mode=hybrid returns mode=hybrid with a fuzzy site match (score/exact=false/similarity/matched_tokens=[]) while default keyword returns 0 matches for 银色显示; the model tool schema documents mode keyword|hybrid',
          done.status === '已完成' &&
          Boolean(rHybrid) && rHybrid.ok === true && rHybrid.mode === 'hybrid' &&
          rHybrid.query === '银色显示' && rHybrid.count === 1 &&
          rHybrid.site_count === 1 && rHybrid.global_count === 0 && rHybrid.history_count === 0 &&
          Array.isArray(rHybrid.matches) && rHybrid.matches.length === 1 &&
          rHybrid.matches[0].type === 'site' && rHybrid.matches[0].origin === 'https://shop.example.com' &&
          String(rHybrid.matches[0].note || '').includes(S1) &&
          rHybrid.matches[0].exact === false &&
          Array.isArray(rHybrid.matches[0].matched_tokens) && rHybrid.matches[0].matched_tokens.length === 0 &&
          typeof rHybrid.matches[0].score === 'number' && rHybrid.matches[0].score > 0 &&
          typeof rHybrid.matches[0].similarity === 'number' && rHybrid.matches[0].similarity >= 0.18 &&
          Boolean(rKeyword) && rKeyword.ok === true && rKeyword.mode === 'keyword' &&
          rKeyword.query === '银色显示' && rKeyword.count === 0 &&
          rKeyword.site_count === 0 && rKeyword.global_count === 0 && rKeyword.history_count === 0 &&
          firstBody.includes('"mode"') && firstBody.includes('"hybrid"') &&
          firstBody.includes('"keyword"'),
          JSON.stringify({status: done.status, rHybrid: rHybrid && {mode: rHybrid.mode, count: rHybrid.count,
                          site_count: rHybrid.site_count, history_count: rHybrid.history_count,
                          matched: rHybrid.matches && rHybrid.matches[0] && {
                            type: rHybrid.matches[0].type, exact: rHybrid.matches[0].exact,
                            score: rHybrid.matches[0].score, similarity: rHybrid.matches[0].similarity,
                            matched_tokens: rHybrid.matches[0].matched_tokens}},
                          rKeyword: rKeyword && {mode: rKeyword.mode, count: rKeyword.count,
                            site_count: rKeyword.site_count, history_count: rKeyword.history_count},
                          schemaHasMode: firstBody.includes('"mode"') && firstBody.includes('"hybrid"')}));

    check('invalid mode is rejected with invalid mode for search_memory (use keyword or hybrid), the task still completes, and the trace shows 混合检索 search_memory 成功 twice / 失败 once',
          Boolean(rBad) &&
          (String(rBad.error || '') + String(rBad.raw || '')).includes('invalid mode for search_memory') &&
          done.status === '已完成' &&
          (done.conclusion || '').includes('混合检索任务完成：已对比混合与关键词模式。') &&
          counters.taskN === 4 &&
          (done.trace || '').includes('搜索本机记忆：银色显示（混合检索）') &&
          (done.trace || '').includes('search_memory 成功') &&
          (done.trace || '').includes('search_memory 失败'),
          JSON.stringify({bad: rBad, status: done.status, taskN: counters.taskN,
                          trace: String(done.trace || '').slice(0, 220)}));

    const failed = checks.filter((c) => !c.ok);
    log(`summary: ${checks.length - failed.length}/${checks.length} checks passed`);
    if (failed.length) throw new Error('failed checks: ' + failed.map((c) => c.name).join(' | '));
    exitCode = 0;
  } finally {
    try { if (ac) ac.close(); } catch (e) {}
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
    try { llm.closeAllConnections && llm.closeAllConnections(); llm.close(); } catch (e) {}
    try { site.closeAllConnections && site.closeAllConnections(); site.close(); } catch (e) {}
    await sleep(600);
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
  }
  process.exit(exitCode);
}

main().catch((e) => {
  console.error('[m8-hybridsearch-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
