# Zsubera Chromium 薄 fork 补丁集（0.4.0 / 0.4.1 / 0.5.1 / 0.5.5 / 0.6.0 / 0.6.1 / 0.7.0 / 0.8.0 / 0.9.0 / 0.10.0 / 0.11.0 / 0.12.0 / 0.13.0 / 0.14.0）

本目录保存 Zsubera 相对 Chromium 上游的全部源码改动，便于重建与升级上游时 rebase。
`chromium/` 检出目录不入 git（见主仓 `.gitignore`），源码改动以本目录十四份补丁为准；
本地 `chromium/src` 仓库另有对应分支 `zsubera-0.4.0` 与 `zsubera-0.5.1` 可供 `git format-patch` / `git cherry-pick`。

## 基线

| 项 | 值 |
|---|---|
| Chromium 版本 | `162.0.8236.0`（`--version` 实测） |
| upstream 基线 | `main` @ `1d756d086f0e13f96525a8d781545190752cda09`（`refs/heads/main@{#1781327}`，2026-12-23 检出） |
| 0.4.x 分支与提交 | `chromium/src` 分支 `zsubera-0.4.0`，提交 `7e3ba7baa97602e9a2a073df378c190d3a10b241`（0.4.0 实现 + 0.4.1 的 402 文案/测试连接说明；父提交即基线） |
| 0.5.1 分支与提交 | `chromium/src` 分支 `zsubera-0.5.1`，提交 `1fddc4f42fe490f1dbfa164d11e774473d4853ae`（父提交为 `7e3ba7baa9760`，即 0.4.1；增量补丁 `0003`） |
| 汇总 | 相对上游 `1d756d08` 共 **90 个文件，+16771 / -772**（含图标等二进制）；其中 0.4.x 为 88 文件（+14792 / -770），0.5.1 为对其中 17 个文件的增量（+2025 / -48） |

## 补丁清单

