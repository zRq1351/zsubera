# Zsubera · 意图优先的开源 AI 浏览器

> 把想查的事写下来，接入你自己的 OpenAI 兼容模型，让它去翻网页、读原文，给出带出处的结论；写操作只提建议、由你本人确认，全程写入本地哈希审计链。

**License: MIT** · Electron (Chromium) · Node.js 20+ · Windows / macOS / Linux

## 特性

- **意图栏 + 任务会话**：用目标替代地址栏，用可回溯的任务会话替代标签页；历史任务本地持久化；长任务可中止、失败可一键重试。
- **自带模型**：任意 OpenAI 兼容的 `POST /chat/completions` 接口与 tool calling（DeepSeek、OpenAI、通义、Moonshot、Ollama、LM Studio 等）；不绑定供应商，不经过任何中转服务器。
- **真实网页**：Bing 搜索（DuckDuckGo 回退）+ 隐藏 Chromium 窗口加载真实页面并提取正文（支持 JS 渲染）；每个任务独立临时会话分区，任务结束清理。
- **内置网页标签**：顶部「网页」按钮打开内嵌 Chromium 网页面板，支持地址栏、前进/后退/刷新，也可从证据卡「打开原文」直接跳转核对。
- **结论 + 证据卡 + 执行轨迹**：结论结构化展示；证据卡可点开原文；轨迹记录每次搜索、读取、失败与耗时。
- **Rust `agentd` 统一授权与审计**：独立 sidecar 进程经 Windows 命名管道提供 JSON-RPC v0.1；所有动作授权、人工确认、终态事件与审计落盘由它统一裁决，审计以 `audit.jsonl` 追加落盘并 `sync_data`；`agentd` 不可用、审计链损坏或落盘失败一律 fail-closed 阻止任务继续。
- **人工确认的写操作**：模型不能声称或执行提交、下单、付款、发送、删除等动作；只能通过 `request_manual_action` 向 `agentd` 提出建议，由你在确认卡上批准（仅打开目标页面，由你手动完成最后一步）或拒绝。
- **哈希链审计**：`hash = SHA-256(canonicalJson(record without hash))`，`prev_hash` 串联上一条，首条 64 个 0；可校验、可导出 JSON。`agentd/audit.jsonl` 为权威副本，启动时自动从权威链恢复被篡改或过期的同步副本；权威链损坏则 fail-closed。
- **正式策略单一来源**：仓库根 `policy.toml` 由 `agentd` 与 Electron 共同加载（单笔资金上限 ¥500），随发布包带入 `resources/policy.toml`；可用 `ZSUBERA_POLICY_FILE` 覆盖。
- **密钥保护与数据治理**：API Key 通过 Electron `safeStorage`（Windows 上为 DPAPI）加密落盘；内置「清空历史数据」只清任务与审计、保留模型设置。
- **开源**：MIT 协议，代码全部在本仓库，无遥测、无广告、无账号系统。
- **纸感编辑风界面**：暖纸底色、墨黑文字、衬线标题、朱红印章式标识；无深色霓虹、渐变、发光与英文小标签，界面文案为中文。

## 界面

界面按「可审阅的文档」而非「控制台/仪表盘」排版：左侧任务会话列表、右侧结论与证据卡、确认卡、执行轨迹与审计日志共用一套细边框卡片。主进程强制浅色主题（`nativeTheme.themeSource = 'light'`），窗口背景与页面底色一致，避免系统深色模式造成割裂。无前端构建步骤，`src/ui/` 下三个文件可直接修改后 `npm start` 查看。

## 版本记录

| 版本 | 主要内容 |
|---|---|
| 0.2.0 | 首个完整开源版本：真实网页检索与读取、OpenAI 兼容模型 tool calling、人工确认、哈希链审计、内置网页面板、MIT / README / CI / Windows 便携版。 |
| 0.2.1 | 任务取消与重试、API Key `safeStorage` 加密、搜索重试与实体解码、清空历史、程序图标、NSIS 安装器与 CI 上传。 |
| 0.2.2 | 界面重做为纸感编辑风（CSS 全量重写、文案去模板感、浅色主题）；修复任务结束广播被隐藏窗口关闭阻塞、导致确认卡不自动出现的问题。 |
| 0.3.0 | 接入 Rust `agentd` sidecar，统一动作授权、确认与文件落盘审计（fail-closed）；修复重启后加密 API Key 被清空的问题；新增真实管道客户端测试、异常场景测试与 Electron 最小集成测试；发布包内置 `resources/agentd.exe`。 |
| 0.3.1 | 仓库根 CI 布局修正与干净 runner 全流程验证；正式策略收敛至根 `policy.toml`（¥500 上限）并随包分发；权威审计链与同步副本冲突恢复；补充拒绝确认、审计损坏、sidecar 崩溃与启动失败测试。 |

