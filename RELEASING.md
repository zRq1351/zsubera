# 发版清单（RELEASING）

面向维护者的发版步骤与校验命令。`docs/` 是本地项目说明与推进日志，**不入库**；
本文档、`README.md`、`CHANGELOG.md`、`chromium-patches/README.md` 随仓库分发，clone 后即可按此复现构建与发布。

## 0. 组件与前置条件

| 组件 | 产物 | 说明 |
|---|---|---|
| Chromium 薄 fork | `chromium/src/out/Agent/`（`chrome.exe` 等） | 基线 `1d756d08`（Chromium 162.0.8236.0）；补丁应用、构建环境与上游升级见 `chromium-patches/README.md` |
| Rust sidecar | `agentd/target/release/agentd.exe` | 策略与哈希链审计；`policy.toml` 为唯一策略来源 |
| 发布脚本 | `release/Zsubera-<VERSION>-win64/`、`.zip`、`-Setup.exe` | `scripts/package-release.mjs` → `scripts/package-setup.mjs` |
| 校验脚本 | — | `scripts/release-check.mjs`（仓库清单 / `--package` 发布包校验） |

前置：Windows 11 x64 构建机（VS2022 C++、Windows SDK **10.0.28000**、`depot_tools`、Node 22、Rust 工具链、已装 `agentd` 与 Chromium 的完整检出）。CI（`.github/workflows/build.yml`）只在托管 runner 跑轻量项：`repo-checks` 与 `agentd`（fmt/clippy/test/release）。

## 1. 版本号

- 语义化 `x.y.z`，写入 `VERSION`；`CHANGELOG.md` 顶部新增 `## <VERSION> — ...` 小节。
- **不要沿用旧版本号覆盖重打**：同一版本号只能代表同一组二进制；修订请升 patch 版本（如 0.4.1），旧包哈希只记录在本地 `docs/` 日志。
- `README.md` 中的“N 个 E2E 套件 / M 处断言”必须与实际脚本一致（`release-check` 会强制校验）。

## 2. 发版步骤

```powershell
# 2.1 仓库静态清单（CI 同款）
node scripts/release-check.mjs

# 2.2 Rust sidecar
cd agentd
cargo fmt --check
cargo clippy --all-targets --locked
cargo test --locked
cargo build --release --locked          # -> target/release/agentd.exe
cd ..

# 2.3 Chromium 薄 fork（源码或补丁有变更时才需重编；增量）
#     补丁与 chromium/src 分支一致性：见 chromium-patches/README.md
#     autoninja -C chromium/src/out/Agent chrome

# 2.4 fake-LLM E2E 全量回归（用 out/Agent/chrome.exe，不需要模型 Key）
$env:ZSUBERA_EXPORT_DIR = "$env:TEMP\zsubera-e2e-exports"
Get-ChildItem scripts\m*_e2e.mjs | Sort-Object Name | ForEach-Object {
  node $_.FullName
  if ($LASTEXITCODE -ne 0) { throw "FAILED: $($_.Name)" }
}
# 说明：m1_e2e 会占用 18787 端口；若被其它本地服务占用需先释放。
#       当前应为 36 个套件 / 309 处断言全部 PASS（README 中的计数）。

# 2.5 真实模型评测（有可用 API Key 时；建议，不阻塞离线发版）
#     窗口以 --remote-debugging-port=9333 启动并已在 chrome://agent 保存配置：
node scripts/eval-real.mjs --json docs/eval-real-latest.json
node scripts/eval-real-sites.mjs --json docs/eval-real-sites-latest.json
node scripts/eval-real-sites-interactive.mjs --json docs/eval-real-sites-interactive-latest.json
node scripts/eval-summary.mjs            # 更新本地 docs/eval-summary.md

# 2.6 打包
node scripts/package-release.mjs          # release/Zsubera-<VERSION>-win64/ 与 .zip
node scripts/package-setup.mjs            # 规范化 zip + 加入 Zsubera.exe / uninstall.exe + 生成 Setup.exe
node scripts/release-check.mjs --package  # 发布包校验（见第 3 节）

# 2.7 交付与提交
#   - 复制 release/Zsubera-<VERSION>-win64.zip 到交付目录（如 D:\Zsubera\）
#   - 提交：VERSION / CHANGELOG / README / scripts / chromium-patches 等；
#     git tag -a v<VERSION> -m "Zsubera <VERSION> — ..."
#   - 本地 docs/ 日志与评测 JSON 仅留本机（.gitignore 已忽略 /docs/ 与 /release/）
```