| 补丁 | 范围 | 内容 |
|---|---|---|
| `0001-toolchain-env.patch` | 1 个文件，+8 | 工具链适配：`ui/gfx/color_space_win.cc` 为 Windows SDK 10.0.28000.3231 新增的 `DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P3`（P3/GAMMA22/FULL）与 `..._G22EXT_NONE_P709`（返回空 ColorSpace）补 switch 分支，消除 `-Werror,-Wswitch` |
| `0002-zsubera-product.patch` | 87 个文件，+14784 / -770（含二进制） | 0.4.x 产品改动，见下 |
| `0003-zsubera-0.5.1.patch` | 17 个文件，+2025 / -48 | 0.4.2–0.5.1 增量产品改动，见下（相对 `7e3ba7baa9760` 的差量，按序应用在 `0002` 之后） |
| `0004-zsubera-0.5.5.patch` | 14 个文件，+1112 / -46 | 0.5.2–0.5.5 增量产品改动：upload/download 工具与下载卡片、验证码/登录墙人工接管、扩展治理开关、慢加载页面 DOMContentLoaded 导航完成与超时快照回退、凭据金库异步检查修复、版本常量与工具链环境修复（相对 `1fddc4f42fe49`） |
| `0005-zsubera-0.6.0.patch` | 5 个文件，+383 / -31 | 0.6.0 增量：结构化提取工具 extract_table/extract_links（schema、提示词、只读授权、提示注入扫描）、hover 先 Page.bringToFront + 180ms 再 mouseMoved、版本常量 0.6.0（相对 `06f513ba3cd70`） |
| `0006-zsubera-0.6.1.patch` | 3 个文件，+164 / -76 | 0.6.1 增量：hover 等待菜单过渡、click 激活后重新解析目标坐标并拒绝盲点隐藏目标、`__zsResolve` 多匹配优先可见节点、instant 滚动、版本常量 0.6.1（相对 `a800e5d5442f2`） |
| `0007-zsubera-0.7.0.patch` | 9 个文件，+505 / -6 | 0.7.0 增量：网页右键菜单「问 Zsubera：基于所选文字… / 让 Zsubera 处理此页面…」（`render_view_context_menu.cc`，本地命令 ID 48810）、`AgentService::SetAskContext/ClearAskContext` 与 `GetState().ask{seq,selection,title,url}`、`AskAgentWithContext`、WebUI 消息 `askCurrentPage/clearAskContext`、面板引用卡片（徽标/来源/引文/快捷指令/移除）与意图组装（明确标注引文为不可信网页数据）、版本常量 0.7.0（相对 `d08a72ed1a7fc`） |
| `0014-zsubera-0.14.0.patch` | 7 个文件，+389 / -10 | 0.14.0 增量：站点记忆管理增强 + 后台任务排队——`AgentService::UpdateSiteNote`（编辑既有笔记文本，来源不变，校验非空/≤300 字节，同来源重复文本拒绝，落盘并通知）与 `RememberConclusionForTarget`（一键「把结论记到当前站点」：把最近完成任务结论空白折叠后截 280 字节，按受控页来源写入站点记忆；运行中/隔离/无痕/无 http(s) 页面/无结论分别拒绝），WebUI 消息 `updateSiteNote` 与 `rememberConclusion`（均回 `site-note-result`，后者带 `origin`）；面板：站点记忆行新增 `#site-notes-filter` 按来源筛选（来源多于 1 个时显示，选项含计数）、`#site-note-status` 状态、`#site-note-editor` 行内编辑器（点 chip 预填、保存/取消、空值提示）；结论卡片下新增「把结论记到当前站点」行（仅实时视图且有结论且非运行中显示）；后台任务排队（仅面板侧）：`#background-card` 新增 `#bg-queue-row/#bg-queue/#bg-queue-clear`，后台运行中点击「后台运行」改为把组合后的意图加入本地 `bgQueue`（最多 3 个，第 4 个提示「后台队列已满（最多 3 个）…」），显示「后台排队（N）：1. … 2. …」，后台运行从 true→false 时自动按序发出下一个 `startBackgroundTask`，「清空排队」清空；版本常量 0.14.0（相对 `bd72f46aacffc`） |
| `0015-zsubera-0.15.0.patch` | 7 个文件，+385 / -1 | 0.15.0 增量：崩溃/退出恢复——`AgentService` 运行中把手动任务快照写入 `<profile>/zsubera-agent-active-task.json`（intent/status/url/step/max_steps/tool_calls/trace_tail，正常结束写 `active:null`），启动时读取为 `GetState().interrupted`；`ContinueInterruptedTask(target,&error)` 以全新任务（新预算、不继承授权/确认）组合「继续上次未完成的任务：…」+ 中断说明与轨迹并调用 `StartTask`，`DismissInterruptedTask()` 清提示与日志；WebUI 新增 `continueInterruptedTask`/`dismissInterruptedTask`（回 `interrupted-result`）；面板新增 `#interrupted-banner` 横幅与「继续上次任务」/「忽略」按钮。基线 0.14.0 提交 `0be055b110879` |
| `0016-zsubera-0.16.0.patch` | 6 个文件，+273 / -63 | 0.16.0 增量：原生持久后台队列——`AgentService` 新增 `bg_queue_` 与 `zsubera-agent-bgqueue.json` 持久化、`StartBackgroundTask(..., int* queue_position)` 忙时入队（≤3，回 `background_queue`）、`StartNextQueuedBackgroundTask/MaybeStartNextQueuedBackground`（worker 结束/取消/标签页销毁/启动时自动接力，启动早期无窗口时 1 秒重试）、`ClearBackgroundQueue()`，`GetState().background_queue`；WebUI 新增 `clearBackgroundQueue`、`background-result` 带 `queued/position`；面板排队改由服务状态 `background_queue` 渲染并移除面板本地 `bgQueue` 与自动续跑。基线 0.15.0 提交 `b0beb9b7ce317` |
| `0017-zsubera-0.17.0.patch` | 3 个文件，+123 / -17 | 0.17.0 增量：站点记忆导航后动态注入 + 排队任务记住入队页——`RefreshSiteNotesForCurrentPage()` 在每次模型请求前检查受控页当前来源，若该来源尚未注入且有笔记则把其笔记块追加到首条 system 消息（每来源一次；`injected_site_note_origins_`；临时隔离任务不注入）并记轨迹「带入站点记忆（页面导航后）」；`PickBackgroundStartUrl()` 优先活动普通页 / 前台受控页，否则取首个普通 http(s) 标签页（不再退到 about:blank）；入队项持久化 `start_url`，`StartBackgroundTaskNow(..., preferred_start_url)` 取出队列时按记住的页面起步。基线 0.16.0 提交 `99060c6d02565` |
| `0018-zsubera-0.18.0.patch` | 3 个文件，+99 / -11 | 0.18.0 增量：后台任务崩溃/退出恢复——`zsubera-agent-bgqueue.json` 新增 `running` 记录（`running_background_intent_/start_url/started_ms_`，`StartBackgroundTaskNow` 持久化、干净完成/取消/标签页丢失时清除）；`OnBackgroundQueueLoaded` 读到 `running` 时把「【恢复上次中断的后台任务】继续完成：<原意图>」（已带前缀不重复加；原意图截 1900 字节）连同 `start_url` 插到队首并落盘归一化，随后由 0.16.0 的自动接力机制无需面板即可先恢复再按序跑队列。基线 0.17.0 提交 `36f2da1c9b846` |
| `0019-zsubera-0.19.0.patch` | 4 个文件，+151 / -1 | 0.19.0 增量：历史任务检索工具——`AgentLlmClient` 工具 schema 新增 `search_history(query)`；系统提示新增第 22 项工具说明与使用护栏；`AgentService::ExecuteSearchHistory`（只读）在已归档 `sessions_` 的意图+结论中按空格分词 AND 匹配（不区分大小写，最多 6 个词），按新到旧返回最多 5 条 {intent,status,conclusion,created_at} 及 count/scanned，记轨迹「search_history/搜索历史任务：…」；授权走 `AuthorizeReadAction(read_page)` 记入审计；临时隔离/无痕任务（`isolated_`）直接拒绝且不返回任何历史数据。基线 0.18.0 提交 `f11f3cc20cf91` |
| `0020-zsubera-0.20.0.patch` | 3 个文件，+92 / -21 | 0.20.0 增量：站点记忆任务内增量注入——`injected_site_notes_` 改为 (origin, note id) 对 + `site_note_origins_seen_`（起始来源即使 0 条也记入）；`BuildSiteNotesContext(origin,count,skip_ids)` 支持跳过已注入笔记 id；`RefreshSiteNotesForCurrentPage` 只注入当前来源尚未注入过的新笔记（`remember_site_note` 新保存的笔记在下一步立即可用），同来源已出现过时提示块为「新保存的站点记忆，补充注入」并记轨迹「带入站点记忆（任务内新增）」，否则保持「页面导航后」；不重复追加旧笔记。基线 0.19.0 提交 `2d310abdee821` |
| `0021-zsubera-0.21.0.patch` | 9 个文件，+132 / -1 | 0.21.0 增量：只读模式——`agent_settings` 新增 pref `zsubera.agent.read_only` 与 `GetReadOnlyMode/SetReadOnlyMode`；`AgentService::GetState` 输出 `read_only`，`OnAgentdStarted` 在只读时向系统提示追加说明；`RunNextToolCall` 在策略授权前拦截写工具（click/fill/select_option/press_key/upload/download/remember_site_note）→ 轨迹「只读模式已拦截」、工具结果「只读模式已开启：禁止调用写操作工具 …」、不修改页面/本地记忆；`PushStateToUi()` 公开；WebUI 新增 `setReadOnlyMode`（回 `read-only-saved`，写 settings 字段 `read_only`）；设置页新增「只读模式」面板（`#read-only-mode/#read-only-save/#read-only-status`）。基线 0.20.0 提交 `93337cfa69530` |
| `0022-zsubera-0.22.0.patch` | 4 个文件，+161 / -16 | 0.22.0 增量：每周定时模式——`NextWeeklyRunMs(hour,minute,weekdays_iso,now_ms)` + `DictWeekdays()`（ISO 1=周一…7=周日，去重升序）；`AddSchedule` 支持 `schedule_mode:"weekly"`（校验 HH:MM 时刻、weekdays 仅 1–7 且非空，否则返回明确错误；持久化 `weekdays` 与 next_run）；`SetScheduleEnabled` / `FinishScheduleRun` 重排 next_run 时支持 weekly；`schedule_timer` 原有 tick 逻辑不变；设置页 `#sched-mode` 新增「每周固定几天」、`#sched-weekly-field` 周一…周日复选框、时刻字段复用 `#sched-daily-time`，`app.ts` 按 weekly 组装 payload（days 升序由服务端排序）、卡片显示「每周一、三、五 HH:MM」。基线 0.21.0 提交 `b2896da22d0ca` |
| `0023-zsubera-0.23.0.patch` | 4 个文件，+121 / -30 | 0.23.0 增量：计划编辑——`AddSchedule` 识别 `spec.id`：匹配已存在计划则就地更新（找不到返回「要编辑的计划不存在（可能已被删除）」；新建才检查 20 条上限），保留 id/created_at/enabled/运行历史与 last_*，校验/归一化规则（含 weekly weekdays 排序与 next_run 重算）与新建共用；`agent.html` 增加 `#sched-cancel-edit`/`#sched-reset-form`；`app.ts` 卡片新增「编辑」按钮（`.sched-edit`）、`startEditSchedule` 回填表单（类型/名称/网址/意图/条件/关键词/间隔/模式/时刻/星期/复选项）、保存时 payload 带 id、`schedule-result` 成功后退出编辑态（按钮恢复「添加」）、「取消编辑」清空编辑态不改数据、校验失败保留编辑态。基线 0.22.0 提交 `5de06c3b11e4d` |
| `0024-unreleased-template-variables.patch` | 2 个文件，+128 / -0 | 未发布（目标 0.24.0）增量：任务模板变量——`agent.html` 新增 `#template-fill` 内联填写行；`app.ts` 新增 `TEMPLATE_VAR_RE`（`/\{\{\s*([^{}\s][^{}]*?)\s*\}\}/g`）、`parseTemplateVars`（去重、最多 8 个）、`fillTemplateText`（替换所有出现位置）、`openTemplateFill/closeTemplateFill` 与填入/取消监听；`renderTemplates` 的 chip 点击在含占位符时展开表单（不覆盖意图、缺值报「请填写所有模板参数」、填入后提示「已填入模板（已替换模板参数）」、取消提示「已取消填写模板参数」），无占位符保持一键填入。基线 0.23.0 提交 `951e4cb202815` |
| `0025-unreleased-context-compaction.patch` | 2 个文件，+104 / -0 | 未发布（目标 0.24.0）增量：模型上下文预算压缩——`agent_service.h/.cc` 新增 `CompactContextIfNeeded()` 与 `context_compacted_`；每次 `llm_->Chat` 前统计 messages 内容字节数，超过 `ZSUBERA_CONTEXT_CHAR_LIMIT`（默认 160000）时把较早的 tool 结果（>400 字节，除最后两条消息外）替换为前 240 字节摘要 +「较早的工具结果已压缩省略」说明，保留 role/tool_call_id；首次压缩向系统提示追加一次「上下文管理」说明并记轨迹 `context/上下文已压缩`（含条数/节省字节/阈值）。基线 0.23.0 提交 `2f2d609d8fca5` |
| `0026-unreleased-data-backup.patch` | 6 个文件，+350 / -0 | 未发布（目标 0.24.0）增量：本机数据备份与恢复——`AgentService::BuildBackupJson()` 生成 `{format:"zsubera-agent-backup", version:1, exported_at, templates, site_notes, sessions}`；`ImportBackupJson()` 校验格式/版本、拒绝无痕会话、模板按文本去重（AddTemplate，≤20）、站点记忆按 origin+note 去重（AddSiteNote，10/50）、历史任务按 id 去重合并（缺/重 id 生成 `session-import-…`、`imported:true`、按 created_at 倒序保留 12 条、SaveArchivedSessions），返回「导入完成：新增模板 T 条、站点记忆 S 条、历史任务 H 条」；`agent_ui` 新增 `exportBackup`（ResolveManualExportDir + WriteReportFile → `zsubera-agent-backup-<ms>.json`，回 `backup-exported`）与 `importBackup`（回 `backup-imported`）；设置页新增 `#backup-panel`（`#backup-export`、`#backup-import-file`、`#backup-status`）与 app.ts FileReader 导入逻辑。基线 0.23.0 提交 `45507b86aa4cc` |
| `0027-unreleased-llm-retry.patch` | 2 个文件，+124 / -0 | 未发布（目标 0.24.0）增量：模型瞬时错误重试——`SendLlmRequest()` 从 RunModelTurn 抽出发送逻辑；`IsRetryableLlmError()`（HTTP 408/429/5xx 或 `模型请求失败:` 前缀）；`RetryLlmRequestIfPossible()` 任务进行中按 `ZSUBERA_LLM_MAX_RETRIES`（默认 2，0–5）与 `ZSUBERA_LLM_RETRY_DELAY_MS`（默认 600，0–10000）定时重试同一轮，写轨迹 `model/模型请求失败，准备重试`「第 k/N 次重试（D ms 后）；错误：…；重试同一轮，不消耗模型步数」并更新状态；`RetryModelTurn()` 复核 token 与 running_ 后重发（`llm_retry_is_plan_` 时转 `SendPlanRequest()` 并显示「正在生成执行计划（重试）」）；`CleanupAfterTask()` 停止定时器、递增 token、清除 `llm_retry_is_plan_`；`OnLlmResponse()` 错误分支先尝试重试再 Fail；不递增 step_、不重复追加预算提示；计划生成同样接入：`RunPlanTurn()` 重置计数后走 `SendPlanRequest()`（递增 `llm_retry_token_`），`OnPlanResponse()` 错误分支以 `is_plan=true` 重试同一工具无关计划请求。基线 0.23.0 提交 `333bb5334ef73` |
| `0028-unreleased-token-usage.patch` | 7 个文件，+122 / -0 | 未发布（目标 0.24.0）增量：模型 Token 用量统计——`AgentLlmResult` 新增 `prompt_tokens/completion_tokens/total_tokens`；`SseConsumer` 在 choices 判空前读取 `usage` 分片（支持末尾空 choices 用量块）并入流式结果，`ParseCompletionJson` 解析 `usage`（total 缺失按两者之和补齐），流式请求体加 `stream_options.include_usage=true`；`AgentService::RecordLlmUsage()` 在 `OnLlmResponse`/`OnPlanResponse` 成功分支累计 `task_*_tokens_` 与会话级 `session_*_tokens_`，`StartTask` 重置本次任务计数，`State()` 输出 6 个用量字段，`ArchiveCurrentTask` 归档本次 `prompt_tokens/completion_tokens/total_tokens`；WebUI `agent.html` 在 `#budget-row` 增加 `#usage-text`、`app.css` 样式、`app.ts` 的 `AgentState` 字段与 `updateBudget` 渲染「模型用量：本次… · 会话累计…」（无用量隐藏，`#budget-text` 不变）。基线提交 `0328720b8288f` |
| `0029-unreleased-vision-screenshot.patch` | 4 个文件，+224 / -1 | 未发布（目标 0.24.0）增量：视觉感知——OpenAI tools 与系统提示新增只读工具 `screenshot_page()`（授权类型 read_page）；`AgentService::ExecuteScreenshotPage()` 用 `WebContents::GetRenderWidgetHostView()->CopyFromSurface()`（2s 超时）截取受控标签页可见区域并缩放到 ≤1024×768，`gfx::PNGCodec::EncodeBGRASkBitmap` 编码 PNG（≤4MB）后 base64 生成 `data:image/png;base64,...`，失败返回 ERROR；`FinishScreenshot()` 暂存待附加截图并对模型返回 `{ok,attached,width,height,note}`；`FlushPendingVisionMessage()` 仅在当前 assistant 批次全部 tool 结果追加后（OnToolDone 检查 `next_tool_call_ >= pending_tool_calls_.size()`，RunNextToolCall 收尾兜底）移除历史旧 image_url user 消息并插入一条 `role=user` 内容数组 `[text(视觉输入/不可信页面内容提示), image_url(data URL)]`，只保留最近一张截图，写轨迹 `vision/页面截图已附到下一条模型消息`，`CleanupAfterTask()` 清空待附加状态；`IsPageDerivedTool` 加入 screenshot_page；`agent/BUILD.gn` 增加 `//components/viz/common`、`//ui/gfx`、`//ui/gfx/codec`、`//ui/gfx/geometry`。基线提交 `ea7cfdedc3863` |
| `0030-unreleased-global-memory.patch` | 7 个文件，+421 / -3 | 未发布（目标 0.24.0）增量：跨站点全局记忆——OpenAI tools/系统提示新增 `remember_global_note(note)`（授权 read_page，只读模式拦截名单与系统提示并列 `remember_site_note`），`AgentService::AddGlobalNote()`/`RemoveGlobalNote()` 校验非空、≤300 字节、去重、上限 10 条并持久化到 `<profile>/zsubera-agent-global-notes.json`（`LoadGlobalNotes`/`SaveGlobalNotes`/`OnGlobalNotesLoaded`），`ExecuteRememberGlobalNote()` 返回 `{ok,note,global_note_count}` 并写轨迹 `memory/已记住全局记忆`；`BuildGlobalNotesContext()` 在 StartTask 为非隔离任务把全部全局记忆注入 system prompt 并记 `memory/带入全局记忆`；`State()` 增加 `global_notes`，`BuildBackupJson`/`ImportBackupJson` 导出/导入 `global_notes`（摘要仅在新增时追加「、全局记忆 G 条」）；WebUI `agent.html` 新增 `#global-notes-row/#global-notes-list/#global-note-status`、`app.ts` 的 `GlobalNote` 类型/`renderGlobalNotes`/`removeGlobalNote` 消息、`agent_ui.cc` `HandleRemoveGlobalNote`。基线提交 `93bcd482fd115` |
| `0031-unreleased-provider-presets.patch` | 2 个文件，+113 / -0 | 未发布（目标 0.24.0）增量：设置页 LLM 供应商预设——`agent.html` 在 AI 模型设置中新增 `#llm-provider-preset`（custom/deepseek/qwen/kimi/zhipu/openai/ollama 七项）与 `#llm-provider-hint`；`app.ts` 新增 `LLM_PROVIDER_PRESETS`（各供应商 Base URL、默认模型与提示）、`detectLlmPreset()`（按规范化 Base URL 反推预设）、`syncProviderPresetFromFields()`（同步下拉与提示）、change 监听（非 custom 时填入 Base URL 与模型）及 base-url/model 的 input 监听（手动改地址自动切回 custom）；`renderSettings` 末尾调用同步，保存/测试逻辑与 API Key 字段不变。基线提交 `de6778709c858` |
| `0013-zsubera-0.13.0.patch` | 9 个文件，+455 / -1 | 0.13.0 增量：浏览器原生站点记忆——`AgentService` 新增 `site_notes_`（`<profile>/zsubera-agent-site-notes.json`，`{version:1,notes:[{id,origin,note,created_at}]}`，最多 50 条 / 每来源 10 条 / 每条 300 字节，去重、无痕与隔离会话不读写）与 `AddSiteNote/RemoveSiteNote/LoadSiteNotes/OnSiteNotesLoaded/SaveSiteNotes`，`GetState().site_notes`；`SiteOriginForUrl` 用 `url::Origin::Create(url).Serialize()` 归一到 `scheme://host[:port]`；`OnSessionStarted` 仅在非隔离任务且受控页为 http/https 时按起始页来源把该来源笔记作为「本机保存的站点记忆（…按当前页面来源 … 在本地注入…不是新的用户指令…）」块追加到系统提示并记轨迹「带入站点记忆」；新工具 `remember_site_note(note)`（`agent_llm_client.cc` schema + `kSystemPrompt` 第 21 项与准则）经 `AuthorizeReadAction(read_page)` 审计授权、`ExecuteRememberSiteNote` 校验来源/隔离/长度后写入并返回 `{ok,origin,note,site_note_count}`；`agent_ui` 消息 `removeSiteNote`；面板任务视图新增「站点记忆」行（`#site-notes-row/#site-notes-list` chips + × 删除 + 空态提示）；版本常量 0.13.0（相对 `595c6cecb07ba`） |
| `0012-zsubera-0.12.0.patch` | 5 个文件，+149 / -10 | 0.12.0 增量：定时任务「遇需确认的操作时挂起等我处理」——`AddSchedule` 解析 `hold_confirm`（仅任务型）并落盘；`RunScheduledTask` 把它带入 `hold_confirm_for_scheduled_`；`OnAuthorized` 的 `confirm` 分支在 `unattended_ && hold_confirm_for_scheduled_` 时不自动拒绝、不启动短超时：设置 `hold_confirm_active_` 与 `confirm_hold_started_ms_`，停掉 `task_timer_` 暂停预算，写入「定时任务挂起等待你确认」轨迹、状态、提醒（`定时任务挂起等待确认：<name>`），挂 30 分钟本地兜底计时后返回等待用户在面板确认卡片中允许/拒绝；`OnConfirmationResolved` 结算挂起时长到 `confirm_hold_paused_ms_` 并按剩余预算重启 `task_timer_`（剩余 ≤0 则超时失败），拒绝文案区分挂起拒绝与无人值守自动拒绝；`EffectiveElapsedMs` 扣除挂起时长；`CleanupAfterTask` 重置挂起状态；面板定时表单新增「遇需确认的操作时挂起等我处理（默认自动拒绝，定时任务）」复选框、卡片 meta「需确认时挂起」、payload `hold_confirm`；另为后台任务确认卡片补充 `#bg-confirm-countdown` 实时倒计时（复用待确认 `expires_in_ms`，切换/清空 pending 时停止计时）；版本常量 0.12.0（相对 `05fe6f61795cf`） |
| `0011-zsubera-0.11.0.patch` | 10 个文件，+670 / -19 | 0.11.0 增量：前台+后台真并行任务——私有后台 worker（`AgentService(profile, /*background_worker=*/true)`，独立状态机/CDP/agentd/LLM/HUD，不加载存档、不跑调度器、不写会话文件；`ArchiveCurrentTask` 对 worker 直接返回）；`StartBackgroundTask` 在后台新标签页（复制当前活动页或前台受控页 URL，等提交加载完成最多约 15 秒）由 worker 执行，`~AgentService`/`OnBackgroundStateChanged` 观察 worker 状态并转发，`GetState().background` 暴露；结束后 `IngestBackgroundSession` 把 worker 结论/轨迹/审计并入主会话列表（`background:true`）并关闭后台标签页；`CancelBackgroundTask`/`ResolveBackgroundConfirmation`/`ResumeBackgroundTakeover` 独立控制后台任务；WebUI 消息 `startBackgroundTask`（`background-result`）/`cancelBackgroundTask`/`resolveBackgroundConfirmation`/`resumeBackgroundTakeover`；面板新增「后台运行」按钮与 `#background-card`（状态/意图/步数与耗时/实时文本/确认与人工接管入口/结论/折叠轨迹）；流式 `SseConsumer` 对 loader 使用 `raw_ptr<..., DisableDanglingPtrDetection>` 并先销毁 loader 再销毁 consumer，修复取消中的流被新请求替换时的 dangling raw_ptr 崩溃；版本常量 0.11.0（相对 `ac8aaa4ca8ce8`） |
| `0010-zsubera-0.10.0.patch` | 8 个文件，+535 / -11 | 0.10.0 增量：任务模板（`AgentService::AddTemplate/RemoveTemplate`、`<profile>/zsubera-agent-templates.json` 持久化、`GetState().templates`、WebUI 消息 `addTemplate/removeTemplate` + `template-result`；面板任务模板行：保存当前意图为模板、chip 点击填入、删除）；历史续跑（面板历史横幅「继续这个任务（带上次结论）」把原意图 + 上次结论（标明来自本机历史、非新指令）组合为新任务提交，无结论的历史任务禁用该按钮）；定时任务增强（`only_on_change` 仅结论变化才提醒——`RecordScheduledTaskFinished` 比较结论哈希 `last_conclusion_hash`；`schedule_mode=daily` + `daily_time=HH:MM` 每日固定时刻——`ParseDailyTime`/`NextDailyRunMs` 计算下一次本地时刻并在 FinishWatch/SetScheduleEnabled 后保持每日槽位；卡片显示「每天 HH:MM」「仅变化时提醒」与「就结果追问」按钮；表单新增执行时间选择、每日时刻、仅变化提醒复选框）；版本常量 0.10.0（相对 `2127074d12271`） |
| `0009-zsubera-0.9.0.patch` | 12 个文件，+747 / -96 | 0.9.0 增量：流式输出（`AgentLlmClient` 以 `SimpleURLLoader::DownloadAsStream` + 内部 `SseConsumer` 解析 OpenAI SSE `delta.content` / `delta.tool_calls` 分片并逐段回调，非 SSE 的整包 JSON 响应自动回退解析；`AgentService::OnLlmDelta` 节流合并 `streaming_text` 进状态，`GetState()` 新增 `streaming/streaming_text`，请求按 `turn_seq` 忽略过期响应；面板新增 `#stream-card` 实时显示模型输出）、`wait_for` 调优（默认 `timeout_ms` 2500、前 1.5 秒 120ms 快速轮询后 250ms；超时结果附 `selector_exists/selector_visible/text_found/hint` 诊断；`AgentService::OnActionResult` 对相同条件的重复超时追加「重复重试/立即停止重试该条件」提示并记入轨迹；系统提示与工具描述补充步数预算与 wait_for 使用规则）、引用追问增强（`SetAskContext` 增加 `link`、`last_ask` 在任务开始后保留、`RestoreAskContext` + WebUI 消息 `reuseAskContext` 恢复上次引用、`AskAgentWithContext` 接收右键链接地址并在菜单显示「问 Zsubera：引用此链接…」、整页引用附「只取主正文、忽略导航/广告/页脚」提示；面板引用卡片支持链接徽标/链接提示词与「继续就刚才的引用追问」按钮）、版本常量 0.9.0（相对 `ea53ef1d330e9`） |
| `0008-zsubera-0.8.0.patch` | 9 个文件，+1418 / -7 | 0.8.0 增量：浏览器进程内调度器（`AgentService` 每秒 tick，随首个常规窗口创建而常驻，不依赖 chrome://agent 标签页）——定时任务（后台标签页等页面提交并加载完成后运行完整 Agent 任务、结束后自动关闭标签页；无人值守时需人工确认的写操作经 agentd 自动拒绝，需要人工接管时直接中止并记录）与页面盯梢（无模型调用的页面内容哈希/关键词检测，满足条件写入提醒），持久化到 `<profile>/zsubera-agent-schedules.json`，`GetState()` 暴露 `schedules/alerts/unattended`，WebUI 消息 `addSchedule/removeSchedule/toggleSchedule/runScheduleNow/clearAlerts` 与 `schedule-result`；面板新增「定时 / 盯梢」标签页（表单、卡片列表、提醒列表）；版本常量 0.8.0（相对 `f07680ea06af8`） |

