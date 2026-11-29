# ForwardX Panel/System v2.4.176 与轻量 Agent v1.0.12 构建报告

- 范围：恢复轻量 Agent 的转发链逐跳 TCP 自测；面板校验探测能力，重复派发不能延长任务总时限。未启用网络画像、测速、逐跳 Ping 或标准自测。
- 版本检查、两套 TypeScript 检查、42 项前置测试、742 项面板测试、面板构建均通过。
- 轻量和标准 Agent 的 Go 测试与 vet 均通过。轻量 amd64 / arm64 包通过纯内核构建审计和 SHA256 校验。
- 标准 Agent `2.2.253`、FXP `2.2.117` 和 Android APP `2.3.97` 不变。未构建标准 Agent 发布包、Docker 镜像或 Android APK，未部署到线上。
- 面板包 `forwardx-panel-v2.4.176.tar.gz` SHA256：`a1f357d4e7cdbeb6ab09d354863d4b0b7c2ba2e350c85b3d6ec2f71e54a4ef5b`。
