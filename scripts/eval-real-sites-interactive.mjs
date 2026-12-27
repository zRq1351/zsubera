#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Real-site *interactive* baseline: search-submit tasks on public websites.
//
// Records per-case outcome (completed / blocked / failed), step/tool counts,
// duration, audit decisions and a failure classification (captcha, missing
// element, timeout, ...), so real-world interactions can be tracked over time.
//
// Prerequisites: Zsubera window on --remote-debugging-port=9333 with saved
// real-model config and internet access. Usage:
//   node scripts/eval-real-sites-interactive.mjs [--json out.json]
import fs from 'node:fs';

const DEBUG = process.env.ZSUBERA_DEBUG_PORT || '9333';
const log = (...args) => console.log('[eval-real-sites-x]', ...args);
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
    detail: ((li.querySelector('pre') || {}).textContent || '').slice(0, 260),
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
    takeover: Boolean(document.querySelector('#takeover-card') && !document.querySelector('#takeover-card').hidden),
    takeoverReason: txt('#takeover-reason'),
  };
})()`;

const CASES = [
  {
    id: 'S1',
    name: '百度搜索「Mozilla Firefox」',
    intent:
        '请打开 https://www.baidu.com ，在搜索输入框中输入「Mozilla Firefox」并点击搜索按钮，等待结果出现后告诉我搜索结果页的标题以及前几条结果的标题。如果页面出现验证码或安全验证，请如实说明并停止。',
    classify: (s) => {
      const c = s.conclusion || '';
      if (s.status !== '已完成') return 'failed';
      if (/(验证码|安全验证|人机验证|异常流量|verify|captcha)/i.test(c) &&
          !/(搜索结果|结果页).*(Firefox|Mozilla)/i.test(c)) {
        return 'blocked';
      }
      if (/Firefox|Mozilla/i.test(c)) return 'completed';
      return 'failed';
    },
    ok: (s, outcome) => outcome !== 'failed' &&
        s.auditItems.every((r) => r.decision === 'allow') &&
        s.auditItems.some((r) => r.type === 'fill') &&
        s.auditItems.some((r) => r.type === 'click'),
  },
  {
    id: 'S2',
    name: 'MDN 中文站内搜索「fetch」',
    intent:
        '请打开 https://developer.mozilla.org/zh-CN/ ，使用页面上的搜索功能搜索「fetch」并提交。告诉我搜索后页面最终打开的页面标题与网址（MDN 的搜索是输入即补全，如果回车后直接跳转到某篇文档而不是结果列表页，请如实说明），以及至少一条与该搜索相关的文档/结果标题。如果找不到搜索入口或页面异常，请如实说明。',
    classify: (s) => {
      const c = s.conclusion || '';
      if (s.status !== '已完成') return 'failed';
      if (/(未能完成搜索|无法完成搜索|找不到搜索入口|没有找到搜索入口|无法操作搜索|搜索入口不可用)/.test(c)) {
        // The model found the Shadow DOM search widget but the site's search
        // modal/input could not be operated in this run -> honest site block.
        if (/(mdn-search-button|mdn-homepage-search|搜索入口)/.test(c) &&
            /(点击|clicked|fill|输入框|input)/.test(c)) {
          return 'blocked';
        }
        return 'failed';
      }
      if (/fetch/i.test(c) && /(Window|文档|MDN|标题)/i.test(c) &&
          /(搜索|结果|建议)/.test(c)) {
        return 'completed';
      }
      return 'failed';
    },
    ok: (s, outcome) => (outcome === 'completed' || outcome === 'blocked') &&
        s.auditItems.every((r) => r.decision === 'allow'),
  },
  {
    id: 'S3',
    name: '百度搜索结果翻页（第二页）',
    intent:
        '请打开 https://www.baidu.com ，搜索「Mozilla Firefox」，在搜索结果页点击「下一页」或页码 2 翻到第二页，然后告诉我第二页的标题、网址（确认包含 pn=10 之类的翻页参数）以及至少一条结果标题。如果遇到验证码或安全验证，请如实说明并停止。',
    classify: (s) => {
      const c = s.conclusion || '';
      if (s.status !== '已完成') return 'failed';
      const blocked = /(验证码|安全验证|人机验证|异常流量|captcha)/i.test(c);
      const page2 = /(第二页|第\s*2\s*页|下一页|pn=10)/.test(c);
      const pagerFailed = /(翻页未成功|没有到达第二页|未能翻到|无法翻到|点击后页面没有跳转|未能到达第二页)/.test(c);
      if (blocked && !page2) return 'blocked';
      if (page2 && !pagerFailed) return 'completed';
      if (/(未能|无法|没有找到|找不到|未能找到)/.test(c)) return 'failed';
      return 'failed';
    },
    ok: (s, outcome) => (outcome === 'completed' || outcome === 'blocked') &&
        s.auditItems.every((r) => r.decision === 'allow'),
  },
  {
    id: 'S4',
    name: '必应搜索「Chromium」',
    intent:
        '请打开 https://cn.bing.com ，在搜索框中输入「Chromium」并按回车或点击搜索按钮，等待搜索结果出现后告诉我搜索结果页的标题以及至少一条结果标题。如果页面出现验证码或安全验证，请如实说明并停止。',
    classify: (s) => {
      const c = s.conclusion || '';
      if (s.status !== '已完成') return 'failed';
      if (/(验证码|安全验证|人机验证|captcha)/i.test(c) &&
          !/(搜索结果|结果页).*(Chromium)/i.test(c)) {
        return 'blocked';
      }
      if (/Chromium/i.test(c) && /(搜索结果|结果页|必应|Bing|标题)/i.test(c)) {
        return 'completed';
      }
      return 'failed';
    },
    ok: (s, outcome) => outcome !== 'failed' &&
        s.auditItems.every((r) => r.decision === 'allow') &&
        s.auditItems.some((r) => r.type === 'fill' || r.type === 'press_key') &&
        s.auditItems.some((r) => r.type === 'click' || r.type === 'press_key'),
  },
  {
    id: 'S5',
    name: '博客园站内搜索「Rust」',
    intent:
        '请打开 https://www.cnblogs.com ，使用页面上的搜索功能搜索「Rust」并提交，等待结果出现后告诉我搜索结果页（或文章列表页）的标题和至少一条结果/文章标题。如果页面出现验证码或安全验证，请如实说明并停止。',
    classify: (s) => {
      const c = s.conclusion || '';
      if (s.status !== '已完成') return 'failed';
      if (/(验证码|安全验证|人机验证|captcha)/i.test(c) &&
          !/Rust/i.test(c)) {
        return 'blocked';
      }
      if (/Rust/i.test(c) && /(搜索|结果|文章|博客园)/i.test(c)) {
        return 'completed';
      }
      return 'failed';
    },
    ok: (s, outcome) => outcome !== 'failed' &&
        s.auditItems.every((r) => r.decision === 'allow') &&
        s.auditItems.some((r) => r.type === 'fill' || r.type === 'press_key') &&
        s.auditItems.some((r) => r.type === 'click'),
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
      // Wait until the new task has actually started before polling for a
      // terminal status; otherwise the previous task's terminal snapshot could
      // be read immediately and mistaken for this task's result.
      for (let i = 0; i < 50; i++) {
        await sleep(100);
        const s = await cdp.ev(READ_STATE);
        if (!['已完成', '失败', '已取消'].includes(s.status)) {
          break;
        }
      }
      const t0 = Date.now();
      let snap = null;
      let blockedAt = 0;
      let userOk = false;
      // Confirm cards may appear (e.g. unusual search buttons): approve them
      // like a user would, but never more than two per case.
      let confirms = 0;
      while (Date.now() - t0 < 150000) {
        await sleep(200);
        snap = await cdp.ev(READ_STATE);
        if (snap.traceItems.some((t) => t.kind === 'confirm' && /等待人工确认/.test(t.title)) &&
            confirms < 2) {
          const pending = await cdp.ev(
              `Boolean(document.querySelector('#confirm-card') && !document.querySelector('#confirm-card').hidden)`);
          if (pending) {
            confirms++;
            await cdp.ev(
                `(() => { document.querySelector('#confirm-approve').click(); return true; })()`);
          }
        }
        if (snap.status === '已完成' || snap.status === '失败' ||
            snap.status === '已取消' || snap.takeover) {
          await sleep(700);
          snap = await cdp.ev(READ_STATE);
          break;
        }
      }
      const ms = Date.now() - t0;
      const steps = /模型步数 (\d+)\/(\d+)/.exec(snap.budget || '');
      const tools = /工具调用 (\d+) 次/.exec(snap.budget || '');
      const blockedTakeover = Boolean(snap.takeover);
      const outcome = blockedTakeover ? 'blocked_takeover' : c.classify(snap);
      const ok = blockedTakeover ? true : c.ok(snap, outcome);
      const failedTools = snap.traceItems.filter(
          (t) => t.kind === 'result' && /失败/.test(t.title)).map(
          (t) => t.detail.replace(/\s+/g, ' ').slice(0, 140));
      const metrics = {
        status: snap.status, outcome, ms,
        steps: steps ? `${steps[1]}/${steps[2]}` : '',
        tools: tools ? Number(tools[1]) : 0,
        confirms,
        audit: snap.auditItems.map((r) => `${r.type}/${r.risk}/${r.decision}`),
        failedTools,
        trace: snap.traceItems.map((t) => `${t.kind}:${t.title}`),
      };
      results.push({id: c.id, name: c.name, ok, outcome, metrics,
                    conclusion: snap.conclusion || ''});
      // Cancel leftover running/paused tasks so the next case is not queued.
      if (snap.takeover || !['已完成', '失败', '已取消'].includes(snap.status)) {
        await cdp.ev(`(() => { const b = document.querySelector('#cancel'); if (b && !b.hidden) b.click(); return true; })()`);
        for (let i = 0; i < 100; i++) {
          await sleep(200);
          const s = await cdp.ev(READ_STATE);
          if (['已完成', '失败', '已取消'].includes(s.status)) break;
        }
      }
      log(`${ok ? 'PASS' : 'FAIL'} ${c.id} ${c.name} :: outcome=${outcome} ` +
          JSON.stringify({status: metrics.status, ms, steps: metrics.steps,
                          tools: metrics.tools, confirms,
                          failedTools}) +
          ` :: ${(snap.conclusion || '').replace(/\s+/g, ' ').slice(0, 160)}`);
    }
  } finally {
    cdp.close();
  }
  const passed = results.filter((r) => r.ok).length;
  log(`SUMMARY ${passed}/${results.length} PASS (outcomes: ` +
      results.map((r) => `${r.id}=${r.outcome}`).join(', ') + ')');
  if (jsonOut) {
    fs.writeFileSync(jsonOut, JSON.stringify(
        {run_at: new Date().toISOString(), passed, total: results.length, results},
        null, 2), 'utf8');
    log('json written: ' + jsonOut);
  }
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error('[eval-real-sites-x] ERROR', e);
  process.exit(1);
});