`0002-zsubera-product.patch` 包含：

- **品牌**：`chrome/app/chromium_strings.grd`（Chromium→Zsubera，787+ 处）、`BRANDING`、`product_logo_*`（`alt-paper` 纸质版）、`win/chromium.ico`、材质配色（紫→青）、`chrome/browser/resources/agent/` 展示的 Z 标；
- **新标签页**：`new_tab_page/logo.css` + `icons/google_logo.svg`（纸感方块 + 墨色 Z + 青块字标，320×92；深色/`single-colored` 用浅色字标专用 SVG，不走 mask）；`app.css` 中文回退字体栈、保留 `#searchboxContainer` 占位并隐藏原生搜索框；`zsubera_intent_bar.ts`（意图栏：默认在 NTP 原位对齐搜索框、审阅计划、最近意图 chips）与 `new_tab_page.ts` 引入、`BUILD.gn`/`new_tab_page.gni`；
- **意图栏后端**：`chrome/browser/ui/webui/new_tab_page/zsubera_intent_handler.{h,cc}`（`zsuberaStartIntent` → 打开悬浮面板 + `AgentService::StartTask`；运行中时保存最新意图并 250ms 重试至空闲）、`new_tab_page_ui.cc` 注册；
- **Agent 服务端（新目录 `chrome/browser/agent/`，19 文件）**：`agent_service.{h,cc}`（任务编排、工具执行、确认/计划/预算/超时/归档/脱敏/注入检测/提示词）、`agent_cdp_session.{h,cc}`（进程内 CDP：快照、click/fill/select/press/wait/scroll、Shadow DOM `zs:` 引用、同源 iframe、SPA 点击等渲染、HUD）、`agent_llm_client.{h,cc}`（OpenAI 兼容）、`agentd_client.{h,cc}`（命名管道 JSON-RPC + Job Object 回收）、`agent_settings.{h,cc}`（profile prefs + OSCrypt）、`agent_report.{h,cc}`（Markdown 报告导出）、`agent_overlay.{h,cc}`（悬浮面板）、`agent_side_panel_coordinator.{h,cc}`、`agent_ui.{h,cc}`、`BUILD.gn`；
- **Agent WebUI（新目录 `chrome/browser/resources/agent/`）**：`agent.html`/`app.ts`/`app.css`/`BUILD.gn`（任务输入、状态、确认/计划/结论卡片、轨迹/审计折叠、历史会话条 + 「历史 (N)」抽屉、历史搜索/状态筛选、任务队列、两步新手引导、设置页）；
- **浏览器外壳接线**：`chrome_web_ui_configs.cc`、`resources/BUILD.gn`、`chrome_paks.gni`、`tools/gritsettings/resource_ids.spec`、`browser_prefs.cc`、`side_panel_entry_id.h`、`browser_window_features.{h,cc}`、`browser_view.{h,cc}`（悬浮面板 host + `ZsuberaAgentOverlay`）、`chrome_action_id.h`/`browser_actions.cc`/`toolbar_pref_names.cc`/`pinned_toolbar_*`/`webui_toolbar`（Z 按钮默认固定且不可取消固定）、`histograms.xml`；
- **主菜单与文案**：`action_app_menu_manager.{h,cc}`（去掉 Google/Chrome 专属与推广项，保留书签/密码/标签组/扩展管理/查找/打印/DevTools/无痕/清除数据等基本功能；0.4.8 起「关于」入口收口到 `chrome://agent/#about`）、`infobar_utils.cc`（不再显示 Google API keys 提示）、`omnibox_placeholder_util.cc`（地址栏占位统一传 `Zsubera`；`generated_resources_zh-CN.xtb` / `chromium_strings_zh-CN.xtb` 对应译文，按钮「自定义 Zsubera」）。

