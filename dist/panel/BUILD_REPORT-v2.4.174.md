# ForwardX Panel/System v2.4.174 本地构建报告

- 范围：修复标准 Agent `2.2.253` 网络画像风险阶段崩溃；面板增加超时与重试，禁止向旧标准 Agent 和 iptables-only Agent 下发画像任务。
- 版本检查、前后端 TypeScript 检查、42 项前置测试、737 项面板测试、面板构建以及标准 Agent / FXP 的 Go 测试和 vet 均通过。
- 已构建并校验 amd64 / arm64 标准 Agent，复用已校验的 FXP `2.2.117`、GOST 和现有 SublinkX 运行时。轻量 Agent `1.0.11` 不变、未构建或发布轻量包；未构建 Docker 镜像或 Android APK，未操作线上机器。
- Panel 包 SHA256：`14c8242249398d5f54f4bd6fdd0e23f379971bb120e2e2093fc20385586245a7`（`forwardx-panel-v2.4.174.tar.gz`）。
