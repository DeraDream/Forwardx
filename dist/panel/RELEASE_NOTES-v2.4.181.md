### Fixed

- 针对从 iOS 主屏幕打开的网页中「导入 Egern」只打开 App、不触发导入的反馈，改用 Egern 官方域名 `/profiles/new` 的 iOS Universal Link，携带当前 Egern 配置地址与订阅名称；系统未直接交给 App 时进入 Egern 官方网页，提供手动打开入口。
- 弹窗提示官方网页跳转及订阅凭证风险：链接中包含订阅访问凭证，跳转未由 App 接管时会提交至 Egern 官方域名。此改动不能保证特定 iOS/Web App 环境一定完成导入，需真机验证。

仅 Panel 改动；标准 Agent `2.2.253`、ForwardX FXP runtime `2.2.117`、独立轻量 Agent `1.0.13` 不变。