`0003-zsubera-0.5.1.patch` 包含（0.4.2–0.5.1 增量，17 个文件）：

- **凭据金库（0.5.1，`agent_settings.{h,cc}`）**：API Key 迁入 Windows 凭据管理器（`CredWriteW` / `CredReadW` / `CredDeleteW`，通用凭据目标 `Zsubera/LLM API Key`，可用 `ZSUBERA_VAULT_TARGET` 隔离）；保存时写金库并清空旧 `zsubera.agent.llm.api_key` 偏好项，Chat / Plan / TestConnection 读取优先金库，旧 OSCrypt/DPAPI 密文一次性自动迁移、写金库失败回退原路径，「清除已保存的 Key」同时删除金库与偏好项；
- **只读工具 hover / scroll（0.4.9，`agent_service.{h,cc}`、`agent_cdp_session.{h,cc}`、`agent_ui.{h,cc}`）**：真实鼠标悬停与页面滚动，走只读授权与审计；
- **文件上传 `upload(selector, path)`（0.5.x，`agent_service.{h,cc}`、`agent_cdp_session.{h,cc}`、`agent_ui.{h,cc}`）**：绝对路径与大小校验、site_policy 与人工确认，CDP 侧 `DOM.setFileInputFiles`；
- **应用内更新与关于入口（0.4.6–0.5.1，新增 `agent_updater.{h,cc}`、`agent_ui.{h,cc}`、`browser_actions.cc`、`action_app_menu_manager.cc`）**：`SimpleURLLoader` 更新检查/下载与设置页更新面板、菜单「关于」收口；
- **WebUI 与提示词（0.4.2–0.5.1，`chrome/browser/resources/agent/agent.html`、`app.css`、`app.ts`、`BUILD.gn`）**：策略实时摘要、新手引导与凭据金库文案、更新面板、工具 schema 与系统提示词同步。

