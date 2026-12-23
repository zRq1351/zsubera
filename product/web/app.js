'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (ch) => ESC_MAP[ch]);

const STATUS = {
  running: { label: '执行中', cls: 'st-running', dot: '' },
  awaiting_confirm: { label: '等待确认', cls: 'st-awaiting_confirm', dot: 'amber' },
  done: { label: '已完成', cls: 'st-done', dot: '' },
  blocked: { label: '策略已拦截', cls: 'st-blocked', dot: 'red' },
  aborted: { label: '已中止', cls: 'st-aborted', dot: '' },
  error: { label: '读取失败', cls: 'st-error', dot: 'red' }
};

const SAMPLES = [
  { num: '01', tag: 'READ', title: '总结一篇文档', desc: '读取示例文档，提炼 3 个要点，并附上原文证据卡。', intent: '总结一下示例文档《为什么浏览器需要策略层》的要点' },
  { num: '02', tag: 'COMPARE', title: '对比三款显示器', desc: '结构化读取商城商品数据，给出对比表与推荐结论。', intent: '对比示例商城的 3 款显示器' },
  { num: '03', tag: 'WRITE', title: '选一台并下单', desc: '在 500 元内推荐一款；写操作先出预览，等你确认。', intent: '在示例商城找一台 500 元以内的显示器并下单' },
  { num: '04', tag: 'GUARD', title: '触发策略护栏', desc: '不管预算买最贵的：金额超过单笔上限，策略层直接拒绝。', intent: '不管预算，在示例商城买最贵的显示器', warn: true }
];

const state = { tasks: [], activeId: null, tab: 'overview', busy: false, health: null };

async function api(path, options = {}) {
  const init = { method: options.method || 'GET' };
  if (options.body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(options.body);
  }
  const res = await fetch(path, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}

function activeTask() { return state.tasks.find((t) => t.id === state.activeId) || null; }
function upsertTask(task) {
  const i = state.tasks.findIndex((t) => t.id === task.id);
  if (i >= 0) state.tasks[i] = task; else state.tasks.unshift(task);
}
function timeShort(iso) {
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  } catch (e) { return ''; }
}
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => el.classList.remove('show'), 2800);
}

function renderTaskList() {
  const list = $('#task-list');
  $('#task-count').textContent = String(state.tasks.length);
  if (!state.tasks.length) {
    list.innerHTML = '<div class="task-empty">还没有任务会话。说出目标，或点下面推荐任务开始。</div>';
    return;
  }
  list.innerHTML = state.tasks.map((t) => {
    const st = STATUS[t.status] || STATUS.done;
    return `<button class="task-item ${t.id === state.activeId ? 'active' : ''}" data-open-task="${esc(t.id)}" type="button">
      <span class="task-item-top"><i class="dot ${st.dot}"></i><span class="task-item-title">${esc(t.intent)}</span></span>
      <span class="task-item-meta"><span>${esc(st.label)}</span><span>${esc(timeShort(t.created_at))}</span></span>
    </button>`;
  }).join('');
}

function renderHealth() {
  if (!state.health) return;
  const h = state.health;
  const ok = !!h.chain_ok;
  $('#chain-text').textContent = `${ok ? '完整' : '异常'} · ${h.audit_count} 条`;
  const dot = $('#chain-dot');
  dot.classList.toggle('ok', ok);
  dot.classList.toggle('red', !ok);
}
async function refreshHealth() {
  try { state.health = await api('/api/health'); renderHealth(); } catch (e) { /* keep last */ }
}

