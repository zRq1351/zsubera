'use strict';
// Test-only OpenAI-compatible stub used for offline end-to-end verification.
const http = require('http');

const server = http.createServer((req, res) => {
  if (req.method !== 'POST' || !req.url.includes('/chat/completions')) {
    res.writeHead(404); res.end('not found'); return;
  }
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    let payload = {};
    try { payload = JSON.parse(body); } catch (err) {}
    const messages = payload.messages || [];
    const toolCount = messages.filter((m) => m.role === 'tool').length;
    let message;
    if (toolCount === 0) {
      message = {
        role: 'assistant', content: '',
        tool_calls: [
          { id: 'call_search', type: 'function', function: { name: 'web_search', arguments: JSON.stringify({ query: 'Rust vs Go backend 2026' }) } },
          { id: 'call_open', type: 'function', function: { name: 'open_url', arguments: JSON.stringify({ url: 'https://example.com' }) } }
        ]
      };
    } else if (toolCount < 3) {
      message = {
        role: 'assistant', content: '',
        tool_calls: [
          { id: 'call_manual', type: 'function', function: { name: 'request_manual_action', arguments: JSON.stringify({
            title: '填写并提交表单',
            summary: '向示例页面提交你的联系信息',
            url: 'https://example.com',
            impact: '将向第三方页面发送数据，需你本人确认后在页面手动完成'
          }) } }
        ]
      };
    } else {
      message = {
        role: 'assistant',
        content: JSON.stringify({ headline: '端到端验证：搜索、读取与人工确认都按预期工作', bullets: ['已真实检索网页并打开 example.com 读取正文。', '写操作被策略层拦下，等待用户确认；模型没有执行它。', '确认后只打开页面，不自动提交，并写入审计链。'], confidence: 0.91 }) + '\n\n来源：搜索结果为实时抓取，example.com 为真实页面。'
      };
    }
    const out = JSON.stringify({ id: 'fake', object: 'chat.completion', model: payload.model || 'fake', choices: [{ index: 0, message, finish_reason: 'stop' }] });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(out);
  });
});
server.listen(8790, '127.0.0.1', () => console.log('fake provider on 8790'));
