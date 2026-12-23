# 演示工具（DEMO ONLY）

本目录为早期 Python 本地原型，仅用于演示「意图栏 → 策略确认 → 哈希审计」的概念流程。

**它不是 Zsubera 产品线，不再维护、不再打包、不再接入新能力。**

正式产品与代码主线：

- `../zsubera/`：Electron / Chromium 桌面产品（真实网页检索与读取、任意 OpenAI 兼容模型）
- `../agentd/`：Rust 策略与审计 sidecar（v0.1 JSON-RPC 协议、文件落盘哈希链、fail-closed）
- `../start-zsubera.cmd`：启动正式产品便携版

运行本演示（仅用于回顾概念）：`run.cmd`，默认监听 `http://127.0.0.1:8787`。请勿将此目录用于实际任务、真实凭据或对外分发。
