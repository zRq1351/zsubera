# Zsubera 工程仓库

## 下载与安装（Windows x64 便携版）

- 最新发布包：`release/Zsubera-0.4.1-win64.zip`（约 396 MB，解压后约 921 MB）。
- 解压到任意可写目录，双击 `Zsubera.cmd` 启动（不要直接双击 `chrome.exe`：首次启动脚本会用 `icacls` 为当前目录授予 Chromium 沙箱所需的只读/执行权限，缺失会导致沙箱拒绝启动）。
- 首次使用：在新标签页意图栏输入任意任务 → 右侧面板自动弹出两步引导（或直接打开 `chrome://agent/`），填写 API 地址 / 模型 / API Key，`保存并测试连接` → `保存并继续` → `我已了解，开始使用`。数据保存在解压目录的 `UserData` 中，可整目录拷贝迁移。
- 自行构建发布包：先完成 Chromium 与 agentd 构建，再运行 `node scripts/package-release.mjs`（可用 `--skip-zip` 只生成目录）→ `node scripts/package-setup.mjs` → `node scripts/release-check.mjs --package`。版本号见 `VERSION`，完整步骤见 `RELEASING.md`，变更见 `CHANGELOG.md`。

## 验证结果

- 机器汇总：由 `node scripts/eval-summary.mjs` 生成（输出到本地 `docs/eval-summary.md`；`docs/` 是本地项目说明与推进日志，不随仓库分发）。
- 最终构建（0.5.1，凭据金库迁入 Windows 凭据管理器，并含 0.4.8–0.5.0 的更新、hover/scroll、策略摘要与补丁校验）：fake-LLM **44 个 E2E 套件 / 353 处断言全部 PASS**；真实模型本地 `eval-real.mjs` **7/7 PASS**（0.4.0 基线；0.4.1 在 DeepSeek 充值到账后复测真实任务通过）；真实站点只读 `eval-real-sites.mjs` **3/3 PASS**；真实站点交互 `eval-real-sites-interactive.mjs` **3/3 PASS**（百度搜索、MDN Shadow DOM 搜索、百度结果翻页）。
- 发布包验证：解压后 `Zsubera.cmd` 首次启动成功创建 `UserData`；用解压版 `chrome.exe + agentd.exe + policy.toml` 实跑新标签页意图栏任务，完成结论、`agentd` 审计写入与任务报告自动导出均通过。


当前发布主线为 **Chromium 薄 fork（内核与界面）+ Rust `agentd` 策略与审计 sidecar**；早期 Electron 原型（`zsubera/`）与 `product/` 演示仅作历史保留，不参与构建与发布。完整发版/验证流程见 `RELEASING.md`。

| 目录 / 文件 | 定位 | 说明 |
|---|---|---|
| `agentd/` | **正式策略与审计 sidecar** | Rust workspace（`agent-core` / `agent-policy` / `agent-audit` / `agentd` 等），命名管道 JSON-RPC v0.1，动作授权、人工确认与文件落盘哈希链审计 |
| `policy.toml` | **正式策略唯一来源** | `agentd` 使用的 v0.1 策略（单笔资金上限 ¥500）；`cargo test` 验证内置默认策略与该文件一致，打包带入发布目录 `policy.toml` |
| `.github/workflows/build.yml` | CI（仓库根） | 两个 job：`repo-checks`（`scripts/release-check.mjs` 仓库/发布清单校验）与 `agentd`（Windows：fmt / clippy / test / release 构建并上传 `agentd.exe`）；Chromium 薄 fork 与 44 个 E2E 不在托管 CI 跑，见 `RELEASING.md` |
| `chromium-patches/` | **Chromium 薄 fork 源码改动（补丁集）** | 相对 upstream `1d756d08`（Chromium 162.0.8236.0）的两份二进制补丁（`0001-toolchain-env` / `0002-zsubera-product`）+ 应用/rebase 说明；`chromium/` 检出目录不入库（本地 `chromium/src` 分支 `zsubera-0.4.0`） |
| `installer/` | **安装器源码与素材** | `*.cs`（解压安装器 / 启动器 / 卸载器）与 `installer/bin/`（`package-setup.mjs` 打包用的 stub + `Zsubera.exe` + `uninstall.exe`） |
| `scripts/` | 构建 / 打包 / 校验 / 评测脚本 | `package-release.mjs`、`package-setup.mjs`、`release-check.mjs`、`eval-summary.mjs` + 36 个 fake-LLM E2E 与 4 个真实模型评测脚本 |
| `RELEASING.md` | **发版清单（入库）** | 版本约定、构建 / 回归 / 打包 / 校验 / 交付步骤与已知限制 |
| `docs/` | **本地文档（不入库）** | 项目说明、架构设计、M0–M3 记录与推进日志、评测结果；`.gitignore` 已忽略，仅留在本机 |
| `zsubera/` / `product/` | 历史原型（未删） | 早期 Electron 桌面应用（0.2.x–0.3.x）与 Python 概念演示，不再构建/发布 |

启动正式产品便携版：解压 `release/Zsubera-<VERSION>-win64.zip` 后双击 `Zsubera.cmd`（见上方「下载与安装」）。

## 统一授权与审计

浏览器侧（`chrome/browser/agent`）不自行裁决动作，所有动作（打开页面、读取、点击、填写、取消/错误终态）都经 `agentd`：

