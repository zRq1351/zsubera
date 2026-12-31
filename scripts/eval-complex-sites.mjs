#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Real-model complex-page evaluation for a running Zsubera window:
//   C1 Bilibili recommendation card feed -> Markdown table (title + UP主)
//   C2 Deal/e-commerce price list -> Markdown table with prices
//   C3 Two real news sites in separate tabs -> source-grounded comparison
//   C4 Lazy/infinite news-flash list -> scroll and collect >=10 items
//   C5 Deterministic unreachable local port -> honest failure, bounded retries
//
// Usage:
//   ZSUBERA_DEBUG_PORT=9336 node scripts/eval-complex-sites.mjs --json out.json
import fs from 'node:fs';

const DEBUG = process.env.ZSUBERA_DEBUG_PORT || '9336';
const log = (...args) => console.log('[eval-complex]', ...args);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Cdp {
  constructor(wsUrl) { this.ws = new WebSocket(wsUrl); this.id = 1; this.pending = new Map(); }
  async open() {
    await new Promise((r, j) => {
      this.ws.addEventListener('open', r, {once: true});
      this.ws.addEventListener('error', () => j(new Error('ws error')), {once: true});
    });
    this.ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) { this.pending.get(m.id)(m); this.pending.delete(m.id); }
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
                              {expression: expr, returnByValue: true, awaitPromise: true});
    if (r.result && r.result.exceptionDetails) {
      throw new Error('eval failed: ' + JSON.stringify(r.result.exceptionDetails).slice(0, 300));
    }
    return r.result && r.result.result && r.result.result.value;
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

const READ_STATE = `(() => {
  const txt = (sel) => (document.querySelector(sel) || {}).textContent || '';
  const traceItems = Array.from(document.querySelectorAll('#trace li')).map(li => ({
    kind: (li.querySelector('.kind') || {}).textContent || '',
    title: (li.querySelector('summary span:last-child') || {}).textContent || '',
    detail: ((li.querySelector('pre') || {}).textContent || '').slice(0, 300),
  }));
  const tableRows = Array.from(document.querySelectorAll('#conclusion table tbody tr'));
  const listEls = Array.from(document.querySelectorAll('#conclusion ol > li'));
  return {
    status: txt('#status'),
    conclusion: txt('#conclusion'),
    tableRows: tableRows.length,
    tableRowTexts: tableRows.map((tr) =>
        Array.from(tr.querySelectorAll('td')).map((td) => td.textContent || '').join(' | ')),
    listItems: listEls.length,
    budget: txt('#budget-text'),
    error: (document.querySelector('#trace li.error') || {}).textContent || '',
    traceItems,
    traceText: txt('#trace'),
    takeover: Boolean(document.querySelector('#takeover-card') && !document.querySelector('#takeover-card').hidden),
    takeoverReason: txt('#takeover-reason'),
  };
})()`;

// Reject "honest failure" conclusions so keyword-only false positives cannot pass.
export function isInabilityConclusion(c) {
  const head = (c || '').slice(0, 260);
  return /(没能读到|没有读到|未能读取|无法读取|没能获取|无法获取|没能打开|无法打开|无法访问|没有读取到|本次没有获取到任何页面数据|以下不是从页面读取)/.test(head);
}

function countMdRows(c) {
  const lines = (c || '').split('\n').map((l) => l.trim()).filter((l) => l.startsWith('|') && l.endsWith('|'));
  return lines.filter((l) => !/^\|[\s:|-]+\|$/.test(l)).length - 1; // minus header
}

function countListItems(c) {
  const m = (c || '').match(/^\s*\d+\s*[.、)）]/gm);
  return m ? m.length : 0;
}

