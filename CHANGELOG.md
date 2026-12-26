# Changelog

## 0.4.1 — 2026-12-26

### 上游 HTTP 402（余额不足）诊断与恢复
- 聊天请求收到上游 402 时改为可操作的错误提示：`模型请求失败: HTTP 402（上游账户余额不足或充值未到账：请确认充值已到账，且 API Key 与充值账号一致；到账后重试即可，无需重启）`（`agent_llm_client.cc` 的 `OnResponse`），不再只显示 `HTTP 402 (net::ERR_HTTP_RESPONSE_CODE_FAILURE)`。
- 「测试连接」成功文案补充「仅验证地址与鉴权，不校验账户余额」（DeepSeek `/models` 在余额为 0 时仍返回 200，此前会被误读为充值/配置已生效）；`/models` 返回 402 时明确提示「账户余额不足（充值到账后重试）」。
- 客户端对 402/余额不做任何缓存：每次 `Chat()` / `Plan()` / `TestConnection()` 都重新读取设置、解密密钥并请求上游；充值到账后同一窗口、同一配置重试即可成功，保存新 Key 后下一任务立即使用新 Key。
- 新增 `scripts/m7_llm402_e2e.mjs`（10 项断言）：测试连接 `/models` 200 与 402 文案、聊天 402 的余额/到账/Key 归属指引、上游恢复后同窗口不重启任务成功（同一 Key 被再次使用、无 402 残留）、更换并保存新 API Key 后下一任务立即生效。
- 回归：fake-LLM **37 个 E2E 套件 / 319 处断言全部 PASS**；真实 DeepSeek 账户充值到账（3.30 CNY）后，用已保存 Key 实测 `/user/balance` 可用、`/chat/completions` HTTP 200、Zsubera 客户端任务完成（结论「复测通过」）。

## 0.4.0 — Chromium 内核版（2026-12-26）

Zsubera 从 Electron 原型（0.3.x）迁移为 Chromium 薄 fork 的 AI 浏览器，本版本为首个可分发构建。

### 0.4.0 修订构建（2026-12-26）
- 恢复浏览器基本功能主菜单（见下节），修复 `action_app_menu_manager.cc` lambda 漏捕获 `this` 的编译错误；重编并重打 zip / Setup.exe，发布包已覆盖更新。
- 修复新标签页意图栏提交任务时浏览器崩溃：`ZsuberaIntentHandler::HandleStartIntent` 仍调用已注销的 `SidePanelUI::Show(kZsuberaAgent)` 触发 `NOTREACHED()`，改为 `ZsuberaAgentSidePanelCoordinator::Show()` 显示悬浮面板。
- 修复新标签页品牌显示（深色主题下 logo 变纯白方块且字标被截断）：`logo.css` 不再用单色 mask（`mask-image`）渲染多色 logo，深色/自定义 logo 色时改用浅色字标专用 SVG（纸感方块 + 墨色 Z + 青色块 + 浅色 "Zsubera"）；logo 画布由 272 加宽到 320 并调整字标字号，完整显示不截断；`chromium_strings_zh-CN.xtb` 补充 `IDS_NTP_CUSTOMIZE_BUTTON_LABEL` 中文「自定义 Zsubera」；`app.css` 与意图栏字体栈补 `Microsoft YaHei UI / Microsoft YaHei / PingFang SC` 中文回退（Windows 不再回退宋体）。
- 新标签页输入框收敛为两个（地址栏 + 页面内意图栏）：隐藏 NTP 原生搜索框（`app.css` 保留 `#searchboxContainer` 占位并隐藏 realbox/composebox），`zsubera_intent_bar.ts` 在运行时把意图栏定位到原搜索框的矩形（`alignToSearchbox`，resize/1s 重对齐，找不到时回退底部）；地址栏占位不再出现 Google（`omnibox_placeholder_util.cc` 固定传入 "Zsubera" →「在 Zsubera 中搜索，或输入网址」，`generated_resources_zh-CN.xtb` 其余含 Google 的占位译文同步改为通用/Zsubera 文案）。
- 修复意图栏快速连续提交可能丢任务：`ZsuberaIntentHandler` 在上一次任务仍收尾（`AgentService::IsRunning()`）时保存最新意图并每 250ms 重试，空闲后自动 `StartTask`（最多约 10 秒）；`m3_intent_history_e2e` 连续 6 次 PASS。
- 修复 SPA（hash / History API 路由）点击后快照过早：`click` 在 settle 后不再直接快照，先用轻量探针比较点击前后的 URL 与正文长度——URL 变化但没有文档加载时（如金铲铲官网 `#/news/<id>` 公告页、列表页通常 900ms 后异步渲染新视图）进入 `kWaitingSpa` 轮询（每 250ms，连续 4 次正文稳定且与点击前不同才算完成，6s 超时兜底；锚点跳转正文不变则稳定 4 次后提前返回），避免把旧页/「加载中」正文当作新页面返回给模型。
- `click` 工具结果新增 `page_text`（渲染后的页面正文，前 1500 字节，UTF-8 边界截断），模型点开链接（含 SPA 公告）后无需再 `read_page` 即可看到标题/日期/正文；`text` 仍为被点击元素文本。
- 系统提示词新增「最新」任务规则：先核对列表/标题里的日期或版本号、打开日期最新的那一条并以页面标题与日期确认；不要用旧条目的「对比」代替打开最新条目，若只读了旧页面必须说明尚未打开最新条目。
- 新增 `scripts/m7_spa_e2e.mjs`（本地 hash 路由 SPA，点击 900ms 后渲染）5 项断言：click 结果 `navigated=true`、`page_text` 已含渲染后的新公告且不含旧公告、结论正确、页面路由与正文一致；连续 2 次 PASS。
- 修复 `chrome://agent` 会话条（历史任务 chips）在窄面板中右侧被裁剪且无法滚动，并改为「单行 + 历史抽屉」：默认折叠为一行（live + 最近 1 条，最多 2 个 chip），新增 `#session-more` 按钮「历史 (N) ▾」；点击展开为纵向滚动列表（`max-height: 232px`，`flex-direction: column`），全部归档任务可见，每项显示意图 + 状态 + 时间（`chip-meta`，如「已完成 · 12/26 21:47」），配合下方搜索与状态筛选；再点「收起 ▴」恢复单行，选择任一任务或新任务渲染后自动收起；`#queue-list` 等其它 `.strip` 保持原横向滚动不变。
- 测试稳定性：`m3_autoexport_e2e` 第 1 个任务「等待自动导出」的超时从 6s 放宽到 12s（报告在后台线程异步写入，重负载下偶发超过 6s）；`m3_historyfilter_e2e` 扩至 **8 项**（新增：默认单行仅 2 个 chip 可见 + 「历史 (3) ▾」、展开后 3 项全可见带状态时间且纵向滚动容器、收起恢复单行）；全量 **36 个 fake-LLM E2E 套件 / 309 处断言全部 PASS**（`m3_intent_bar_e2e` 单次偶发超时、单跑 3 次均通过）；重打 zip / Setup.exe 并同步 `D:\Zsubera`。

