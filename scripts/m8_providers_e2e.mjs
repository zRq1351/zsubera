#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// LLM provider presets (Unreleased) E2E:
//   - Settings shows #llm-provider-preset with 7 options (custom + 6 providers);
//   - selecting qwen / ollama / openai fills the OpenAI-compatible Base URL,
//     model name and hint (qwen hint mentions qwen-vl-max & DashScope, ollama
//     mentions API Key 可留空, openai mentions gpt-4o-mini);
//   - manually editing #llm-base-url to another URL switches the preset back to
//     custom with its hint; selecting deepseek fills DeepSeek values;
//   - saving settings persists the preset fields across a settings reload
//     (tab switch → getSettings → renderSettings), and the preset is detected
//     again as deepseek from the saved URL.
//
// Usage: node scripts/m8_providers_e2e.mjs
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.ZSUBERA_CHROME ||
    path.join(REPO, 'chromium', 'src', 'out', 'Agent', 'chrome.exe');
const DEBUG_PORT = 19651;
const D = `http://127.0.0.1:${DEBUG_PORT}`;

const log = (...args) => console.log('[m8-providers-e2e]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class Cdp {
  constructor(url) { this.url = url; this.id = 0; this.pending = new Map(); }
  async open() {
    this.ws = new WebSocket(this.url);
    await new Promise((res, rej) => {
      this.ws.addEventListener('open', res, {once: true});
      this.ws.addEventListener('error', () => rej(new Error('ws error')), {once: true});
    });
    this.ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const {resolve, reject} = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
      }
    });
    this.ws.addEventListener('close', () => {
      for (const {reject} of this.pending.values()) reject(new Error('CDP websocket closed'));
      this.pending.clear();
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, {resolve, reject});
      this.ws.send(JSON.stringify({id, method, params}));
    });
  }
  async ev(expression) {
    const out = await this.send('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
    if (out.exceptionDetails) throw new Error('evaluate failed: ' + JSON.stringify(out.exceptionDetails).slice(0, 300));
    return out.result ? out.result.value : undefined;
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

async function waitDebug() {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${D}/json/version`)).ok) return; } catch (e) {}
    await sleep(500);
  }
  throw new Error('DevTools endpoint did not come up');
}

const READ = `(() => {
  const q = (s) => document.querySelector(s);
  const txt = (s) => (q(s) || {}).textContent || '';
  return {
    settingsShown: q('#view-settings') ? !q('#view-settings').hidden : false,
    presetValue: q('#llm-provider-preset') ? q('#llm-provider-preset').value : '',
    optionValues: q('#llm-provider-preset') ?
        Array.from(q('#llm-provider-preset').options).map((o) => o.value) : [],
    baseUrl: q('#llm-base-url') ? q('#llm-base-url').value : '',
    model: q('#llm-model') ? q('#llm-model').value : '',
    hint: txt('#llm-provider-hint'),
    status: txt('#settings-status'),
    onboardingShown: q('#onboarding-overlay') ? !q('#onboarding-overlay').hidden : false,
  };
})()`;

async function waitUi(cdp, pred, timeoutMs = 15000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await cdp.ev(READ);
    if (pred(last)) return last;
    await sleep(stepMs);
  }
  return last;
}

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error('chrome.exe not found');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsubera-m8-providers-'));
  const chrome = spawn(CHROME, [
    `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync',
    `--remote-debugging-port=${DEBUG_PORT}`, 'about:blank',
  ], {
    env: {ZSUBERA_NO_SHELL_OPEN: '1', PATH: process.env.PATH, TEMP: process.env.TEMP, TMP: process.env.TMP,
          SystemRoot: process.env.SystemRoot, USERPROFILE: process.env.USERPROFILE},
    stdio: 'ignore',
  });
  let ac = null;
  let exitCode = 1;
  try {
    await waitDebug();
    await sleep(600);
    const tab = await (await fetch(`${D}/json/new?` + encodeURIComponent('chrome://agent/'), {method: 'PUT'})).json();
    await sleep(800);
    ac = new Cdp(tab.webSocketDebuggerUrl);
    await ac.open();
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await ac.ev(`Boolean(document.querySelector('#tab-settings')) && Boolean(document.querySelector('#llm-provider-preset')) && typeof chrome !== 'undefined' && typeof chrome.send === 'function'`);
      if (ready) break;
      await sleep(300);
    }
    if (!ready) throw new Error('agent UI not ready');
    let snap = await ac.ev(READ);
    if (snap.onboardingShown) {
      await ac.ev(`(() => { const b = document.querySelector('#ob-skip'); if (b) b.click(); return true; })()`);
      await waitUi(ac, (s) => !s.onboardingShown, 5000);
    }
    await ac.ev(`(() => { document.querySelector('#tab-settings').click(); return true; })()`);
    snap = await waitUi(ac, (s) => s.settingsShown, 8000);
    const checks = [];
    const check = (name, ok, extra = '') => {
      checks.push({name, ok: Boolean(ok)});
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' - ' + extra : ''}`);
    };
    const selectPreset = async (key) => {
      await ac.ev(`(() => { const el = document.querySelector('#llm-provider-preset'); el.value = ${JSON.stringify(key)}; el.dispatchEvent(new Event('change', {bubbles: true})); return el.value; })()`);
      return await waitUi(ac, (s) => s.presetValue === key, 3000, 50);
    };

    check('settings view exposes the provider preset select with custom + 6 providers and a matching hint',
          snap.settingsShown &&
          JSON.stringify(snap.optionValues) === JSON.stringify(['custom', 'deepseek', 'qwen', 'kimi', 'zhipu', 'openai', 'ollama']) &&
          snap.optionValues.includes(snap.presetValue) && snap.hint.trim().length > 0,
          JSON.stringify({preset: snap.presetValue, options: snap.optionValues}));

    snap = await selectPreset('qwen');
    const qwenOk = snap.presetValue === 'qwen' &&
        snap.baseUrl === 'https://dashscope.aliyuncs.com/compatible-mode/v1' &&
        snap.model === 'qwen-plus' &&
        snap.hint.includes('通义千问') && snap.hint.includes('DashScope') &&
        snap.hint.includes('qwen-vl-max');
    snap = await selectPreset('ollama');
    const ollamaOk = snap.presetValue === 'ollama' &&
        snap.baseUrl === 'http://127.0.0.1:11434/v1' &&
        snap.model === 'qwen2.5:7b' &&
        snap.hint.includes('本地 Ollama') && snap.hint.includes('API Key 可留空');
    snap = await selectPreset('openai');
    const openaiOk = snap.presetValue === 'openai' &&
        snap.baseUrl === 'https://api.openai.com/v1' &&
        snap.model === 'gpt-4o-mini' &&
        snap.hint.includes('gpt-4o-mini') && snap.hint.includes('支持图片输入');
    check('selecting qwen / ollama / openai fills Base URL, model and provider hint',
          qwenOk && ollamaOk && openaiOk,
          JSON.stringify({qwenOk, ollamaOk, openaiOk, last: {preset: snap.presetValue, url: snap.baseUrl, model: snap.model}}));

    // Manual edit switches the select to custom; selecting deepseek fills again.
    await selectPreset('kimi');
    await ac.ev(`(() => { const el = document.querySelector('#llm-base-url'); el.value = 'https://example.com/v1'; el.dispatchEvent(new Event('input', {bubbles: true})); return true; })()`);
    snap = await waitUi(ac, (s) => s.presetValue === 'custom', 3000, 50);
    const customOk = snap.presetValue === 'custom' && snap.hint.includes('自定义');
    snap = await selectPreset('deepseek');
    const deepseekOk = snap.presetValue === 'deepseek' &&
        snap.baseUrl === 'https://api.deepseek.com/v1' &&
        snap.model === 'deepseek-chat' &&
        snap.hint.includes('DeepSeek');
    check('manual Base URL edits switch the preset back to custom, and selecting deepseek fills DeepSeek values',
          customOk && deepseekOk,
          JSON.stringify({customOk, deepseekOk, last: {preset: snap.presetValue, url: snap.baseUrl, model: snap.model}}));

    // Save, switch tabs to force getSettings/renderSettings, and confirm values
    // & detected preset survive the reload.
    await ac.ev(`(() => { document.querySelector('#settings-save').click(); return true; })()`);
    const saved = await waitUi(ac, (s) => s.status === '设置已保存', 8000);
    await ac.ev(`(() => { document.querySelector('#tab-task').click(); return true; })()`);
    await sleep(200);
    await ac.ev(`(() => { document.querySelector('#tab-settings').click(); return true; })()`);
    await sleep(600);
    snap = await waitUi(ac, (s) => s.settingsShown && s.baseUrl === 'https://api.deepseek.com/v1' && s.presetValue === 'deepseek', 8000);
    check('saving persists the preset URL/model and the preset is re-detected as deepseek after reloading settings',
          saved.status === '设置已保存' &&
          snap.baseUrl === 'https://api.deepseek.com/v1' &&
          snap.model === 'deepseek-chat' &&
          snap.presetValue === 'deepseek',
          JSON.stringify({saved: saved.status, preset: snap.presetValue, url: snap.baseUrl, model: snap.model}));

    const failed = checks.filter((c) => !c.ok);
    log(`summary: ${checks.length - failed.length}/${checks.length} checks passed`);
    if (failed.length) throw new Error('failed checks: ' + failed.map((c) => c.name).join(' | '));
    exitCode = 0;
  } finally {
    try { if (ac) ac.close(); } catch (e) {}
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
    await sleep(600);
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore'}); } catch (e) {}
  }
  process.exit(exitCode);
}

main().catch((e) => {
  console.error('[m8-providers-e2e] FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
