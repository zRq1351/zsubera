'use strict';

const { searchWeb, normalizeUrl } = require('./web');
const { nowIso } = require('./store');
const { buildAction, parseAmount, AuditWriteError } = require('./agentd-client');

const SYSTEM_PROMPT = [
  '你是 Zsubera，一个意图优先的 AI 浏览器代理，运行在桌面端。',
  '你可以调用工具在真实网络上搜索、打开并阅读网页，然后给出有来源的结论。',
  '',
  '规则：',
  '1. 需要外部事实、最新信息、价格、版本或比较时，先调用 web_search；对关键来源调用 open_url 阅读正文，不要只看摘要就下结论。',
  '2. 不要凭训练记忆编造数字、日期或链接；找不到可靠来源就明确说明找不到，并说明查过什么。',
  '3. 涉及付款、下单、购买、转账、登录、提交表单、发消息、删除等写操作时，绝不能声称已经执行；只能调用 request_manual_action 提出建议，由策略层交给用户确认。',
  '4. 最终回答用简体中文。第一行必须是合法的单行 JSON 对象，格式为：',
  '{"headline":"一句话结论","bullets":["要点1","要点2","要点3"],"confidence":0.85}',
  '之后可以空一行再补充来源或局限；不要使用代码围栏。'
].join('\n');

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'web_search',
      description: '在真实搜索引擎上检索网页，返回标题、链接与摘要。用于获取最新信息与发现来源。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索关键词，尽量具体' }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'open_url',
      description: '用内置 Chromium 打开网页并读取正文文本。适合核对来源、获取数据与细节。',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'http 或 https 链接' }
        },
        required: ['url']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'request_manual_action',
      description: '当完成任务需要写操作（点击、填写、提交、下单、发送、删除等）时调用，向策略层提出待确认动作；程序不会自动执行写操作。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '简短动作标题' },
          summary: { type: 'string', description: '用户需要做什么或将要发生什么' },
          url: { type: 'string', description: '需要打开的页面链接（可留空）' },
          impact: { type: 'string', description: '影响范围、金额与风险提示' }
        },
        required: ['title', 'summary']
      }
    }
  }
];

async function chatCompletion(settings, messages, tools = null, timeoutMs = 90000, cancelSignal = null) {
  const base = String(settings.baseUrl || '').trim().replace(/\/+$/, '');
  const model = String(settings.model || '').trim();
  if (!base || !model) throw new Error('模型配置不完整（需要 API Base URL 与 Model）');
  if (!settings.apiKey) throw new Error('未配置 API Key，请先在设置中填写');
  const body = {
    model,
    messages,
    temperature: Math.max(0, Math.min(1.5, Number(settings.temperature) || 0.2))
  };
  if (tools && tools.length) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }
  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
  const signal = cancelSignal ? AbortSignal.any([timeoutController.signal, cancelSignal]) : timeoutController.signal;
  let res;
  try {
    res = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + settings.apiKey },
      body: JSON.stringify(body),
      signal
    });
  } catch (err) {
    if (cancelSignal && cancelSignal.aborted) {
      const cancelled = new Error('任务已取消');
      cancelled.code = 'CANCELLED';
      throw cancelled;
    }
    if (timeoutController.signal.aborted) {
      throw new Error('模型请求超时（' + Math.round(timeoutMs / 1000) + ' 秒）');
    }
    throw new Error('无法连接模型接口：' + (err.cause && err.cause.code ? err.cause.code : err.message));
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  if (!res.ok) {
    let message = text.slice(0, 300);
    try {
      const parsed = JSON.parse(text);
      if (parsed.error && parsed.error.message) message = String(parsed.error.message).slice(0, 300);
    } catch (err) {}
    throw new Error('模型接口返回 ' + res.status + '：' + message);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new Error('模型接口返回了无法解析的内容');
  }
  const message = data.choices && data.choices[0] && data.choices[0].message;
  if (!message) throw new Error('模型返回为空（没有 choices[0].message）');
  return message;
}