> 网络受限时：若 `github.com:443` 不可用而 `api.github.com` 可用，可通过 Git Data API 推送（blob/tree/commit + 更新 ref + 重建 tag）。注意 API 会把 commit 的 author/committer 时区规范为 UTC，远端 commit SHA 与本地不同（树/内容相同）；网络恢复后 `git fetch origin && git reset --hard origin/main` 对齐，或 `git push --force-with-lease origin main` 以本地 SHA 覆盖。

## 2.8 自动更新源（update.json）

应用内更新（设置页「软件更新」/ `AgentUpdater::Check`）读取一个 HTTPS 上的 JSON 清单：

```json
{ "version": "0.5.5", "url": "https://downloads.example.com/zsubera/Zsubera-0.5.5-win64-Setup.exe",
  "sha256": "<64 位小写十六进制>", "size": 415302883, "notes": "...", "published_at": "..." }
```

生成方式（Setup.exe 打包完成后）：

```powershell
node scripts/make-update-feed.mjs --base-url https://downloads.example.com/zsubera/0.5.5 --notes "0.5.5 更新说明"
# 输出 release/update.json；--setup/--version/--out 可覆盖默认值
```

发布步骤：把 `Zsubera-<VERSION>-win64-Setup.exe` 与 `update.json` 上传到同一 HTTPS 静态目录（或对象存储/CDN），确保 `url` 可匿名下载；用户在 Agent 设置页「软件更新」填入 update.json 地址即可检测到新版本，应用会下载并校验 `size` 与 `sha256` 后静默安装并重启。本地联调可用 `http://127.0.0.1` 或 `http://localhost` 作为 `--base-url`（其他 HTTP 源会被更新器拒绝）。当前安装包未做代码签名，SmartScreen 仍可能提示。

## 2.9 GitHub Actions 标签发布（release.yml）

推送一个与 `VERSION` 一致的标签（例如 `v0.5.5`）即自动触发 `.github/workflows/release.yml`，在本机 self-hosted Windows runner 上完成构建并发布 GitHub Release：

1. 升级版本：修改 `VERSION`、`agent_updater.h` 的 `kZsuberaVersion`、`out\Agent\VERSION`、`installer/*.cs`、`scripts/m8_update_e2e.mjs`、`CHANGELOG.md`、`README.md`，提交并推送 main。
2. 打标签并推送（标签必须等于 `v<VERSION>`，否则 job 直接失败）：
   ```powershell
   git tag -a v0.5.5 -m "Zsubera 0.5.5: ..."
   git push origin v0.5.5
   ```
3. GitHub Actions 的 `release` workflow 自动执行：校验 tag==v<VERSION> → 关闭占用 out\Agent 的 Zsubera/agentd 进程 → `autoninja -C out\Agent chrome` → `cargo build --release --locked` → 重编 `installer/bin` 三个 exe → `package-release.mjs` / `package-setup.mjs` / `release-check.mjs --package` → `make-update-feed.mjs` 生成指向该 Release 下载地址的 `update.json` → `gh release create`（已存在则 edit + upload --clobber）上传 `Zsubera-<VERSION>-win64-Setup.exe`、`Zsubera-<VERSION>-win64.zip`、`update.json`，Release 说明取自 `CHANGELOG.md` 的 `## <VERSION>` 小节。
4. 也可在 Actions 页面手动 `Run workflow`（`release`，输入 tag 与版本一致），用于重跑/补发同一版本的 Release。

