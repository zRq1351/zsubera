# Zsubera Chromium 薄 fork 补丁集（0.4.0 / 0.4.1 / 0.5.1 / 0.5.5 / 0.6.0 / 0.6.1 / 0.7.0 / 0.8.0 / 0.9.0 / 0.10.0 / 0.11.0 / 0.12.0 / 0.13.0 / 0.14.0）

本目录保存 Zsubera 相对 Chromium 上游的全部源码改动，便于重建与升级上游时 rebase。
`chromium/` 检出目录不入 git（见主仓 `.gitignore`），源码改动以本目录三十六份补丁为准；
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
| `0024-zsubera-0.24.0.patch` | 11 个文件，+1587 / -5 | 0.24.0 里程碑增量（合并原 0024–0031 未发布分项）：任务模板 `{{参数}}` 变量、模型上下文预算压缩、本机数据备份与恢复、模型瞬时错误自动重试（含计划生成）、模型 Token 用量统计、视觉感知 `screenshot_page`、跨站点全局记忆 `remember_global_note`、设置页 LLM 供应商预设，以及 `kZsuberaVersion = "0.24.0"`；相对 0.23.0 提交 `951e4cb202815`，最终 `chromium/src` 提交 `f60da453585ca`（差异详情见 CHANGELOG 0.24.0 各小节） |
| `0025-zsubera-0.25.0.patch` | 13 个文件，+1757 / -81 | 0.25.0 里程碑增量（合并原 0025–0032 未发布分项）：页面盯梢命中后自动执行任务、外部通知 Webhook（前台任务/定时提醒/后台任务/待确认 action_required）、跨站点记忆检索 search_memory、截图敏感输入自动遮罩、单任务 Token 预算上限、模型费用估算、账户余额查询、通知覆盖扩展，以及 `kZsuberaVersion = "0.25.0"`；相对 0.24.0 提交 `f60da453585ca`，最终 `chromium/src` 提交 `96d60539a76d1`（差异详情见 CHANGELOG 0.25.0 各小节） |
| `0026-zsubera-0.26.0.patch` | 13 个文件，+717 / -18 | 0.26.0 里程碑增量（合并原 0026–0030 未发布分项）：视觉坐标点击 `click_point`（Visual Grounding：`ResolveElementAtPoint` 映射像素坐标到 `zs:` 可交互元素并复用 click 预览/策略/确认链）、内置 GitHub Releases 更新源（`kDefaultUpdateFeedUrl` 指向 `releases/latest/download/update.json`）与简洁更新日志（`release-notes.mjs`）、备用模型自动回退（primary 失败后切换 fallback，任务内保持、新任务恢复）、页面盯梢自动任务意图占位符（`{{name}}/{{url}}/{{keyword}}/{{status}}/{{excerpt}}`，excerpt 500 字节、总长 2000 字节）、全局记忆手动新增与编辑（`UpdateGlobalNote`、`addGlobalNote`/`updateGlobalNote`、`.chip-edit`/`#global-note-editor`），以及 `kZsuberaVersion = "0.26.0"`；相对 0.25.0 提交 `96d60539a76d1`，`chromium/src` 提交 `403e578778efc`（差异详情见 CHANGELOG 0.26.0 各小节） |
| `0027-zsubera-0.26.1.patch` | 17 个文件，+1386 / -254 | 0.26.1 里程碑增量（合并原 0027–0032 未发布分项）：①Agent 界面与原生 Chrome 对齐——原生 WebUI 主题 token/字体、56px 顶栏下划线标签、266px 贴边设置导航（12 分区+Chrome 设置链接均带 SVG 图标、选中胶囊）、92px 间距、680px 内容列（x=358）、胶囊搜索框实时过滤 12 分区、去边框平卡片、360px 全高悬浮面板与 40px 窄屏顶栏、主菜单设置与 Ctrl+, 恢复原生 chrome://settings（browser_actions.cc / accelerator_table.cc）；②备用模型独立 API 地址（pref `zsubera.agent.llm.fallback_base_url`）与独立 Windows 凭据 target `Zsubera/LLM Fallback API Key`，ChatWithEndpoint/PlanWithEndpoint 按备用端点/Key 路由并支持同名模型独立回退；③本地 Agent 数据 Windows DPAPI 静态加密（pref `zsubera.privacy.encrypt_local_data`），sessions/templates/notes/schedules/bgqueue/active-task 写入加密信封、读取自动解密，切换立即重写并 CommitPendingWrite；④设置页/导航图标搜索深化与 360px 悬浮面板最大宽度；⑤BrowserView 继承 ui::EventObserver + EventMonitor 监听鼠标按下，点击页面内容区面板外自动收起、面板内保持打开，移除过渡/亮度/状态圆点等装饰；⑥删除可见页内重复标题 h1，次级按钮文本化（仅 primary 胶囊）、复选框去 option-chip 外框、会话区去卡片、模板/记忆纵向全宽输入与文案/placeholder 修正；以及 `kZsuberaVersion = "0.26.1"`。基线 0.26.0 提交 `403e578778efc`，`chromium/src` 提交 `e035bb714ce2d`（前序 0027–0032 分项提交见 CHANGELOG 0.26.1 各小节） |
| `0028-zsubera-0.27.0.patch` | 7 个文件，+1514 / -69 | 0.27.0 里程碑增量（合并原 0028–0034 未发布分项）：自动化工作流——①多步骤流程保存与手动运行（最多 20 个流程、1–8 步、每步 ≤2000 字节、`{{prev}}` 结论传递、后台标签页顺序执行、`last_steps`/`runs`/完成失败提醒、失败即停）；②定时计划 `kind=workflow` 触发并回写计划 `last_*`/`runs` 与「定时流程完成/失败：<name>」提醒；③页面盯梢 `action_workflow_id` 命中触发（以盯梢网址为起点、写 `last_action_*`/`action_runs`、与自动任务互斥、无效流程校验）；④流程参数 `{{input}}`（默认值、手动运行覆盖 `.workflow-run-input`、计划 `workflow_input` 覆盖、2000 字节上限与单次扫描展开）；⑤单步失败自动重试 `retries` 0–3（同一展开意图重跑、`last_steps[].attempts`、耗尽才失败、定时/盯梢中间重试不提前收口）；⑥流程就地编辑（按 `id` 原地更新、保留运行历史与计划/盯梢绑定、运行中拒绝编辑、不存在 id 校验）；⑦中断恢复（`resume` 检查点随步骤推进落盘、启动归一化 `已中断`、`继续运行` 仅执行未完成步骤并保留已完成 `last_steps`）；附带 `WaitForScheduledTabLoad` 使用本次实际打开地址、卡片无运行时间时显示状态等；以 `kZsuberaVersion = "0.27.0"`。基线 0.26.1 提交 `e035bb714ce2d`，`chromium/src` 提交 `93c7a40d213b0` |
| `0029-zsubera-0.28.0.patch` | 9 个文件，+1103 / -49 | 0.28.0 里程碑增量（合并原 0029–0031 未发布分项）：记忆与知识体系——①设置页统一「记忆与知识」面板（`data-section="memory-panel"`/`#memory-panel`：汇总 N/10·N/50·历史 N 条、统一列表含全局/站点笔记与只读历史、范围筛选 `.memory-filter`、关键词 AND 搜索 `#memory-search`、行内新增/编辑/删除、与任务页记忆区共享状态）；②记忆作用域导出与导入（`zsubera-agent-memory` v1，`BuildMemoryExportJson(scope)` 按 all/global/site/history 仅输出对应列表与 `counts`，`exportMemory` 写 `zsubera-agent-memory-<scope>-<ts>.json` 到报告导出目录；`ImportMemoryJson` 校验 format/version/隔离会话并按 note、origin+note、id 去重合并、遵守上限、标记 imported，`importMemory` 返回汇总并刷新面板；界面提供 `#memory-export-scope`/`#memory-export`/`#memory-import-file`/`#memory-transfer-status`）；③混合检索（UI `#memory-hybrid` 与 `search_memory` 工具 `mode=keyword|hybrid`：关键词覆盖率 + UTF-16 字符二元组 Dice + 紧凑查询包含，`score=exact*3+coverage*2+similarity*2+contains*1`，相似度 ≥0.18 或命中任一关键词纳入；UI 跨作用域排序显示 `相关度` 徽标，工具分作用域稳定排序后应用 5/8/5 上限并返回 `mode/score/exact/similarity/matched_tokens`，非法 mode 报错，schema/提示同步）；设置分区增至 13（导航图标 14），`m8_nativeui_e2e` 计数同步；以 `kZsuberaVersion = "0.28.0"`。基线 0.27.0 提交 `93c7a40d213b0`，`chromium/src` 提交 `b7cd2989d570d` |
| `0030-zsubera-0.29.0.patch` | 12 个文件，+1357 / -46 | 0.29.0 里程碑增量（合并原 0030–0034 未发布分项）：治理与可靠性——①策略可视化与本地策略模拟器（`#policy-matrix` 7 行生效矩阵、`#policy-test-host`/`#policy-test-action`/`#policy-test-run`/`#policy-test-result` 基于当前表单与只读模式的本地判定、决策徽标样式）；②审批记忆（`<profile>/zsubera-agent-approval-memory.json` 记录手动/挂起确认的批准/拒绝，最新在前最多 100 条，确认卡片 `#confirm-memory` 站点历史提示，安全策略面板按站点聚合与「设为始终确认/设为禁止写入」快捷加名单、清空，备份包含 `approval_memory`）；③口令加密备份（`BuildEncryptedBackupJson`/`DecryptBackupJson`，PBKDF2-HMAC-SHA256 120000 次 + AES-256-GCM，`zsubera-agent-backup-encrypted` v1，`#backup-password`/`#backup-hint`，导入自动识别与错误口令/篡改报错，`BUILD.gn` 新增 `//crypto`/`//third_party/boringssl`）；④更新清单 Ed25519 签名校验（内嵌公钥 `kUpdateSigningPublicKeyB64`、`ED25519_verify` 规范消息、未签名提示与 `zsubera.updater.require_signed`「仅接受带签名的更新清单」开关、`#update-require-signed`）；⑤复杂任务恢复增强（恢复日志最近 10 条轨迹 + `detail` + `plan`，横幅提示，失败/取消历史任务无结论也可从上次进度续跑「继续这个任务（从上次进度）」）；另含设置页导航即时滚动与清空搜索重置激活项、策略面板说明避免重复匹配「本地数据加密」。以 `kZsuberaVersion = "0.29.0"`。基线 0.28.0 提交 `b7cd2989d570d`，`chromium/src` 提交 `5fb706fe403b2` |
| `0031-zsubera-0.29.1.patch` | 11 个文件，+274 / -167 | 0.29.1 维护增量：更新进度显示与关闭 Chromium 原生更新——`agent_updater.h/.cc` 新增 `ProgressCallback`（`percent/phase/status/received/total`：下载 0–85% 按字节并节流到每 1%、校验 86%、校验通过 90%），`Download` 用 `SimpleURLLoader::SetOnDownloadProgressCallback` 输出「正在下载更新包：N%（x MB / y MB）」等状态；`agent_ui` 新增 `OnUpdateProgress` 并发送 `update-progress`（初始 `connecting`、安装 `installing` 97%、dry-run `dry_run` 100%）；`agent.html` 更新面板新增 `#update-progress`（`#update-progress-bar`/`#update-progress-fill`/`#update-progress-phase`/`#update-progress-percent`）与说明；`app.ts` 新增 `UPDATE_PHASE_LABELS`/`setUpdateProgress`/`hideUpdateProgress`，进度条随事件更新百分比/宽度/阶段标签，失败标红，dry-run 结束于 100%；`app.css` 进度条样式；`version_updater_basic.cc` 与 `version_updater_win.cc` 将 Chromium 原生更新替换为停用实现并返回「Zsubera 已关闭 Chromium 原生更新（Google Update / Chromium Updater）。请前往 chrome://agent「设置 → 软件更新」检查并安装 Zsubera 更新。」；`about_page.ts` 在 `DISABLED` 且带消息时显示该状态；`chrome_browser_main.cc` 不再在 Windows 启动 Chromium 自动更新定时器。以 `kZsuberaVersion = "0.29.1"`。基线 0.29.0 提交 `5fb706fe403b2`，`chromium/src` 提交 `76bdb9daa6df0` |
| `0032-zsubera-0.29.2.patch` | 7 个文件，+128 / -28 | 0.29.2 维护增量：更新下载实时网速——`ProgressCallback` 新增 `bytes_per_sec`（非下载阶段为 0）；`FormatUpdateByteRate` 输出 `B/s`/`KB/s`/`MB/s` 或「计算中」；`UpdateDownloadProgressState` 记录上次百分比/字节/发送时间，下载进度回调在整百分比变化或 ≥250 ms 时触发，按区间瞬时速率与起始平均速率做 EWMA（0.6/0.4）平滑并把实时速度写入状态「正在下载更新包：N%（x MB / y MB，速度 S）」；`agent_ui` 的 `OnUpdateProgress` 与 `update-progress` 事件新增 `speed`（字节/秒）；`agent.html` 进度条 meta 新增 `#update-progress-speed`；`app.ts` 新增 `formatUpdateSpeed`，下载阶段显示速度（无速率时「测速中」），其他阶段清空，并监听 `speed`；`app.css` 速度样式；以 `kZsuberaVersion = "0.29.2"`。基线 0.29.1 提交 `76bdb9daa6df0`，`chromium/src` 提交 `5a98849627f4b` |
| `0033-zsubera-0.30.0.patch` | 10 个文件，+1012 / -1 | 0.30.0 里程碑增量：主动智能与多任务工作台——①页面智能建议：`AgentCdpSession::GetPageInsights`（只读本地 DOM 统计：url/title/lang/text_chars/paragraph_count/heading_count/table_count/table_rows_max/link_count/form_count/input_count/button_count/has_password/code_blocks/selection_chars/price_hits/has_shop_hint，不含页面文本、不改页面）；`AgentService::AnalyzePage` 用短生命周期 CDP 会话分析回调并异步释放；`agent_ui` 新增 `analyzePage` 消息 / `OnPageInsights` / `page-insights` 事件与 `FindNormalWebTargetTab`（排除 chrome://agent，仅 http/https）；前端 `#smart-suggestions` 卡片按统计生成最多 4 个 chip（总结此页/提取表格/分析价格/翻译/整理链接/填写表单/记住本页要点），点击以预设提示词启动新任务。②多标签研究：`getOpenTabs` 消息返回当前窗口普通 http/https 标签页（index/title/url/active），前端 `#research-board` 勾选 2–5 个后组装带 `[N] 《标题》 URL` 来源清单、Markdown 对比表格、来源编号引用与不得编造要求的研究任务并启动。③任务中心：`AgentService::RemoveQueuedBackgroundTask(index)` 逐条移除后台排队并持久化；`removeBackgroundQueue` 消息与 `background-queue-removed` 事件；前端 `#task-center` 展示前台/后台状态与停止/取消按钮、后台排队逐条移除、自动化概况；`agent.html`/`app.css` 新增卡片、chips、研究列表与任务中心样式。以 `kZsuberaVersion = "0.30.0"`。基线 0.29.2 提交 `5a98849627f4b`，`chromium/src` 提交 `e4fb77c6e01ee` |
| `0034-zsubera-0.30.1.patch` | 2 个文件，+25 / -8 | 0.30.1 更新安装修复：`agent_ui.cc` 的更新安装 PowerShell 辅助脚本改为等待主进程退出后再等待安装目录下所有 `chrome`/`Zsubera` 进程退出（最多 20 秒）；用 `Start-Process -PassThru -Wait` 运行安装器并检查退出码；成功（ExitCode 0）才删除已下载的 `Zsubera-<ver>-win64-Setup.exe` 并重新启动 `Zsubera.exe`（失败不重启，安装器错误日志保留在 `%TEMP%\zsubera-setup-error.log`）；安装目录末尾分隔符规范化。`agent_updater.h` `kZsuberaVersion = "0.30.1"`。基线 0.30.0 提交 `e4fb77c6e01ee`，`chromium/src` 提交 `17433881c41bd` |
| `0035-zsubera-0.30.2.patch` | 4 个文件，+7 / -72 | 0.30.2 移除 Chrome 桌面搜索 / 任务栏推广残留（Omnibox Everywhere / Loomnibox）：`global_features.cc` 不再创建 `OmniboxEverywhereController`（即使 field trial 或 `--enable-features=OmniboxEverywhere` 开启，也不注册热键/后台驻留/任务栏固定/托盘图标、不弹「Search with Zsubera from anywhere」引导）；`omnibox_next_features.cc` 的 `IsOmniboxEverywhereEligible` 恒返回 false（设置页桌面搜索分区、搜索入口与旧 `--omnibox-everywhere` 快捷方式回退为普通浏览器窗口）；`browser_ntp_promos.cc` 删除 Omnibox Everywhere 的 NTP 推广注册与辅助函数；`agent_updater.h` `kZsuberaVersion = "0.30.2"`。基线 0.30.1 提交 `17433881c41bd`，`chromium/src` 提交 `a55c026aa8640` |
| `0036-zsubera-0.30.3.patch` | 5 个文件，+708 / -183 | 0.30.3 侧边栏任务优先布局与窄屏可读性重做：任务视图 DOM 重排为输入框 → 确认/接管/计划/流式 → 结论 → 次级工具；智能建议、多标签研究、模板与记忆（新分组容器，原控件 id 不变）、任务中心支持 `.task-collapsible` 折叠，窄屏默认只展开建议区，头部三列 Grid（标题/摘要省略/展开箭头）+ 展开时操作按钮第二行；建议 chips 窄屏胶囊化，多标签列表单行标题省略；`renderMarkdownInto` 为 `td` 写入 `dataset['label']` 并在 ≤520px 将表格视觉转为字段卡片行；修掉 `#app`/`#view-task` 双层 padding、`header` 负 margin 10px 溢出与 `#budget-row` 预算/用量徽章重叠；`HandleStartTask` isolate 分支启动隔离任务后同样隐藏悬浮面板；`agent_updater.h` `kZsuberaVersion = "0.30.3"`。基线 0.30.2 提交 `a55c026aa8640`，`chromium/src` 提交 `3268aeec4fb87` |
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