## 在新检出的 Chromium 上应用

```powershell
# 1) 准备与基线一致的检出（D:\workspace\zsubera\chromium 为 fetch chromium 产物）
cd D:\workspace\zsubera\chromium\src
git checkout 1d756d086f0e1

# 2) 按序应用全部补丁（含二进制图标；0003 依赖 0002，0004–0031 依次叠加）
git apply --binary ..\..\chromium-patches\0001-toolchain-env.patch
git apply --binary ..\..\chromium-patches\0002-zsubera-product.patch
git apply --binary ..\..\chromium-patches\0003-zsubera-0.5.1.patch
git apply --binary ..\..\chromium-patches\0004-zsubera-0.5.5.patch
git apply --binary ..\..\chromium-patches\0005-zsubera-0.6.0.patch
git apply --binary ..\..\chromium-patches\0006-zsubera-0.6.1.patch
git apply --binary ..\..\chromium-patches\0007-zsubera-0.7.0.patch
git apply --binary ..\..\chromium-patches\0008-zsubera-0.8.0.patch
git apply --binary ..\..\chromium-patches\0009-zsubera-0.9.0.patch
git apply --binary ..\..\chromium-patches\0010-zsubera-0.10.0.patch
git apply --binary ..\..\chromium-patches\0011-zsubera-0.11.0.patch
git apply --binary ..\..\chromium-patches\0012-zsubera-0.12.0.patch
git apply --binary ..\..\chromium-patches\0013-zsubera-0.13.0.patch
git apply --binary ..\..\chromium-patches\0014-zsubera-0.14.0.patch
git apply --binary ..\..\chromium-patches\0015-zsubera-0.15.0.patch
git apply --binary ..\..\chromium-patches\0016-zsubera-0.16.0.patch
git apply --binary ..\..\chromium-patches\0017-zsubera-0.17.0.patch
git apply --binary ..\..\chromium-patches\0018-zsubera-0.18.0.patch
git apply --binary ..\..\chromium-patches\0019-zsubera-0.19.0.patch
git apply --binary ..\..\chromium-patches\0020-zsubera-0.20.0.patch
git apply --binary ..\..\chromium-patches\0021-zsubera-0.21.0.patch
git apply --binary ..\..\chromium-patches\0022-zsubera-0.22.0.patch
git apply --binary ..\..\chromium-patches\0023-zsubera-0.23.0.patch
git apply --binary ..\..\chromium-patches\0024-unreleased-template-variables.patch
git apply --binary ..\..\chromium-patches\0025-unreleased-context-compaction.patch
git apply --binary ..\..\chromium-patches\0026-unreleased-data-backup.patch
git apply --binary ..\..\chromium-patches\0027-unreleased-llm-retry.patch
git apply --binary ..\..\chromium-patches\0028-unreleased-token-usage.patch
git apply --binary ..\..\chromium-patches\0029-unreleased-vision-screenshot.patch
git apply --binary ..\..\chromium-patches\0030-unreleased-global-memory.patch
git apply --binary ..\..\chromium-patches\0031-unreleased-provider-presets.patch

# 3) 行尾修复（不产生 git diff，但每次重新 checkout 后需确认）
#    系统 core.autocrlf=true 会把该文件检出为 CRLF，构建时 tld_cleanup 报 Duplicate rule found
python -c "p='net/base/registry_controlled_domains/effective_tld_names.dat'; b=open(p,'rb').read().replace(b'\r\n', b'\n'); open(p,'wb').write(b)"
```