## 快速开始

环境：Windows 10/11 x64（`agentd` 命名管道当前仅支持 Windows）、Node.js 20+、可访问所选模型 API 的网络。

策略与审计 sidecar 需要先构建一次 release 二进制（打包时会自动带入 `resources/agentd.exe`）：

```bash
cd ../agentd && cargo build --release && cd ../zsubera
npm install
npm start
```

若 `agentd.exe` 或 `../policy.toml` 缺失、启动失败，应用会显示策略服务不可用，并拒绝执行任何任务（fail-closed）。亦可用 `ZSUBERA_AGENTD_BIN` 与 `ZSUBERA_POLICY_FILE` 指定自定义路径；发布包内读取 `resources/agentd.exe` 与 `resources/policy.toml`。

构建 Windows 安装器（NSIS，当前用户安装，自动创建开始菜单与桌面快捷方式）：

```bash
npm run dist
# 产物：dist/Zsubera-Setup-<version>.exe（未配置证书时为未签名构建）
```

构建免安装便携目录：

```bash
npm run pack
# 产物：release/Zsubera-win32-x64/Zsubera.exe
```

签名：设置环境变量 `CSC_LINK`（.pfx 路径）与 `CSC_KEY_PASSWORD` 后重新执行 `npm run dist`，electron-builder 会自动签名 exe 与安装器；没有证书时跳过签名。

国内网络若构建时卡在 Electron 校验文件下载（GitHub 502），可指定镜像：

```bash
ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/" ELECTRON_CUSTOM_DIR="{{ version }}" \
ELECTRON_BUILDER_BINARIES_MIRROR="https://npmmirror.com/mirrors/electron-builder-binaries/" npm run dist
```

如果你所在环境设置了 `ELECTRON_RUN_AS_NODE=1`，请先清除该环境变量再启动桌面程序。

### 配置模型

首次启动点击「打开设置」或右上角「设置」：

| 字段 | 说明 | 示例 |
|---|---|---|
| 预设 | 一键填入常见 Base URL 与 Model | DeepSeek / OpenAI / Ollama 本地 / 自定义 |
| API Base URL | OpenAI 兼容接口根地址，不带 `/chat/completions` | `https://api.deepseek.com/v1` |
| API Key | 模型服务的密钥，仅保存在本机 | `sk-...` |
| Model | 支持 tool calling 的模型名 | `deepseek-chat`、`gpt-4o-mini` |
| 最大轮数 | 单任务最多模型-工具往返轮数（1–12） | `6` |
| Temperature | 采样温度（0–1.5） | `0.2` |

「测试连接」会发送一次最小请求验证配置。本地 Ollama 可直接用 `http://127.0.0.1:11434/v1` + 任意非空 Key（如 `ollama`）+ 本地模型名。

### 使用

1. 在意图栏输入目标，回车执行；例如「对比 React、Vue、Svelte 三个前端框架在 2026 年的现状与各自适合的场景」。
2. 任务页「结论」查看结构化结论与置信度；「证据与来源」核对原文；「执行轨迹」查看每一步；「审计日志」查看哈希链并导出 JSON。
3. 若模型提出写操作，会出现确认卡：批准 = 打开目标页面由本人完成并写入允许审计；拒绝 = 中止并记录拒绝审计。
4. 顶部「网页」打开内置 Chromium 面板，可直接浏览任意网址；证据卡链接与确认打开都会使用它。

## 架构

```
src/
  main.js         Electron 主进程：窗口、IPC、agentd 生命周期、任务调度、确认同步、审计导出
  agentd-client.js 命名管道 JSON-RPC v0.1 客户端、动作 schema 映射、fail-closed 错误类型
  preload.js      安全桥：contextBridge 暴露最小 zsubera API（contextIsolation + sandbox）
  agent.js        Agent 循环：OpenAI 兼容 Chat Completions + tool calling、结论解析、经 agentd 裁决与同步审计
  web.js          web_search（Bing 解析 + DuckDuckGo 回退）与 TaskBrowser（隐藏 Chromium 读取正文）
  store.js        本地 JSON 持久化、严格写盘、审计链校验与同步
  ui/             产品界面（index.html / app.css / app.js），无前端构建步骤
../agentd/        Rust 策略/审计 sidecar（详见仓库根 README）
tests/            node:test 单元测试、真实 agentd 管道测试、异常场景测试、Electron 集成测试
```

