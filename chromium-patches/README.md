# Zsubera Chromium 薄 fork 补丁集（0.4.0 / 0.4.1）

本目录保存 Zsubera 相对 Chromium 上游的全部源码改动，便于重建与升级上游时 rebase。
`chromium/` 检出目录不入 git（见主仓 `.gitignore`），源码改动以本目录两份补丁为准；
本地 `chromium/src` 仓库另有对应分支 `zsubera-0.4.0` 可供 `git format-patch` / `git cherry-pick`。

## 基线

| 项 | 值 |
|---|---|
| Chromium 版本 | `162.0.8236.0`（`--version` 实测） |
| upstream 基线 | `main` @ `1d756d086f0e13f96525a8d781545190752cda09`（`refs/heads/main@{#1781327}`，2026-12-23 检出） |
| 本地分支与提交 | `chromium/src` 分支 `zsubera-0.4.0`，提交 `7e3ba7baa97602e9a2a073df378c190d3a10b241`（0.4.0 实现 + 0.4.1 的 402 文案/测试连接说明；父提交即基线） |
| 汇总 | 88 个文件，+14792 / -770（含图标等二进制） |

## 补丁清单

| 补丁 | 范围 | 内容 |
|---|---|---|
| `0001-toolchain-env.patch` | 1 个文件，+8 | 工具链适配：`ui/gfx/color_space_win.cc` 为 Windows SDK 10.0.28000.3231 新增的 `DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P3`（P3/GAMMA22/FULL）与 `..._G22EXT_NONE_P709`（返回空 ColorSpace）补 switch 分支，消除 `-Werror,-Wswitch` |
| `0002-zsubera-product.patch` | 87 个文件，+14784 / -770（含二进制） | 产品改动，见下（含 0.4.1：`agent_llm_client.cc` 的 402 余额不足提示与测试连接说明） |

`0002-zsubera-product.patch` 包含：

- **品牌**：`chrome/app/chromium_strings.grd`（Chromium→Zsubera，787+ 处）、`BRANDING`、`product_logo_*`（`alt-paper` 纸质版）、`win/chromium.ico`、材质配色（紫→青）、`chrome/browser/resources/agent/` 展示的 Z 标；
- **新标签页**：`new_tab_page/logo.css` + `icons/google_logo.svg`（纸感方块 + 墨色 Z + 青块字标，320×92；深色/`single-colored` 用浅色字标专用 SVG，不走 mask）；`app.css` 中文回退字体栈、保留 `#searchboxContainer` 占位并隐藏原生搜索框；`zsubera_intent_bar.ts`（意图栏：默认在 NTP 原位对齐搜索框、审阅计划、最近意图 chips）与 `new_tab_page.ts` 引入、`BUILD.gn`/`new_tab_page.gni`；
- **意图栏后端**：`chrome/browser/ui/webui/new_tab_page/zsubera_intent_handler.{h,cc}`（`zsuberaStartIntent` → 打开悬浮面板 + `AgentService::StartTask`；运行中时保存最新意图并 250ms 重试至空闲）、`new_tab_page_ui.cc` 注册；
- **Agent 服务端（新目录 `chrome/browser/agent/`，19 文件）**：`agent_service.{h,cc}`（任务编排、工具执行、确认/计划/预算/超时/归档/脱敏/注入检测/提示词）、`agent_cdp_session.{h,cc}`（进程内 CDP：快照、click/fill/select/press/wait/scroll、Shadow DOM `zs:` 引用、同源 iframe、SPA 点击等渲染、HUD）、`agent_llm_client.{h,cc}`（OpenAI 兼容）、`agentd_client.{h,cc}`（命名管道 JSON-RPC + Job Object 回收）、`agent_settings.{h,cc}`（profile prefs + OSCrypt）、`agent_report.{h,cc}`（Markdown 报告导出）、`agent_overlay.{h,cc}`（悬浮面板）、`agent_side_panel_coordinator.{h,cc}`、`agent_ui.{h,cc}`、`BUILD.gn`；
- **Agent WebUI（新目录 `chrome/browser/resources/agent/`）**：`agent.html`/`app.ts`/`app.css`/`BUILD.gn`（任务输入、状态、确认/计划/结论卡片、轨迹/审计折叠、历史会话条 + 「历史 (N)」抽屉、历史搜索/状态筛选、任务队列、两步新手引导、设置页）；
- **浏览器外壳接线**：`chrome_web_ui_configs.cc`、`resources/BUILD.gn`、`chrome_paks.gni`、`tools/gritsettings/resource_ids.spec`、`browser_prefs.cc`、`side_panel_entry_id.h`、`browser_window_features.{h,cc}`、`browser_view.{h,cc}`（悬浮面板 host + `ZsuberaAgentOverlay`）、`chrome_action_id.h`/`browser_actions.cc`/`toolbar_pref_names.cc`/`pinned_toolbar_*`/`webui_toolbar`（Z 按钮默认固定且不可取消固定）、`histograms.xml`；
- **主菜单与文案**：`action_app_menu_manager.{h,cc}`（去掉 Google/Chrome 专属与推广项，保留书签/密码/标签组/扩展管理/查找/打印/DevTools/无痕/清除数据等基本功能）、`infobar_utils.cc`（不再显示 Google API keys 提示）、`omnibox_placeholder_util.cc`（地址栏占位统一传 `Zsubera`；`generated_resources_zh-CN.xtb` / `chromium_strings_zh-CN.xtb` 对应译文，按钮「自定义 Zsubera」）。

## 在新检出的 Chromium 上应用

```powershell
# 1) 准备与基线一致的检出（D:\workspace\zsubera\chromium 为 fetch chromium 产物）
cd D:\workspace\zsubera\chromium\src
git checkout 1d756d086f0e1

# 2) 应用补丁（含二进制图标）
git apply --binary ..\..\chromium-patches\0001-toolchain-env.patch
git apply --binary ..\..\chromium-patches\0002-zsubera-product.patch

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
git diff --binary $BASE HEAD -- ui/gfx/color_space_win.cc > ..\..\chromium-patches\0001-toolchain-env.patch
git diff --binary $BASE HEAD -- . ':(exclude)ui/gfx/color_space_win.cc' > ..\..\chromium-patches\0002-zsubera-product.patch
```

（`effective_tld_names.dat` 的 LF 修复因 `core.autocrlf` 规范化不构成 git diff，故不在补丁中。）

## 升级上游时（rebase 建议）

1. `git fetch upstream` 后：`git rebase --onto <new_base> 1d756d086f0e1 zsubera-0.4.0`（或按补丁 cherry-pick）。
2. 易冲突的高频接线点：`action_app_menu_manager.cc`、`browser_view.{h,cc}`、`side_panel_entry_id.h`、`chrome_action_id.h`、`chrome_web_ui_configs.cc`、`chrome_paks.gni`、`resource_ids.spec`、`toolbar_*` / `webui_toolbar*`、`new_tab_page/*`、`omnibox_placeholder_util.cc`。
3. 新目录 `chrome/browser/agent/` 与 `chrome/browser/resources/agent/` 自成一体，通常不冲突，只需核对 `BUILD.gn` 依赖与注册点。
4. rebase 通过后：重新编 `out\Agent\chrome.exe`、重跑 `node scripts\m*_e2e.mjs`（36 个套件）、更新本 README 的基线/提交号并重新导出补丁。