# 2) 按序应用全部补丁（含二进制图标；0003 依赖 0002，0004–0025、0026-zsubera-0.26.0.patch、0027-zsubera-0.26.1.patch、0028-zsubera-0.27.0.patch、0029-zsubera-0.28.0.patch、0030-zsubera-0.29.0.patch、0031-zsubera-0.29.1.patch、0032-zsubera-0.29.2.patch、0033-zsubera-0.30.0.patch、0034-zsubera-0.30.1.patch、0035-zsubera-0.30.2.patch 与 0036-zsubera-0.30.3.patch 依次叠加）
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
git apply --binary ..\..\chromium-patches\0024-zsubera-0.24.0.patch
git apply --binary ..\..\chromium-patches\0025-zsubera-0.25.0.patch
git apply --binary ..\..\chromium-patches\0026-zsubera-0.26.0.patch
git apply --binary ..\..\chromium-patches\0027-zsubera-0.26.1.patch
git apply --binary ..\..\chromium-patches\0028-zsubera-0.27.0.patch
git apply --binary ..\..\chromium-patches\0029-zsubera-0.28.0.patch
git apply --binary ..\..\chromium-patches\0030-zsubera-0.29.0.patch
git apply --binary ..\..\chromium-patches\0031-zsubera-0.29.1.patch
git apply --binary ..\..\chromium-patches\0032-zsubera-0.29.2.patch
git apply --binary ..\..\chromium-patches\0033-zsubera-0.30.0.patch
git apply --binary ..\..\chromium-patches\0034-zsubera-0.30.1.patch
git apply --binary ..\..\chromium-patches\0035-zsubera-0.30.2.patch
git apply --binary ..\..\chromium-patches\0036-zsubera-0.30.3.patch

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
