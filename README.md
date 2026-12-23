# Zsubera 工程仓库

正式产品采用 **Electron / Chromium 桌面外壳 + Rust `agentd` 策略与审计 sidecar** 的双进程结构：

| 目录 | 定位 | 说明 |
|---|---|---|
| `zsubera/` | **正式产品主线** | Electron 40 / Chromium 144 桌面应用，MIT 开源；含 Windows 便携版与 NSIS 安装器 |
| `agentd/` | **正式产品主线** | Rust workspace（`agent-core` / `agent-policy` / `agent-audit` / `agentd` 等），命名管道 JSON-RPC v0.1，动作授权、人工确认与文件落盘哈希链审计 |
| `policy.toml` | **正式策略唯一来源** | `agentd` 与 Electron 共用同一份 v0.1 策略（单笔资金上限 ¥500）；`cargo test` 验证内置默认策略与该文件一致，打包带入 `resources/policy.toml` |
| `.github/workflows/build.yml` | CI（仓库根） | 干净 Windows runner 上验证布局、构建并测试 Rust sidecar、执行单元/集成测试、打包便携版与 NSIS 安装器并上传产物 |
| `docs/` / `scripts/` | 工程文档与检查脚本 | M0 构建机体检与检查表、架构与开发文档配套 |
| `product/` | **仅演示工具** | 早期 Python 原型，已降级为概念演示，读取根 `policy.toml`，不参与构建、发布与维护，详见 `product/README.md` |

启动正式产品便携版：`start-zsubera.cmd`（若尚未打包，先在 `zsubera/` 执行 `npm run pack`）。

## 统一授权与审计

Electron 不自行裁决动作，所有动作（搜索、打开网页、写操作建议、取消/错误终态）都经 `agentd`：

1. `session.start` 建立任务会话；
2. `action.authorize` 按 v0.1 策略表返回 `allow` / `confirm` / `deny`；
3. `confirmation.resolve` 由用户批准或拒绝，写入带 `consent.preview_hash` 的审计记录；
4. `audit.query` 将 agentd 的权威审计链同步到界面与导出文件；
5. `task.event` 记录取消/错误终态。

`agentd/audit.jsonl` 是**权威副本**，Electron `data.json` 中的 `audit` 是**同步展示副本**。启动时若两者不一致（同步副本缺失、过期或被篡改），且权威链校验通过，会自动从权威链重建同步副本；若权威链损坏，则 fail-closed 拒绝启动与任务。

**fail-closed**：`agentd` 二进制缺失、策略文件缺失、管道断开、进程崩溃、握手失败、审计文件损坏或任何一次审计落盘失败（含 `audit_write_failed`）都会立即阻止任务继续，不允许静默降级为内存审计。

## 构建与测试

```bash
# Rust sidecar（先构建 release，供 Electron 打包带入 resources/agentd.exe）
cd agentd && cargo fmt && cargo clippy --all-targets && cargo test --locked && cargo build --release --locked

# Electron 产品
cd zsubera && npm ci && npm test && npm run test:integration
npm run pack && npm run dist
```

## 路线约束

- **M0（Chromium 主仓从源码构建）尚未完成**：本机条件已具备（`PASS=14 WARN=0 FAIL=0`），但当前网络无法访问 `chromium.googlesource.com` 与 `chrome-infra-packages.appspot.com`，详见 `docs/M0-build-checklist.md`。
- **M0 验收通过前不推进 M1 原生浏览器侧栏**（`//chrome/browser/agent/` 与 `chrome://agent`）。`agentd` 已先接入 Electron，作为 M1 可直接复用的策略/审计底座。
