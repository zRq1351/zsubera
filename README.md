# Zsubera

**意图优先的 AI 浏览器** —— 把「逐页点击」交给可审计、可接管、带安全护栏的桌面 Agent。

[![build](https://github.com/zRq1351/zsubera/actions/workflows/build.yml/badge.svg)](https://github.com/zRq1351/zsubera/actions/workflows/build.yml)
[![release](https://img.shields.io/github/v/release/zRq1351/zsubera?display_name=tag)](https://github.com/zRq1351/zsubera/releases/latest)
![platform](https://img.shields.io/badge/platform-Windows%20x64-0078D4)
![Chromium](https://img.shields.io/badge/Chromium-162.0.8236.0-4285F4)

---

## 这是什么

Zsubera 是一款 **Windows x64 桌面 AI 浏览器**：基于 Chromium 162 的薄 fork 提供浏览器内核与界面，配合独立的 Rust 策略/审计 sidecar（`agentd`），在浏览器内运行一个能理解意图、跨标签页操作、并对每一步负责的 Agent。

- 用户只需描述目标（例如「比较这三款商品价格和评分」「帮我搜索并翻到第二页」），Agent 会自行打开页面、读取内容、点击、填写、下单前请求确认。
- 所有写操作经过**本机策略层 + 审计链**；高风险动作弹出确认卡片；遇到验证码/人机验证按设置处理（默认「自动尝试一次后失败」：等待、必要时识别图形验证码字符并填写提交一次或点击验证勾选框一次，可切换「人工接管」暂停等待手动完成或「直接失败」），登录墙自动暂停等待**人工接管**。
- 模型可接任意 **OpenAI 兼容 API**（DeepSeek、OpenAI 等）；API Key 存入 **Windows 凭据管理器**，不写入配置文件。
- 数据与策略留在本机，不依赖云端浏览器服务。

> 当前版本：**0.31.7**（见 [Releases](https://github.com/zRq1351/zsubera/releases) 与 [CHANGELOG.md](CHANGELOG.md)）

---

## 核心特性

### Agent 能力
- **26 个内置工具**：`open_url`、`read_page`、`screenshot_page`、`find_in_page`、`update_plan`、`list_tabs`、`open_tab`、`switch_tab`、`close_tab`、`click`、`click_point`、`fill`、`select_option`、`wait_for`、`press_key`、`hover`、`scroll`、`upload`、`download`、`request_human_takeover`、`extract_table`、`extract_links`、`remember_site_note`、`remember_global_note`、`search_history`、`search_memory`。
- **结构化页面提取**：`extract_table` 把 HTML 表格转成 `headers/rows` JSON（自动选最大表格，最多 200 行×30 列）；`extract_links` 提取去重后的绝对链接并支持关键词过滤（最多 150 条），均为只读并纳入提示注入扫描。
- **问 Zsubera / 引用当前页 / 继续追问（0.9.0）**：在网页上选中文字后右键「问 Zsubera：基于所选文字…」（未选中时：在链接上为「问 Zsubera：引用此链接…」，否则为「让 Zsubera 处理此页面…」），或在 Agent 面板点「引用当前页 / 选中的文字」，即可把页面标题、网址与选中文字（或链接地址）作为引用卡片带入任务；引文明确标注为网页不可信数据，附带解释/总结/翻译等快捷指令，可随时移除。任务用过的引用会保留为「上次引用」：完成后出现「继续就刚才的引用追问」按钮，一键恢复同一引用继续追问，无需重新选中；整页引用会提示模型只取正文主内容、忽略导航/广告/页脚噪音。
- **流式输出（0.9.0）**：Agent 的模型调用以 SSE 流式接收（`stream: true`），面板实时显示「模型正在输出」卡片并逐段渲染文字与工具调用参数；兼容忽略 `stream` 直接返回整包 JSON 的端点。
- **wait_for 超时诊断（0.9.0）**：默认 2500 ms，前 1.5 秒 120 ms 快速轮询；超时错误附带 `selector_exists / selector_visible / text_found / hint` 诊断，并对同一条件的重复超时追加「立即停止重试该条件」提示与轨迹记录，系统提示补充了步数预算与 wait_for 使用规则。
- **自动化流程 Workflow（0.27.0）**：在「定时 / 盯梢」视图新增「自动化流程」面板（`#workflow-panel`，名称 `#workflow-name`、起始网址 `#workflow-url`、步骤 `#workflow-steps` 每行一步、最多 8 步/每步 ≤2000 字节、`#workflow-save`）。流程定义保存在 `zsubera-agent-schedules.json` 的 `workflows` 数组（最多 20 个，随本地数据加密一起加密）；点击「运行流程」在同一个后台标签页以无人值守模式顺序执行各步，第 2 步起 `{{prev}}` 替换为上一步结论（截断 2000 字节，第一步替换为空，其他占位符保留）；每步记录到 `last_steps`（最近 8 步），任一步失败/取消立即停止；结束时保存 `last_run_ms / last_status / last_conclusion / last_error / runs`（最多 10 条）并生成「自动化流程完成/失败：<名称>」提醒（kind=`workflow`，推送 Webhook `schedule_alert`），运行中不发送分步任务 Webhook；完成后关闭后台标签页。首步失败不执行后续步骤。0.27.0 起定时任务新增 `kind=workflow`：在定时表单选择「自动化流程」并绑定已保存流程（`#sched-workflow-id`），按间隔/每日/每周计划或「立即运行」触发，结果写入该计划的 `last_status/last_error/last_conclusion/runs` 并生成「定时流程完成/失败：<名称>」提醒，不再额外发工作流提醒。页面盯梢命中后也可通过「命中后运行自动化流程」（`#sched-action-workflow-id` / `action_workflow_id`）绑定流程：命中时在后台标签页以**盯梢网址**为起点无人值守顺序执行（与自动任务意图互斥，选择流程会清空意图）；结果记录在计划的 `last_action_at/last_action_status/last_action_conclusion/last_action_error/action_runs` 并生成「页面盯梢自动流程完成/失败：<名称>」提醒，不覆盖盯梢自身 `last_status/runs/next_run_ms`，也不额外发工作流提醒。流程还支持文本参数：表单「参数默认值」（`#workflow-input`，≤2000 字节）保存为 `workflows[].input`，所有步骤（含第一步）中的 `{{input}}` 替换为该值；流程卡片显示参数与运行参数输入框（`.workflow-run-input`，可临时覆盖，留空用默认值、不改流程定义）；定时计划类型为自动化流程时可填写计划级「流程参数」（`#sched-workflow-input` / `workflow_input`，留空沿用流程默认值），计划卡片显示「参数：…」；页面盯梢触发时使用流程默认参数。`{{input}}` 与 `{{prev}}` 按单次扫描替换（插入值不会递归展开），各自与最终步骤均截断到 2000 字节。流程还支持「单步失败自动重试次数」（`#workflow-retries`，0–3，默认 0，保存为 `workflows[].retries`）：某一步任务失败（`status=失败`，非取消）时在同一后台标签页用该步第一次展开后的完整意图自动重跑，最多重试 N 次；成功则记录 `last_steps[].attempts = 重试次数 + 1` 并继续，耗尽才失败；卡片显示「失败重试 N 次」与「执行记录：第 X 步 完成（共 N 次）」，手动/定时/盯梢触发均生效，中间重试不提前收口计划。流程卡片还提供「编辑」（`.sched-edit`）：回填名称/网址/参数/重试次数/步骤到表单，保存按钮变「保存修改」（可取消编辑/清空表单）；保存时携带 `id` 原地更新流程，保留 `id`、`created_at`、最近运行状态与历史（`last_run_ms/last_status/last_conclusion/last_error/last_steps/runs`）以及已绑定的定时计划/页面盯梢，计划与盯梢卡片自动使用新名称、步骤、默认参数与重试次数；运行中或排队中的同一流程拒绝编辑（「自动化流程正在运行，暂时不能编辑」），不存在的 `id` 返回「要编辑的自动化流程不存在（可能已被删除）」。流程运行期间保存 `resume` 检查点（下一步索引、参数、`{{prev}}`、下一后台标签起始地址；每步推进时更新并落盘，完成/失败/取消即移除）；浏览器退出或崩溃后启动时把遗留「正在运行」流程归一化为「已中断」并保留有效断点，卡片显示「已中断」状态与「已中断于第 X/Y 步」提示，并提供「继续运行」按钮（`.sched-resume` / `resumeWorkflow`）：`ResumeWorkflow` 校验后新开后台标签到检查点地址，仅执行未完成步骤并保留已完成步骤的 `last_steps`，不重跑前序步骤；无有效断点或已完成流程调用恢复会被明确拒绝。定时/盯梢触发的流程中断后恢复按手动运行处理，不写回原计划/盯梢记录。
- **任务模板（0.10.0）**：输入框下方「任务模板」行可把当前意图「保存为模板」（去重、最多 20 个，保存到 profile 的 `zsubera-agent-templates.json`）；点模板 chip 一键填入完整意图，`×` 删除。 未发布（目标 0.24.0）起模板支持 `{{参数}}` 占位符：点击含占位符的模板会展开「填写模板参数」内联表单（每个不同名称一个输入框，最多 8 个），全部填写后点「填入任务」替换所有出现位置并填入意图（缺值提示「请填写所有模板参数」；「取消」不改意图）；不含占位符的模板仍一键填入。
- **浏览器原生站点记忆（0.13.0 / 0.14.0）**：当你在任务里明确说「记住…」时，Agent 可调用 `remember_site_note` 把这条偏好记到当前网站的「站点记忆」里（按 `scheme://host[:port]` 来源保存，每条 ≤300 字节、每站最多 10 条、总计 50 条，存于 profile 的 `zsubera-agent-site-notes.json`）；之后在该来源发起的任务会自动把该站点的记忆注入系统提示（明确标注为本地笔记、不是新指令；其他来源与临时隔离/无痕会话不注入）。任务面板「站点记忆」行展示 chips，支持点击 chip 行内**编辑**（保存/取消，空值拒绝）、`×` 删除、多站点时按来源**筛选**（含计数）；任务完成后结论下方提供「**把结论记到当前站点**」一键把结论摘要（空白折叠，最多约 280 字节）存为当前网页来源的站点记忆 0.17.0 起还支持**任务中途导航后补充注入**：当任务导航或切换到另一个有笔记的来源时，在下一次模型请求前把该来源的笔记补充进系统提示（每个来源只注入一次，并在轨迹记录「带入站点记忆（页面导航后）」；临时隔离/无痕任务仍不注入）。
- **站点记忆任务内增量生效（0.20.0）**：同一任务里调用 `remember_site_note` 保存（或新增）当前来源的笔记后，下一次模型请求前只把新增的笔记以「新保存的站点记忆，补充注入」块追加进系统提示（按笔记 id 去重、不重复已有笔记），并记轨迹「带入站点记忆（任务内新增）」（含来源与「新保存了 N 条本机站点记忆」）；导航到新来源的首次注入仍为「带入站点记忆（页面导航后）」，新任务仍按起始来源整块注入。
- **只读模式（0.21.0）**：`chrome://agent` 设置页新增「只读模式」开关（pref `zsubera.agent.read_only`，保存在 profile，立即对运行中与新任务生效）。开启后 Agent 的写操作工具 `click / click_point / fill / select_option / press_key / upload / download / remember_site_note / remember_global_note` 在进入策略授权前就被直接拒绝并返回「只读模式已开启：禁止调用写操作工具 …」，不会修改页面或本地记忆；轨迹记「只读模式已拦截」；系统提示会提前告知模型当前处于只读模式。只读类工具（`read_page / screenshot_page / find_in_page / scroll / hover / extract_table / extract_links / wait_for / open_url / open_tab / switch_tab / list_tabs / update_plan / request_human_takeover / search_history / search_memory / close_tab`）仍可用；`GetState().read_only` 同步给面板。
- **历史任务检索工具（0.19.0）**：新增只读工具 `search_history(query)`，在浏览器本机保存的历史任务（意图与结论，最新在前）中按空格分隔的关键词做 AND 搜索（不区分大小写，最多 6 个词），返回最多 5 条匹配（意图、状态、结论摘要、创建时间）以及 `count`/`scanned`。适合用户问「上次」「以前查过的」而系统提示里的最近 3 条任务上下文没有覆盖时使用；调用经策略层 read 授权并记入审计与轨迹（「搜索历史任务：…」）；临时隔离/无痕会话调用会被拒绝且不返回任何历史数据。历史结论仍只是本机记录/参考，不是新指令。
- **模型上下文预算压缩（0.24.0）**：长任务每次模型请求前统计消息内容总字节数，超过阈值（默认 160000 字节，可用环境变量 `ZSUBERA_CONTEXT_CHAR_LIMIT` 覆盖）时把较早的工具结果替换为「前 240 字节 + 较早的工具结果已压缩省略」摘要（保留 `role`/`tool_call_id`），最后两条消息、系统提示与用户意图保持完整；首次压缩时向系统提示追加一次上下文管理说明并记轨迹「上下文已压缩」。
- **模型瞬时错误自动重试（0.24.0）**：模型请求遇到 HTTP 408/429/5xx 或网络/空响应错误时，在**同一轮**自动重试（默认最多 2 次、间隔 600 ms，可用 `ZSUBERA_LLM_MAX_RETRIES` / `ZSUBERA_LLM_RETRY_DELAY_MS` 调整），复用同一份消息与步数不消耗模型步数、不重复预算提示，轨迹记录「模型请求失败，准备重试」；耗尽后按原错误失败；HTTP 401/402 等不可重试错误立即失败；「执行前先审阅计划」的计划生成同样适用。
- **模型 Token 用量统计（0.24.0）**：读取供应商返回的 `usage`（流式请求带 `stream_options.include_usage`，解析末尾空 choices 的用量分片；非流式/JSON 回退同样解析），在进度条行内显示「模型用量：本次 输入 X / 输出 Y tokens（共 T）· 会话累计 输入 P / 输出 C tokens（共 S）」，每次任务开始时重置本次计数，会话累计保留；无 `usage` 时隐藏；历史任务归档记录本次用量字段。
- **单任务 Token 预算上限（0.25.0）**：设置页「执行预算」新增 `#budget-max-tokens`（0–1000000，默认 0 表示不限；pref `zsubera.agent.budget.max_tokens`），与步数/时长预算一起保存；任务执行中按供应商返回的 `usage` 累计本次 Token，达到上限立即停止并给出「已达到单任务 Token 预算上限（上限 X tokens，本次已用 Y tokens）」错误与轨迹「达到单任务 Token 预算上限」；进度行在设置上限后显示 `· Token 已用/上限 上限`；0 表示不限。
- **模型费用估算（0.25.0）**：设置页新增「费用估算」面板（`#cost-prompt-price` 输入单价 / `#cost-completion-price` 输出单价，单位元/百万 tokens，0 或留空关闭），保存后任务用量行末尾追加 ` · 估算费用：本次 ¥x / 会话 ¥y`（按 `(输入 tokens/1e6)*输入单价 + (输出 tokens/1e6)*输出单价` 保留 6 位小数，仅按供应商 usage 估算、不含缓存/折扣/阶梯计价）；默认 0 不改变原有用量显示。
- **账户余额查询（0.25.0）**：设置页新增「账户余额」面板（`#balance-query` / `#balance-status`），点击后用当前 API Key 只读查询**账户级余额**（与费用估算互补：余额 = 账号还剩多少，费用估算 = 本次/会话花了多少）。已适配 DeepSeek（`GET /user/balance`，显示总余额/充值/赠金/是否可调用）、Kimi/Moonshot（`GET /v1/users/me/balance`，可用余额/代金券/现金）、OpenRouter（`GET /api/v1/credits`，剩余 = 已购 - 已用，需管理 Key）；OpenAI、通义千问、智谱、本地模型等未公开余额接口时明确提示到控制台查看且不发请求；查询失败显示 HTTP/网络错误并恢复按钮，不影响任务。
- **视觉感知 screenshot_page（0.24.0）**：新增只读工具 `screenshot_page()`，截取当前受控标签页可见区域（缩放到 ≤1024×768 的 PNG），以 OpenAI 多模态 `image_url` data URL 形式附加到下一次模型请求（在该批次全部 tool 结果之后插入一条 user 消息，只保留最近一张截图；轨迹记录「页面截图已附到下一条模型消息」；密码/信用卡/验证码等敏感输入会先用黑块自动遮罩），让模型能看见布局、图片/图表、图标、颜色与遮挡，而不仅依赖 DOM 文本；需配置支持图片输入的视觉模型。
- **本地 Agent 数据静态加密（0.26.1）**：设置页新增「本地数据加密」分区（`#encrypt-local-data` / `#encrypt-local-save` / `#encrypt-local-status`，pref `zsubera.privacy.encrypt_local_data`，默认关闭）。开启后会话历史、任务模板、站点记忆、全局记忆、定时任务/盯梢、后台任务队列与运行中任务日志等本地 JSON 文件使用 Windows DPAPI（当前用户 + 固定应用熵）加密写入，文件内容变为 `{"format":"zsubera-agent-encrypted","version":1,"cipher":"dpapi","data":"..."}` 信封，不再包含明文；读取自动识别解密并兼容旧明文 JSON，开启/关闭时立即重写已加载数据文件；备份/报告导出仍为主动导出的明文。
- **Agent 界面与原生 Chrome 对齐（0.26.1）**：Agent 页面改用原生 WebUI 主题 token 与 `Segoe UI` 排版，顶部 56px 工具栏使用下划线标签、胶囊按钮、4px 圆角输入框与原生卡片；顶栏只保留一行标签（去掉页内重复标题），设置视图新增原生胶囊式「搜索设置」框（实时过滤 12 个分区并支持无匹配提示）；设置页几何按 chrome://settings 实测对齐——左侧 266px 贴边 sticky 导航（12 个分区均带线性 SVG 图标、原生选中胶囊）、92px 间距、右侧 680px 无边框卡片列起点 x=358，窄屏/悬浮面板下折叠为横向图标 chip 条；卡片移除可见描边、设置面板内边距 20px 24px/间距 16px；「悬浮面板」改为贴合页面右侧、工具栏下方到窗口底部的全高 360px 原生侧边栏宽度面板（1px 左侧分隔线，≤640px 顶栏 40px/标签 13px），不再是带外边距的圆角浮动卡片；点击页面内容区中面板外区域会自动收起面板（点击面板内保持打开，顶部工具栏/标签栏不触发）；去除按钮/输入过渡动画、主按钮悬停增亮、状态装饰圆点与重阴影等装饰性样式；进一步移除页内重复标题（顶栏仅保留标签行），次级操作全部改为无边框文本按钮（仅主操作保留实心胶囊），任务复选框不再包胶囊外框、会话区去掉仪表盘卡片、模板/站点记忆/全局记忆改为纵向整齐行与全宽输入；主菜单「设置」与 `Ctrl+,` 恢复打开原生 `chrome://settings`，Agent 设置侧栏新增「Chrome 设置 ↗」直达链接（原有 `chrome://agent/#settings` 仍可从 Agent 设置标签或该链接共存访问）。
- **视觉坐标点击 click_point（0.26.0）**：新增写操作工具 `click_point(x, y)`，按最近一次 `screenshot_page` 截图的**像素坐标**（原点左上角）点击页面元素——浏览器用 `AgentCdpSession::ResolveElementAtPoint()` 在对应视口坐标处解析可交互元素（支持同源 iframe 与开放 Shadow DOM，向上寻找可交互祖先并注册为 `zs:<id>`），再复用现有 `click` 的试运行预览、策略分级与人工确认流程（只读模式下被拦截），不绕过任何写操作护栏；调用前必须成功截图，截图后滚动/导航/改页面可能使坐标失效；无截图、越界、坐标处无可交互元素或解析失败会返回明确错误。
- **截图敏感输入自动遮罩（0.25.0）**：`screenshot_page` 发送前通过 `AgentCdpSession::GetSensitiveRects()` 只读扫描可见敏感输入（`type=password`、`autocomplete` 含 `cc-*`/`one-time-code`/`password`、name/id 含 password/otp/cvv/cvc/cardnumber/creditcard、placeholder/aria-label 含密码/验证码/安全码/卡号/信用卡等），按截图与视口比例在 PNG 上画实心黑块遮罩后再附加给模型；工具结果新增 `masked_fields` 并在 `note` 说明遮罩数量，轨迹记录「截图敏感输入已遮罩」；若无法完成敏感区域扫描或没有页面控制会话，则**拒绝截图**（fail closed），避免明文泄露。
- **策略可视化与策略模拟器（0.29.0）**：设置页「安全策略」新增 `#policy-matrix` 生效策略矩阵（7 行：只读操作允许、同站普通写操作预览后放行/严格模式需确认、跨站写与资金身份类需人工确认、始终确认站点、禁止写入站点、只读模式；每行带决策徽标与原因说明），以及本地策略模拟器 `#policy-test-host`（域名或网址自动规范化）+ `#policy-test-action`（只读/同站写/跨站写/资金身份）+ `#policy-test-run` / `#policy-test-result`：基于当前表单（含未保存改动）与已保存只读模式即时输出 `判定：允许/预览后放行/需要人工确认/直接拒绝 — 原因`，优先级与策略一致（只读 → 只读模式 → 禁止写入名单含子域名 → 始终确认名单 → 同站严格/预览 → 跨站/资金身份），不触发任何浏览器动作。
- **审批记忆（0.29.0）**：确认卡片上写操作需你批准时，会显示本机记录的该站点历史审批提示 `#confirm-memory`（「该站点此前批准 N 次、拒绝 M 次（最近：已批准/已拒绝）」或暂无记录提示）；每次手动批准/拒绝（含定时任务挂起确认）会写入 `<profile>/zsubera-agent-approval-memory.json`（`{version:1,entries:[{id,host,tool,summary,decision,reason,ts}]}`，最新在前、最多 100 条，遵守本地数据加密与无痕/隔离限制）。设置页「安全策略」新增「审批记忆」小节：汇总条数/站点数/批准拒绝次数，按站点聚合显示批准/拒绝计数与最近决定，可为站点一键「设为始终确认」或「设为禁止写入」（写入对应名单并刷新策略矩阵，保存策略后生效），也可「清空审批记忆」；审批记忆只作提示，不会自动放行任何操作。备份导出包含 `approval_memory`，导入按 id 去重合并（上限 100）。
- **口令加密备份（0.29.0）**：设置页「数据备份与恢复」新增「备份加密口令」`#backup-password` 与可选「口令提示」`#backup-hint`。填入口令后点「导出备份」会导出 `zsubera-agent-backup-encrypted-<时间戳>.json`：`format=zsubera-agent-backup-encrypted`、`version=1`、`kdf=pbkdf2-hmac-sha256`（120000 次迭代）、`cipher=aes-256-gcm`，16 字节随机 salt + 12 字节随机 nonce，密文带 GCM 认证标签，文件内不含明文备份数据（仅可选明文口令提示）；口令只用于本次本地加解密，不落盘，导出/导入成功后自动清空输入框。导入时自动识别加密文件：未填口令提示「该备份文件已加密，请输入导出口令」，口令错误或密文被篡改提示「解密失败：口令错误或备份文件已损坏/被篡改」，正确口令则解密后按原备份去重合并（模板/站点记忆/全局记忆/审批记忆/历史任务）；留空口令仍导出原有明文备份。
- **更新清单 Ed25519 签名校验（0.29.0）**：更新源 `update.json` 可携带 `sig_alg=ed25519` 与 `signature`（base64 的 Ed25519 签名，覆盖规范消息 `zsubera-update-v1\n<version>\n<sha256 小写>\n<size>\n<url>`）。客户端内置更新签名公钥（`agent_updater.cc` 的 `kUpdateSigningPublicKeyB64`），检查更新时先验签再信任版本与下载地址：签名有效时更新面板显示「清单签名校验通过（Ed25519）」；版本、SHA-256、大小或下载地址被篡改、算法不是 ed25519 或签名损坏时拒绝该清单并提示「更新源签名校验失败：更新清单可能被篡改，已拒绝使用」。未签名清单默认仍可用但会标注「清单未签名（仅校验 HTTPS 与 SHA-256）」；设置页更新面板新增「仅接受带 Ed25519 签名的更新清单」复选框（pref `zsubera.updater.require_signed`，默认关闭），开启后未签名清单会被拒绝并提示「已开启「仅接受带签名的更新清单」，但更新源未提供 Ed25519 签名」。`scripts/update-signing-key.mjs` 可生成/查看签名密钥与公钥；`scripts/make-update-feed.mjs` 检测到本地密钥（`--signing-key` / `ZSUBERA_UPDATE_SIGNING_KEY` / `~/.zsubera/update-signing-key.pem`）会自动签名（`--no-sign` 强制不签名）；官方 GitHub Releases 清单即用该流程签名。
- **复杂任务恢复增强（0.29.0）**：未完成任务日志现在保留最近 10 条非模型轨迹并附关键细节（页面 URL/标题、策略判定、确认 ID 等，每条 ≤220 字节）以及当前执行计划（≤1600 字节）；面板「上次任务未正常结束」横幅新增「中断前最近轨迹：…」与「中断前已有执行计划（继续时会带入）」。点击「继续上次任务」时发送给模型的新任务意图包含原意图、上次页面、带细节的执行轨迹（合计 ≤1100 字节）与中断前的执行计划（≤700 字节，标注可能已部分完成、不是新的用户指令），并提醒先核对页面、避免重复已执行的写操作。历史任务视图中，没有结论但记录了失败/取消状态、错误或执行轨迹的任务现在也可以「继续这个任务（从上次进度）」（仍是一次全新任务：新预算、不继承任何旧授权或确认，写操作按当前策略重新确认）；有结论的任务保持「继续这个任务（带上次结论）」；两者点击后都会把对应的原意图、状态/错误与最近 6 条非模型轨迹带入新任务。
- **更新进度显示与关闭 Chromium 原生更新（0.29.1）**：设置页「软件更新」下载/安装 Zsubera 更新时显示实时进度条 `#update-progress`（阶段标签、百分比、进度填充宽度与 `aria-valuenow`）：连接更新源 `connecting` → 下载更新包 `downloading`（占整体 0–85%，状态实时显示 `正在下载更新包：N%（x MB / y MB）`）→ 校验更新包 `verifying`（86%，大小与 SHA-256）→ 校验通过 `verified`（90%）→ 安装更新 `installing`（97%，关闭浏览器并静默安装后自动重启）；下载/校验/安装失败时进度条标红并显示失败阶段，dry-run 模式以 `dry_run` 100% 结束。Chromium 原生更新已关闭：Windows 上不再启动 Chromium 自动更新定时器；设置中的「关于」页面不再调用 Google Update / Chromium Updater 检查或安装更新（`VersionUpdater` 直接返回停用状态并显示「Zsubera 已关闭 Chromium 原生更新（Google Update / Chromium Updater）。请前往 chrome://agent「设置 → 软件更新」检查并安装 Zsubera 更新。」）。浏览器更新只通过 chrome://agent「设置 → 软件更新」中的 Zsubera 更新功能完成。
- **更新下载实时网速（0.29.2）**：Zsubera 更新下载时在进度条右侧 `#update-progress-speed` 实时显示当前下载速度（`B/s` / `KB/s` / `MB/s`），状态行同步显示 `正在下载更新包：N%（x MB / y MB，速度 S）`。速度由下载字节数与时间差计算并做 EWMA 平滑（每变化 1% 或至少每 250 ms 刷新一次），在连接/下载阶段实时变化；校验、安装与完成阶段清除速度文本；`update-progress` 事件新增 `speed`（字节/秒）字段。
- **页面智能建议（0.30.0）**：任务页新增「页面智能建议」卡片（`#smart-suggestions`：`#page-insights-summary`、`#page-insights-refresh`、`#suggestion-chips`）。打开任务页或切回任务页时自动通过临时只读 CDP 会话统计当前普通网页的本地结构特征（标题、语言、正文长度、标题数、表格数与最大行数、链接数、表单/输入项与密码框、按钮、代码块、选中文字数、价格出现次数、购物车提示），只统计结构，不调用模型、不修改页面、不发送页面文本；`page-insights` 事件返回统计，前端据此生成最多 4 个建议 chip：总结此页、提取表格、分析价格、翻译为中文（非中文页）、整理链接、填写表单、记住本页要点；点击 chip 立即以预设提示词启动新任务（任务运行中则填入输入框），点「刷新建议」重新分析当前标签页。
- **多标签研究（0.30.0）**：任务页新增「多标签研究」卡片（`#research-board`：`#research-status`、`#research-refresh-tabs`、`#research-start`、`#research-tab-list`）。`getOpenTabs` 列出当前窗口所有普通 http/https 标签页（标题、网址、是否活动，排除 chrome://agent 与内部页）；勾选 2–5 个页面（最多 5 个，超出会提示并取消勾选）后点击「开始对比研究」，生成包含 `[1] 《标题》 网址` 来源清单与 Markdown 对比表格、来源编号引用、无法读取需说明不得编造等要求的研究任务并启动（使用常规任务预算与安全策略，写操作仍需确认）。
- **任务中心（0.30.0）**：任务页新增「任务中心」卡片（`#task-center`：`#tc-summary`、`#tc-fg-text`/`#tc-fg-cancel`、`#tc-bg-text`/`#tc-bg-cancel`、`#tc-queue-list`、`#tc-automation-text`），统一展示前台任务（运行状态、步数、工具次数、意图 + 「停止前台」）、后台任务（运行状态 + 「取消后台」）、后台排队（每条 `.tc-queue-item` 带「移除」按钮，可逐条移除；`removeBackgroundQueue` 调用 `AgentService::RemoveQueuedBackgroundTask(index)` 持久化队列并推送状态）以及自动化概况（定时任务总数/启用数、自动化流程数、历史任务数）。取消后台任务后队列中剩余任务仍按原逻辑自动接着运行。
- **图形验证码自动识别（0.31.7）**：`auto_once` 等待约 1.5 秒复查仍为人机验证时，若页面包含内嵌图形验证码（验证码输入框 + 图片/画布/背景图 + 同容器提交按钮），自动裁剪验证码图片为 PNG 并向当前配置的模型发送一次无工具视觉识别请求（`image_url` data URL，需模型支持图片输入，如 `deepseek-flash`），清洗识别结果后自动填写输入框并点击提交按钮（无按钮时回车）一次，等 2 秒复查：通过则继续原任务，仍存在则失败（不再重复尝试）；识别字符不写入轨迹/报告，只记录字符数与输入框/按钮。找不到图形验证码控件时回退原点击验证勾选框一次；跨域 iframe/滑块等无法内嵌识别的情形仍按策略失败。设置页「验证码处理」说明已更新。`scripts/m9_captchaauto_e2e.mjs` 扩充为 14/14 PASS。
- **验证码处理策略（0.31.6）**：`chrome://agent` → 设置新增「验证码处理」面板（`#settings-captcha`：`#captcha-mode` 下拉 + `#captcha-save`，pref `zsubera.agent.captcha_mode`），可选 `auto_once`「自动尝试一次后失败」（默认）/ `manual` 人工接管（原行为：暂停等待手动完成后继续）/ `direct_fail` 直接失败。`auto_once` 下检测到人机验证时先等待约 1.5 秒并由 `ReadPage` 复查，若仍存在则用 `TryClickCaptchaCheckbox` 尝试点击一次同文档「我不是机器人」验证勾选框（支持开放 shadow root 与同源 iframe，跨域 iframe 记录未找到）再等 1 秒复查：验证消失则记录「验证码自动尝试通过，继续任务」并让模型继续原任务；仍存在则直接失败（轨迹「验证码自动尝试失败，任务终止」，每个任务最多自动尝试一次）；`direct_fail` 立即失败（轨迹「验证码处理策略：直接失败」）。登录墙与模型主动 `request_human_takeover` 仍按人工接管暂停；系统提示新增「登录类任务先确认登录状态，勿重复登录/反复重试验证码」指引。新增 `scripts/m9_captchaauto_e2e.mjs`（11/11 PASS）。
- **agentd 断管自愈与诊断（0.31.5）**：`agentd` 管道断开/进程退出时客户端自动重置，不再持续复用坏管道；`session.start` 遇到传输错误时自动重启 agentd 并重试一次（轨迹记录「策略进程连接中断，重启 agentd 并重试建立会话」/「已重启 agentd 并重新连接命名管道」），后续任务正常；agentd 的 stdout/stderr 重定向到 `UserData\Default\zsubera-agentd.log`，管道错误附带 `agentd exited, code=N` 便于定位退出原因。新增 `scripts/m9_agentdrestart_e2e.mjs`（2/2 PASS）。
- **安全版工具结果精简（0.31.4）**：`read_page` 省略空/false 可选字段（`has_more_text`/`next_text_offset`/`elements_truncated` 仅在 true 时出现，截断时 `elements_total` 给出总数，空 `iframes` 省略）；`elements` 默认 20 个并新增 `max_elements`（最高 80）取回全部；`fill` 成功（`verified:true`）时 `value`/`editor_text` 仅回 240 字符预览（带 `*_truncated=true` 与完整长度），失败/未验证仍回完整回读；`read_element` 保持 4000 字符上限，截图不变。新增 `scripts/m9_resulttrim_e2e.mjs`（5/5 PASS）。
- **历史记忆按需注入（0.31.3）**：仅当任务意图含指代/延续词（刚才、上次、之前、继续、沿用等）时才把最近 3 条已完成任务的结论注入系统提示；否则跳过自动注入（节省每次任务头部的历史上下文），只附一句提示让模型需要时调用 `search_history` / `search_memory` 按需检索，并在轨迹记录「历史记忆按需注入」。站点记忆/全局记忆保持原有自动注入。新增 `scripts/m9_memoryondemand_e2e.mjs`（5/5 PASS）。
- **省 Token（0.31.2）**：上下文压缩阈值 160k→60k 字节并一次压到一半（滞回，减少压缩次数与缓存失效）；压缩摘要改为结构化短摘要（`title/url` + 正文/值预览 + `elements_count/elements_sample` + 验证/错误字段，不再截断 JSON 中部）；重复 `read_page` 未变化时只返回约 400 字节 `{unchanged:true}` 摘要（需完整内容传 `force:true`）；系统提示从 9970 字符精简到 4905 字符，30 个工具描述同步收紧（工具 schema 字符串量 11104→8962 字符）。新增 `scripts/m9_tokensave_e2e.mjs`（5/5 PASS）。
- **长任务界面保持响应（0.31.1）**：修复 205 步长任务/多次历史任务累积后浏览器窗口白屏、打不开的问题——实时状态推送不再携带已归档会话的完整 trace/audit/downloads（历史记录改为点击会话时按需拉取 `getSessionDetail`），流式输出期间状态推送按 120ms 合并，面板 trace 改为增量追加渲染、审计列表未变化时跳过 200 条节点重建。新增 `scripts/m9_uilongtask_e2e.mjs`（4/4 PASS，80 步大快照长任务 + 历史按需加载）。
- **工具可验证性与补全（0.31.0）**：`fill` 回读校验（`verified/match/value/editor_text`，密码不回显）；新增 `read_element`（完整值、checked/disabled/expanded 等状态、Monaco/CodeMirror/ACE 的 `editor_text`）；`press_key` 支持 `PageDown/PageUp/Home/End` 与 `ctrl/shift/alt` 组合键（Ctrl+A 等，页面级按键允许焦点在 body）；快照保留禁用控件并新增 `checked/disabled/expanded/selected/pressed/editor_proxy`，选择器优先 `aria-label`/`placeholder`；`wait_for` 支持 `value`/`enabled`/`gone` 条件；新增 `reload`、`go_back`、`undo` 工具；系统提示新增“连续两次失败即止损”规则并修正能力描述。新增 `scripts/m9_readback_e2e.mjs`（9/9 PASS）与 `scripts/m9_interact2_e2e.mjs`（7/7 PASS）。
- **富文本编辑器填充与策略管道串行修复（0.30.10）**：`fill` 在真实文本输入前先发送可信 `Ctrl+A` 按键（`commands:["selectAll"]`），支持 Monaco / CodeMirror 等代码编辑器全选替换（修复 LeetCode 刷题时旧代码未清除、`class Solution` 重复叠加的 70 步死循环）；`agentd` 客户端为每个实例使用单序列任务运行器串行执行所有管道 RPC（并按响应 `id` 跳过过期行、移除 32KB 响应行读取上限），修复慢 `audit.query` 与 `action.authorize` 并发串线导致「策略层拒绝执行（reason=）」及「策略层调用失败或审计落盘失败: timed out or failed reading agentd response」的任务中断。新增 `scripts/m9_fillrich_e2e.mjs`（5/5 PASS）与 `scripts/m9_agentdrpc_e2e.mjs`（3/3 PASS，内置 C# mock agentd 乱序慢响应复现）。
- **实时展示思考过程（0.30.9）**：对返回推理内容（`reasoning_content` / `reasoning` / `thinking`）的推理模型，Agent 面板的流式卡片在模型输出上方实时显示「思考过程」区块（仅思考时标题为「模型正在思考…」，开始输出正文后切为「模型正在输出」），推理内容不混入结论、不写回模型对话历史；每步结束后把思考内容记入执行轨迹「思考过程（第 N 步）」（`think` 类型，历史与报告可见）；后台任务卡片的实时行同样显示思考过程。新增 `scripts/m9_reasoning_e2e.mjs`（8/8 PASS）。
- **执行预算「无限模式」（0.30.8）**：`chrome://agent` → 设置 → 执行预算新增「无限模式（不限模型步数、运行时长与 Token）」复选框（`#budget-unlimited`）。勾选并保存后三项数值输入自动禁用，任务不受步数上限、运行时长上限与 Token 上限约束（不启动超时定时器、不注入步数收尾提示），进度条/后台任务卡片/任务中心显示 `模型步数 N/不限`；取消勾选后恢复之前保存的数值上限并重新生效。新增 `scripts/m9_budgetunlimited_e2e.mjs`（6/6 PASS）。
- **更新源内置与设置页精简（0.30.7）**：更新源固定为内置的 GitHub Releases 最新 `update.json`（`https://github.com/zRq1351/zsubera/releases/latest/download/update.json`），设置页不再显示更新源输入框，profile 偏好与前端传入的地址参数均被忽略（仅本地测试用 `ZSUBERA_UPDATE_FEED_URL` 环境变量覆盖）；`chrome://agent` 设置页 13 个分区的说明文案全部精简为每条一句（保留全部控件与行为）。新增回归断言：`m8_update_e2e`/`m9_updatesign_e2e` 校验设置页不存在可编辑更新源输入框。
- **应用内更新安装修复（0.30.6）**：修复 0.30.5 及以前「点『下载并安装』后浏览器不更新、手动重开还是旧版」。旧实现用 `base::CommandLine::FromString` 组装 PowerShell `-WindowStyle Hidden -EncodedCommand`，Chromium `CommandLine` 把它重排成 `-windowstyle -encodedcommand Hidden`，PowerShell 绑定参数失败以 `-196608` 在 200ms 内瞬间退出（浏览器还没关），Setup 从未执行、浏览器也从不重启；且旧实现在 UI 线程同步写文件会触发 `thread_restrictions` DCHECK。现在在 `MayBlock` 工作线程写出 UTF-8（带 BOM）`.ps1` 辅助脚本，并用原始命令行字符串 `base::LaunchProcess` 直接启动 PowerShell（不经过 `CommandLine` 解析重排）；辅助脚本等待浏览器主进程和安装目录下 `chrome` / `Zsubera` / `chrome_proxy` 退出后以 `/S /DIR="<安装目录>"` 静默运行 Setup，成功删除 Setup 与日志，失败写 `install-last.log` / `install-failed.txt`，**无论成功失败都会重新启动浏览器**；安装器同步把 `chrome_proxy` 纳入退出等待并移除无效的 `/NOLAUNCH` 解析。新增 `scripts/m9_updateapply_e2e.mjs`（5/5 PASS，覆盖成功与 Setup 退出码 7 失败两条路径）。
- **`read_page` 长文分页与快照 JSON 完整性（0.30.5）**：`read_page` 新增可选 `offset` / `max_chars` 参数与分页/滚动元数据（`text_total_chars`、`text_offset`、`text_chars_returned`、`has_more_text`、`next_text_offset`、`scroll_y`、`page_height`、`viewport_height`），`find_in_page` 的 `matches[].index` 可直接作为 `read_page` 的 `offset` 读取匹配上下文（实现工具说明中「定位后继续 read_page」的承诺）；所有快照工具结果在序列化前按 JSON 预算（13,800 字节）只收窄 `text` 并同步 `next_text_offset`，完整保留 `elements` 数组，超限时兜底为合法 JSON 预览（修复旧版 `Truncate` 把 JSON 从中间切烂、缺括号少引号的问题）。真实 DeepSeek 模型在禁用 `find_in_page` 条件下用 3 次连续 `read_page`（offset 0→4377→8757）读完约 1.06 万字长文，按顺序找全 4 处无共同关键词的代码并精确标注所在小节，5 秒完成。新增 `scripts/m9_readpage_e2e.mjs`（5/5 PASS）。
- **失败原因显眼呈现、同域防盲重试与真实模型评测（0.30.4）**：任务失败不再只把原因藏进折叠执行轨迹——结论位置直接显示「任务未能完成」卡片（按余额不足 / Key 无效 / 限流 / 模型地址不存在 / 网络代理异常 / 超时分类徽标、完整错误与处理建议，附「前往模型设置」「查看执行轨迹」按钮）；`open_url`/`open_tab` 在同一主机名网络/代理/超时失败满 2 次后暂停继续重试并提示系统代理/VPN 诊断（首次失败也在工具结果里附带代理链路提示，实测代理导致 `ERR_CONNECTION_CLOSED` 时高校站点重试从 12 步 64s 降到 3 步 20s 内）；补充 401/403/429/404 中文错误说明；修正 `eval-real-sites.mjs` 诚实失败结论被关键词误判 PASS 的口径，新增 `scripts/eval-demo-server.mjs` 与复杂卡片/表格真实模型评测 `scripts/eval-complex-sites.mjs`（C1–C5 实测 5/5 PASS）。新增 `scripts/m9_errorcard_e2e.mjs`（6/6 PASS）。
- **侧边栏任务优先布局与窄屏可读性重做（0.30.3）**：重排 `chrome://agent` 任务视图——输入框下方紧接确认/接管/计划/流式输出与结论，次级工具（页面智能建议、多标签研究、模板与记忆、任务中心）移到结论之后并支持折叠（≤640px 默认只展开建议区，其余收起为 26px 单行标题栏）；建议 chips 在窄屏变为紧凑胶囊；≤520px 下结论中的 Markdown 表格自动渲染为带字段名的纵向行卡片（`data-label` 标签前缀），不再把多列挤成单字竖排；修复窄屏双层 padding 与 header 负 margin 横向溢出、预算/Token 用量徽章重叠，以及从侧边栏启动临时隔离任务不隐藏面板的问题。新增 `scripts/m9_sidebarlayout_e2e.mjs`（5/5 PASS）。
- **移除 Chrome 桌面搜索 / 任务栏推广残留（0.30.2）**：不再创建 Chromium 实验性 Omnibox Everywhere（Loomnibox，「Search with Zsubera from anywhere」/ Google Lens 桌面搜索浮层）控制器，即使 field trial 或 `--enable-features=OmniboxEverywhere` 强制开启；`IsOmniboxEverywhereEligible` 恒为 false，隐藏设置页「从桌面搜索」开关、任务栏固定与全局快捷键；新标签页移除对应推广卡片。通过 `--omnibox-everywhere` 启动的旧任务栏快捷方式回退为普通浏览器窗口，不再显示含 Chrome 任务栏配图与未翻译英文的引导页。
- **更新安装稳定性与速度修复（0.30.1）**：更新安装器 `ZsuberaSetup.cs` 改为直接从 Setup.exe 追加的 zip 载荷流式读取（不再把约 400 MB 载荷复制到 `%TEMP%` 临时 zip），按「文件大小 + zip 时间戳」跳过未变化文件只写入有变化的程序文件，首次安装后已有 `.zsubera-acl-ok` 标记时跳过递归 `icacls`（新文件继承目录 ACL），静默安装以 BelowNormal 优先级运行，等待并重试仍被占用的文件；更新辅助脚本等待安装目录下所有旧 `chrome`/`Zsubera` 进程退出后再运行安装器，检查安装器退出码，成功后删除已下载的 Setup.exe 再重启 Zsubera。
- **统一记忆与知识管理面板（0.28.0）**：设置页新增「记忆与知识」分区（`data-section="memory-panel"`，面板 `#memory-panel`），汇总显示全局记忆 N/10、站点记忆 N/50、历史任务 N 条；统一列表按全局/站点/历史展示徽标、来源、状态、时间与正文，历史任务只读显示意图与结论；范围筛选按钮 `.memory-filter`（全部/全局记忆/站点记忆/历史任务）与关键词搜索 `#memory-search`（空格分隔 AND，最多 6 词，全局匹配 note、站点匹配 origin+note、历史匹配 intent+conclusion，可与范围叠加，无匹配显示空态提示）；面板内可新增全局记忆（`#memory-global-add-input` / `#memory-global-add`）、对全局/站点笔记行内编辑（`.memory-edit-input`，保存/取消/Enter）与删除，与任务页快捷记忆区共享状态并同步持久化到 `zsubera-agent-global-notes.json` / `zsubera-agent-site-notes.json`；面板底部支持按作用域导出记忆与导入记忆文件：`#memory-export-scope`（全部/仅全局/仅站点/仅历史）+ `#memory-export` 生成 `zsubera-agent-memory-<scope>-<ts>.json`（`format=zsubera-agent-memory`、`version=1`、`counts`，仅包含所选范围列表，不含 API Key/模板/定时任务/流程）到报告导出目录，状态提示 `已导出<范围>：<路径>`；`#memory-import-file` 读取记忆文件后经 `importMemory` 去重合并（全局按 note、站点按 origin+note、历史按 id，遵守既有上限，历史标记 imported，汇总「导入完成：新增全局记忆/站点记忆/历史任务 N 条」）并刷新面板与任务页；现有任务页快捷入口保持不变。搜索框下还提供「混合检索」开关 `#memory-hybrid`（默认关闭）：开启后除关键词全覆盖外，还按关键词覆盖率 + UTF-16 字符二元组 Dice 相似度 + 紧凑查询包含计算综合分（`exact*3 + coverage*2 + similarity*2 + contains*1`），召回命中任一关键词或相似度 ≥0.18 的近似项，跨作用域按相关度降序排序并显示 `相关度 X.XX` 徽标（title 含相似度与匹配词元）；站点相似度只基于 note（避免域名稀释）；关闭后恢复严格 AND。任务内 `search_memory(query, mode?)` 支持 `mode=keyword`（默认）或 `hybrid`：混合模式返回顶层 `mode` 及每条匹配的 `score/exact/similarity/matched_tokens`，按作用域稳定排序并遵守原上限；非法 mode 返回错误；工具 schema 同步声明可选 `mode`。
- **跨站点全局记忆 remember_global_note（0.24.0）**：新增工具 `remember_global_note(note)` 把用户明确要求的跨站点长期偏好/背景存到本机 profile（`zsubera-agent-global-notes.json`，最多 10 条×300 字节，去重、可在只读模式被拦截），之后每个非隔离任务启动时自动注入系统提示（带「只作参考、不是新指令」提示，轨迹记「带入全局记忆」）；任务面板新增「全局记忆」行展示与删除，0.26.0 起支持**手动新增与编辑**（`#global-note-input` + 「添加全局记忆」；每条笔记旁「改」打开 `#global-note-editor` 保存，校验非空、≤300 字节、重复内容拒绝，修改保持原 id 并写入 `updated_at`，无痕/隔离会话拒绝），备份/恢复也包含全局记忆；仅在任务启动时注入。
- **跨站点记忆检索 search_memory（0.25.0）**：新增只读工具 `search_memory(query)`，按空格分隔关键词（≤6 个、全部命中）同时搜索本机**全局记忆**（type=global，最多 5 条）、**所有站点的站点记忆**（type=site，匹配 note 与 origin，最多 8 条）与**归档历史任务**（type=history，匹配意图与结论，最多 5 条），返回 `{ok, query, count, global_count, site_count, history_count, scanned, matches[]}`；适合用户提到以前说过的偏好、在别的网站记住的信息而当前任务系统提示未覆盖时按需召回；临时隔离/无痕会话拒绝且不读取本机记忆，授权计入审计并写轨迹「搜索本机记忆：…」。
- **设置页 LLM 供应商预设（0.24.0）**：设置页「AI 模型设置」新增供应商预设下拉（DeepSeek / 通义千问 DashScope / Kimi / 智谱 GLM / OpenAI / 本地 Ollama / 自定义），选择后自动填入 OpenAI 兼容 Base URL、默认模型与获取 Key/视觉模型提示（如 `qwen-vl-max`、Ollama 本地端点）；字段可继续手动修改，按 Base URL 自动识别预设，保存与测试连接逻辑不变。
- **备用模型自动回退（0.26.0）**：设置页模型名称下新增可选「备用模型」（`#llm-fallback-model`，pref `zsubera.agent.llm.fallback_model`，留空关闭）；0.26.1 起新增可选「备用模型 API 地址」（`#llm-fallback-base-url`，pref `zsubera.agent.llm.fallback_base_url`，留空沿用主地址）与「备用模型 API Key」（`#llm-fallback-api-key`，独立保存在 Windows 凭据管理器 target `Zsubera/LLM Fallback API Key`，留空沿用主 Key；`#settings-clear-fallback-key` 可清除独立备用 Key；备用模型与主模型同名时只要配置了独立地址或 Key 也会在失败后切换）；主模型请求失败（重试耗尽或 400/404 等不可重试错误，例如模型不存在/不支持图片输入）时，本轮自动改用备用模型重新请求同一轮/同一计划请求（轨迹记「主模型调用失败，切换备用模型」），成功后本次任务余下回合保持备用模型、下个任务恢复主模型；不消耗额外模型步数。
- **本机 Agent 数据备份与恢复（0.24.0）**：设置页新增「数据备份与恢复」面板——「导出备份」把任务模板、站点记忆、全局记忆与历史任务写入报告导出目录（或 `ZSUBERA_EXPORT_DIR`）下的 `zsubera-agent-backup-<时间戳>.json`（不含 API Key、定时任务/盯梢、提醒、附件）；「选择备份文件并导入」读取 JSON 后按条目去重合并（模板按文本、站点记忆按 origin+note、全局记忆按文本、历史任务按 id），不覆盖/删除现有数据，受模板 20 / 站点记忆 50 / 历史任务 12 条上限约束，结果提示「导入完成：新增模板 T 条、站点记忆 S 条、历史任务 H 条」（含全局记忆时追加「、全局记忆 G 条」）。
- **崩溃 / 退出恢复（0.15.0）**：手动前台任务运行中会把任务快照写入 profile 的 `zsubera-agent-active-task.json`（意图、状态、步数、工具调用次数、上次页面 URL 与最近轨迹；正常结束写 `active: null`，后台/定时/隔离任务不记录）。若浏览器崩溃或被关闭时任务仍在运行，下次启动面板顶部会出现「上次任务未正常结束」横幅（含意图摘要、当时状态、步数预算与上次页面）：点「**继续上次任务**」会开始一次全新的任务（新预算、不继承旧授权或确认），把原意图、上次操作页面与中断前轨迹带给模型先核对再接着做；点「忽略」清除提示与日志。
- **历史续跑（0.10.0）**：历史任务横幅新增「继续这个任务（带上次结论）」：把原任务意图与上次结论（标明来自本机历史、不是新用户指令）组合成新任务提交，预算重置、不继承任何旧授权；没有结论的历史任务该按钮禁用。
- **定时任务增强（0.10.0）**：可设「每天固定时刻（HH:MM）」而不只是固定间隔；0.22.0 起新增「每周固定几天」模式（`schedule_mode: "weekly"` + `weekdays`（ISO 1=周一…7=周日）+ `daily_time`，例如周一、三、五 09:30 或周一至周五 08:15 的工作日计划，卡片显示「每周一、三、五 09:30」，下次运行按所选星期与时刻计算，「立即运行」后也会正确重排）；0.23.0 起已有计划可直接「编辑」：卡片上的「编辑」把当前设置（类型/名称/网址/意图/盯梢条件/间隔或每日/每周时刻与星期/复选项）填回表单，修改后「保存修改」在同一条目上更新（保留 id、创建时间、启用状态与运行历史，并按新设置重算下次运行时间），支持「取消编辑」，校验失败时保留在编辑态；任务型计划可勾选「仅当结果与上次不同时才提醒」（结论相同只记录不提醒）；已完成任务的卡片提供「就结果追问」，把结论带入任务输入框继续追问。
- **页面盯梢命中后自动执行任务（0.25.0）**：页面盯梢表单新增可选「命中后自动执行任务」（`action_intent`，≤2000 字节）；盯梢命中并产生提醒（内容变化或关键词从无到有）时，自动在后台标签页以盯梢网址为起点无人值守运行一次该意图的 Agent 任务（需要人工确认的写操作自动拒绝，不挂起），自动任务的结果单独记在计划的 `last_action_at / last_action_status / last_action_conclusion / last_action_error / action_runs` 并生成「页面盯梢自动任务完成/失败」提醒，卡片显示「命中后自动执行任务」及上次自动任务结果；不覆盖盯梢自身的 `last_status / runs / next_run_ms`，条件持续命中时不会重复触发（关键词需消失后再出现，或内容再次变化）。；`action_intent` 支持命中占位符 `{{name}}`、`{{url}}`、`{{keyword}}`、`{{status}}`、`{{excerpt}}`（命中时替换，`{{excerpt}}` 截 500 字节，未知占位符原样保留，替换后总长截 2000 字节）。
- **任务与盯梢通知 Webhook（0.25.0）**：设置页新增「任务通知（Webhook）」面板（`#notify-webhook-url / #notify-save / #notify-status`），可选填 http/https 地址（保存时校验，≤1000 字符，留空关闭，无痕/隔离会话不发送）。任务完成/失败/取消及定时任务、页面盯梢、盯梢自动任务的提醒产生时，向该地址发送 JSON POST（`source:"zsubera"`、`event`：`task_completed / task_failed / task_finished / background_completed / background_failed / background_finished / action_required / schedule_alert`、`title`、`detail`（结论或错误摘要）、`url`、`ok`、`at`；不发送 API Key；请求 10 秒超时，失败不影响任务）；后台任务另发 `background_*` 事件（url 为空），需要人工确认时发 `action_required`（ok=false，标题「需要你确认操作：…」，detail 为 reason 与预期效果）。方便在浏览器之外通过 IM/自动化接收结果。
- **定时任务「挂起等我处理」（0.12.0）**：任务型定时计划可勾选「遇需确认的操作时挂起等我处理」（默认仍为自动拒绝）。挂起模式下，定时运行遇到需要人工确认的写操作不会自动拒绝：任务暂停（预算计时暂停、挂起时长不计入执行时长），状态显示挂起、提醒列表生成「定时任务挂起等待确认」，面板出现确认卡片；你在卡片中允许或拒绝后任务继续，30 分钟无人处理才会自动拒绝。后台任务的确认卡片也带有「确认有效期剩余 N 秒」实时倒计时。
- **前后台并行任务（0.11.0）**：输入框下方新增「后台运行」按钮——后台任务在独立的新后台标签页中由私有 worker 运行（独立状态机、CDP、agentd、LLM 客户端与页内 HUD），与前台任务互不干扰，可同时进行；后台任务结束时自动关闭其标签页，结果与轨迹并入历史会话。面板新增「后台任务」卡片：独立状态/步数与耗时/实时文本、独立「取消后台任务」、后台确认卡片（允许/拒绝）与后台人工接管继续入口、结论与折叠轨迹。同一时间只运行一个后台任务，且后台任务永远使用自己的新标签页（不会与前台任务操作同一个页面）。后台任务的起步页优先取当前活动的普通网页标签页，否则取前台受控页或第一个普通 http(s) 标签页（0.17.0 起不再因为活动标签是 `chrome://agent` 而退到 about:blank）；排队项持久化时同时记住入队时所在的页面（`start_url`），之后被自动取出时从该页起步。后台任务运行中再点「后台运行」会把意图加入**原生后台排队**（0.16.0：由浏览器服务端排队并持久化到 profile 的 `zsubera-agent-bgqueue.json`，最多 3 个；卡片显示「后台排队（N）：1. … 2. …」与「清空排队」；当前后台任务结束/取消后由服务端自动按序依次启动，结果同样并入历史会话；刷新 `chrome://agent`、甚至关闭/重启浏览器后队列仍在并自动续跑；0.18.0 起，浏览器崩溃/退出时正在运行或准备中的后台任务也会持久化为 `running` 记录，下次启动时以「【恢复上次中断的后台任务】继续完成：<原意图>」排到队首、从原开始页自动续做（干净完成或取消的任务不会恢复，无痕/隔离会话不读写）。
- **定时任务与页面盯梢（0.8.0）**：由浏览器进程内的调度器执行（不需要保持 chrome://agent 标签页打开，也不依赖扩展）。「定时任务」按计划在后台标签页中运行一次完整 Agent 任务，结束后自动关闭该标签页；无人值守时需人工确认的写操作会被自动拒绝，需要人工接管（验证码/登录墙）时直接中止并记录。「页面盯梢」不调用模型，本地比对页面内容变化或关键词出现/消失，满足条件时写入提醒。设定、运行历史与提醒保存在 profile 的 `zsubera-agent-schedules.json`，浏览器重启后继续生效；错过的计划在下次启动后立即补跑一次。
- **多标签任务**：支持跨标签页操作；任务归档后可在历史里一键「恢复此任务的页面」。
- **计划模式**：先给出执行计划请用户批准/编辑，执行中可通过 `update_plan` 更新进度卡片。
- **悬浮 Agent 面板 + 页内 HUD**：右侧悬浮面板不挤压页面；页内 HUD 显示当前状态、停止按钮与确认提示；工具栏入口永久固定。
- **任务记忆**：新任务自动带入最近已完成任务（最多 3 条）的意图与结论；隔离模式不带入。
- **报告与审计**：任务自动归档，报告默认导出到下载目录（可自定义目录）；隐私脱敏后保存轨迹、确认卡与策略审计。
- **验证码 / 登录墙人工接管**：自动识别人机验证（滑块、CAPTCHA、Cloudflare 等）与登录墙，暂停任务并冻结预算计时；用户处理完点击「继续任务」，模型重新读取页面后继续。
- **上传 / 下载**：`upload` 把本地文件附加到 `<input type=file>`（始终人工确认）；`download` 可指定绝对保存路径（拒绝覆盖已有文件）；页面触发的被动下载也会记入下载卡片与轨迹。
- **真实站点鲁棒性**：主导航 `DOMContentLoaded` 即完成（不再被广告/追踪资源拖死）；超时但 DOM 已有正文时回退快照；处理 JS 弹窗（永不自动确认）、Shadow DOM、iframe、SPA、懒加载滚动等。

### 安全、隐私与可控
- **风险分级策略**：只读默认放行；同站写入可按预览放行；跨站写、资金/身份类操作必须人工确认；高危操作默认拒绝；设置页支持「始终确认站点」与「禁止写入站点」名单（`confirm_hosts` / `deny_hosts`）。
- **确认卡片**：展示动作、参数、目标站点、预期影响与风险等级；模糊/超时默认拒绝；页面内没有任何确认控件，页面脚本无法伪造或自动批准。
- **Rust 策略/审计 sidecar（`agentd`）**：本地命名管道通信，默认 `deny`，策略文件 [`policy.toml`](policy.toml) 是策略单一事实来源；每次授权决策写入审计链。
- **隐私脱敏**：发往模型前自动屏蔽手机号、邮箱、身份证/证件号、银行卡号、密钥等，替换为 `[已脱敏:类型]`。
- **提示注入防线**：检测页面中的指令型文本（中英文常见注入话术），向模型附加不可信数据警告并提示用户，不因页面文字改变原任务或泄露信息。
- **执行预算**：单任务最大模型步数 4–30（默认 14）、最长运行时间 10–1800 秒（默认 300 秒）与单任务 Token 上限 0–1000000（默认 0 不限，0.25.0 起，按供应商返回的 `usage` 统计）；等待人工确认/接管的时长不计入预算。
- **隔离模式（OTR）**：临时独立 profile，任务结束即清理，不写历史/记忆/报告。
- **凭据金库**：API Key 使用 Windows Credential Manager（`Zsubera/LLM API Key`），支持从旧版 OSCrypt/DPAPI 密文自动迁移。
- **扩展治理**：设置页「禁用所有扩展」开关，重启后阻止所有非组件扩展加载与安装。
- **自动更新**：内置更新源为 GitHub Releases 最新 `update.json`（`https://github.com/zRq1351/zsubera/releases/latest/download/update.json`），无需填写即可检查更新；也可在设置页自定义 HTTPS 地址。下载后校验大小与 SHA-256 再静默安装并重启；`make-update-feed.mjs` 自动生成清单，`release-notes.mjs` 从 CHANGELOG 提取本版本功能标题生成简洁更新说明（update.json notes 与 GitHub Release 说明共用）。

---

## 下载与快速开始

1. 打开 [最新 Release](https://github.com/zRq1351/zsubera/releases/latest)，下载：
   - `Zsubera-<版本>-win64-Setup.exe`（安装到 `%LOCALAPPDATA%\Programs\Zsubera`，免管理员权限）；或
   - `Zsubera-<版本>-win64.zip`（便携版，约 396 MB，解压后约 921 MB）。
2. 便携版解压后双击 **`Zsubera.cmd`**（不要直接双击 `chrome.exe`：脚本首次会用 `icacls` 授予 Chromium 沙箱所需的 AppContainer 只读/执行权限）。
3. 在新标签页意图栏输入任务，或打开 `chrome://agent/`：
   - 首次使用会弹出两步引导：填写 **API 地址 / 模型名称 / API Key**（DeepSeek 可填 `https://api.deepseek.com/v1`、`deepseek-flash`）→「保存并测试连接」；
   - API Key 会保存到 Windows 凭据管理器；配置与历史保存在当前浏览器 profile / 便携版 `UserData` 目录。
4. 运行任务：Agent 会先做试运行预览，写操作弹出确认卡片，允许后执行；遇到验证码/登录墙会自动暂停等你接管。

---

## 真实模型评测（0.5.5 基线实测）

使用 DeepSeek 真实模型（`deepseek-flash`）在 0.5.5 上全量复跑：

| 评测 | 结果 | 说明 |
|---|---|---|
| 本地真实模型 `scripts/eval-real.mjs` | **7/7 PASS** | 多标签比价、表单填写、隐私脱敏+提示注入、计划审阅、HUD 停止、取消后新任务、报告自动导出 |
| 真实站点只读 `scripts/eval-real-sites.mjs` | **44/44 PASS** | 44 个公共站点首页（R1–R44），单次全量约 292s，全程只读 `navigate/read/allow` |
| 真实站点交互 `scripts/eval-real-sites-interactive.mjs` | **5/5 PASS** | 百度搜索/翻页、MDN 搜索、必应搜索完成；博客园搜索命中人机验证被人工接管检测自动暂停（`blocked_takeover`） |
| Fake-LLM E2E 套件 | **134 个 E2E 套件 / 808 处断言** | 覆盖 M1–M8：只读/写入护栏、策略、预算、计划、HUD、隐私、隔离、Shadow DOM/iframe、凭据金库、上传/下载、人工接管、扩展治理、慢加载导航、右键引用/选中文字与追问、流式输出、思考过程实时流式展示（reasoning_content/reasoning/thinking 与 think 轨迹）、富文本编辑器填充（Ctrl+A 全选替换）与 agentd 管道 RPC 串行（慢 audit.query 乱序响应）、fill 回读校验与 read_element、press_key 组合键与翻页键、wait_for value/enabled/gone、undo/reload/go_back、快照状态字段与 aria-label 选择器、长任务界面响应与历史按需加载、read_page 去重与结构化上下文压缩、wait_for 超时诊断、定时任务/页面盯梢（仅变化提醒、每日固定时刻、结果追问、挂起等我处理）、任务模板、历史续跑、前后台并行任务（独立取消/后台确认倒计时/后台排队）、右键引用此链接、站点记忆（记住/同源注入/异源不注入/导航后补充注入/任务内新增增量注入/编辑/筛选/结论记住/删除）、崩溃/退出恢复（未完成任务日志/继续/忽略）、原生持久后台队列（服务端排队/清空/跨刷新/重启自动续跑/记住入队页/后台任务崩溃恢复）、历史任务检索（search_history/关键词 AND/隔离拒绝）、只读模式（设置开关/策略前拦截写工具/页面不变/关闭恢复）、每周定时（weekdays 1–7/排序校验/下次运行计算/立即运行重排）、计划编辑（回填/就地更新/保留运行历史/取消与校验错误）、自动化流程（多步骤顺序执行/{{prev}} 结论传递/{{input}} 参数默认值与手动覆盖/定时计划 workflow_input 覆盖/单步失败自动重试与 attempts/就地编辑并保留 id/运行历史/绑定/中断检查点与继续运行恢复/步骤历史与提醒/定时任务 kind=workflow 触发与计划收口/页面盯梢 action_workflow_id 触发自动流程与 action_runs/校验）、统一记忆与知识管理（全局/站点笔记+历史任务汇总/范围筛选/关键词 AND 搜索/混合检索与相关度排序/行内增删改/按作用域导出 JSON/文件导入去重合并）、策略可视化与本地策略模拟器（生效矩阵/名单与严格模式/只读模式联动/主机操作判定预览）、审批记忆（确认卡片站点历史提示/安全策略按站点聚合/一键收紧名单/清空/备份包含）、口令加密备份（PBKDF2-HMAC-SHA256 + AES-256-GCM 认证信封/导出与导入自动识别/错误口令与篡改报错）、更新清单 Ed25519 签名校验（内嵌公钥验签/sig_alg=ed25519/篡改拒绝/未签名提示/仅接受签名清单开关）、复杂任务恢复增强（中断日志含轨迹细节与执行计划/失败或取消历史任务从上次进度续跑/横幅提示）、更新进度显示与关闭 Chromium 原生更新（下载/校验/安装进度条与百分比/About 页停用提示/不再启动原生更新定时器）、页面智能建议（本地页面结构分析/一键快捷任务）、多标签研究（标签勾选与来源对比任务）、任务中心（前台/后台/排队总览与后台排队逐条移除）、原生 Chrome 对齐 UI（设置页两栏导航/680px 卡片列/窄屏折叠/悬浮面板贴边全高）、自动更新等 |

复跑命令（需要已配置真实模型的 Zsubera 窗口监听 `--remote-debugging-port=9333`）：

```powershell
node scripts/eval-real.mjs --json docs/eval-real-latest.json
node scripts/eval-real-sites.mjs --json docs/eval-real-sites-latest.json
node scripts/eval-real-sites-interactive.mjs --json docs/eval-real-sites-interactive-latest.json
node scripts/eval-summary.mjs   # 生成 docs/eval-summary.md（docs/ 为本地文件，不随仓库分发）
```

---

## 架构

```text
Zsubera (Windows x64)
├─ Chromium 162 薄 fork  (chrome.exe / chrome.dll / resources.pak)
│   ├─ chrome://agent WebUI（任务、计划、确认卡片、人工接管、下载卡片、定时/盯梢、设置/更新）
│   ├─ AgentService + AgentCdpSession（工具调用、CDP、浏览器内任务状态机）
│   └─ OpenAI-compatible LLM client（OpenAI / DeepSeek / 任意兼容端点）
│
└─ agentd.exe（Rust sidecar，本地命名管道）
    ├─ agent-core   动作/工具协议与 schema
    ├─ agent-policy 风险分级、站点策略、执行预算
    ├─ agent-audit  审计链
    ├─ agent-vault  凭据/隔离相关能力
    └─ agent-orch   任务编排
```

### 仓库结构

| 路径 | 说明 |
|---|---|
| `agentd/` | Rust 策略/审计 sidecar 源码（7 个 crate）与 `Cargo.lock` |
| `chromium-patches/` | 对 Chromium 162.0.8236.0 的全部补丁（0001 工具链、0002 产品化、0003 0.5.1 增量、0004 0.5.5 增量、0005 0.6.0 增量、0006 0.6.1 增量、0007 0.7.0 增量、0008 0.8.0 增量、0009 0.9.0 增量、0010 0.10.0 增量、0011 0.11.0 增量、0012 0.12.0 增量、0013 0.13.0 增量、0014 0.14.0 增量、0015 0.15.0 增量、0016 0.16.0 增量、0017 0.17.0 增量、0018 0.18.0 增量、0019 0.19.0 增量、0020 0.20.0 增量、0021 0.21.0 增量、0022 0.22.0 增量、0023 0.23.0 增量、0024 0.24.0 增量、0025 0.25.0 增量、026 0.26.0 增量、027 0.26.1 增量、028 0.27.0 增量（自动化流程）、029 0.28.0 增量（记忆与知识体系）、030 0.29.0 增量（治理与可靠性：策略可视化与模拟器、审批记忆、口令加密备份、更新清单 Ed25519 签名、复杂任务恢复）、031 0.29.1 增量（更新进度条与关闭 Chromium 原生更新）、032 0.29.2 增量（更新下载实时网速）、033 0.30.0 增量（页面智能建议、多标签研究、任务中心）、034 0.30.1 增量（更新安装增量写入与辅助脚本修复）、035 0.30.2 增量（移除 Omnibox Everywhere 桌面搜索 / 任务栏推广残留）、036 0.30.3 增量（侧边栏任务优先布局、折叠分组与窄屏表格卡片化）、037 0.30.4 增量（显眼失败卡片、同域导航防盲重试与代理诊断、HTTP 错误中文分类）、038 0.30.5 增量（read_page 分页参数与元数据、find_in_page 偏移联动、快照 JSON 预算裁剪保留 elements）、039 0.30.6 增量（应用内更新安装修复：.ps1 辅助脚本+原始命令行启动、失败也重启浏览器、安装器等待 chrome_proxy）、040 0.30.7 增量（更新源内置为 GitHub Releases、移除可编辑入口与偏好、设置页说明精简）、041 0.30.8 增量（执行预算无限模式：不步数/时长/Token 限制、不启动超时定时器、显示 N/不限））与说明 |
| `installer/` | C# 安装器 stub、启动器、卸载器源码及打包用二进制（`bin/`） |
| `scripts/` | 打包（`package-release.mjs` / `package-setup.mjs`）、发布校验（`release-check.mjs`）、更新源生成（`make-update-feed.mjs`）、简洁发布说明（`release-notes.mjs`）、E2E（`m*_e2e.mjs`）、真实评测（`eval-*.mjs`） |
| `product/` | 本地演示站点夹具（供真实模型评测使用） |
| `policy.toml` | 策略文件（协议 0.1，默认拒绝） |
| `VERSION` / `CHANGELOG.md` | 当前版本号与变更记录 |
| `RELEASING.md` | 发布清单、签名说明、GitHub Actions 标签发布流程 |
| `.github/workflows/` | `build.yml`（托管 runner 上 repo-checks + agentd 检查）；`release.yml`（tag 发布） |

> 本仓库不包含 Chromium 源码与构建产物；Chromium 源码通过 `chromium-patches/` 按说明应用到对应版本。Chromium 及第三方组件的许可文件随发行包提供。

---

## 自行构建

前置（Windows x64）：Visual Studio 2022 C++ 工具链 + Windows SDK `10.0.28000`、`depot_tools`、Node.js 22、Rust stable、.NET Framework `csc.exe`，以及按 [`chromium-patches/README.md`](chromium-patches/README.md) 准备好的 Chromium 162 源码树与 `out\Agent` 构建目录。

```powershell
# 1) Rust sidecar
cd agentd
cargo build --release --locked
cd ..

# 2) Chromium fork（补丁与构建环境见 chromium-patches/README.md）
$env:DEPOT_TOOLS_WIN_TOOLCHAIN = '0'
$env:PATH = "D:\depot_tools;$env:PATH"
autoninja -C chromium\src\out\Agent chrome

# 3) 重编安装器辅助程序（csc.exe 编译 installer\bin 三个 exe）并打包
node scripts/package-release.mjs
node scripts/package-setup.mjs
node scripts/release-check.mjs --package

# 4) 轻量检查
node scripts/release-check.mjs
node scripts/check-chromium-patches.mjs
```

运行 E2E（示例）：

```powershell
$env:TEMP = 'D:\zsubera-test-temp'; $env:TMP = $env:TEMP
$env:ZSUBERA_EXPORT_DIR = 'D:\zsubera-test-temp\autoexports'
node scripts/m8_vault_e2e.mjs
node scripts/m8_uploaddownload_e2e.mjs
node scripts/m8_takeover_e2e.mjs
node scripts/m8_extensions_e2e.mjs
node scripts/m8_slowload_e2e.mjs
node scripts/m8_extract_e2e.mjs
node scripts/m8_hovermenu_e2e.mjs
node scripts/m8_askcontext_e2e.mjs
node scripts/m8_scheduled_e2e.mjs
node scripts/m8_stream_e2e.mjs
node scripts/m8_waittune_e2e.mjs
node scripts/m8_citefollow_e2e.mjs
node scripts/m8_templates_e2e.mjs
node scripts/m8_continue_e2e.mjs
node scripts/m8_schedv2_e2e.mjs
node scripts/m8_parallel_e2e.mjs
node scripts/m8_holdconfirm_e2e.mjs
node scripts/m8_linkcite_e2e.mjs
node scripts/m8_sitenotes_e2e.mjs
node scripts/m8_sitenotes2_e2e.mjs
node scripts/m8_bgqueue_e2e.mjs
```

---

## 发布

推送与 `VERSION` 一致的标签（例如 `v0.29.0`）会触发 GitHub Actions 的 [`release`](.github/workflows/release.yml) workflow：

1. 校验 `tag == v<VERSION>`；
2. 在 self-hosted Windows runner（`zsubera-builder`，需持有 Chromium 源码与 `out\Agent` 缓存）上构建 Chromium fork + `agentd`，重编安装器并运行 `package-release` / `package-setup` / `release-check --package`；
3. 生成指向该 Release 下载地址的 `update.json`；
4. 自动创建 GitHub Release 并上传 `Setup.exe`、便携 `zip` 与 `update.json`，Release 说明与 update.json notes 由 `scripts/release-notes.mjs` 仅提取本版本的功能标题（简洁功能列表，不展开详细日志）。

完整步骤与 runner 要求见 [`RELEASING.md`](RELEASING.md)（2.9 节）。也可在 Actions 页面手动 `Run workflow` 重跑/补发。

---

## 文档

- [CHANGELOG.md](CHANGELOG.md) —— 版本变更记录
- [RELEASING.md](RELEASING.md) —— 发布流程、自动更新源（`update.json`）、GitHub Actions 标签发布
- [chromium-patches/README.md](chromium-patches/README.md) —— Chromium 补丁顺序、基线与构建环境
- [policy.toml](policy.toml) —— 默认策略文件
- [Releases](https://github.com/zRq1351/zsubera/releases) —— 安装包、便携版与更新清单