- **模型只负责规划与建议**：工具调用限定为 `web_search`、`open_url`、`request_manual_action`，模型没有任何直接写入磁盘或执行系统命令的能力。
- **写操作由 `agentd` 策略裁决**：动作先映射为 v0.1 schema（`call_api` / `navigate` / `click`），由 `agentd` 独立计算风险档位与 `allow` / `confirm` / `deny`；`request_manual_action` 不执行页面操作，模型无法把写操作伪装成只读。
- **fail-closed 审计**：`agentd` 以 `audit.jsonl` 追加落盘并 `sync_data`；Electron 每次授权/确认后同步权威链。审计写失败、`agentd` 崩溃、管道断开或链损坏立即阻止任务继续。
- **网页读取隔离**：搜索与打开使用每个任务独立的临时 `partition`；内置浏览面板使用单独的持久分区，用户可自行清理应用数据。
- **哈希链审计**：`hash = SHA-256(canonicalJson(record without hash))`，`prev_hash` 串联上一条，首条为 64 个 `0`。

## 安全、隐私与已知边界

- API Key 通过 Electron `safeStorage` 加密后写入 `userData/data.json` 的 `apiKeyEnc` 字段（Windows 上由 DPAPI 保护；旧版明文 Key 首次启动自动迁移）；任务与审计为本地 JSON，不上传、无遥测。共享机器仍建议使用受限 Key，或用环境变量 `ZSUBERA_DATA_DIR` 指定独立数据目录。
- 当前版本**不自动执行**写操作（点击、填写、提交、下单、发送、删除）：批准后只打开目标页面，由用户本人完成最后一步。这避免提示注入直接触发不可逆操作，也意味着它不是网页自动化 RPA。
- 审计落盘失败会阻止任务继续：任务标记为 `audit_error` 并提示「审计落盘失败，任务已阻止」，不会继续调用模型或工具。清空历史时会归档旧 `audit.jsonl` 并重启 `agentd`，而不是删除或截断链。
- 搜索依赖 Bing / DuckDuckGo 的公开 HTML 结果，可能因网络环境、验证码或页面改版失败；失败会显示在轨迹中。需要登录、强反爬或纯客户端渲染的页面可能读取不全。
- 当前 NSIS 安装器与便携版均未做代码签名，Windows SmartScreen 可能提示未知发布者；正式分发前请配置签名证书。
- 结论质量取决于所选模型与公开网页，请用证据卡核对关键事实。

## 开发与测试

```bash
npm test              # 核心单测 + 真实 agentd 管道测试 + 异常场景测试 + 权威/同步审计冲突恢复测试
npm run test:integration   # Electron + agentd 集成测试：启动/配置/确认/拒绝/策略/审计导出/冲突恢复/篡改/sidecar 崩溃/启动失败
node tests/fake-provider.js   # 可选：离线端到端联调，Base URL 填 http://127.0.0.1:8790/v1
```

CI 位于仓库根 `.github/workflows/build.yml`：干净 Windows runner 上先校验仓库布局，再在 `agentd/` 执行 `cargo test --locked` 与 `cargo build --release --locked`，在 `zsubera/` 执行 `npm ci`、`npm test`、`npm run test:integration`、`npm run pack`、`npm run dist`，并上传便携目录与 NSIS 安装器产物。打包前需先执行 `cargo build --release` 生成 `../agentd/target/release/agentd.exe`。

## 路线图

- **M0 未完成前不推进 M1 原生浏览器侧栏**（`//chrome/browser/agent/` 与 `chrome://agent`）；`agentd` 已先接入 Electron，作为 M1 可直接复用的策略/审计底座。
- 受控的可见网页写操作工具（逐次确认、试运行预览与回滚）。
- 代码签名发行与自动更新通道。
- 更多搜索源与句子级证据定位。
- 任务导入/导出与批量管理。

## 贡献与许可

欢迎 Issue 与 Pull Request；请保持无遥测、无隐藏外部请求，并为行为变更补充 `node:test` 用例。本项目以 [MIT License](./LICENSE) 开源。