### 主菜单精简（仅移除 Google/Chrome 专属项，保留浏览器基本功能）
- 三点主菜单按 Zsubera 产品结构重建，首块为「AI 助手 / 打开新的标签页 / 打开新的窗口 / 无痕窗口」，保留全部浏览器基本功能入口：
  - 密码和自动填充（密码管理器 / 付款方式 / 联系人）；
  - 历史记录、下载内容、清除浏览数据；
  - 书签和清单（本标签页/全部标签页加书签、书签栏、书签管理器、导入设置、阅读清单）；
  - 已保存的标签页组与新建标签页组；
  - 扩展程序中的「管理扩展」（不放 Chrome 网上应用店推广入口）；
  - 工具和操作：缩放 / 全屏、打印、保存网页、查找与剪切/复制/粘贴、开发者工具（任务管理器 / DevTools）；
  - 底部：关于 Zsubera / 退出 / 设置。
- 仅移除 Google/Chrome 专属或推广项：菜单顶部「搜索 Chrome 功能和操作」搜索栏、扩展安装提示等通知条、「Your Zsubera」个人资料/同步入口、翻译、使用图片搜索（Lens）、投放/保存和分享、Chrome 网上应用店入口。
- 页面不再弹出「Google API keys are missing…」信息栏；「关于 Zsubera」中文化；地址栏、标签条、书签栏、下载、历史、Ctrl+F / Ctrl+P / DevTools 等常规浏览能力均保持原样。

### 悬浮 AI 面板（目标页面完整展示）
- Agent UI 不再停靠侧边栏挤压页面：改为覆盖在网页内容区右下方的悬浮面板（约 440px 宽、圆角描边卡片），页面始终保持完整宽度（实测打开面板前后 `innerWidth` 不变，1386 → 1386）；工具栏 Z 按钮切换显示/隐藏悬浮面板，旧的侧边栏注册与回退已移除。
- 从悬浮面板点击「开始任务」后，面板自动收起，目标页面完整可见并由页内 HUD 显示进度；需要审批时点击 HUD「去确认」或工具栏按钮重新唤出面板（结果、确认卡片、计划都在面板中）。
- 悬浮面板的 `chrome://agent` WebContents 已绑定所属浏览器窗口，任务目标页查找、去确认、悬浮面板打开等与标签页版行为一致。
- 执行轨迹与审计回放改为默认折叠的「按需展开」条目（显示条数，点击标题才展开明细），不再一股脑平铺全部过程；任务结束后页面不跳转、不打断阅读。新增 `m6_overlay_e2e` 10 项断言。