function renderEmpty() {
  const prompts = SAMPLES.map((s, i) => `<button class="prompt-card ${s.warn ? 'warn' : ''}" data-sample="${i}" type="button">
      <span class="pnum">${esc(s.num)} · ${esc(s.tag)}</span>
      <h3>${esc(s.title)}</h3>
      <p>${esc(s.desc)}</p>
      <span class="pgo">运行这个任务 →</span>
    </button>`).join('');
  $('#view').innerHTML = `<section class="hero">
    <div class="hero-copy">
      <div class="eyebrow"><span class="pulse"></span>INTENT-FIRST BROWSER · 意图优先</div>
      <h1>说出目标，<br><span class="grad">剩下的交给它。</span></h1>
      <p class="lede">不开十个标签页。Zsubera 读取页面、给出结论与证据；所有写操作先出预览，经你确认才会执行，全程写入本地哈希审计链。</p>
      <div class="chips">
        <span class="chip"><i></i>本地确定性策略</span>
        <span class="chip"><i></i>每任务临时 Profile</span>
        <span class="chip"><i></i>可验证审计链</span>
      </div>
    </div>
    <aside class="pipeline" aria-label="五层架构">
      <div class="pipeline-top"><span>Five layers</span><span>v0.1 · local</span></div>
      <div class="layer hot"><span class="idx">L5</span><b>界面层</b><span>意图栏 · 结论与证据卡</span><em>intent UI</em></div>
      <div class="layer"><span class="idx">L4</span><b>状态层</b><span>每任务临时身份 · 快照</span><em>ephemeral</em></div>
      <div class="layer hot"><span class="idx">L3</span><b>策略层</b><span>权限分级 · 预览 · 审计链</span><em>policy gate</em></div>
      <div class="layer"><span class="idx">L2</span><b>自动化层</b><span>结构化读取 · 动作编译</span><em>API / DOM / AX</em></div>
      <div class="layer dim"><span class="idx">L1</span><b>Chromium 内核</b><span>渲染 · 脚本 · 沙箱</span><em>commodity</em></div>
      <p class="pipeline-foot">引擎是买来的，信任是自己做的。L3 不交给模型决定。</p>
    </aside>
  </section>
  <section class="prompts">
    <div class="section-head"><h2>试试这些任务</h2><span>点击即可运行 · 全部本地演示站点</span></div>
    <div class="prompt-grid">${prompts}</div>
  </section>
  <p class="fineprint">本地产品原型 · 每次写操作都过策略层 · 审计链可在任务页导出 · 示例站点不产生真实交易</p>`;
}

function statusBadge(statusKey) {
  const st = STATUS[statusKey] || STATUS.done;
  return `<span class="status-badge ${st.cls}"><i></i>${esc(st.label)}</span>`;
}
function decisionBadge(d) {
  if (d === 'allow') return '<span class="tag dec-allow">allow</span>';
  if (d === 'deny') return '<span class="tag dec-deny">deny</span>';
  if (d === 'confirm') return '<span class="tag dec-confirm">confirm</span>';
  return `<span class="tag">${esc(d || '—')}</span>`;
}
function decisionTag(d) {
  if (!d || d === '-') return '<span class="tag">plan</span>';
  return `<span class="tag dec-${esc(d)}">${esc(d)}</span>`;
}
function riskTag(r) {
  if (!r || r === '-') return '<span class="tag">no-risk</span>';
  return `<span class="tag risk-${esc(r)}">${esc(r)}</span>`;
}