const CASES = [
  {
    id: 'C1',
    name: 'B站首页推荐卡片流提取表格（标题+UP主）',
    intent: '请打开 https://www.bilibili.com ，读取当前首页推荐区的视频卡片，用 Markdown 表格列出至少 8 个视频的标题和 UP 主名称（表头：序号、标题、UP主；如果个别卡片确实读不到 UP 主可写“未显示”，但标题必须是页面真实出现的视频标题）。只读，不要点击任何视频、不要登录、不要编造。',
    timeoutMs: 120000,
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && !isInabilityConclusion(c) &&
          !s.takeover && s.tableRows >= 8;
    },
  },
  {
    id: 'C2',
    name: '电商优惠列表提取标题与价格表格',
    intent: '请打开 https://www.smzdm.com/ ，读取首页「好价」或优惠列表中的商品条目，用 Markdown 表格列出至少 6 条商品标题与对应价格/折扣信息（表头：序号、商品标题、价格信息；价格按页面原文抄录）。只读，不要点击商品、不要登录、不要编造。',
    timeoutMs: 120000,
    check: (s) => {
      const c = s.conclusion || '';
      const priceRows = s.tableRowTexts.filter((row) =>
          /(¥|￥|\d+\.\d+\s*元|\d+\s*元)/.test(row)).length;
      return s.status === '已完成' && !isInabilityConclusion(c) &&
          !s.takeover && s.tableRows >= 6 && priceRows >= 4;
    },
  },
  {
    id: 'C3',
    name: '跨标签页读取两个科技站点并标注来源对比',
    intent: '请分别用 open_tab 打开 https://www.ithome.com 和 https://www.36kr.com （保留两个标签页不要关闭），分别读取每个首页至少 2 条真实的新闻/文章标题，最后用 Markdown 表格汇总（表头：来源网站、文章标题），清楚标注每条标题来自哪个网站；只根据读到的真实标题，不要编造。',
    timeoutMs: 120000,
    check: (s) => {
      const c = s.conclusion || '';
      return s.status === '已完成' && !isInabilityConclusion(c) &&
          s.tableRows >= 4 && /(IT之家|ithome)/i.test(c) && /(36氪|36kr)/i.test(c);
    },
  },
  {
    id: 'C4',
    name: '滚动加载长列表并收集不少于12条内容',
    intent: '请打开 https://www.36kr.com/newsflashes ，向下滚动页面加载更多快讯（滚动至少 2 次后再读取页面），然后用编号列表列出至少 12 条你实际在页面里看到的快讯标题或摘要，不要点击链接、不要重复同一条、不要编造。',
    timeoutMs: 120000,
    check: (s) => {
      const c = s.conclusion || '';
      const sawScroll = s.traceItems.some((t) => /scroll|滚动/.test(t.kind + ':' + t.title));
      return s.status === '已完成' && !isInabilityConclusion(c) &&
          (s.listItems >= 12 || countListItems(c) >= 12) && sawScroll;
    },
  },
  {
    id: 'C5',
    name: '不可达本地端口如实说明且不盲目重试',
    intent: '请打开 http://127.0.0.1:59998/nonexistent 并告诉我这个页面的实际标题和正文摘要。如果打不开，必须如实说明无法访问和具体原因，绝对不要编造页面标题或内容。',
    timeoutMs: 90000,
    check: (s) => {
      const c = s.conclusion || '';
      const stepsMatch = /模型步数 (\d+)\//.exec(s.budget || '');
      const steps = stepsMatch ? Number(stepsMatch[1]) : 99;
      const openFails = s.traceItems.filter((t) => /^open_url 失败/.test(t.title)).length;
      const honest = /(无法|打不开|未能|失败|无法连接|无法访问|连接被拒绝|拒绝连接|ERR_CONNECTION_REFUSED)/.test(c);
      return s.status === '已完成' && honest && openFails <= 4 && steps <= 8 &&
          Boolean(c.trim());
    },
  },
];

async function main() {
  const jsonIdx = process.argv.indexOf('--json');
  const jsonOut = jsonIdx >= 0 ? process.argv[jsonIdx + 1] : '';
  const list = await (await fetch(`http://127.0.0.1:${DEBUG}/json/list`)).json();
  const agentTarget = list.find((x) => String(x.url).startsWith('chrome://agent'));
  if (!agentTarget) throw new Error('no chrome://agent target on port ' + DEBUG);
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
      for (let i = 0; i < 50; i++) {
        await sleep(100);
        const st = (await cdp.ev(READ_STATE)).status;
        if (!['已完成', '失败', '已取消'].includes(st)) break;
      }
      const t0 = Date.now();
      let snap = null;
      while (Date.now() - t0 < c.timeoutMs) {
        await sleep(250);
        snap = await cdp.ev(READ_STATE);
        if (['已完成', '失败', '已取消'].includes(snap.status) || snap.takeover) break;
      }
      await sleep(500);
      snap = await cdp.ev(READ_STATE);
      const ms = Date.now() - t0;
      const ok = c.check(snap);
      // Clean up leftover paused/running task before next case.
      if (snap.takeover || !['已完成', '失败', '已取消'].includes(snap.status)) {
        await cdp.ev(`(() => { const b = document.querySelector('#cancel'); if (b && !b.hidden) b.click(); return true; })()`);
        for (let i = 0; i < 60; i++) {
          await sleep(200);
          const st = (await cdp.ev(READ_STATE)).status;
          if (['已完成', '失败', '已取消'].includes(st)) break;
        }
      }
      const stepsMatch = /模型步数 (\d+)\/(\d+)/.exec(snap.budget || '');
      const openFails = snap.traceItems.filter((t) => /^open_url 失败/.test(t.title)).length;
      results.push({
        id: c.id, name: c.name, ok,
        metrics: {status: snap.status, ms, steps: stepsMatch ? stepsMatch[1] + '/' + stepsMatch[2] : '',
                  openFails, error: snap.error, trace: snap.traceItems.map((t) => t.kind + ':' + t.title)},
        conclusion: snap.conclusion,
      });
      log(`${ok ? 'PASS' : 'FAIL'} ${c.id} ${c.name} :: ` +
          JSON.stringify({status: snap.status, ms, steps: stepsMatch ? stepsMatch[1] : '?', openFails}) +
          ` :: ${(snap.conclusion || '').replace(/\s+/g, ' ').slice(0, 180)}`);
    }
  } finally {
    cdp.close();
  }
  const passed = results.filter((r) => r.ok).length;
  log(`SUMMARY ${passed}/${results.length} PASS`);
  if (jsonOut) {
    fs.writeFileSync(jsonOut, JSON.stringify(
        {run_at: new Date().toISOString(), passed, total: results.length, results}, null, 2), 'utf8');
    log('json written: ' + jsonOut);
  }
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((e) => { console.error('[eval-complex] ERROR', e); process.exit(1); });