**Runner 前提**：完整 Chromium 构建无法在 GitHub 托管 runner 上完成，因此 `release` job 固定跑在 `runs-on: [self-hosted, windows, x64, zsubera-builder]` 的本机 runner 上（本机配置位于 `C:\actions-runner`，工作目录 `D:\actions-runner-work`，需要保持 `C:\actions-runner\run.cmd` 进程在运行；本机 `C:\actions-runner` 当前注册名 `zsubera-builder`）。Runner 需要：Windows x64、Node.js 22、Rust stable、.NET Framework `csc.exe`、GitHub CLI（`gh`，job 内使用自动 `github.token`）、Chromium 检出目录（默认 `D:\workspace\zsubera\chromium\src`，可用仓库变量 `ZSUBERA_CHROMIUM_SRC` 覆盖；`ZSUBERA_DEPOT_TOOLS_DIR` 默认 `D:\depot_tools`）。若 runner 版本过旧会一直收不到 job（本机已升级到 2.338.2）。`build.yml` 的 repo-checks / agentd 轻量检查仍运行在 GitHub 托管 runner 上。

## 3. `scripts/release-check.mjs --package` 校验内容

- **发布 zip**：EOCD/中央目录/本地头一致；解压每个条目并校验 CRC 与大小；不得含任何 `docs/` 路径；必含 `chrome.exe / chrome.dll / chrome_renderer.dll / resources.pak / icudtl.dat / agentd.exe / policy.toml / VERSION / README.txt / Zsubera.cmd / Zsubera.exe / uninstall.exe` 与 `<version>.manifest`；`VERSION` 与仓库一致；`policy.toml` 与根 `policy.toml` 逐字节一致。
- **构建产物一致性（存在时）**：zip 内 `chrome.exe / chrome.dll / chrome_renderer.dll / resources.pak / agentd.exe` 与 `chromium/src/out/Agent/...`、`agentd/target/release/agentd.exe` 的 SHA-256 一致；仅在工作区存在这些构建输出时比较。
- **Setup.exe**：尾部 32 字节为 `ZSUBERASETUP0001` + int64 偏移 + int64 长度；偏移处起为合法 PE stub；payload 与发布 zip 逐字节（SHA-256）一致。
- 加 `--release-dir <dir>` 可校验别的目录；`--json` 输出机器可读结果。

仓库级检查（不带 `--package`）另外覆盖：`VERSION`/`CHANGELOG`、必需文件清单、`release/ docs/ chromium/` 未被跟踪且被忽略、`chromium-patches` 行尾 LF 且不含 docs、文件数 1 + 87、README 套件/断言计数与实际 `scripts/m*_e2e.mjs` 一致、所有脚本 `node --check`、CI 工作流不再残留 Electron 打包步骤且包含 `scripts/release-check.mjs` 与 `cargo test --locked`、`installer/bin` 三个 PE 文件存在。

## 4. 安装器素材（`installer/bin/`）

`scripts/package-setup.mjs` 从 `installer/bin/` 取三个预编译小工具：`zsubera-setup-stub.exe`（由 `installer/ZsuberaSetup.cs` 编译的 stub，19,456 B）、`Zsubera.exe`（`ZsuberaLauncher.cs`，5,632 B）、`uninstall.exe`（`ZsuberaUninstall.cs`，8,704 B）。C# 源码修改后用 `csc`（.NET Framework，`/target:winexe`）重建并更新这三个文件即可；不改安装器逻辑时无需重建。

## 5. 已知限制

- 未做代码签名：SmartScreen 可能提示；尚无自动更新通道（发布包为手动下载替换）。
- 仅 Windows x64；语言包仅 `zh-CN` / `en-US`。
- 便携版目录必须可写（首次启动 `Zsubera.cmd` 用 `icacls` 为沙箱授 AppContainer 读/执行权限）。
- Chromium 全量构建（~9h / 23 GB out）与 36 个 E2E（~4 分钟）不在托管 CI 跑。
- 真实模型评测依赖外部 Key 与网络；基线见本地 `docs/eval-*.json`。
