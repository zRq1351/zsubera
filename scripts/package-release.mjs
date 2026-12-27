#!/usr/bin/env node
// Copyright 2026 The Zsubera Authors
// Builds a portable Windows release folder + zip from the Chromium out dir,
// agentd and policy.toml.
//
// Usage: node scripts/package-release.mjs [--skip-zip]
import {execFileSync, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const OUT = process.env.ZSUBERA_OUT_DIR ||
    path.join(REPO, 'chromium', 'src', 'out', 'Agent');
const AGENTD = process.env.ZSUBERA_AGENTD_PATH ||
    path.join(REPO, 'agentd', 'target', 'release', 'agentd.exe');
const VERSION = fs.readFileSync(path.join(REPO, 'VERSION'), 'utf8').trim();
const NAME = `Zsubera-${VERSION}-win64`;
const RELEASE = path.join(REPO, 'release', NAME);
const ZIP = path.join(REPO, 'release', `${NAME}.zip`);

const log = (...args) => console.log('[package-release]', ...args);

// Files required for a minimal portable Chromium runtime.
const REQUIRED_FILES = [
  'chrome.exe', 'chrome.dll', 'chrome_renderer.dll',
  'chrome_elf.dll', 'chrome_wer.dll',
  'chrome_100_percent.pak', 'chrome_200_percent.pak', 'resources.pak',
  'icudtl.dat', 'v8_context_snapshot.bin', 'snapshot_blob.bin',
  'd3dcompiler_47.dll', 'dxcompiler.dll', 'libEGL.dll', 'libGLESv2.dll',
  'vk_swiftshader.dll', 'vulkan-1.dll', 'vk_swiftshader_icd.json',
  'msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll',
  'msvcp140_atomic_wait.dll', 'vccorlib140.dll',
];
const OPTIONAL_FILES = [
  'dxil.dll', 'chrome_proxy.exe', 'chrome_pwa_launcher.exe',
  'chrome.VisualElementsManifest.xml', 'Logo.png', 'SmallLogo.png',
];
const LOCALES = ['zh-CN.pak', 'en-US.pak'];
const DIRS = ['resources', 'hyphen-data', 'angledata', 'MEIPreload'];

const LAUNCHER = `@echo off
setlocal
set "ZSUBERA_HOME=%~dp0"
set "ZSUBERA_AGENTD_PATH=%ZSUBERA_HOME%agentd.exe"
set "ZSUBERA_POLICY_FILE=%ZSUBERA_HOME%policy.toml"
rem Chromium's sandbox needs read/execute access for AppContainer packages on the
rem executable (zip extraction does not carry those ACL entries). Grant it once
rem on the portable folder before the first launch.
if not exist "%ZSUBERA_HOME%.zsubera-acl-ok" (
  icacls "%ZSUBERA_HOME%." /grant "*S-1-15-2-1:(OI)(CI)(RX)" "*S-1-15-2-2:(OI)(CI)(RX)" /T /C /Q >nul 2>&1
  echo ok>"%ZSUBERA_HOME%.zsubera-acl-ok" 2>nul
)
start "" "%ZSUBERA_HOME%chrome.exe" --user-data-dir="%ZSUBERA_HOME%UserData" --no-first-run --disable-features=Translate "chrome://newtab/"
`;

const README_TXT = `Zsubera ${VERSION}（Windows x64 便携版）
==========================================

启动
----
双击 Zsubera.cmd 即可启动（免安装；数据保存在本目录 UserData 文件夹）。
首次启动脚本会自动为当前目录授予 Chromium 沙箱所需的只读/执行权限（icacls），
因此请保持本目录可写；不要直接双击 chrome.exe（会因沙箱权限不足而退出）。
首次启动：在新标签页的意图栏里输入任意任务并执行，或直接打开 chrome://agent/，
按两步引导填写模型 API 地址 / 模型名 / API Key（如 DeepSeek：
https://api.deepseek.com/v1 、deepseek-flash），点「保存并测试连接」→「保存并继续」→
「我已了解，开始使用」。之后即可在 chrome://agent 或新标签页意图栏使用。

内容
----
  Zsubera.cmd      启动脚本（设置 agentd / 策略路径并使用便携 UserData）
  chrome.exe       浏览器主程序（基于 Chromium）
  agentd.exe       本地审计与策略守护进程（Rust）
  policy.toml      默认安全策略（写操作护栏 / 资金上限等）
  UserData/        首次启动时生成的便携用户数据（包含设置、历史与报告导出配置）

提示
----
- 本构建未做代码签名，首次运行如遇 SmartScreen 提示请选择「仍要运行」。
- 默认报告自动导出到系统下载目录，可在 chrome://agent → 设置 → 任务报告 中修改。
- 旧版 Electron 原型位于源码仓库 zsubera/ 目录，与本便携版无关。
`;

function copyWithRetry(src, dst) {
  fs.mkdirSync(path.dirname(dst), {recursive: true});
  fs.copyFileSync(src, dst);
}

function main() {
  if (!fs.existsSync(OUT)) {
    throw new Error('out dir not found: ' + OUT);
  }
  if (!fs.existsSync(AGENTD)) {
    throw new Error('agentd.exe not found: ' + AGENTD);
  }
  fs.rmSync(RELEASE, {recursive: true, force: true});
  fs.mkdirSync(RELEASE, {recursive: true});
  log(`staging ${NAME} -> ${RELEASE}`);

  let total = 0;
  const copyOut = (rel, required) => {
    const src = path.join(OUT, rel);
    if (!fs.existsSync(src)) {
      if (required) {
        throw new Error('missing required build file: ' + rel);
      }
      return false;
    }
    const dst = path.join(RELEASE, rel);
    copyWithRetry(src, dst);
    total += fs.statSync(dst).size;
    return true;
  };
  for (const f of REQUIRED_FILES) {
    copyOut(f, true);
  }
  // Chromium's side-by-side assembly manifest (e.g. 162.0.8236.0.manifest) is
  // required next to chrome.exe or Windows fails with a side-by-side error.
  const manifests = fs.readdirSync(OUT)
      .filter((f) => /^\d+\.\d+\.\d+\.\d+\.manifest$/.test(f));
  if (manifests.length === 0) {
    throw new Error('missing Chromium SxS manifest (<version>.manifest) in ' + OUT);
  }
  for (const f of manifests) {
    copyOut(f, true);
    log('manifest: ' + f);
  }
  for (const f of OPTIONAL_FILES) {
    if (copyOut(f, false)) {
      log('optional: ' + f);
    }
  }
  for (const loc of LOCALES) {
    copyOut(path.join('locales', loc), true);
  }
  for (const d of DIRS) {
    const src = path.join(OUT, d);
    if (!fs.existsSync(src)) {
      continue;
    }
    fs.cpSync(src, path.join(RELEASE, d), {recursive: true});
    total += fs.readdirSync(src).reduce((sum, name) => {
      const p = path.join(src, name);
      const st = fs.statSync(p);
      return sum + (st.isFile() ? st.size : 0);
    }, 0);
  }
  copyWithRetry(AGENTD, path.join(RELEASE, 'agentd.exe'));
  total += fs.statSync(AGENTD).size;
  copyWithRetry(path.join(REPO, 'policy.toml'), path.join(RELEASE, 'policy.toml'));
  fs.writeFileSync(path.join(RELEASE, 'Zsubera.cmd'), LAUNCHER, 'ascii');
  fs.writeFileSync(path.join(RELEASE, 'README.txt'), README_TXT, 'utf8');
  fs.writeFileSync(path.join(RELEASE, 'VERSION'), VERSION + '\n', 'ascii');
  log(`staged ${(total / 1024 / 1024).toFixed(1)} MB`);

  if (process.argv.includes('--skip-zip')) {
    log('skip zip requested');
    return;
  }
  fs.rmSync(ZIP, {force: true});
  log('compressing zip (may take a minute)...');
  const ps = spawnSync('powershell.exe', [
    '-NoProfile', '-Command',
    `Compress-Archive -Path '${RELEASE}' -DestinationPath '${ZIP}' -CompressionLevel Optimal`,
  ], {stdio: 'inherit'});
  if (ps.status !== 0 || !fs.existsSync(ZIP)) {
    throw new Error('Compress-Archive failed with status ' + ps.status);
  }
  log(`zip: ${ZIP} (${(fs.statSync(ZIP).size / 1024 / 1024).toFixed(1)} MB)`);
}

main();