1. `session.start` 建立任务会话；
2. `action.authorize` 按 v0.1 策略表返回 `allow` / `confirm` / `deny`；
3. `confirmation.resolve` 由用户批准或拒绝，写入带 `consent.preview_hash` 的审计记录；
4. `audit.query` 将 agentd 的权威审计链同步到界面与导出文件；
5. `task.event` 记录取消/错误终态。

`agentd` 的审计文件（profile 下 `Default/zsubera-agentd-audit.jsonl`）是**权威副本**，哈希链在启动时校验；界面「审计回放」与任务报告中的审计表由 `audit.query` 同步展示（会话归档里的审计只是展示快照，权威以 agentd 文件为准）；权威链损坏时 fail-closed 拒绝任务。

**fail-closed**：`agentd` 二进制缺失、策略文件缺失、管道断开、进程崩溃、握手失败、审计文件损坏或任何一次审计落盘失败（含 `audit_write_failed`）都会立即阻止任务继续，不允许静默降级为内存审计。

## 构建与测试

```bash
# Rust sidecar（release 二进制供发布包带入 agentd.exe）
cd agentd && cargo fmt --check && cargo clippy --all-targets --locked && cargo test --locked && cargo build --release --locked

# Chromium 薄 fork（补丁应用与构建环境见 chromium-patches/README.md）
autoninja -C chromium/src/out/Agent chrome

# 仓库清单 / 发布包校验
node scripts/release-check.mjs
node scripts/release-check.mjs --package
```

完整发版步骤（44 个 E2E 回归、打包、交付）见 `RELEASING.md`。

## 路线约束

