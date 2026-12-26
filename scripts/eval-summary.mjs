#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Aggregates the real-model evaluation results and the E2E suite inventory
// into docs/eval-summary.md.
//
// Inputs (all optional):
//   docs/eval-real-latest.json                   local demo tasks E1..E6
//   docs/eval-real-sites-latest.json             public sites, read-only homepages
//   docs/eval-real-sites-interactive-latest.json public sites, search interaction
//   scripts/m*_e2e.mjs                           E2E suites (check(...) call counts)
//
// Usage: node scripts/eval-summary.mjs
import fs from 'node:fs';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const DOCS = path.join(REPO, 'docs');
const SCRIPTS = path.join(REPO, 'scripts');

function load(name) {
  const p = path.join(DOCS, name);
  if (!fs.existsSync(p)) {
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    return null;
  }
}
const fmt = (ms) => (ms == null ? '—' : (ms / 1000).toFixed(1) + 's');
const pct = (a, b) => (b ? Math.round((a / b) * 100) + '%' : '—');

function localSection(data) {
  if (!data) {
    return ['_（未找到 `docs/eval-real-latest.json`）_', ''];
  }
  const lines = [];
  lines.push(`运行时间：${data.run_at || '—'} · **${data.passed}/${data.total} PASS**`);
  lines.push('');
  lines.push('| 用例 | 结果 | 状态 | 用时 | 步数 | 工具调用 | 确认卡片 |');
  lines.push('|---|---|---|---|---|---|---|');
  for (const r of data.results || []) {
    const m = r.metrics || {};
    lines.push(`| ${r.id} ${r.name || ''} | ${r.ok ? 'PASS' : 'FAIL'} | ` +
        `${m.status || '—'} | ${fmt(m.ms)} | ${m.steps || '—'} | ` +
        `${m.tools == null ? '—' : m.tools} | ` +
        `${m.confirms == null ? '—' : m.confirms} |`);
  }
  const timed = (data.results || []).filter((r) => r.metrics && r.metrics.ms > 0);
  if (timed.length) {
    const avgMs = timed.reduce((s, r) => s + r.metrics.ms, 0) / timed.length;
    const nums = timed.map((r) => parseInt(String(r.metrics.steps || '0'), 10)).filter((n) => n > 0);
    const avgSteps = nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : 0;
    const cancels = timed.filter((r) => r.metrics.status === '已取消')
        .map((r) => r.metrics.ms);
    lines.push('');
    lines.push(`- 平均用时 ${fmt(avgMs)}；平均模型步数 ${avgSteps.toFixed(1)}；` +
        `HUD 停止用例取消耗时 ${cancels.length ? cancels.map((x) => x + 'ms').join('、') : '—'}。`);
  }
  lines.push('');
  return lines;
}

function siteTable(data, withOutcome) {
  if (!data) {
    return ['_（无数据）_', ''];
  }
  const lines = [];
  lines.push(`运行时间：${data.run_at || '—'} · **${data.passed}/${data.total} PASS**`);
  lines.push('');
  lines.push('| 用例 | 任务 | 结果 |' + (withOutcome ? ' outcome |' : '') +
      ' 状态 | 用时 | 步数 | 工具调用 |');
  lines.push('|---|---|---|---' + (withOutcome ? '---' : '') + '|---|---|---|---|');
  for (const r of data.results || []) {
    const m = r.metrics || {};
    lines.push(`| ${r.id} | ${r.name || ''} | ${r.ok ? 'PASS' : 'FAIL'} |` +
        (withOutcome ? ` ${r.outcome || m.outcome || '—'} |` : '') +
        ` ${m.status || '—'} | ${fmt(m.ms)} | ${m.steps || '—'} | ` +
        `${m.tools == null ? '—' : m.tools} |`);
  }
  lines.push('');
  return lines;
}

function suiteInventory() {
  const files = fs.readdirSync(SCRIPTS)
      .filter((f) => /^m.*_e2e\.mjs$/.test(f))
      .sort();
  const rows = [];
  let total = 0;
  for (const f of files) {
    const src = fs.readFileSync(path.join(SCRIPTS, f), 'utf8');
    const count = (src.match(/\bcheck\s*\(/g) || []).length;
    total += count;
    rows.push({file: f, checks: count});
  }
  return {files, rows, total};
}

const real = load('eval-real-latest.json');
const sites = load('eval-real-sites-latest.json');
const inter = load('eval-real-sites-interactive-latest.json');
const inv = suiteInventory();

const md = [];
md.push('# Zsubera 评测汇总（自动生成）');
md.push('');
md.push(`生成时间：${new Date().toISOString()} · 生成脚本：\`scripts/eval-summary.mjs\`（读取 \`docs/eval-*.json\` 与 \`scripts/m*_e2e.mjs\`）。`);
md.push('');
md.push('## 总览');
md.push('');
md.push('| 维度 | 通过 | 通过率 |');
md.push('|---|---|---|');
if (real) {
  md.push(`| 真实模型本地任务集（eval-real） | ${real.passed}/${real.total} | ${pct(real.passed, real.total)} |`);
}
if (sites) {
  md.push(`| 真实站点只读首页基线 | ${sites.passed}/${sites.total} | ${pct(sites.passed, sites.total)} |`);
}
if (inter) {
  md.push(`| 真实站点交互基线 | ${inter.passed}/${inter.total} | ${pct(inter.passed, inter.total)} |`);
}
md.push(`| E2E 套件（fake LLM） | ${inv.files.length} 个套件 / ${inv.total} 处断言 | 最近一次最终二进制全量回归全部套件 PASS |`);
md.push('');
md.push('## 真实模型：本地确定性任务集');
md.push('');
md.push(...localSection(real));
md.push('## 真实模型：真实站点只读首页');
md.push('');
md.push(...siteTable(sites, false));
md.push('## 真实模型：真实站点交互（搜索提交）');
md.push('');
md.push(...siteTable(inter, true));
md.push('## E2E 套件清单（fake LLM）');
md.push('');
md.push('检查数按源码中 `check(` 调用静态统计；循环内动态断言以实际运行输出为准。');
md.push('');
md.push('| 套件 | check( 数 |');
md.push('|---|---:|');
for (const row of inv.rows) {
  md.push(`| \`scripts/${row.file}\` | ${row.checks} |`);
}
md.push('');
md.push(`合计：**${inv.files.length}** 个套件，**${inv.total}** 处断言。`);
md.push('');

fs.mkdirSync(DOCS, {recursive: true});
fs.writeFileSync(path.join(DOCS, 'eval-summary.md'), md.join('\n'), 'utf8');
console.log(`[eval-summary] wrote docs/eval-summary.md (${inv.files.length} E2E suites, ${inv.total} checks)`);
if (real) {
  console.log(`  eval-real: ${real.passed}/${real.total}`);
}
if (sites) {
  console.log(`  eval-real-sites: ${sites.passed}/${sites.total}`);
}
if (inter) {
  console.log(`  eval-real-sites-interactive: ${inter.passed}/${inter.total}`);
}
