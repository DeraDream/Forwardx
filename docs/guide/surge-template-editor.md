# Surge 模板编辑

Surge 模板与 Loon 独立识别、编辑和校验。正文中建议保留 `# Surge` 标记；仅包含共有 INI 分段时，也可使用带 `surge` 的文件名消歧。Surge 编辑保存时会保留或补上正文标记，避免重命名文件后被当成 Loon。新建订阅可选择 Surge 和对应模板。

## 编辑功能

- **策略组**：类型与原生参数、成员搜索选择、成员及策略组拖拽排序、包含其他组、子网映射、引用详情、重命名同步引用、删除引用处理及循环检查。删除组时会保留 `FINAL,DIRECT` 兜底，并将子网映射和代理链的关联目标改为 `DIRECT`。
- **分流规则**：类型、匹配内容、目标策略和适用的原生选项；支持搜索、复制、启停和排序。新增规则默认放在 `FINAL` 前面。
- **规则集**：独立管理 `RULE-SET` / `DOMAIN-SET` 引用，支持 URL、文件、内置 `LAN` / `SYSTEM`、`[Ruleset 名称]` 内联内容、重命名同步、删除关联引用及嵌套循环检查。更新间隔写入原生 `update-interval` 参数，不使用 Loon 的远程规则标签。
- **保存保护**：修改先写入草稿，点击“应用更改”后进入模板源码，再“保存模板”。有未应用修改时不能切换页签；可撤销草稿。未编辑分段、整行和行尾注释、未知参数保留。

## Surge 模块与 Loon 插件不同

Surge 模块在客户端独立安装，并非配置文件中的 `[Plugin]` 或 `[Module]`。

模块页支持粘贴、本地 `.sgmodule` 文件、远程拉取检查、源码与原生 `#!arguments` 参数编辑、排序、目录删除、本地导出以及远程安装入口。

面板目录随模板保存在 `# forwardx-surge-modules: ...` 注释中，不参与 Surge 的配置执行：

- “纳入清单”只影响面板导出的安装清单，不代表客户端已启用模块。
- “安装到 Surge”调用官方 `surge:///install-module?url=...`，使用远程原始模块；参数需在客户端配置。
- 需要使用面板中填写的参数时，导出 `.sgmodule` 后在 Surge 导入。导出仅替换原生三重花括号参数，不构造非原生参数 URL。
- 模块不能定义代理或策略组，也不能更换 MITM CA。面板导入和导出会检查这些限制。

官方参考：[模块](https://manual.nssurge.com/profile/module.html)、[规则集](https://manual.nssurge.com/rules/ruleset.html)、[规则选项](https://manual.nssurge.com/rules/overview.html)、[安装 URL Scheme](https://manual.nssurge.com/tools/url-scheme.html)。

## 回归检查

```sh
node --import tsx --test \
  client/src/components/subscriptions/iniTemplate.test.ts \
  client/src/components/subscriptions/surgeTemplateModel.test.ts \
  client/src/components/subscriptions/SurgeVisualEditor.test.tsx
```

这些测试覆盖模型转换和静态渲染，不等同于 Surge 客户端配置验证。涉及平台、版本限制的原生规则和模块，仍应在目标 Surge 客户端验证。