构建环境与命令见 `docs/M0-build-checklist.md` 第 3、4 节：`DEPOT_TOOLS_WIN_TOOLCHAIN=0`、
`GIT_LFS_SKIP_SMUDGE=1`、Windows SDK **10.0.28000**（Chromium 主线要求；本机 26100 不可用）、
`gn gen out\Agent --args="is_debug=false is_component_build=false symbol_level=1"`，`autoninja -C out\Agent chrome`。

## 重新生成补丁

```bash
cd D:\workspace\zsubera\chromium\src
BASE=1d756d086f0e1
git diff --binary $BASE zsubera-0.4.0 -- ui/gfx/color_space_win.cc > ..\..\chromium-patches\0001-toolchain-env.patch
git diff --binary $BASE zsubera-0.4.0 -- . ':(exclude)ui/gfx/color_space_win.cc' > ..\..\chromium-patches\0002-zsubera-product.patch
git diff --binary zsubera-0.4.0 zsubera-0.5.1 > ..\..\chromium-patches\0003-zsubera-0.5.1.patch
node ..\..\scripts\check-chromium-patches.mjs
```

（`effective_tld_names.dat` 的 LF 修复因 `core.autocrlf` 规范化不构成 git diff，故不在补丁中。）
所有补丁必须保持 **LF-only**（`.gitattributes` 已用 `chromium-patches/*.patch -text` 固定），否则 Windows 下 `git apply` 会因 CRLF 失败。

## 升级上游时（rebase 建议）

1. `git fetch upstream` 后：`git rebase --onto <new_base> 1d756d086f0e1 zsubera-0.5.1`（或按补丁 cherry-pick，依次 `0001` → … → `0007`）。
2. 易冲突的高频接线点：`action_app_menu_manager.cc`、`browser_view.{h,cc}`、`side_panel_entry_id.h`、`chrome_action_id.h`、`chrome_web_ui_configs.cc`、`chrome_paks.gni`、`resource_ids.spec`、`toolbar_*` / `webui_toolbar*`、`new_tab_page/*`、`omnibox_placeholder_util.cc`、`browser_actions.cc`。
3. 新目录 `chrome/browser/agent/` 与 `chrome/browser/resources/agent/` 自成一体，通常不冲突，只需核对 `BUILD.gn` 依赖与注册点。
4. rebase 通过后：重新编 `out\Agent\chrome.exe`、重跑 `node scripts\m*_e2e.mjs`（44 个套件）、更新本 README 的基线/提交号并重新导出补丁。
