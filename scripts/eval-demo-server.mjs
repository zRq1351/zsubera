#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Local demo sites required by scripts/eval-real.mjs:
//   - http://127.0.0.1:18787/sites/...  -> static product/web/sites
//   - http://127.0.0.1:18900/form.html  -> product search form page
//
// Standalone: node scripts/eval-demo-server.mjs
// Programmatic: import { startEvalDemoServers } from './eval-demo-server.mjs'
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SITES_DIR = path.join(REPO, 'product', 'web', 'sites');
const SHOP_PORT = Number(process.env.ZSUBERA_EVAL_SHOP_PORT || 18787);
const FORM_PORT = Number(process.env.ZSUBERA_EVAL_FORM_PORT || 18900);

const FORM_HTML = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>商品搜索演示页</title></head>
<body>
<main>
  <h1>商品搜索</h1>
  <form id="search-form">
    <label for="kw">搜索关键词</label>
    <input id="kw" name="q" type="text" placeholder="输入商品名称" autocomplete="off">
    <button id="search-btn" type="submit">搜索</button>
  </form>
  <div id="result" aria-live="polite">请输入关键词后点击搜索。</div>
</main>
<script>
document.getElementById('search-form').addEventListener('submit', function(e) {
  e.preventDefault();
  const q = document.getElementById('kw').value.trim();
  const out = document.getElementById('result');
  if (!q) { out.textContent = '关键词不能为空'; return; }
  out.textContent = '';
  const h2 = document.createElement('h2');
  h2.textContent = '搜索结果：' + q;
  out.appendChild(h2);
  const ul = document.createElement('ul');
  for (const item of ['极光 ' + q + ' 标准版（¥1,299，评分 4.7）',
                      '星视 ' + q + ' 专业版（¥2,099，评分 4.8）',
                      '朗界 ' + q + ' 轻享版（¥899，评分 4.5）']) {
    const li = document.createElement('li');
    li.textContent = item;
    ul.appendChild(li);
  }
  out.appendChild(ul);
});
</script>
</body>
</html>`;

export function startEvalDemoServers() {
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
  };
  const shop = http.createServer((req, res) => {
    const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (!urlPath.startsWith('/sites/')) {
      res.writeHead(404); res.end('not found'); return;
    }
    const rel = urlPath.slice('/sites/'.length);
    const file = path.normalize(path.join(SITES_DIR, rel));
    if (!file.startsWith(SITES_DIR) || !fs.existsSync(file) ||
        !fs.statSync(file).isFile()) {
      res.writeHead(404); res.end('not found'); return;
    }
    res.writeHead(200, {
      'Content-Type': types[path.extname(file)] || 'application/octet-stream',
    });
    fs.createReadStream(file).pipe(res);
  });
  const form = http.createServer((req, res) => {
    const urlPath = new URL(req.url, 'http://x').pathname;
    if (urlPath !== '/form.html' && urlPath !== '/') {
      res.writeHead(404); res.end('not found'); return;
    }
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    res.end(FORM_HTML);
  });
  return Promise.all([
    new Promise((resolve) => shop.listen(SHOP_PORT, '127.0.0.1', () => resolve(shop))),
    new Promise((resolve) => form.listen(FORM_PORT, '127.0.0.1', () => resolve(form))),
  ]).then(() => ({
    close: () => Promise.all([
      new Promise((r) => shop.close(r)),
      new Promise((r) => form.close(r)),
    ]),
  }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startEvalDemoServers().then(() => {
    console.log(`[eval-demo-server] shop=http://127.0.0.1:${SHOP_PORT}/sites/shop/ form=http://127.0.0.1:${FORM_PORT}/form.html`);
  });
}
