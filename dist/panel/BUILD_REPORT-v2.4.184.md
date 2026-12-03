# ForwardX Panel/System v2.4.184 本地构建报告

- 范围：仅 Panel 服务端延迟历史保留期扩展至 7 天，规则／入口组 7D 历史查询上限同步调高；已删历史不恢复，不改动图 1 / 图 2 前端或探测执行逻辑。
- 版本检查、TypeScript、3 项相关服务端测试（包括 SQLite 保留期与 2880 条以上历史查询）、Panel 前后端构建及包校验通过；未运行全套服务端测试或线上数据验证。
- 复用已有标准 Agent `2.2.253`、ForwardX FXP runtime `2.2.117` 和 SublinkX 二进制；未构建 Docker、Agent、独立轻量 Agent 或 Android APK。独立轻量 Agent 保持 `1.0.13`。
- Panel 包 SHA256：`e336fbf41de39529f50d8213cc339a840cf738ecd7d78af4289a09705b2118df` (`forwardx-panel-v2.4.184.tar.gz`)。
- 未部署 Panel 或入口机；未改动转发规则、防火墙或服务器日志。定时历史清理仅限上述历史探测数据及原有到期范围。
