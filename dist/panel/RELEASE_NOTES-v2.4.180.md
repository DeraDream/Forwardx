### Fixed

- Egern 的客户端地址按钮不再仅打开 App：使用 Egern 官方文档的 `egern:/profiles/new?name=…&url=…` 协议，传入当前订阅的 Egern 配置地址和名称以触发导入，保留手动复制入口。
- 订阅弹窗导入按钮统一采用「导入 + App 正式名称」：Clash、Stash、Shadowrocket、Egern、Loon；小火箭的按钮名称改为 Shadowrocket，不改变其 V2Ray 输出地址。

仅 Panel 改动；标准 Agent `2.2.253`、ForwardX FXP runtime `2.2.117`、独立轻量 Agent `1.0.13` 不变。客户端实际调起与导入结果仍需在安装相应 App 的 iPhone 上验证。
