'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (ch) => ESC_MAP[ch]);
const api = window.zsubera || null;

const STATUS = {
  running: { label: '执行中', cls: 'st-running', dot: '' },
  awaiting_confirm: { label: '等待确认', cls: 'st-awaiting_confirm', dot: 'amber' },
  done: { label: '已完成', cls: 'st-done', dot: '' },
  blocked: { label: '策略已拦截', cls: 'st-blocked', dot: 'red' },
  aborted: { label: '已中止', cls: 'st-aborted', dot: '' },
  error: { label: '执行失败', cls: 'st-error', dot: 'red' }
};

const SAMPLES = [
  { num: '01', tag: 'RESEARCH', title: '调研 Rust 与 Go', desc: '对比 2026 年后端开发现状、典型场景与代表公司，给出有来源的结论。', intent: '调研 2026 年 Rust 与 Go 在后端开发中的主要差异、典型使用场景与代表公司，给出 3 条有来源的结论' },
  { num: '02', tag: 'COMPARE', title: '对比前端框架', desc: 'React、Vue、Svelte 在 2026 年的现状与各自适合的场景。', intent: '对比 React、Vue、Svelte 三个前端框架在 2026 年的现状与各自适合的场景' },
  { num: '03', tag: 'READ URL', title: '阅读一个网页', desc: '打开 example.com 读取正文，用三句话说明它是什么网站。', intent: '打开 https://example.com 阅读这个页面，并用三句话总结它是什么网站' },
  { num: '04', tag: 'PRICE', title: '查最新订阅价格', desc: '对比 GitHub Copilot、Cursor、Claude Code 的定位与订阅价格。', intent: '查询 GitHub Copilot、Cursor、Claude Code 在 2026 年的定位差异与订阅价格，给出有来源的对比' }
];

const state = { tasks: [], activeId: null, tab: 'overview', busy: false, settings: { baseUrl: '', apiKey: '', model: '', maxRounds: 6, temperature: 0.2 }, chainOk: true, auditCount: 0 };

function activeTask() { return state.tasks.find((t) => t.id === state.activeId) || null; }
function upsertTask(task) {
  const i = state.tasks.findIndex((t) => t.id === task.id);
  if (i >= 0) state.tasks[i] = task; else state.tasks.unshift(task);
  if (typeof task._audit_count === 'number') state.auditCount = task._audit_count;
  if (typeof task.chain_ok === 'boolean') state.chainOk = task.chain_ok;
}
function timeShort(iso) {
  try { return new Date(iso).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }); } catch (e) { return ''; }
}
function toast(msg) {
  const el = $('#toast'); if (!el) return;
  el.textContent = msg; el.classList.add('show');
  clearTimeout(toast._timer); toast._timer = setTimeout(() => el.classList.remove('show'), 3000);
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
  const ok = state.chainOk;
  const chain = $('#chain-text');
  if (chain) chain.textContent = `${ok ? '完整' : '异常'} · ${state.auditCount} 条`;
  const dot = $('#chain-dot');
  if (dot) { dot.classList.toggle('ok', ok); dot.classList.toggle('red', !ok); }
  const configured = !!(state.settings && state.settings.apiKey && state.settings.baseUrl && state.settings.model);
  const modelText = $('#model-text');
  if (modelText) modelText.textContent = configured ? state.settings.model : '未配置 · 去设置';
  const mdot = $('#model-dot');
  if (mdot) mdot.classList.toggle('amber', !configured);
}