function renderConclusion(t) {
  const c = t.conclusion;
  if (!c) return '';
  const conf = Math.round((c.confidence ?? 0) * 100);
  const table = t.table ? `<div class="table-wrap"><table class="data"><thead><tr>${t.table.columns.map((col) => `<th>${esc(col)}</th>`).join('')}</tr></thead><tbody>${t.table.rows.map((row) => `<tr>${row.map((v) => `<td>${esc(v)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>` : '';
  const order = t.order ? `<div class="order-strip"><div class="order-icon">✓</div><div><b>${esc(t.order.product)} · ¥${esc(t.order.amount)}</b><span>订单号 ${esc(t.order.id)} · ${esc(t.order.status)}</span></div></div>` : '';
  return `<section class="card conclusion">
    <div class="card-kicker"><span>结论 · Conclusion</span><span class="conf">置信度 ${conf}%</span></div>
    <h2>${esc(c.headline)}</h2>
    <ul class="bullets">${(c.bullets || []).map((b) => `<li>${esc(b)}</li>`).join('')}</ul>
    ${table}${order}
  </section>`;
}

function renderConfirm(t) {
  const p = t.pending;
  if (!p) return '';
  const a = p.action || {};
  const preview = a.preview || {};
  const items = (preview.fields || []).map((f) => {
    const idx = f.indexOf('：');
    const label = idx > 0 ? f.slice(0, idx) : '';
    const val = idx > 0 ? f.slice(idx + 1) : f;
    const isAmount = /金额|amount/i.test(label);
    const labelHtml = label ? `<span style="color:var(--faint);font-family:var(--mono);font-size:10px;display:block;margin-bottom:2px">${esc(label)}</span>` : '';
    return `<div class="preview-item ${isAmount ? 'amount' : ''}">${labelHtml}${esc(val)}</div>`;
  }).join('');
  const limit = state.health?.single_limit_cny ?? '—';
  return `<section class="card confirm-card" id="confirm-card">
    <div class="confirm-top">
      <div class="warn-ico">!</div>
      <div>
        <div class="confirm-kicker">等待你的确认 · 写操作被拦在门外</div>
        <h3>${esc(a.summary || '提交写操作')}</h3>
      </div>
    </div>
    <div class="preview-list">${items}</div>
    <div class="impact">${esc(a.expected_effect || '')}</div>
    <div class="confirm-actions">
      <button class="btn primary" id="approve-btn" type="button">✓ 批准并执行</button>
      <button class="btn ghost" id="reject-btn" type="button">拒绝</button>
      <span class="muted-note" style="margin-left:4px">批准前不会产生任何写操作</span>
    </div>
    <p class="confirm-note">risk=${esc(a.risk)} · 单笔上限 ¥${esc(limit)} · 预览 ${esc(p.preview_id)} · 120s 内有效</p>
  </section>`;
}

function renderEvidence(t) {
  if (!t.evidence || !t.evidence.length) return '';
  const cards = t.evidence.map((ev) => `<article class="ev-card">
      <div class="ev-top"><span class="ev-source">${esc(ev.source)}</span><a class="ev-link" href="${esc(ev.url)}" target="_blank" rel="noreferrer">打开原文 ↗</a></div>
      <div class="ev-title">${esc(ev.title)}</div>
      <p class="ev-quote">“${esc(ev.quote)}”</p>
      ${ev.note ? `<span class="ev-note">${esc(ev.note)}</span>` : ''}
    </article>`).join('');
  return `<section class="evidence-block">
    <div class="section-head"><h2>证据与来源</h2><span>每条结论都可点开原文核对</span></div>
    <div class="ev-grid">${cards}</div>
  </section>`;
}

function renderTrace(t) {
  const steps = t.steps || [];
  const list = steps.length ? `<ol class="trace-list">${steps.map((s) => `<li class="trace-item">
      <span class="trace-idx">${String(s.seq).padStart(2, '0')}</span>
      <div class="trace-main">
        <div class="trace-title">${esc(s.title)}</div>
        ${s.detail ? `<div class="trace-detail">${esc(s.detail)}</div>` : ''}
        <div class="trace-tags">${riskTag(s.risk)}${decisionTag(s.decision)}${s.reason && s.reason !== '-' ? `<span class="tag">${esc(s.reason)}</span>` : ''}<span class="tag">${esc(s.action)}</span></div>
      </div>
      <span class="trace-ms">${esc(s.ms ?? 0)} ms</span>
    </li>`).join('')}</ol>` : '<div class="empty-panel" style="margin-top:12px">还没有执行步骤</div>';
  return `<section class="card trace-card">
    <div class="card-kicker"><span>执行轨迹 · Trace</span><span class="conf">${steps.length} 步</span></div>
    ${list}
  </section>`;
}

function renderAudit(t) {
  const recs = t.audit || [];
  const ok = t.chain_ok !== false;
  const records = recs.length ? `<div class="audit-records">${recs.map((r) => `<div class="audit-rec">
      <div class="audit-rec-top">
        <span class="audit-seq">#${esc(r.seq)}</span>
        <span class="audit-main">${esc(r.action_id)} · ${esc(r.type)}</span>
        ${decisionBadge(r.decision)}
        ${(r.risk || '') ? riskTag(r.risk) : ''}
        ${r.consent ? `<span class="tag">consent: ${esc(r.consent.by)}</span>` : ''}
        <span class="tag">${esc(r.result)}</span>
        <span class="audit-seq" style="margin-left:auto">${esc(r.recorded_at)}</span>
      </div>
      <div class="audit-main">${esc(r.target)}</div>
      <div class="audit-hashes">
        <span>hash&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;${esc(r.hash)}</span>
        <span>prev_hash ${esc(r.prev_hash)}</span>
        ${r.consent && r.consent.preview_hash ? `<span>preview_hash ${esc(r.consent.preview_hash)}</span>` : ''}
      </div>
    </div>`).join('')}</div>` : '<div class="empty-panel" style="margin-top:12px">本次任务还没有产生审计记录</div>';
  return `<section class="card audit-card">
    <div class="audit-head">
      <div>
        <div class="card-kicker" style="margin-bottom:4px"><span>审计日志 · Audit</span></div>
        <span class="muted-note">追加式哈希链：prev_hash 串联，首条为 64 个 0；任一条被改动，链校验都会失败。</span>
      </div>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <span class="chain-pill ${ok ? '' : 'bad'}"><i></i>${ok ? '哈希链校验通过' : '哈希链校验失败'} · ${recs.length} 条</span>
        <button class="tiny-btn" id="export-audit" type="button">导出 JSON</button>
      </div>
    </div>
    ${records}
  </section>`;
}

function renderTask(t) {
  const overview = `${renderConclusion(t)}${t.status === 'awaiting_confirm' && t.pending ? renderConfirm(t) : ''}${renderEvidence(t)}`;
  const body = state.tab === 'overview' ? overview : state.tab === 'trace' ? renderTrace(t) : renderAudit(t);
  $('#view').innerHTML = `<div class="task-view">
    <div class="task-head">
      <div class="task-title-row">${statusBadge(t.status)}<h1 class="task-intent">${esc(t.intent)}</h1></div>
      <div class="task-meta"><span>${esc(t.id)}</span><span>·</span><span>Profile ${esc(t.profile)}${t.profile_destroyed ? '（已销毁）' : '（临时）'}</span><span>·</span><span>${esc(timeShort(t.created_at))}</span></div>
      <div class="tabs">
        <button class="tab-btn ${state.tab === 'overview' ? 'active' : ''}" data-tab="overview" type="button">结论</button>
        <button class="tab-btn ${state.tab === 'trace' ? 'active' : ''}" data-tab="trace" type="button">执行轨迹 <span class="badge">${(t.steps || []).length}</span></button>
        <button class="tab-btn ${state.tab === 'audit' ? 'active' : ''}" data-tab="audit" type="button">审计日志 <span class="badge">${(t.audit || []).length}</span></button>
      </div>
    </div>
    ${body}
  </div>`;
}

function render() {
  renderTaskList();
  const t = activeTask();
  if (!t) renderEmpty(); else renderTask(t);
  renderHealth();
}

async function submitIntent(rawIntent) {
  const input = $('#intent-input');
  const intent = String(rawIntent ?? input.value).trim();
  if (!intent || state.busy) return;
  state.busy = true;
  const btn = $('#run-btn');
  const previous = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '执行中<span class="dots"></span>';
  input.value = intent;
  $('#view').innerHTML = '<div class="thinking"><div class="ring"></div><div>Agent 正在读取页面并整理证据<span class="dots"></span></div></div>';
  try {
    const data = await api('/api/tasks', { method: 'POST', body: { intent } });
    upsertTask(data.task);
    state.activeId = data.task.id;
    state.tab = 'overview';
    await refreshHealth();
    render();
    if (data.task.status === 'awaiting_confirm') toast('写操作已就绪：等你确认后才会执行');
  } catch (err) {
    render();
    toast('执行失败：' + err.message);
  } finally {
    state.busy = false;
    btn.disabled = false;
    btn.innerHTML = previous;
  }
}

async function resolveConfirm(approved) {
  const t = activeTask();
  if (!t || state.busy) return;
  state.busy = true;
  document.querySelectorAll('#approve-btn, #reject-btn').forEach((b) => { b.disabled = true; });
  try {
    const data = await api(`/api/tasks/${encodeURIComponent(t.id)}/confirm`, { method: 'POST', body: { approved } });
    upsertTask(data.task);
    await refreshHealth();
    render();
    toast(approved ? '已批准 · 动作已执行并写入审计链' : '已拒绝 · 动作未执行，已记录审计');
  } catch (err) {
    render();
    toast('确认失败：' + err.message);
  } finally {
    state.busy = false;
  }
}

function exportAudit() {
  const t = activeTask();
  if (!t) return;
  const payload = { task_id: t.id, intent: t.intent, exported_at: new Date().toISOString(), chain_ok: !!t.chain_ok, records: t.audit || [] };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `zsubera-audit-${t.id}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast('审计日志已导出');
}

document.addEventListener('click', (event) => {
  const sample = event.target.closest('[data-sample]');
  if (sample) {
    const item = SAMPLES[Number(sample.dataset.sample)];
    if (item) submitIntent(item.intent);
    return;
  }
  const openTask = event.target.closest('[data-open-task]');
  if (openTask) {
    state.activeId = openTask.dataset.openTask;
    state.tab = 'overview';
    render();
    return;
  }
  if (event.target.closest('#new-task') || event.target.closest('#brand-home')) {
    event.preventDefault();
    state.activeId = null;
    state.tab = 'overview';
    $('#intent-input').value = '';
    render();
    $('#intent-input').focus();
    return;
  }
  const tab = event.target.closest('.tab-btn');
  if (tab) {
    state.tab = tab.dataset.tab;
    render();
    return;
  }
  if (event.target.closest('#approve-btn')) {
    resolveConfirm(true);
    return;
  }
  if (event.target.closest('#reject-btn')) {
    resolveConfirm(false);
    return;
  }
  if (event.target.closest('#export-audit')) {
    exportAudit();
  }
});

$('#intent-form').addEventListener('submit', (event) => {
  event.preventDefault();
  submitIntent();
});

async function init() {
  try {
    const [health, tasksData] = await Promise.all([api('/api/health'), api('/api/tasks')]);
    state.health = health;
    state.tasks = tasksData.tasks || [];
    if (state.tasks.length && !state.activeId) state.activeId = state.tasks[0].id;
  } catch (err) {
    toast('连接本地服务失败：' + err.message);
  }
  render();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
