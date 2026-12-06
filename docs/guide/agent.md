# 安装 Agent

Agent 是安装在被管理服务器上的程序，负责执行转发规则、上报主机状态、统计流量和执行链路测试。

当前版本：Agent 2.2.255

---

## 创建 Agent Token

进入：

```
主机管理 → Token 管理
```

点击"添加主机"创建新的 Agent Token。Token 用于允许服务器注册到当前面板。

**建议一个 Token 只绑定一台被控主机。** Token 泄露后，请在 Token 管理中删除或禁用旧 Token，再重新创建。

![在 Token 管理中创建 Token 并获取 Agent 安装命令](./images/agent-token-management.png)

---

## 安装 Agent

在 Token 管理中点击对应 Token 的"安装命令"，复制面板生成的命令，在被控 Linux 主机上以 root 权限执行。

```bash
curl -fsSL http://你的面板地址:9810/api/agent/install.sh | bash -s -- install YOUR_AGENT_TOKEN
```

如果面板使用 HTTPS 域名：

```bash
curl -fsSL https://panel.example.com/api/agent/install.sh | bash -s -- install YOUR_AGENT_TOKEN
```

> **关于地址选择：** 如果系统设置里配置了面板公开域名，安装命令弹窗会默认使用公开域名。需要让 Agent 通过 IP + 端口直连时，可以先用 IP + 端口打开面板，再在弹窗里选择"当前访问地址"后复制命令。

安装完成后，进入**主机管理**，主机状态显示为绿色在线，说明 Agent 已正常连接面板。

### 主机自动发现 / 批量接入

管理员在「主机管理 → Token 管理 → 自动发现 / 批量接入」开启「允许自动接入」（默认关闭），创建带名称、累计数量上限和有效期的接入凭证。将生成的同一条命令放到多台机器运行，无需逐台预建 Token；主机名称默认取机器 hostname，可通过 `FORWARDX_HOST_NAME` 指定。

- 每个安装实例获得**独立 Agent Token**，不会让多台机器共用 Token 或互相覆盖主机。接入凭证只用于领取独立 Token，不能用于心跳、SSE 或规则操作。
- 凭证仅在创建或轮换时展示，服务端只保存摘要。数量上限为累计领取数：安装失败后会保留一台待上线主机；删除主机不返还名额。单个来源 IP 每分钟最多 60 次接入请求。
- 有效期为 1–720 小时，可调整数量、延期、停用和轮换。停用、到期、轮换或关闭自动接入只阻止后续领取，**不会撤销已领取的独立 Token**；已接入主机仍通过原 Token 管理。
- 安装前需要系统 `python3`。接入必须使用受信任证书的 HTTPS，本机回环 HTTP 仅供本机/SSH 隧道测试。反向代理需正确传递 `X-Forwarded-Proto`，并通过 `FORWARDX_TRUST_PROXY` 仅信任实际代理地址；不要开放无限制代理信任。
- 安装实例身份和已领取的独立 Token 保存在 `/etc/forwardx/agent/enrollment/`，目录权限 700、文件权限 600。失败时保留该目录，用同一命令重试；重复执行会复用身份，不重复占用名额，已存在匹配配置时走升级流程。**不要把该目录或 Agent 配置复制到系统镜像/另一台机器。**
- 若已存在不同的 Agent 配置，批量脚本会拒绝覆盖；请使用原 Token 的恢复命令，不会自动接管已有主机。已删除/解绑的独立凭证不能通过原安装身份重新领取。

标准版命令会领取独立 Token 后调用现有标准安装器。轻量版命令必须指定**已上传并解压的本地轻量包目录**，只运行该目录的离线安装器，不下载标准安装器，也不安装 GOST、FXP、WireGuard 等运行时。可通过 `FORWARDX_AGENT_PROXY_URL` 为接入请求指定 HTTP 代理；轻量安装器仍沿用自身的代理和网络配置。

接入命令包含敏感凭证，可能进入终端历史，请勿公开分享。明文仅在本次弹窗展示，不写入浏览器持久存储；关闭后可轮换生成新命令。此功能由面板和引导脚本实现，不要求 Agent 支持额外的发现协议。