function extractJsonObject(text) {
  const source = String(text || '');
  const start = source.indexOf('{');
  const end = source.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  const candidate = source.slice(start, end + 1);
  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed.headline === 'string') return parsed;
  } catch (err) {}
  return null;
}

function parseFinal(text) {
  const raw = String(text || '').trim();
  const parsed = extractJsonObject(raw);
  if (parsed) {
    const bullets = Array.isArray(parsed.bullets)
      ? parsed.bullets.map((b) => String(b)).filter(Boolean).slice(0, 6)
      : [];
    const confidence = typeof parsed.confidence === 'number' ? Math.max(0, Math.min(1, parsed.confidence)) : 0.75;
    return {
      headline: parsed.headline.trim().slice(0, 240) || '任务完成',
      bullets: bullets.length ? bullets : [raw.slice(0, 200)],
      confidence
    };
  }
  const lines = raw.split(/\n+/).map((line) => line.trim()).filter(Boolean);
  const headline = (lines[0] || '任务完成').replace(/^[#>*\-\s]+/, '').slice(0, 200);
  const bullets = lines.slice(1, 5).map((line) => line.replace(/^[#>*\-\d.\s]+/, '').slice(0, 240)).filter(Boolean);
  return { headline, bullets: bullets.length ? bullets : ['模型未返回结构化结论，可重新运行或换用支持工具调用的模型。'], confidence: 0.55 };
}

function riskForManualAction(args) {
  const text = [args.title, args.summary, args.impact].filter(Boolean).join(' ');
  const funds = /支付|付款|扣款|转账|退款|下单|订单|购买|消费|金额|价格|¥|￥|\d+\s*元/.test(text);
  if (funds) return { risk: 'funds_identity', reason: 'funds_identity_requires_human' };
  return { risk: 'write_cross_site', reason: 'write_cross_site_requires_human' };
}

class AgentRunner {
  constructor({ store, task, settings, browser, agentd, emit, cancelSignal = null }) {
    this.store = store;
    this.task = task;
    this.settings = settings;
    this.browser = browser;
    this.agentd = agentd;
    this.emit = emit;
    this.cancelSignal = cancelSignal;
    this.manualCounter = 0;
  }

  /** All authorization and audit writes go through agentd; failure stops the task. */
  async syncAudit() {
    if (!this.agentd) throw new AuditWriteError('agentd 未就绪，审计已阻止任务继续');
    let records;
    try {
      records = await this.agentd.auditQuery(this.task.id);
    } catch (err) {
      throw new AuditWriteError('审计落盘失败，任务已阻止：' + err.message);
    }
    try {
      this.store.syncAuditRecords(this.task.id, records);
    } catch (err) {
      throw new AuditWriteError('审计落盘失败，任务已阻止：' + err.message);
    }
  }

  async recordTerminalEvent(event, reason) {
    if (!this.agentd) return;
    const result = await this.agentd.taskEvent(this.task.id, event, reason);
    if (!result || result.recorded !== true) {
      throw new AuditWriteError('审计落盘失败，任务已阻止：' + ((result && result.reason) || 'audit_write_failed'));
    }
    await this.syncAudit();
  }

  async authorize(tool, args, extra = {}) {
    if (!this.agentd) throw new AuditWriteError('agentd 未就绪，任务已阻止');
    const action = buildAction({
      tool,
      args,
      stepSeq: this.task.steps.length + 1,
      ...extra
    });
    let decision;
    try {
      decision = await this.agentd.authorize(this.task.id, action);
    } catch (err) {
      throw new AuditWriteError('策略服务不可用或审计落盘失败，任务已阻止：' + err.message);
    }
    if (!decision || !decision.decision) {
      throw new AuditWriteError('策略服务返回无效决策，任务已阻止');
    }
    await this.syncAudit();
    if (decision.decision === 'deny' && decision.reason === 'audit_write_failed') {
      throw new AuditWriteError('审计落盘失败，任务已阻止');
    }
    return { ...decision, action };
  }

  throwIfCancelled() {
    if (this.cancelSignal && this.cancelSignal.aborted) {
      const cancelled = new Error('任务已取消');
      cancelled.code = 'CANCELLED';
      throw cancelled;
    }
  }

  emitTask() {
    if (typeof this.emit === 'function') this.emit(this.store.publicTask(this.task));
  }

  addStep(title, action, target, risk = 'read', decision = 'allow', reason = 'ok', detail = '', ms = 3) {
    this.task.steps.push({
      seq: this.task.steps.length + 1,
      title,
      action,
      target: String(target || '—'),
      risk,
      decision,
      reason,
      detail: String(detail || ''),
      ms
    });
  }

  addEvidence(source, title, url, quote, note = '') {
    if (!url) return;
    if (this.task.evidence.some((e) => e.url === url && e.source === source)) return;
    this.task.evidence.push({
      source,
      title: String(title || url).slice(0, 160),
      url,
      quote: String(quote || '').slice(0, 240),
      note
    });
    if (this.task.evidence.length > 10) this.task.evidence.splice(0, this.task.evidence.length - 10);
  }

  async recordFailure(reason) {
    try {
      await this.recordTerminalEvent('error', reason);
    } catch (err) {
      throw err instanceof AuditWriteError
        ? err
        : new AuditWriteError('审计落盘失败，任务已阻止：' + err.message);
    }
  }

  async executeTool(name, args = {}) {
    if (name === 'web_search') return this.toolSearch(args);
    if (name === 'open_url') return this.toolOpenUrl(args);
    if (name === 'request_manual_action') return this.toolManualAction(args);
    return { error: '未知工具：' + name };
  }
  async toolSearch(args) {
    const query = String(args.query || '').trim();
    if (!query) return { error: '缺少 query' };
    const started = Date.now();
    const auth = await this.authorize('web_search', { query });
    if (auth.decision === 'deny') {
      this.addStep('搜索被策略拒绝：' + query, 'web_search', query, 'read', 'deny', auth.reason, '策略层拒绝该动作', 1);
      this.emitTask();
      return { error: '搜索被策略拒绝：' + auth.reason };
    }
    try {
      const items = await searchWeb(query, 6);
      const ms = Math.max(1, Date.now() - started);
      this.addStep('搜索：' + query, 'web_search', query, 'read', 'allow', 'ok', `返回 ${items.length} 条结果`, ms);
      items.slice(0, 3).forEach((item, index) => {
        this.addEvidence('搜索结果', item.title, item.url, item.snippet || item.title, '第 ' + (index + 1) + ' 条结果');
      });
      this.emitTask();
      return { query, results: items };
    } catch (err) {
      const ms = Math.max(1, Date.now() - started);
      const msg = String(err.message || err);
      this.addStep('搜索失败：' + query, 'web_search', query, 'read', 'deny', 'search_failed', msg, ms);
      await this.recordFailure('search_failed: ' + msg.slice(0, 120));
      this.emitTask();
      return { error: msg };
    }
  }

  async toolOpenUrl(args) {
    const url = String(args.url || '').trim();
    if (!url) return { error: '缺少 url' };
    const started = Date.now();
    let target = url;
    try {
      target = normalizeUrl(url);
      const auth = await this.authorize('open_url', { url: target });
      if (auth.decision === 'deny') {
        this.addStep('打开网页被策略拒绝：' + target, 'open_url', target, 'read', 'deny', auth.reason, '策略层拒绝该动作', 1);
        this.emitTask();
        return { error: '打开网页被策略拒绝：' + auth.reason };
      }
      const page = await this.browser.open(target);
      const ms = Math.max(1, Date.now() - started);
      const quote = (page.description || page.text || '').slice(0, 220);
      this.addStep('读取网页：' + page.title, 'open_url', page.url, 'read', 'allow', 'ok', `${page.text.length} 字符 · ${page.url}`, ms);
      this.addEvidence('网页原文', page.title, page.url, quote, '已读取页面正文');
      this.emitTask();
      return { title: page.title, url: page.url, description: page.description, text: page.text.slice(0, 6000) };
    } catch (err) {
      const ms = Math.max(1, Date.now() - started);
      const msg = String(err.message || err);
      this.addStep('读取失败：' + target, 'open_url', target, 'read', 'deny', 'open_failed', msg, ms);
      await this.recordFailure('open_failed: ' + msg.slice(0, 120));
      this.emitTask();
      return { error: '打开页面失败：' + msg };
    }
  }
  async toolManualAction(args) {
    const title = String(args.title || '待确认操作').trim();
    const summary = String(args.summary || '').trim() || title;
    const impact = String(args.impact || '').trim();
    let url = String(args.url || '').trim();
    if (url) {
      try {
        url = normalizeUrl(url);
      } catch (err) {
        url = '';
      }
    }
    const riskInfo = riskForManualAction({ title, summary, impact });
    this.manualCounter += 1;
    const fields = ['动作：' + title, summary];
    if (impact) fields.push('影响：' + impact);
    if (url) fields.push('页面：' + url);
    const amount = riskInfo.risk === 'funds_identity' ? parseAmount(impact || summary) : null;
    const auth = await this.authorize('request_manual_action', { title, summary, url, impact }, {
      riskInfo,
      fields,
      amount,
      currency: amount ? 'CNY' : null
    });
    const action = {
      ...auth.action,
      type: 'manual_action',
      target: url || '—',
      preview: { ...(auth.action.preview || { fields }) }
    };
    if (auth.decision === 'deny') {
      const detail = auth.reason === 'schema_invalid'
        ? '动作缺少可解析的预览字段或金额，策略层已按 fail-closed 拒绝'
        : '策略层拒绝该动作：' + auth.reason;
      this.addStep('动作被策略拒绝：' + title, 'manual_action', url || '—', riskInfo.risk, 'deny', auth.reason, detail, 2);
      this.emitTask();
      return { error: detail, reason: auth.reason };
    }
    if (auth.decision !== 'confirm') {
      this.addStep('策略直接允许但未自动执行：' + title, 'manual_action', url || '—', riskInfo.risk, 'allow', auth.reason, '程序不自动执行写操作', 2);
      this.emitTask();
      return { status: 'policy_allowed_no_auto_execution', note: '策略允许，但写操作仍需用户在页面完成' };
    }
    const pid = String(auth.preview_id || ('cf-' + Date.now().toString(36) + '-' + this.manualCounter));
    this.task.pending = {
      confirmation_id: pid,
      preview_id: pid,
      action,
      title,
      url: url || null,
      created_at: Date.now(),
      expires_in_ms: Number(auth.expires_in_ms || 120000)
    };
    this.addStep('请求人工确认：' + title, 'manual_action', url || '—', riskInfo.risk, 'confirm', auth.reason, impact || summary, 2);
    this.emitTask();
    return {
      status: 'awaiting_user_confirmation',
      confirmation_id: pid,
      note: '已交给 agentd 策略层等待用户确认。程序不会自动执行写操作；不要向用户声称已经执行。'
    };
  }
  async run() {
    const { store, task, settings, browser } = this;
    try {
      await this.syncAudit();
      this.addStep('理解意图并规划步骤', 'plan', '—', 'read', 'allow', '-', '准备调用模型与真实网页工具', 2);
      this.emitTask();
      const messages = [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: task.intent }
      ];
      const maxRounds = Math.max(1, Math.min(12, Number(settings.maxRounds) || 6));
      let finalText = '';
      for (let round = 0; round < maxRounds; round += 1) {
        task.current_round = round + 1;
        this.throwIfCancelled();
        const msg = await chatCompletion(settings, messages, TOOLS, 90000, this.cancelSignal);
        this.throwIfCancelled();
        const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
        if (!toolCalls.length) {
          finalText = String(msg.content || '').trim();
          break;
        }
        messages.push({ role: 'assistant', content: msg.content || '', tool_calls: toolCalls });
        for (const call of toolCalls) {
          this.throwIfCancelled();
          const fn = call.function || {};
          let args = {};
          try {
            args = JSON.parse(fn.arguments || '{}');
          } catch (err) {
            args = {};
          }
          const result = await this.executeTool(String(fn.name || ''), args);
          messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result).slice(0, 6000) });
        }
        if (msg.content && round === maxRounds - 1) finalText = String(msg.content);
      }
      if (!finalText) {
        const closer = await chatCompletion(
          settings,
          messages.concat([{ role: 'user', content: '请基于以上工具结果，按要求输出最终 JSON 结论（第一行单行 JSON），不要再调用工具。' }]),
          null,
          90000,
          this.cancelSignal
        );
        finalText = String(closer.content || '').trim();
      }
      task.conclusion = parseFinal(finalText);
      this.addStep('整理结论与证据', 'plan', '—', 'read', 'allow', '-', task.conclusion.headline, 2);
      if (task.pending) {
        task.status = 'awaiting_confirm';
      } else {
        task.status = 'done';
        task.finished_at = nowIso();
      }
    } catch (err) {
      const cancelled = (this.cancelSignal && this.cancelSignal.aborted) || (err && err.code === 'CANCELLED');
      const auditBlocked = err && err.code === 'AUDIT_WRITE_FAILED';
      try {
        if (auditBlocked) {
          task.audit_error = true;
        } else if (cancelled) {
          await this.recordTerminalEvent('cancel', 'user_cancelled');
        } else {
          await this.recordTerminalEvent('error', String(err.message || err).slice(0, 160));
        }
      } catch (auditErr) {
        task.audit_error = true;
        err = auditErr;
      }
      if (cancelled && !task.audit_error) {
        task.status = 'aborted';
        task.error = null;
        task.conclusion = {
          headline: '任务已取消',
          bullets: [
            '你在执行途中取消了任务，未完成的模型调用与工具步骤不会继续。',
            '已执行的搜索与读取仍保留在轨迹与审计链中；没有产生任何写操作。'
          ],
          confidence: 0.99
        };
        this.addStep('任务已被用户取消', 'cancel', '—', 'read', 'deny', 'user_cancelled', '用户中止任务，未产生写操作', 1);
      } else {
        task.status = 'error';
        task.error = err.message || String(err);
        task.conclusion = task.audit_error
          ? {
              headline: '审计落盘失败，任务已阻止',
              bullets: ['策略服务或本地审计写入失败，任务未继续执行任何动作。', task.error.slice(0, 300)],
              confidence: 0
            }
          : {
              headline: '任务执行失败',
              bullets: [task.error.slice(0, 300), '请检查设置中的 API Base URL、API Key 与 Model，并确认网络可访问该模型接口。'],
              confidence: 0
            };
        this.addStep(task.audit_error ? '审计落盘失败，任务已阻止' : '执行失败', 'plan', '—', 'read', 'deny', task.audit_error ? 'audit_write_failed' : 'internal_error', task.error.slice(0, 240), 1);
      }
      if (task.audit_error) throw err;
    } finally {
      task.current_round = 0;
      task.finished_at = task.finished_at || nowIso();
      task.profile_destroyed = true;
      try {
        store.save();
      } catch (err) {
        task.audit_error = true;
        task.status = 'error';
        task.error = '审计落盘失败，任务已阻止：' + err.message;
        task.conclusion = {
          headline: '审计落盘失败，任务已阻止',
          bullets: [task.error.slice(0, 300)],
          confidence: 0
        };
      }
      this.emitTask();
      try {
        await Promise.race([
          browser.close(),
          new Promise((resolve) => setTimeout(resolve, 1500))
        ]);
      } catch (err) {}
    }
  }
}

module.exports = { AgentRunner, parseFinal, riskForManualAction, chatCompletion, SYSTEM_PROMPT, TOOLS };
