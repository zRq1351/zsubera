#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Real-site baseline for a running Zsubera window with a real model.
//
// Unlike scripts/eval-real.mjs (deterministic local demo pages), this script
// opens public websites and records whether the agent can read and summarize
// them: status, steps, tools, duration, audit decisions, failure reason.
//
// Prerequisites: window on --remote-debugging-port=9333 with saved LLM config
// and outbound internet access. Usage:
//   node scripts/eval-real-sites.mjs [--json out.json]
import fs from 'node:fs';

const DEBUG = process.env.ZSUBERA_DEBUG_PORT || '9333';
const log = (...args) => console.log('[eval-real-sites]', ...args);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 1;
    this.pending = new Map();
  }
  async open() {
    await new Promise((r, j) => {
      this.ws.addEventListener('open', r, {once: true});
      this.ws.addEventListener('error', () => j(new Error('ws error')),
                                  {once: true});
    });
    this.ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        this.pending.get(m.id)(m);
        this.pending.delete(m.id);
      }
    });
  }
  send(method, params = {}) {
    return new Promise((res) => {
      const i = this.id++;
      this.pending.set(i, res);
      this.ws.send(JSON.stringify({id: i, method, params}));
    });
  }
  async ev(expr) {
    const r = await this.send('Runtime.evaluate',
                              {expression: expr, returnByValue: true,
                               awaitPromise: true});
    if (r.result && r.result.exceptionDetails) {
      throw new Error('eval failed: ' +
                      JSON.stringify(r.result.exceptionDetails).slice(0, 300));
    }
    return r.result && r.result.result && r.result.result.value;
  }
  close() {
    try {
      this.ws.close();
    } catch (e) {}
  }
}

const READ_STATE = `(() => {
  const txt = (sel) => (document.querySelector(sel) || {}).textContent || '';
  const traceItems = Array.from(document.querySelectorAll('#trace li')).map(li => ({
    kind: (li.querySelector('.kind') || {}).textContent || '',
    title: (li.querySelector('summary span:last-child') || {}).textContent || '',
    detail: ((li.querySelector('pre') || {}).textContent || '').slice(0, 300),
  }));
  const auditItems = Array.from(document.querySelectorAll('#audit > li')).map(li => {
    try { return JSON.parse((li.querySelector('pre') || {}).textContent || '{}'); }
    catch (e) { return {}; }
  });
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    budget: txt('#budget-text'),
    error: (document.querySelector('#trace li.error') || {}).textContent || '',
    traceItems, auditItems,
  };
})()`;

const CASES = [
  {
    id: 'R1',
    name: 'MDN 中文首页：网站用途 + 导航栏目',
    intent: '请打开 https://developer.mozilla.org/zh-CN/ ，告诉我这个网站是做什么的，并列出页面上至少一个导航栏目名称。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && c.length > 20 &&
          /(MDN|Mozilla|开发者)/i.test(c) &&
          /(HTML|CSS|JavaScript|Web|文档|教程|学习)/i.test(c);
    },
  },
  {
    id: 'R2',
    name: '百度首页：标题 + 主要入口',
    intent: '请打开 https://www.baidu.com ，读取页面标题，并列出页面上的至少两个主要入口（例如导航上的文字链接），然后简要总结。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && /百度/.test(c) &&
          /(新闻|hao123|地图|贴吧|视频|图片|采购|学术|文库|更多)/.test(c);
    },
  },
  {
    id: 'R3',
    name: '中国政府网首页：标题 + 栏目（只读）',
    intent: '请打开 https://www.gov.cn ，告诉我页面标题，并列出首页上的至少两个栏目或链接文字；只读，不要点击任何链接。',
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' &&
          /(中国政府网|国务院|中央人民政府|中华人民共和国)/.test(c) &&
          /(要闻|政务|政策|国务院|领导|新闻|专题|服务|信息|公开)/.test(c);
    },
  },
];

async function main() {
  const jsonIdx = process.argv.indexOf('--json');
  const jsonOut = jsonIdx >= 0 ? process.argv[jsonIdx + 1] : '';
  const list = await (await fetch(`http://127.0.0.1:${DEBUG}/json/list`)).json();
  const agentTarget = list.find((x) => String(x.url).startsWith('chrome://agent'));
  if (!agentTarget) {
    throw new Error('no chrome://agent target on port ' + DEBUG);
  }
  const cdp = new Cdp(agentTarget.webSocketDebuggerUrl);
  await cdp.open();
  await fetch(`http://127.0.0.1:${DEBUG}/json/activate/${agentTarget.id}`,
              {method: 'PUT'}).catch(() => {});

  const results = [];
  try {
    for (const c of CASES) {
      await cdp.ev(`(() => {
        document.querySelector('#tab-task').click();
        const iso = document.querySelector('#isolate-mode');
        if (iso) { iso.checked = false; iso.dispatchEvent(new Event('change', {bubbles: true})); }
        const pm = document.querySelector('#plan-mode');
        if (pm) { pm.checked = false; pm.dispatchEvent(new Event('change', {bubbles: true})); }
        const el = document.querySelector('#intent');
        el.value = ${JSON.stringify(c.intent)};
        el.dispatchEvent(new Event('input', {bubbles: true}));
        document.querySelector('#start').click();
        return true;
      })()`);
      const t0 = Date.now();
      let snap = null;
      while (Date.now() - t0 < 120000) {
        await sleep(200);
        snap = await cdp.ev(READ_STATE);
        if (snap.status === '已完成' || snap.status === '失败' ||
            snap.status === '已取消') {
          await sleep(700);
          snap = await cdp.ev(READ_STATE);
          break;
        }
      }
      const ms = Date.now() - t0;
      const steps = /模型步数 (\d+)\/(\d+)/.exec(snap.budget || '');
      const tools = /工具调用 (\d+) 次/.exec(snap.budget || '');
      const audit = snap.auditItems.map((r) => `${r.type}/${r.risk}/${r.decision}`);
      const ok = c.check(snap);
      const metrics = {
        status: snap.status, ms,
        steps: steps ? `${steps[1]}/${steps[2]}` : '',
        tools: tools ? Number(tools[1]) : 0,
        readOnly: snap.auditItems.every((r) => r.risk === 'read' && r.decision === 'allow'),
        audit,
        trace: snap.traceItems.map((t) => `${t.kind}:${t.title}`),
      };
      results.push({id: c.id, name: c.name, ok, metrics,
                    conclusion: snap.conclusion || ''});
      log(`${ok ? 'PASS' : 'FAIL'} ${c.id} ${c.name} :: ` +
          JSON.stringify({status: metrics.status, ms, steps: metrics.steps,
                          tools: metrics.tools, audit}) +
          ` :: ${(snap.conclusion || '').replace(/\s+/g, ' ').slice(0, 140)}`);
    }
  } finally {
    cdp.close();
  }
  const passed = results.filter((r) => r.ok).length;
  log(`SUMMARY ${passed}/${results.length} PASS`);
  if (jsonOut) {
    fs.writeFileSync(jsonOut, JSON.stringify(
        {run_at: new Date().toISOString(), passed, total: results.length, results},
        null, 2), 'utf8');
    log('json written: ' + jsonOut);
  }
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error('[eval-real-sites] ERROR', e);
  process.exit(1);
});
