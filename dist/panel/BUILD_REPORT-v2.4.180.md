# ForwardX Panel/System v2.4.180 本地构建报告

- 范围：Egern 客户端地址按钮改为传入当前 Egern 配置地址和订阅名称的官方 Profile 导入 URL Scheme；统一 Clash、Stash、Shadowrocket、Egern、Loon 的导入按钮文案。
- 版本检查、TypeScript、3 项相关客户端链接编码测试、前后端构建和 Panel 包校验通过。未运行全套服务端测试；未在安装相应 App 的 iPhone 上验证真实导入。
- 标准 Agent `2.2.253`、ForwardX FXP runtime `2.2.117`、独立轻量 Agent `1.0.13` 不变。复用已有二进制及 SublinkX 运行时；未构建 Docker、Agent 或 Android APK。
- Panel 包 SHA256：`3eaaee5083feb6e335e19dd70e15e1fe7de57bc276582a8dd53d3fbf583499fb` (`forwardx-panel-v2.4.180.tar.gz`)。
- 未部署 Panel 或入口机；未改动转发规则、防火墙或服务器日志。