### 跨任务上下文记忆
- 任务完成后自动归档意图与结论；用户再发补充任务（如「把刚才最便宜的那款加购」）时，系统提示词会附带最近最多 3 条已完成任务的「任务意图 + 结论」参考上下文，模型据此承接上文，不必重做已完成的步骤；轨迹中出现「带入最近任务上下文」记录。
- 记忆仅来自本机历史会话（已脱敏的结论），明文声明为参考数据而非新指令；「清空历史」立即清除记忆；临时隔离会话（OTR）不读取也不写入记忆。新增 `m3_memory_e2e` 5 项断言。

### AI 工具栏入口常驻
- Zsubera Agent 工具栏按钮改为不可取消固定：右键菜单不再出现固定/取消固定（仅保留「自定义工具栏」），`PinnedToolbarActionsModel` 拒绝任何取消固定请求（菜单、快捷键、同步、偏好篡改），并在启动时自动修复被旧版本取消固定的偏好；Views 与 WebUI 两种工具栏均常驻显示，点击打开/收起悬浮 AI 面板。

### 界面改版（卡片化）
- 重做 `chrome://agent` 整体样式：吸顶毛玻璃标题栏（品牌 Z 标 + 分段式任务/设置标签，窄屏自动收起次要操作）；任务输入区改为独立卡片（标题+副标题、圆角输入框、主按钮实心强调色、状态胶囊、选项 chip 选中高亮）。
- 会话条/搜索筛选、确认/计划/执行中计划/结论卡片统一为圆角卡片（确认卡加强调左边框，步骤进度条与耗时徽标）；执行轨迹与审计改为紧凑徽标卡片（无默认序号，按类型着色）；新手引导遮罩适配窄面板。

### 核心能力
- 进程内 CDP Agent：`open_url` / `read_page` / `find_in_page` / `click` / `fill` / `select_option` / `wait_for` / `press_key` / `list_tabs` / `switch_tab` / `open_tab` / `close_tab` / `update_plan`，支持 Open Shadow DOM（含嵌套，`zs:<id>` 稳定引用）与同源 iframe（含嵌套、坐标换算、正文/查找/等待文本）。
- 快照元素优先级：输入控件/自定义宿主 > 按钮 > 链接；分页与导航链接（`pn=`/`page=`/下一页/上一页/`img alt`）提升到按钮同级。
- 安全与隐私：agentd（Rust）哈希链审计与策略判定；写操作预览/人工确认/跨站与关标签页确认/资金上限；站点 `confirm_hosts`/`deny_hosts` 与确认卡片一键「总是确认 / 禁止写入」；发往模型的工具结果统一脱敏（密钥/邮箱/身份证/银行卡 Luhn 校验/手机号/座机/400 热线）；页面不可信数据标记与提示注入检测。
- 页面体验：页内 HUD（状态胶囊、停止按钮、只读确认提示条+倒计时+「去确认」、收尾状态徽标 ✓/✕/■）、操作高亮。
- 会话体验：计划审阅与耗时统计、任务中 steer、临时隔离会话（OTR）、执行预算/超时/预警、历史会话筛选与搜索、任务队列（运行中入队、结束后自动接续）、NTP 意图栏（最近意图 chips + 重跑上次）、两步首次启动引导。
- 报告与导出：任务结束自动/手动导出 Markdown 报告（含轨迹与审计表），自定义导出目录、打开所在文件夹。
- 真实模型评测：`eval-real.mjs`（7 例本地）、`eval-real-sites*.mjs`（公网只读 3 例 + 交互 3 例）、`eval-summary.mjs` 汇总；fake-LLM E2E 33 个套件、285 处断言。

### 修复与稳定性
- agentd 命名管道加入随机后缀 + Job Object 回收，修复强杀后孤儿进程/ PID 复用导致的 `session.start` 瞬时 token 失败。
- 修复 Shadow DOM 控件（如 MDN 搜索）不可见、HUD 按钮泄漏进快照、iframe 内点击坐标偏移、UI 线程阻塞性 IO 崩溃等问题。

### 已知限制
- 仅支持 open shadow root 与同源 iframe；跨域 iframe 只列元数据。
- 任务队列/意图历史筛选保存在页面会话内，不跨刷新持久化；意图历史仅存文本、最多 5 条。
- 打包版使用便携目录 `UserData`（随包目录），首次启动需在引导中配置模型 API Key。