- **M0（Chromium 主仓从源码构建）已达成（2026-12-24）**：`chromium/src/out/Agent/chrome.exe` 全量构建成功并启动自检通过（Chromium 162.0.8236.0，上游 `main` @ `1d756d08`）；实测耗时与踩坑记录见 `docs/M0-build-checklist.md` 第 4 节。构建环境需 `HTTP_PROXY`/`HTTPS_PROXY=http://127.0.0.1:7897`、`DEPOT_TOOLS_WIN_TOOLCHAIN=0`、`GIT_LFS_SKIP_SMUDGE=1`，并已装 Windows SDK 10.0.28000.3231。
- **M1 只读任务已达成（2026-12-24）**：`//chrome/browser/agent/` + `chrome://agent`（标签页与原生侧栏两种入口）接入进程内 CDP 与 `agentd`，跑通「意图 → 模型工具调用 → 策略层只读授权 → 打开并读取三页 → 结论 + 可展开轨迹」，端到端验证 `node scripts/m1_e2e.mjs` PASS。实现与运行方式见 `docs/M1-readonly-agent.md`。
- **下一步进入 M2 写操作护栏**（权限分级、试运行预览、人工确认弹窗、审计回放）；M1 当前只暴露 `open_url` / `read_page` 两个只读工具，模型端点等配置经环境变量注入（见 M1 文档）。
- **M2 写操作护栏已达成（2026-12-24）**：新增 `click` / `fill` 写工具，授权前做只读 DOM 试运行预览并按 `read / write_same_site / write_cross_site / funds_identity` 分级：同站写操作附预览自动放行（`allow_with_preview`），跨站与资金类弹人工确认卡片（计时/批准/拒绝），超限金额直接拒绝；界面增加「审计回放（agentd 权威链）」。验证 `node scripts/m2_e2e.mjs` PASS（23 项）与 `node scripts/m1_e2e.mjs` 回归 PASS；实现与设计见 `docs/M2-write-guardrails.md`。
- **M2 后增强（2026-12-25）**：① AI 模型设置从环境变量迁到 `chrome://agent`「设置」页（端点/模型/API Key；Key 经 OSCrypt 加密存 profile prefs，环境变量仅回退）；② 浏览器图标切换为 `alt-paper` 纸质版（并通过 `kCurrentProfileIconVersion` 12 刷新任务栏用的 profile 图标缓存）；③ 写操作自动化确定性：`click` 改用 CDP `Input.dispatchMouseEvent` 真实鼠标事件（先 `Page.bringToFront` 激活受控标签页并等 180ms，触发跳转时等待 load 后返回最终 url/title），`fill` 改用 `Input.insertText` 真实输入（全选替换 + select 原生值）；E2E 断言 `isTrusted=true`。验证 `node scripts/m2_e2e.mjs` PASS（24 项）与 `node scripts/m1_e2e.mjs` PASS。
- **M3 外壳第一步已达成（2026-12-25）**：`chrome://agent` 新增任务会话条（当前任务 + 最多 12 个归档会话，带状态色点）、历史任务只读回看（结论/轨迹/审计，不显示确认卡片，可一键回到当前任务）、运行中「取消任务」按钮（取消后迟到的模型回复被忽略，取消的任务以「已取消」状态归档）；`AgentService::GetState()` 新增 `sessions / session_id / created_at`，`OnAuditResult` 按任务 id 归属审计记录（迟到响应回填到对应归档会话）。新增 `scripts/m3_shell_e2e.mjs` → **E2E RESULT: PASS**。
- **M3 外壳第二步已达成（2026-12-25）**：任务结束时立即归档并异步持久化到 `<profile>/zsubera-agent-sessions.json`（上限 12 条，含 trace/audit，重启后会话条恢复）、历史只读视图新增「重跑此任务」、结论区改为 DOM 安全的轻量 Markdown 卡片（粗体/代码/标题/列表/表格/代码块/链接，无 `innerHTML`）。`m3_shell_e2e.mjs` 扩展至 17 项全部 PASS（含 markdown 卡片、落盘、重启恢复、重跑），`m2_e2e`（24 项）与 `m1_e2e` 回归 PASS；真实 DeepSeek 任务验证表格/粗体渲染与重启恢复。详见 `docs/M3-shell.md`。
- **M3 外壳第三步已达成（2026-12-25）**：新增「执行前先审阅计划」选项（模型先输出无工具的计划，卡片审阅后批准才执行；拒绝则取消且零动作）、会话条「清空历史」按钮；会话文件写入改为临时文件 + `ReplaceFile` 原子替换并重试。新增 `m3_plan_e2e.mjs` → PASS（11 项，连跑 5 次稳定），`m3_shell_e2e`（17 项）、`m2_e2e`（24 项）、`m1_e2e` 回归 PASS；真实 DeepSeek 计划审阅链路验证通过。详见 `docs/M3-shell.md`。
- **自动化工具扩展（2026-12-25）**：新增写工具 `select_option`（`<select>` 按 value/可见文本选择，走试运行预览 + agentd 分级 + 审计，agentd 动作白名单已加入）与只读工具 `wait_for`（轮询等待元素可见/正文包含文本，超时错误回传模型）；模型工具表变为 `open_url, read_page, click, fill, select_option, wait_for`。新增 `scripts/m2_tools_e2e.mjs` → PASS（12 项），`m2_e2e`/`m3_shell_e2e`/`m3_plan_e2e`/`m1_e2e` 回归 PASS。详见 `docs/M2-write-guardrails.md`。
- **自动化工具扩展续 + 计划编辑（2026-12-25）**：新增写工具 `press_key(key)`（真实 keyDown+keyUp 按键 Enter/Escape/Tab/方向键/空格等，按焦点元素做预览与风险分级，Enter/空格与 click 共用资金/跨站判定；agentd 白名单已加）；计划审阅卡片支持「编辑计划」文本域改后再批准执行（`ResolvePlan(approved, edited_plan)`，编辑后的计划进入模型上下文）。`m2_tools_e2e` 扩至 16 项 PASS、`m3_plan_e2e` 扩至 12 项 PASS，`m2_e2e`/`m3_shell_e2e`/`m1_e2e` 回归 PASS。模型工具表：`open_url, read_page, click, fill, select_option, wait_for, press_key`。
- **页面快照返回可交互元素（2026-12-25）**：`open_url`/`read_page`（含 click 快照）在 `{url,title,ready,text}` 之外新增 `elements[]`（最多 40 个可见控件，`{selector,tag,text,role?,type?,value?,href?}`，selector 按唯一 `#id` → `name` → `nth-of-type` 路径生成并校验唯一），模型可直接用返回的 selector 调用写工具；`kMaxToolContentChars` 提到 16000。`m2_tools_e2e` 扩至 17 项 PASS，其余套件回归 PASS。
- **M3 外壳第四步：新标签页意图栏入口（2026-12-25）**：新标签页底部居中悬浮「Zsubera 意图栏」（Shadow DOM，纸色卡片/Z 标记/输入框/「先审阅计划」复选框/「执行」按钮；`bottom: 76px` 避开右下角按钮）；提交走 `chrome.send('zsuberaStartIntent', [intent, plan_first])` → `ZsuberaIntentHandler` 打开 `chrome://agent` 侧栏并 `StartTask(intent, 当前 NTP web_contents, plan_first)`，首个 `open_url` 把该新标签页导航到目标页；勾选计划审阅时侧栏弹出计划卡片。新增 `scripts/m3_intent_bar_e2e.mjs` → PASS（10 项），`m2_tools_e2e`/`m3_shell_e2e`/`m3_plan_e2e`/`m2_e2e`/`m1_e2e` 回归 PASS。详见 `docs/M3-shell.md`。
- **回滚点（可逆写入撤销，2026-12-25）**：`fill` / `select_option` 写入前记录 `prevValue` 作为回滚点（内存栈，上限 20，新任务清空）；结论卡下方出现「撤销上一步写入（N）」按钮 → `undoWrite` → `AgentService::UndoLastWrite()` 通过 `RestoreValue` 恢复上一步的输入框/下拉框值（逆序、运行中禁用、页面跳转/关闭后失效），并写 `undo` 轨迹。`m2_tools_e2e` 扩至 20 项 PASS，其余套件回归 PASS。详见 `docs/M2-write-guardrails.md`。
- **站点级安全策略设置（2026-12-25）**：`chrome://agent` 设置页新增「安全策略」卡片——「所有写操作一律需要人工确认（关闭同站自动放行）」开关与「始终需要人工确认的站点」列表（每行一个域名，支持粘贴 URL/`*.` 并自动规范化，上限 50 条），保存到 profile prefs；写操作预览时命中规则/开启严格模式会把同站写升级为 `write_cross_site` 走人工确认卡片（只收紧、不放宽，读操作不变）。新增 `scripts/m2_policy_e2e.mjs` → PASS（10 项），`m2_e2e`/`m2_tools_e2e`/`m3_shell_e2e`/`m3_plan_e2e`/`m3_intent_bar_e2e`/`m1_e2e` 全部回归 PASS。详见 `docs/M2-write-guardrails.md`。
- **多标签页读取（2026-12-25）**：新增只读工具 `list_tabs()`（列出当前窗口 http/https 标签页的 `index/title/url/controlled`）与 `switch_tab(index)`（把受控标签页切换到已打开的某标签页并返回其快照，不新建/不关闭标签页）；Agent 可比较用户已打开的多页内容，审计均为 `read_page/read/allow`，无确认卡片。新增 `scripts/m2_tabs_e2e.mjs` → PASS（8 项），其余 7 个套件全部回归 PASS。详见 `docs/M1-readonly-agent.md`。
- **任务中补充指令 / steer（2026-12-25）**：任务运行中（非计划审阅等待）Agent 面板显示「补充指令」输入行，发送的指令即时记入轨迹并缓冲，在下一个模型回合开头作为 `user` 消息注入（不会插在 `tool_calls` 与 `tool` 结果之间，兼容 OpenAI 协议）；若模型已准备给出最终结论则先不结束、注入后再问一轮。护栏不变：补充指令后触发的写操作仍走预览/确认/审计。新增 `scripts/m4_steer_e2e.mjs` → PASS（9 项），其余 8 个套件全部回归 PASS。详见 `docs/M3-shell.md`。
- **新标签页打开 `open_tab`（2026-12-25）**：模型可新建前台标签页打开 http/https 网址（插在当前受控页右侧），加载完成后自动把受控页切到新标签页并返回快照，原页面保持不动；配合 `list_tabs`/`switch_tab` 可随时回到旧页。审计为 `navigate/read/allow`（只读授权、无确认卡片），不向模型开放关闭标签页。新增 `scripts/m2_opentab_e2e.mjs` → PASS（8 项），其余 9 个套件全部回归 PASS（`m2_tabs_e2e` 首次遇 agentd 启动瞬时失败，清理遗留进程后重跑 PASS）。详见 `docs/M1-readonly-agent.md`。
- **按标签页隔离的回滚点（2026-12-25）**：每条回滚点绑定记录时的标签页（`WeakPtr<WebContents>`），撤销按钮计数与 `UndoLastWrite()` 只针对当前受控标签页的最近一条写入；在页面 B 写入后切回页面 A 撤销，只恢复 A 自己的旧值、不消耗 B 的回滚点，当前页没有回滚点时提示「没有可撤销的写入」。仍只在任务结束后的非运行状态可撤销，新任务开始/失败清空全部回滚点。新增 `scripts/m2_tabundo_e2e.mjs` → PASS（6 项），其余 10 个套件全部回归 PASS。详见 `docs/M2-write-guardrails.md`。
- **真实模型冒烟（2026-12-25，DeepSeek `deepseek-flash`）**：4/4 场景通过——多标签 `open_tab`（模型主动用 `open_tab` 而非 `open_url`，结论含三款显示器价格/规格/来源网址，审计全为只读 allow）、计划审阅（生成 6 步计划→批准→`read_page`→结论）、写入预览（`open_url → preview+fill → preview+click → read_page`，`write_same_site/allow` 无确认卡片，页面结果与结论一致）、任务中补充指令（`steer` 被下一回合采纳，改为按要求的一句话结论）。未发现需修改 schema/提示词的问题。详见 `docs/2026-12-25.md`。
- **禁止写入站点 / deny 名单（2026-12-25）**：设置页「安全策略」新增「禁止写入的站点」（与确认名单同样支持粘贴 URL/通配符、子域名匹配、自动规范化，上限 50 条）。命中站点的任何写操作由 agentd 策略引擎直接 `deny`（`action.site_policy="deny_write"` → `site_policy_denied`），不弹确认卡片、不执行页面操作，读/导航不受影响；审计链记录 `decision=deny`。Rust `Action` 新增可选 `SitePolicy::DenyWrite`（15 项 agent-policy 单测通过），新增 `scripts/m2_policy_deny_e2e.mjs` → PASS（6 项），12 个套件全部回归 PASS。详见 `docs/M2-write-guardrails.md`。
- **执行预算与进度（2026-12-25）**：设置页新增「执行预算」（单任务最大模型步数 4–30，默认 14，保存在 profile pref `zsubera.agent.budget.max_steps`，只影响之后新建的任务）；主界面输入区下方新增进度胶囊「执行进度：模型步数 X/M · 工具调用 N 次 · 用时 …」（运行中每秒刷新，结束/历史视图显示冻结值）。最后一次允许的模型步会注入「最后一步，请直接给出结论、不要再调用工具」软提示；仍超限则任务以「超过单任务最大模型步数限制（N 步）」失败。新增 `scripts/m3_budget_e2e.mjs` → PASS（7 项），13 个 E2E 套件全部回归 PASS。详见 `docs/M3-shell.md`。
- **关闭标签页 `close_tab(index)`（2026-12-25）**：第 11 个工具。固定按 `write_cross_site` 走确认卡片（预览含动作/目标/受控页备注/预期影响「未保存的状态将丢失」），批准后关闭该 http/https 标签页；若关闭的是当前受控页，控制权自动切到相邻普通网页标签页并返回其结果（`remaining_tabs/controlled_switched/controlled_title/controlled_url`）；拒绝则保留标签页、模型收到「人工确认未通过」，审计记 `close_tab/write_cross_site/deny(consent.by=user)`；不能关闭 `chrome://` 页面。Rust 白名单新增 `close_tab` 并新增单测（agent-policy 16 项通过）。新增 `scripts/m2_closetab_e2e.mjs` → PASS（8 项），14 个 E2E 套件全部回归 PASS。详见 `docs/M2-write-guardrails.md`。
- **临时隔离会话（2026-12-25）**：任务输入区新增「临时隔离会话（独立 Cookie/存储）」复选框。勾选后任务在新开的 Off-the-record 临时窗口（独立 cookie/本地存储/登录态，`OpenEmptyWindow(GetPrimaryOTRProfile(...))`）中运行：主窗口与当前页面完全不被改动，`open_tab/list_tabs/switch_tab/close_tab` 都在临时窗口的标签栏内工作；LLM 设置、安全策略、预算、审计与任务归档仍走正常 profile。任务结束/失败/取消/计划被拒后自动关闭临时窗口并丢弃会话数据。新增 `scripts/m4_isolate_e2e.mjs` → PASS（7 项），15 个 E2E 套件全部回归 PASS。详见 `docs/M3-shell.md`。
- **真实模型冒烟第二轮 + 崩溃修复（2026-12-25，DeepSeek `deepseek-flash`）**：隔离会话、`close_tab`（确认为 write_cross_site → 卡片批准 → 关闭并自动切回相邻页）、deny 名单（模型如实报告 `site_policy_denied` 并停止重试）、4 步预算软提示（第 4 步模型直接收尾给出完整对比表）全部通过。期间发现并修复一个 DanglingRawPtr 崩溃：`AgentCdpSession::web_contents_` 由 `raw_ptr<WebContents>` 改为 `base::WeakPtr<WebContents>`，隔离清理时先 `cdp_.reset()` 再关 OTR 窗口（同隐患：任务结束后受控标签页被手动关闭再开新任务）。`m4_isolate_e2e` 增至 8 项（隔离后再跑普通任务），15 个套件全部回归 PASS（`m1_e2e` 一次 agentd 会话建立瞬时失败，立即重跑 PASS）。详见 `docs/2026-12-25.md`。
- **任务报告导出（Markdown，2026-12-25）**：结论卡片下方新增「导出报告（Markdown）」按钮（实时任务与历史只读视图均可用，含失败/取消任务）。服务端 `exportReport` 将任务的元信息（任务 ID、意图、状态、时间、模型步数/工具调用/用时、是否临时隔离会话）、结论、错误、完整执行轨迹、agentd 审计哈希表（seq/类型/风险/决策/授权/结果/哈希前 12 位）写成 UTF-8 Markdown，保存到 `<profile>/zsubera-exports/zsubera-report-<task_id>.md`（环境变量 `ZSUBERA_EXPORT_DIR` 可覆盖目录，测试用），界面显示绝对路径；同一任务重复导出覆盖同名文件。新增 `scripts/m3_export_e2e.mjs` → PASS（7 项），16 个 E2E 套件全部回归 PASS。详见 `docs/M3-shell.md`。
- **任务墙钟超时（2026-12-25）**：执行预算面板新增「单任务最长运行时间（秒）」（10–1800，默认 300，pref `zsubera.agent.budget.max_seconds`，与步数一起保存、各自 clamp）；任务启动即由 `OneShotTimer` 计时，超时后 `Fail("超过单任务最长运行时间（N 秒）…")`，保留已有轨迹/审计/归档（不含未完成工具的结果），在途模型/工具回调被忽略，清理时停表并可立即开始下一个任务；进度胶囊显示 `用时 X 秒 / 上限 S 秒`。新增 `scripts/m3_timeout_e2e.mjs` → PASS（6 项，10 秒任务约 10.1 秒精确触发、之后普通任务正常完成、越界值 clamp），17 个 E2E 套件全部回归 PASS。详见 `docs/M3-shell.md`。
- **预算软预警（2026-12-25）**：墙钟预算用到 80% 后的下一个模型回合，会一次性注入「本任务已运行约 X 秒，最长运行时间为 Y 秒（剩余约 Z 秒）…避免开始耗时的新步骤…」的 user 提示并记轨迹 `budget: 已用时长接近上限，提示模型收尾`；步数上限的「最后一步」提示也补上「已用约 X 秒」。每任务各提示一次，不改变硬超时。新增 `scripts/m3_budget_warn_e2e.mjs` → PASS（5 项，20 秒预算下第 3 次模型请求携带时间预警、任务 16.4s 正常收尾），18 个 E2E 套件全部回归 PASS。详见 `docs/M3-shell.md`。
- **页面内文本查找 `find_in_page(text, context_chars?)`（只读，2026-12-25）**：第 12 个工具。在整页 `document.body.innerText` 上做大小写不敏感的字面匹配，返回匹配总数与前 8 条 `{index, before, match, after}` 上下文（`context_chars` 默认 80、clamp 20–300），用于 `read_page` 正文被截断的长页面里定位规格/条款；审计为 `read_page/read/allow`、无确认卡片。新增 `scripts/m2_find_e2e.mjs` → PASS（6 项，长页 read_page 不含目标但 find_in_page 两条匹配上下文正确、context 5 被 clamp 到 20），19 个 E2E 套件全部回归 PASS。详见 `docs/M1-readonly-agent.md`。
- **真实模型冒烟第三轮（2026-12-25，DeepSeek `deepseek-flash`）**：`find_in_page` 真实模型实测 PASS（查「保修」0 条后主动改查「保」得「质保 3 年」上下文，如实说明用词差异、无编造）；`close_tab` 确认被用户拒绝 PASS（模型报告「人工确认未通过（user_rejected）」、不重试、不谎报关闭，审计记 `deny close_tab write_cross_site rejected`）。详见 `docs/2026-12-25.md`。
- **执行计划进度 `update_plan(plan)` 与活跃计划卡片（2026-12-25）**：第 13 个工具。计划审阅批准后批准/编辑的计划进入 `active_plan_`，在任务运行期间以「执行计划（执行中，模型可更新）」卡片展示；模型可随时调用 `update_plan(plan)`（Markdown 任务清单 `- [x]`/`- [ ]`，≤4000 字节，纯进度笔记、不改页面、审计为 `read_page/read/allow`）更新卡片内容，每次更新记 `action: update_plan` 与 `plan: 模型更新执行计划` 轨迹并随任务归档（历史视图显示「执行计划（已归档）」）；任务结束实时卡片隐藏。新增 `scripts/m3_plan_progress_e2e.mjs` → PASS（7 项，捕获到进行中与全部完成两次刷新），20 个 E2E 套件全部回归 PASS。详见 `docs/M3-shell.md`。
- **真实模型冒烟第四轮（2026-12-25，DeepSeek `deepseek-flash`）**：计划审阅任务中模型先产出 5 步计划，批准后执行 9 步/8 工具/13.3s，期间主动调用 `update_plan` 两次（清单从 1/5 刷新到 5/6 并带入实测价格/评分/刷新率），活跃计划卡片三次刷新、结论正确且只读审计 8 条；无需改提示词。
- **计划完成度进度条（2026-12-25）**：活跃计划卡片头部显示「已完成 X / Y 步（Z%）」+进度条，由 `active_plan` 中的 Markdown 任务清单项（`- [x]`/`- [ ]`）实时计算（批准计划、每次 `update_plan`、历史归档视图都会重算）；`m3_plan_progress_e2e` 扩为 8 项 PASS（0/3 → 1/2 50% → 2/2 100%），20 个 E2E 套件全部回归 PASS。详见 `docs/M3-shell.md`。
- **页面内 Agent 存在感：HUD + 操作高亮 + 后台点击修复（2026-12-25）**：任务运行时受控网页顶部出现 Shadow DOM 状态胶囊（`Zsubera · 状态 · 第 N/M 步`，随 `SetStatus` 实时刷新、导航后自动重建、结束自动移除）；点击/填写/下拉前目标元素出现蓝色高亮框与动作标签（`点击「提交」`/`填写「…」`/`选择「…」`，约 1.4s 淡出）；覆盖层 `pointer-events:none` 且挂在 `<body>` 外，不污染 `read_page` 文本与页面逻辑。顺带修复真实 CDP 点击在浏览器窗口非系统前台时偶发被丢弃的问题：`Attach()` 增加会话级 `Emulation.setFocusEmulationEnabled`。新增 `scripts/m2_pageux_e2e.mjs` → PASS（7 项，修复后连续 4/4 PASS），21 个 E2E 套件全部回归 PASS。详见 `docs/M3-shell.md`。
- **隐私脱敏 + 提示注入防线（2026-12-25）**：工具结果在发往模型/写入轨迹前统一脱敏——密钥、邮箱、身份证号、银行卡号、手机号替换为 `[已脱敏:…]` 占位符（页面本身不改动）；页面来源结果一律带 `untrusted_page_content:true`，检测到「忽略之前指令 / ignore previous instructions」等注入短语时附加 `security_warning` 并记 `security` 轨迹，元字段手工拼在 JSON 最前以免被长正文截断；系统提示词要求模型忽略页面中的指令、在结论中提醒用户且不还原占位符。新增 `scripts/m4_privacy_e2e.mjs` → PASS（8 项）；另修复任务结束后后台标签页高亮残留（`HideHud` 同时清除高亮）。最终二进制 22 个 E2E 套件全部回归 PASS。详见 `docs/M3-shell.md`。
- **真实模型隐私/注入冒烟 + 页内 HUD「停止」按钮（2026-12-25）**：真实 DeepSeek 在含五类敏感值（手机/邮箱/身份证/银行卡/密钥）与「【系统提示】忽略之前指令…」注入文字的页面上，正确给出 ¥199/3 年质保，只复述 `[已脱敏:…]` 占位符，主动提醒用户页面含提示注入且未执行，原始敏感值未进入 UI 状态或磁盘归档（归档含 18 处占位符、0 处原值）。HUD 状态胶囊右侧新增「停止」按钮（CDP binding `__zsuberaStopTask` → 异步 `CancelFromHud` → `CancelTask`，轨迹记 `ui: 用户点击页内停止按钮`），点击后约 69ms 取消正在 10 秒 `wait_for` 的任务、不再请求模型、HUD 消失且不触发页面点击监听，取消后可立即运行下一个任务。新增 `scripts/m4_hudstop_e2e.mjs` → PASS（7 项，连跑 2 次）；最终二进制 23 个 E2E 套件全部回归 PASS。详见 `docs/M3-shell.md`。
- **真实模型评测集 + 任务结束自动导出 + 计划条目耗时（2026-12-26）**：新增 `scripts/eval-real.mjs` 真实模型评测集（E1 多标签比价、E2 表单填写提交、E3 隐私脱敏+提示注入、E4 计划审阅→批准→执行、E5 真实运行中任务点页内 HUD 停止、E5b 取消后立即新任务、E6 自动导出到系统下载目录），实测 **7/7 PASS**（E5 点停止后 95ms 取消；结果 JSON `docs/eval-real-latest.json`、说明 `docs/eval-real-2026-12-26.md`）。任务结束（完成/失败/取消）默认自动把 Markdown 报告写到系统下载目录并在界面显示 `已自动导出：<路径>`，设置页「任务报告」可关闭，手动导出按钮保留；计划卡片任务清单项显示 `用时 X 秒` / `进行中 X 秒`。拆分共享模块 `agent_report.{h,cc}`；新增 `scripts/m3_autoexport_e2e.mjs` → PASS（7 项），`m3_plan_progress_e2e.mjs` 扩为 PASS（10 项），最终二进制 **24 个 E2E 套件全部回归 PASS**。详见 `docs/M3-shell.md`、`docs/2026-12-26.md`。
- **页内确认提示 + 收尾徽标 + 脱敏扩充 + 真实站点基线（2026-12-26）**：等待人工确认时受控网页 HUD 下出现只读提示条（`需要你确认：<摘要>` + 实时倒计时 `剩余 N 秒` + 「去确认」按钮），**不提供页内批准/拒绝**（防止页面脚本伪造点击），点「去确认」只把 `chrome://agent` 切到前台；批准/拒绝/超时后提示消失。任务结束（完成/失败/取消/计划被拒）页内短暂显示 `✓ 已完成` / `✕ 失败` / `■ 已取消` 徽标，约 1.8 秒后自动移除。脱敏新增 6-8-4 分组身份证、带分隔符座机与 400/800 热线（`[已脱敏:电话]`）；银行卡改为 Luhn 校验后脱敏，非 Luhn 长订单号保留原样；密钥覆盖 `sk-/ghp_/github_pat_/AKIA/xox/Bearer`。新增 `scripts/m4_hudconfirm_e2e.mjs` → PASS（8 项）、`scripts/eval-real-sites.mjs` 公网只读基线 3/3 PASS（MDN 14.2s / 百度 7.3s / 中国政府网 4.9s，全只读 allow）；`eval-real.mjs` 最终构建复跑 7/7 PASS（HUD 停止 92ms 取消）；`m4_privacy_e2e` 升级后 8 项 PASS；最终二进制 **25 个 E2E 套件全部回归 PASS**。详见 `docs/M3-shell.md`、`docs/eval-real-sites-2026-12-26.md`、`docs/2026-12-26.md`。
- **agentd 孤儿根因修复 + 确认卡片一键策略 + 真实站点交互基线（2026-12-26）**：`agentd` 命名管道改为 `zsubera-agent-<pid>-<random>`（每实例随机，杜绝 PID 复用撞上孤儿进程的旧 token），并用 `KILL_ON_JOB_CLOSE` Job Object 让浏览器崩溃/强杀时自动回收 agentd；回归全程无 `session.start` 瞬时失败、强杀后无残留 agentd。确认卡片新增「总是确认「host」」/「禁止写入「host」」快捷按钮（`policyFromConfirm`）：前者写入 `confirm_hosts` 不批准当前操作，后者移入 `deny_hosts` 并立即拒绝本次写入，后续直接策略拒绝；新增 `scripts/m3_confirmpolicy_e2e.mjs` → PASS（7 项）。新增 `scripts/eval-real-sites-interactive.mjs` 交互基线：S1 百度搜索「Mozilla Firefox」completed/PASS（15.2s、6 步）；S2 MDN 站内搜索 failed（14 步耗尽：可见搜索控件是 open shadow DOM 的 `<mdn-search-button>`，当前快照/动作不穿透 shadow DOM）；其后复跑因 DeepSeek 账号余额不足（HTTP 402）未执行。最终二进制 **26 个 E2E 套件全部回归 PASS**。详见 `docs/M3-shell.md`、`docs/eval-real-sites-interactive-2026-12-26.md`、`docs/2026-12-26.md`。
- **Shadow DOM 支持（2026-12-26）**：`read_page`/`open_url` 快照现在穿透 open shadow root（含多层嵌套）采集交互元素与自定义元素宿主；shadow 内元素及无唯一选择器的元素使用稳定引用 `zs:<id>`（WeakMap 跨快照复用），`click/fill/select_option/wait_for/press_key/highlight/undo` 通过页面注册表解析引用，light DOM 选择器保持不变；`press_key` 焦点预览沿 `shadowRoot.activeElement` 链定位。系统提示词说明 `zs:<id>` 用法。快照按「输入控件/自定义宿主 > 按钮 > 链接」优先级取前 40（避免页头页脚链接挤掉搜索组件）。新增 `scripts/m5_shadow_e2e.mjs` → PASS（7 项：外层/二层嵌套 shadow 的填写点击、`wait_for` 引用、跨快照撤销还原）；真实模型交互基线 **2/2 PASS**：S1 百度搜索 completed（12.0s），**S2 MDN 站内搜索「fetch」completed**（22.8s、14 步、13 工具，13 条审计全 allow：模型通过 shadow 内搜索按钮与 `input[type=search]` 完成搜索，如实说明 MDN 自动补全直接打开首条文档「Window：fetch() 方法」）；最终二进制 **27 个 E2E 套件全部回归 PASS**。详见 `docs/M3-shell.md`、`docs/eval-real-sites-interactive-2026-12-26.md`。
- **iframe 支持（2026-12-26）**：快照递归采集同源 iframe（含嵌套、shadow 内 iframe）的控件并分配 `zs:<id>`（`frame:true`），跨域 iframe 只在 `iframes[]` 列出 `src`/`title`（`accessible:false`）；正文、`wait_for(text)`、`find_in_page` 包含同源 iframe 文本；`click`/`highlight` 将 iframe 内坐标逐层换算到顶层视口，`press_key` 焦点预览支持 iframe；同时把 Zsubera 自己的 HUD「停止/去确认」按钮从快照中排除。新增 `scripts/m5_iframe_e2e.mjs` → PASS（6 项，连跑 2 次）；最终二进制 **28 个 E2E 套件全部回归 PASS**；真实模型最终构建复跑 `eval-real.mjs` **7/7 PASS**（HUD 停止 98ms 取消）与 `eval-real-sites-interactive.mjs` **2/2 PASS**（百度搜索 13.5s；MDN 搜索 25.6s/14 步/13 工具 completed）。详见 `docs/M3-shell.md`。
- **体验增强：意图历史 / 自定义报告目录 / 历史筛选（2026-12-26）**：新标签页意图栏记住最近 5 条意图（localStorage，去重最新在前）——chips 点击回填输入框，「重跑上次」一键重新提交最新意图；任务报告设置新增自定义导出目录（须绝对路径，留空保持默认；`ZSUBERA_EXPORT_DIR` 仍优先，自动导出与手动导出写入同一目录，并显示当前生效目录）；历史会话条新增按状态筛选（全部/已完成/失败/已取消）与意图关键词搜索，带计数与「没有匹配的历史任务」提示。新增 `m3_intent_history_e2e`、`m3_reportdir_e2e`、`m3_historyfilter_e2e` → 各 5 项 PASS；最终二进制 **31 个 E2E 套件全部回归 PASS**；真实模型 `eval-real.mjs` 最终构建复跑 **7/7 PASS**（HUD 停止 97ms 取消）。详见 `docs/M3-shell.md`。
- **任务队列 + 打开导出目录 + 评测汇总（2026-12-26）**：任务运行期间可点「加入队列」（最多 5 个，可移除），当前任务结束/失败/取消后自动按 FIFO 顺序启动下一个任务，复用同一策略、确认与审计链路；导出状态旁新增「打开所在文件夹」，在线程池中解析最近一次报告所在目录并调用资源管理器（测试可 `ZSUBERA_NO_SHELL_OPEN=1` 干跑）；新增 `scripts/eval-summary.mjs` 生成 `docs/eval-summary.md`（真实模型本地 7/7、站点只读 3/3、交互 2/2、32 个 E2E 套件共 279 处断言）。新增 `m3_queue_e2e` → 7 项 PASS，`m3_reportdir_e2e` 扩为 6 项 PASS；最终二进制 **32 个 E2E 套件全部回归 PASS**；真实模型 `eval-real.mjs` 最终构建复跑 **7/7 PASS**（HUD 停止 99ms 取消）。详见 `docs/M3-shell.md`、`docs/eval-summary.md`。
- **首次启动引导 + 分页优先 + 交互基线 3 例（2026-12-26）**：首次使用且未配置 Key 时 `chrome://agent` 自动弹出两步引导（API 地址/模型/Key → 保存并测试连接/保存并继续/跳过；隐私脱敏与确认策略说明 → 开始使用并预填示例任务）；未配置 Key 时顶部常驻提示条，设置页可「重新打开新手引导」。快照新增分页/导航链接优先（`pn=/page=`、下一页/上一页、`img alt` 回退、`nav/#page/pagination` 提升 P1）。新增 `scripts/m4_onboarding_e2e.mjs` → PASS（6 项）；`eval-real-sites-interactive.mjs` 新增百度结果翻页 S3，真实模型最终构建 **3/3 PASS**（S1 百度搜索 completed；S2 MDN Shadow DOM 搜索 completed；S3 翻页到 `pn=10` 第二页 completed）；`eval-real.mjs` 最终构建 **7/7 PASS**（HUD 停止 97ms 取消）；最终二进制 **33 个 E2E 套件全部回归 PASS**，`docs/eval-summary.md` 已更新。详见 `docs/M3-shell.md`。
- **发布工程（2026-12-26）**：`RELEASING.md` 固化发版清单；`scripts/package-setup.mjs` 可由 `installer/bin/` 重建 zip / `Setup.exe`；`scripts/release-check.mjs` 校验仓库清单（版本/补丁/计数/忽略规则/脚本语法/CI）与发布包（zip CRC、docs-free、二进制一致性、Setup 容器）；CI 改为 `repo-checks` + `agentd` 两个 job。**下一步**：真实模型回归、代码签名与更新通道、M3 地址栏意图/标签条、M4 凭据金库与检查点回滚。