结构化备份/迁移不导出临时接入凭证和安装身份登记，新面板需要重新创建接入凭证；已接入主机及其普通 Agent Token 照常迁移。SQLite 整库备份会包含这些表，应按敏感数据妥善保存。

### mimic UDP 混淆（可选）

安装脚本执行过程中会交互询问是否安装 mimic UDP 混淆环境：

```
是否安装 mimic UDP 混淆环境？[y/N]
```

- 默认选择 `n`，直接回车跳过，不影响正常转发功能。
- 输入 `Y` 才会进入 mimic 安装流程。
- 目标版本为 **mimic v0.7.1**；已安装旧版时会提示升级，已满足目标版本时直接复用。
- 对于不提供预编译二进制包的系统，脚本会询问是否从源码编译。

**mimic 说明：**

| 项目 | 内容 |
|------|------|
| 来源 | [hack3ric/mimic](https://github.com/hack3ric/mimic) |
| 版本 | v0.7.1 |
| 许可证 | GPL-2.0-only |
| 内核要求 | Linux 6.1+（XDP ingress + TC egress；XDP `native`/`skb` 自动回退） |

---

## 升级 Agent

可在面板**主机管理**中点击"升级"按钮，也可复制升级命令到服务器执行：

```bash
curl -fsSL http://你的面板地址:9810/api/agent/install.sh | bash -s -- upgrade YOUR_AGENT_TOKEN
```

> 如果面板地址变化导致 Agent 离线，重新执行带正确面板地址的安装或升级命令即可恢复连接。

---

## 卸载 Agent

卸载命令可在 Token 管理的安装命令弹窗中获取，通用卸载命令如下：

```bash
curl -fsSL https://raw.githubusercontent.com/DeraDream/Forwardx/main/scripts/install-agent.sh | bash -s -- uninstall
```

---

## 安装后文件位置

| 用途 | 路径 |
|------|------|
| Agent 通讯配置 | `/etc/forwardx/agent/config.json` |
| Agent 日志 | `/var/log/forwardx-agent/agent-go.log` |
| Agent 本地状态 | `/var/lib/forwardx-agent/` |
| ForwardX FXP 运行时（Go 实现） | `/usr/local/bin/forwardx-fxp` |
| GOST / 隧道运行时配置 | `/etc/forwardx/runtime/` |

**历史路径说明：** 旧版本留下的 `/etc/forwardx-agent`、`/etc/forwardx-runtime`、`/etc/forwardx-tunnel-runtime`、`/etc/forwardx-gost`、`/etc/forwardx-tunnels` 属于历史路径，升级时会优先迁移到 `/etc/forwardx` 下，后续不再新增这些分散目录。

---

## 常用运维命令

### 查看运行状态

```bash
systemctl status forwardx-agent
```

### 查看日志

```bash
tail -n 300 /var/log/forwardx-agent/agent-go.log
```

### 重启 Agent

```bash
systemctl restart forwardx-agent
```

### 查看配置

```bash
cat /etc/forwardx/agent/config.json
```

### 检查磁盘占用

Agent 会限制单个日志文件及 `/var/log/forwardx-agent` 的总占用。如发现磁盘异常增长，可用以下命令定位实际占用来源：

```bash
du -ak /var/log/forwardx-agent /var/lib/forwardx-agent 2>/dev/null | sort -n | tail -n 30
journalctl --disk-usage 2>/dev/null || true
du -sh /var/lib/systemd/coredump /var/crash 2>/dev/null || true
```

> **注意：** 环境变量 `FORWARDX_FXP_VERBOSE_LOG=1` 会记录每个 TCP/UDP 会话明细，仅应在短时间排障时启用，常规运行不建议开启。

---

## 常见问题

**Agent 安装后显示离线？**

- 检查面板地址是否正确，是否仍然是旧 IP。
- 如果面板已改为 HTTPS 域名，确认 Agent 配置也使用了 HTTPS 域名。
- 执行 `systemctl status forwardx-agent` 并查看日志，确认具体连接错误。
- 重新执行带正确面板地址的安装或升级命令，Agent 会自动更新配置并重连。
