'use strict';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function decodeEntities(text) {
  return String(text || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&nbsp;|&ensp;|&emsp;|&#8194;|&#8195;/g, ' ')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
}

function stripTags(html) {
  return decodeEntities(String(html || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function normalizeUrl(input) {
  let raw = String(input || '').trim();
  if (!raw) throw new Error('空的 URL');
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) raw = 'https://' + raw;
  const parsed = new URL(raw);
  if (!/^https?:$/.test(parsed.protocol)) throw new Error('只允许打开 http/https 页面');
  return parsed.toString();
}

function parseBing(html, limit = 6) {
  const out = [];
  const blocks = String(html || '').split(/<li class="b_algo"/i).slice(1);
  for (const rawBlock of blocks) {
    const block = rawBlock.split(/<\/li>/i)[0];
    const a = block.match(/<h2[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!a) continue;
    let url = decodeEntities(a[1]);
    if (url.startsWith('//')) url = 'https:' + url;
    if (!/^https?:\/\//i.test(url)) continue;
    const p = block.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    out.push({ title: stripTags(a[2]), url, snippet: p ? stripTags(p[1]).slice(0, 260) : '' });
    if (out.length >= limit) break;
  }
  return out;
}

function parseDuckDuckGo(html, limit = 6) {
  const out = [];
  const re = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(String(html || ''))) && out.length < limit) {
    let url = decodeEntities(m[1]);
    try {
      if (url.startsWith('//')) url = 'https:' + url;
      const parsed = new URL(url);
      const target = parsed.searchParams.get('uddg');
      if (target) url = target;
    } catch (err) {
      continue;
    }
    if (!/^https?:\/\//i.test(url)) continue;
    out.push({ title: stripTags(m[2]), url, snippet: stripTags(m[3]).slice(0, 260) });
  }
  return out;
}

async function fetchWithTimeout(url, options = {}, ms = 14000) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(ms) });
  return res;
}

async function fetchWithRetry(url, options = {}, ms = 14000) {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetchWithTimeout(url, options, ms);
      if (res.ok || attempt === 1) return res;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw lastErr || new Error('请求失败');
}

async function searchWeb(query, limit = 6) {
  const q = String(query || '').trim();
  if (!q) throw new Error('空的搜索词');
  const headers = { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.7' };
  const errors = [];
  try {
    const res = await fetchWithRetry('https://www.bing.com/search?q=' + encodeURIComponent(q) + '&setlang=zh-Hans&count=' + limit, { headers });
    if (res.ok) {
      const items = parseBing(await res.text(), limit);
      if (items.length) return items;
    }
    errors.push('Bing HTTP ' + res.status);
  } catch (err) {
    errors.push('Bing ' + (err.name === 'TimeoutError' ? 'timeout' : err.message));
  }
  try {
    const res = await fetchWithTimeout('https://html.duckduckgo.com/html/?q=' + encodeURIComponent(q), { headers });
    if (res.ok) {
      const items = parseDuckDuckGo(await res.text(), limit);
      if (items.length) return items;
    }
    errors.push('DuckDuckGo HTTP ' + res.status);
  } catch (err) {
    errors.push('DuckDuckGo ' + (err.name === 'TimeoutError' ? 'timeout' : err.message));
  }
  throw new Error('搜索服务不可用（' + errors.join('；') + '）');
}

const EXTRACT_SCRIPT = `(() => {
  const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
  const root = document.querySelector('article') || document.querySelector('main') || document.querySelector('[role="main"]') || document.body;
  let text = clean(root ? root.innerText : '');
  if (text.length < 500 && document.body) text = clean(document.body.innerText);
  const meta = document.querySelector('meta[name="description"], meta[property="og:description"]');
  const links = Array.from(document.querySelectorAll('a[href]')).slice(0, 30).map((a) => ({ href: a.href, text: clean(a.innerText).slice(0, 80) })).filter((x) => /^https?:/i.test(x.href));
  return {
    title: document.title || location.href,
    url: location.href,
    description: clean(meta ? meta.content : ''),
    text: text.slice(0, 14000),
    links
  };
})()`;

function normalizePageData(data, fallbackUrl) {
  const source = data && typeof data === 'object' ? data : {};
  return {
    title: String(source.title || fallbackUrl),
    url: String(source.url || fallbackUrl),
    description: String(source.description || ''),
    text: String(source.text || '')
  };
}

class TaskBrowser {
  constructor(taskId) {
    const safe = String(taskId).replace(/[^a-zA-Z0-9-]/g, '');
    this.partition = 'zsubera-task-' + safe;
    this.win = null;
  }

  ensureWindow() {
    const electron = require('electron');
    if (this.win && !this.win.isDestroyed()) return this.win;
    this.win = new electron.BrowserWindow({
      show: false,
      width: 1360,
      height: 900,
      webPreferences: {
        partition: this.partition,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webviewTag: false,
        backgroundThrottling: false,
        spellcheck: false
      }
    });
    this.win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    this.win.webContents.on('will-navigate', (event, url) => {
      if (!/^https?:/i.test(url)) event.preventDefault();
    });
    return this.win;
  }

  async open(url) {
    const target = normalizeUrl(url);
    const win = this.ensureWindow();
    const loading = win.loadURL(target);
    loading.catch(() => {});
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('页面加载超时（20 秒）')), 20000));
    await Promise.race([loading, timeout]);
    await new Promise((resolve) => setTimeout(resolve, 700));
    const data = await win.webContents.executeJavaScript(EXTRACT_SCRIPT, true);
    return normalizePageData(data, target);
  }

  async close() {
    try {
      if (this.win && !this.win.isDestroyed()) this.win.destroy();
    } catch (err) {}
    this.win = null;
    try {
      const electron = require('electron');
      const ses = electron.session.fromPartition(this.partition);
      await ses.clearStorageData();
    } catch (err) {}
  }
}

module.exports = { searchWeb, parseBing, parseDuckDuckGo, normalizeUrl, TaskBrowser, stripTags, decodeEntities, normalizePageData };