function renderEmpty() {
  const configured = !!(state.settings && state.settings.apiKey && state.settings.baseUrl && state.settings.model);
  const banner = configured ? '' : `<div class="setup-banner"><div><b>还差一步：</b>配置一个 OpenAI 兼容模型（API Base URL / Key / Model），即可开始用真实网页做调研。Key 只保存在本机。</div><button class="btn primary" type="button" data-open-settings>打开设置</button></div>`;
  const prompts = SAMPLES.map((s, i) => `<button class="prompt-card" data-sample="${i}" type="button">
      <span class="pnum">${esc(s.num)} · ${esc(s.tag)}</span>
      <h3>${esc(s.title)}</h3>
      <p>${esc(s.desc)}</p>
      <span class="pgo">运行这个任务 →</span>
    </button>`).join('');
  $('#view').innerHTML = `<section class="hero">
      <div class="hero-copy">
        <div class="eyebrow"><span class="pulse"></span>INTENT-FIRST AI BROWSER · 开源</div>
        <h1>说出目标，<br><span class="grad">剩下的交给它。</span></h1>
        <p class="lede">接入任意 OpenAI 兼容模型，让 Agent 在真实 Chromium 里搜索、打开并阅读网页，给出带原文出处的结论；写操作只提建议并交给你确认，全程写入本地哈希审计链。</p>
        <div class="chips"><span class="chip"><i></i>真实网页检索与渲染</span><span class="chip"><i></i>每任务临时 Profile</span><span class="chip"><i></i>原生网页标签</span><span class="chip"><i></i>MIT 开源</span></div>
      </div>
      <aside class="pipeline" aria-label="工作流程">
        <div class="pipeline-top"><span>Agent loop</span><span>local + yours</span></div>
        <div class="layer hot"><span class="idx">01</span><b>意图</b><span>你只需说出目标</span><em>intent</em></div>
        <div class="layer"><span class="idx">02</span><b>模型规划</b><span>调用你的 OpenAI 兼容模型</span><em>tool calls</em></div>
        <div class="layer hot"><span class="idx">03</span><b>浏览与证据</b><span>真实搜索与 Chromium 读取正文</span><em>search / open_url</em></div>
        <div class="layer"><span class="idx">04</span><b>策略与审计</b><span>写操作需人工确认 · 哈希链留痕</span><em>policy / audit</em></div>
        <div class="layer dim"><span class="idx">05</span><b>结论</b><span>答案 + 证据卡 + 可回放轨迹</span><em>answer</em></div>
      </aside>
    </section>
    <section class="prompts">
      <div class="section-head"><h2>试试这些真实任务</h2><span>会真实检索网页 · 需要已配置模型</span></div>
      ${banner}
      <div class="prompt-grid">${prompts}</div>
    </section>
    <p class="fineprint">Zsubera v0.2 · 开源 MIT · 结论依赖所选模型与公开网页，请用证据卡核对关键事实</p>`;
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

function renderRunning(t) {
  const steps = (t.steps || []).slice(-4);
  const list = steps.map((s) => `<div class="run-step"><span class="trace-idx">${String(s.seq).padStart(2, '0')}</span><span>${esc(s.title)}</span><span>${esc(s.ms ?? 0)} ms</span></div>`).join('');
  return `<section class="card conclusion"><div class="card-kicker"><span>执行中 · Round ${esc(t.current_round || 1)}</span><span class="conf">真实网页</span></div><h2>Agent 正在搜索与阅读网页<span class="dots"></span></h2><div class="run-steps">${list || '<div class="muted-note">正在连接模型并规划步骤…</div>'}</div><p class="muted-note">搜索与打开网页会实时显示在「执行轨迹」；可随时用新任务并行发起别的目标。</p></section>`;
}

function renderConclusion(t) {
  const c = t.conclusion;
  if (!c) return '';
  const conf = Math.round((c.confidence ?? 0) * 100);
  return `<section class="card conclusion">
    <div class="card-kicker"><span>结论 · Conclusion</span><span class="conf">置信度 ${conf}%</span></div>
    <h2>${esc(c.headline)}</h2>
    <ul class="bullets">${(c.bullets || []).map((b) => `<li>${esc(b)}</li>`).join('')}</ul>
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
    const isAmount = /金额|影响|amount/i.test(label);
    const labelHtml = label ? `<span style="color:var(--faint);font-family:var(--mono);font-size:10px;display:block;margin-bottom:2px">${esc(label)}</span>` : '';
    return `<div class="preview-item ${isAmount ? 'amount' : ''}">${labelHtml}${esc(val)}</div>`;
  }).join('');
  return `<section class="card confirm-card" id="confirm-card">
    <div class="confirm-top"><div class="warn-ico">!</div><div><div class="confirm-kicker">等待你的确认 · 写操作被拦在门外</div><h3>${esc(a.summary || '需要你确认的操作')}</h3></div></div>
    <div class="preview-list">${items}</div>
    <div class="impact">${esc(a.expected_effect || '')}</div>
    <div class="confirm-actions">
      <button class="btn primary" id="approve-btn" type="button">✓ 批准${p.url ? '并打开页面' : ''}</button>
      <button class="btn ghost" id="reject-btn" type="button">拒绝</button>
      <span class="muted-note" style="margin-left:4px">批准只打开目标页，模型不会自动提交或付款</span>
    </div>
    <p class="confirm-note">risk=${esc(a.risk)} · 预览 ${esc(p.preview_id)} · 120s 内有效 · 拒绝与批准都会写入审计链</p>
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
    <div class="section-head"><h2>证据与来源</h2><span>点开原文可核对（内置网页面板）</span></div>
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
  return `<section class="card trace-card"><div class="card-kicker"><span>执行轨迹 · Trace</span><span class="conf">${steps.length} 步</span></div>${list}</section>`;
}

function renderAudit(t) {
  const recs = t.audit || [];
  const ok = t.chain_ok !== false;
  const records = recs.length ? `<div class="audit-records">${recs.map((r) => `<div class="audit-rec">
      <div class="audit-rec-top">
        <span class="audit-seq">#${esc(r.seq)}</span>
        <span class="audit-main">${esc(r.action_id)} · ${esc(r.type)}</span>
        ${decisionBadge(r.decision)}
        ${r.risk ? riskTag(r.risk) : ''}
        ${r.consent ? `<span class="tag">consent: ${esc(r.consent.by)}</span>` : ''}
        <span class="tag">${esc(r.result)}</span>
        <span class="audit-seq" style="margin-left:auto">${esc(r.recorded_at)}</span>
      </div>
      <div class="audit-main">${esc(r.target)}</div>
      <div class="audit-hashes"><span>hash&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;${esc(r.hash)}</span><span>prev_hash ${esc(r.prev_hash)}</span>${r.consent && r.consent.preview_hash ? `<span>preview_hash ${esc(r.consent.preview_hash)}</span>` : ''}</div>
    </div>`).join('')}</div>` : '<div class="empty-panel" style="margin-top:12px">本次任务还没有产生审计记录</div>';
  return `<section class="card audit-card">
    <div class="audit-head">
      <div><div class="card-kicker" style="margin-bottom:4px"><span>审计日志 · Audit</span></div><span class="muted-note">追加式哈希链：prev_hash 串联，首条为 64 个 0；任一条被改动，链校验都会失败。</span></div>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><span class="chain-pill ${ok ? '' : 'bad'}"><i></i>${ok ? '哈希链校验通过' : '哈希链校验失败'} · ${recs.length} 条</span><button class="tiny-btn" id="export-audit" type="button">导出 JSON</button></div>
    </div>${records}
  </section>`;
}

function renderTask(t) {
  const overview = t.status === 'running'
    ? renderRunning(t)
    : `${renderConclusion(t)}${t.pending ? renderConfirm(t) : ''}${renderEvidence(t)}`;
  const body = state.tab === 'overview' ? overview : state.tab === 'trace' ? renderTrace(t) : renderAudit(t);
  $('#view').innerHTML = `<div class="task-view">
    <div class="task-head">
      <div class="task-title-row">${statusBadge(t.status)}<h1 class="task-intent">${esc(t.intent)}</h1></div>
      <div class="task-meta"><span>${esc(t.id)}</span><span>·</span><span>Profile ${esc(t.profile)}${t.profile_destroyed ? '（已销毁）' : '（临时）'}</span><span>·</span><span>${esc(timeShort(t.created_at))}</span></div>
      <div class="tabs">
        <button class="tab-btn ${state.tab === 'overview' ? 'active' : ''}" data-tab="overview" type="button">结论</button>
        <button class="tab-btn ${state.tab === 'trace' ? 'active' : ''}" data-tab="trace" type="button">执行轨迹 <span class="badge">${(t.steps || []).length}</span></button>
        <button class="tab-btn ${state.tab === 'audit' ? 'active' : ''}" data-tab="audit" type="button">审计日志 <span class="badge">${(t.audit || []).length}</span></button>
        ${t.status === 'running' ? '<button class="tiny-btn" id="cancel-task-btn" type="button" style="margin-left:auto">中止任务</button>' : ''}
        ${(t.status === 'error' || t.status === 'aborted') ? `<button class="tiny-btn" id="retry-task-btn" data-retry-task="${esc(t.id)}" type="button" style="margin-left:auto">重新运行</button>` : ''}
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

const PRESETS = {
  deepseek: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  ollama: { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' }
};

function collectSettingsForm() {
  return {
    baseUrl: $('#set-base').value.trim(),
    apiKey: $('#set-key').value.trim(),
    model: $('#set-model').value.trim(),
    maxRounds: Number($('#set-rounds').value) || 6,
    temperature: Number($('#set-temp').value)
  };
}

function detectPreset(settings) {
  const base = String(settings.baseUrl || '');
  if (base.includes('api.deepseek.com')) return 'deepseek';
  if (base.includes('api.openai.com')) return 'openai';
  if (base.includes('127.0.0.1:11434') || base.includes('localhost:11434')) return 'ollama';
  return 'custom';
}

function openSettings() {
  const s = state.settings || {};
  $('#set-base').value = s.baseUrl || '';
  $('#set-key').value = s.apiKey || '';
  $('#set-model').value = s.model || '';
  $('#set-rounds').value = s.maxRounds || 6;
  $('#set-temp').value = s.temperature ?? 0.2;
  $('#set-preset').value = detectPreset(s);
  const box = $('#settings-result'); box.textContent = ''; box.className = 'settings-result';
  $('#settings-modal').classList.add('open');
  setTimeout(() => { const target = s.apiKey ? $('#set-model') : $('#set-key'); if (target) target.focus(); }, 40);
}
function closeSettings() { $('#settings-modal').classList.remove('open'); }
function setResult(ok, text) { const box = $('#settings-result'); box.textContent = text; box.className = 'settings-result ' + (ok ? 'ok' : 'bad'); }

async function submitIntent(rawIntent) {
  if (!api) { toast('请在 Zsubera 桌面应用中使用'); return; }
  const input = $('#intent-input');
  const intent = String(rawIntent ?? input.value).trim();
  if (!intent || state.busy) return;
  if (!state.settings.apiKey) { openSettings(); toast('先配置模型 API Key 再运行任务'); return; }
  state.busy = true;
  const btn = $('#run-btn');
  const previous = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '执行中<span class="dots"></span>';
  input.value = intent;
  try {
    const task = await api.startTask(intent);
    upsertTask(task);
    state.activeId = task.id;
    state.tab = 'overview';
    render();
  } catch (err) {
    toast(cleanErr(err));
    if (/API Key|设置/.test(String(err && err.message))) openSettings();
  } finally {
    state.busy = false;
    btn.disabled = false;
    btn.innerHTML = previous;
  }
}

async function resolveConfirm(approved) {
  const t = activeTask();
  if (!t || state.busy || !api) return;
  state.busy = true;
  document.querySelectorAll('#approve-btn, #reject-btn').forEach((b) => { b.disabled = true; });
  try {
    const updated = await api.confirmTask(t.id, approved);
    upsertTask(updated);
    render();
    if (approved && updated.open_url) openBrowser(updated.open_url);
    toast(approved ? '已批准，已为你打开目标页面并写入审计链' : '已拒绝，未执行任何操作并已记录审计');
  } catch (err) {
    toast('确认失败：' + (err && err.message ? err.message : String(err)));
    render();
  } finally {
    state.busy = false;
  }
}

async function exportAudit() {
  const t = activeTask();
  if (!t || !api) return;
  try {
    const res = await api.exportAudit(t.id);
    if (res && res.ok) toast('已导出到：' + res.path);
  } catch (err) {
    toast('导出失败：' + (err && err.message ? err.message : String(err)));
  }
}

function normalizeClientUrl(raw) {
  let text = String(raw || '').trim();
  if (!text) return '';
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(text)) text = 'https://' + text;
  try {
    const parsed = new URL(text);
    if (!/^https?:$/.test(parsed.protocol)) return '';
    return parsed.toString();
  } catch (err) { return ''; }
}

function openBrowser(rawUrl) {
  const url = normalizeClientUrl(rawUrl);
  if (!url) { toast('无效的链接'); return; }
  const shell = $('#app');
  shell.classList.add('browsing');
  $('#browser-pane').classList.add('open');
  $('#browser-toggle').classList.add('active');
  $('#bw-url').value = url;
  const wv = $('#webview');
  if (!wv || typeof wv.loadURL !== 'function') {
    if (api && api.openExternal) api.openExternal(url).catch(() => {});
    return;
  }
  try {
    if (wv.getAttribute('src')) wv.loadURL(url); else wv.setAttribute('src', url);
  } catch (err) {
    try { wv.setAttribute('src', url); } catch (err2) {}
  }
}

function closeBrowser() {
  $('#app').classList.remove('browsing');
  $('#browser-pane').classList.remove('open');
  $('#browser-toggle').classList.remove('active');
}

function cleanErr(err) {
  let msg = String(err && err.message ? err.message : err);
  if (msg.indexOf('Error invoking remote method') === 0) {
    const idx = msg.lastIndexOf('Error: ');
    if (idx !== -1) msg = msg.slice(idx + 7);
  }
  return msg;
}

async function handleSaveSettings(event) {
  if (event) event.preventDefault();
  if (!api) { setResult(false, '请通过 Zsubera 桌面应用使用'); return; }
  setResult(true, '正在保存…');
  try {
    const saved = await api.saveSettings(collectSettingsForm());
    state.settings = saved;
    setResult(true, '已保存');
    toast('设置已保存');
    closeSettings();
    render();
  } catch (err) {
    setResult(false, '保存失败：' + cleanErr(err));
  }
}

async function handleTestProvider() {
  if (!api) { setResult(false, '请通过 Zsubera 桌面应用使用'); return; }
  setResult(true, '正在测试连接…');
  try {
    const res = await api.testProvider(collectSettingsForm());
    if (res && res.ok) setResult(true, '连接成功，模型回复：' + (res.reply || 'OK'));
    else setResult(false, '连接失败：' + ((res && res.error) || '未知错误'));
  } catch (err) {
    setResult(false, '连接失败：' + cleanErr(err));
  }
}

const wvEl = $('#webview');
if (wvEl && typeof wvEl.addEventListener === 'function') {
  wvEl.addEventListener('did-navigate', (e) => { const box = $('#bw-url'); if (box) box.value = e.url || ''; });
  wvEl.addEventListener('did-navigate-in-page', (e) => { if (e.isMainFrame) { const box = $('#bw-url'); if (box) box.value = e.url || ''; } });
  wvEl.addEventListener('page-title-updated', (e) => { const box = $('#bw-title'); if (box) box.textContent = e.title || ''; });
  wvEl.addEventListener('did-fail-load', (e) => { if (e.errorCode !== -3) { const box = $('#bw-title'); if (box) box.textContent = '加载失败：' + (e.errorDescription || e.errorCode); } });
}

$('#settings-btn').addEventListener('click', openSettings);
$('#settings-close').addEventListener('click', closeSettings);
document.querySelectorAll('[data-close-settings]').forEach((el) => el.addEventListener('click', closeSettings));
$('#settings-form').addEventListener('submit', handleSaveSettings);
$('#test-provider').addEventListener('click', handleTestProvider);
$('#clear-data').addEventListener('click', clearHistory);
$('#set-preset').addEventListener('change', (event) => {
  const preset = PRESETS[event.target.value];
  if (preset) { $('#set-base').value = preset.baseUrl; $('#set-model').value = preset.model; }
});
document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeSettings(); });

$('#browser-toggle').addEventListener('click', () => {
  if ($('#app').classList.contains('browsing')) { closeBrowser(); return; }
  const t = activeTask();
  const first = t && t.evidence && t.evidence[0] && t.evidence[0].url;
  openBrowser(first || 'https://example.com');
});
$('#bw-close').addEventListener('click', closeBrowser);
$('#bw-back').addEventListener('click', () => { const wv = $('#webview'); try { if (wv && wv.canGoBack && wv.canGoBack()) wv.goBack(); } catch (err) {} });
$('#bw-forward').addEventListener('click', () => { const wv = $('#webview'); try { if (wv && wv.canGoForward && wv.canGoForward()) wv.goForward(); } catch (err) {} });
$('#bw-reload').addEventListener('click', () => { const wv = $('#webview'); try { if (wv && wv.reload) wv.reload(); } catch (err) {} });
$('#bw-form').addEventListener('submit', (event) => { event.preventDefault(); openBrowser($('#bw-url').value); });
$('#bw-external').addEventListener('click', () => { const url = normalizeClientUrl($('#bw-url').value); if (url && api) api.openExternal(url).catch(() => {}); });


async function cancelTask() {
  const t = activeTask();
  if (!t || !api) return;
  try {
    const updated = await api.cancelTask(t.id);
    if (updated) upsertTask(updated);
    render();
    toast('已请求取消任务，稍后状态会更新');
  } catch (err) {
    toast('取消失败：' + cleanErr(err));
  }
}

async function clearHistory() {
  if (!api) return;
  if (!window.confirm('确定清空本机所有任务与审计记录？模型设置会保留，此操作不可恢复。')) return;
  try {
    const st = await api.clearData();
    state.settings = st.settings || state.settings;
    state.tasks = [];
    state.activeId = null;
    state.tab = 'overview';
    state.auditCount = 0;
    state.chainOk = true;
    closeSettings();
    render();
    toast('历史与审计已清空');
  } catch (err) {
    toast('清空失败：' + cleanErr(err));
  }
}

document.addEventListener('click', (event) => {
  if (event.target.closest('#cancel-task-btn')) { cancelTask(); return; }
  const retry = event.target.closest('#retry-task-btn');
  if (retry) {
    const old = state.tasks.find((x) => x.id === retry.dataset.retryTask);
    if (old) submitIntent(old.intent);
    return;
  }
  const sample = event.target.closest('[data-sample]');
  if (sample) {
    const item = SAMPLES[Number(sample.dataset.sample)];
    if (item) submitIntent(item.intent);
    return;
  }
  if (event.target.closest('[data-open-settings]')) { openSettings(); return; }
  const openTask = event.target.closest('[data-open-task]');
  if (openTask) { state.activeId = openTask.dataset.openTask; state.tab = 'overview'; render(); return; }
  if (event.target.closest('#new-task') || event.target.closest('#brand-home')) {
    event.preventDefault();
    state.activeId = null; state.tab = 'overview'; $('#intent-input').value = '';
    render(); $('#intent-input').focus();
    return;
  }
  const tab = event.target.closest('.tab-btn');
  if (tab) { state.tab = tab.dataset.tab; render(); return; }
  if (event.target.closest('#approve-btn')) { resolveConfirm(true); return; }
  if (event.target.closest('#reject-btn')) { resolveConfirm(false); return; }
  if (event.target.closest('#export-audit')) { exportAudit(); return; }
  const link = event.target.closest('.ev-link');
  if (link) { event.preventDefault(); openBrowser(link.getAttribute('href')); return; }
});

$('#intent-form').addEventListener('submit', (event) => { event.preventDefault(); submitIntent(); });

async function init() {
  if (!api) {
    render();
    toast('请通过桌面应用启动 Zsubera（npm start 或打包后的 exe）');
    return;
  }
  api.onTaskUpdate((task) => {
    if (!task || !task.id) return;
    upsertTask(task);
    if (!state.activeId) state.activeId = task.id;
    if (state.activeId === task.id) render(); else { renderTaskList(); renderHealth(); }
    if (task.status === 'awaiting_confirm') toast('有一个写操作等待你确认');
  });
  try {
    const st = await api.getState();
    state.settings = st.settings || state.settings;
    state.tasks = st.tasks || [];
    state.chainOk = st.chain_ok !== false;
    state.auditCount = st.audit_count || 0;
    if (state.tasks.length && !state.activeId) state.activeId = state.tasks[0].id;
  } catch (err) {
    toast('初始化失败：' + cleanErr(err));
  }
  render();
  try {
    const info = await api.appInfo();
    const el = $('#app-version');
    if (el) el.textContent = `Zsubera v${info.version} · Chromium ${info.chromium} · ${info.license}`;
  } catch (err) {}
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
