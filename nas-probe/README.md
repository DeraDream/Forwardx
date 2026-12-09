# 家庭 NAS 探针（ICMP v1）

在 x86-64 飞牛 NAS 上运行，与转发 Agent 完全独立。不开放入站端口，不需要特权容器、主机网络或防火墙管理权限。

1. 使用本版本面板，管理员打开 **网络拓扑 → 家庭 NAS → 入口 · ICMP**，注册探针，复制一次性显示的凭证。每个面板支持一个家庭探针。注册保存当前入口 IP 列表；入口变化时请重新注册并更换凭证。仅支持 IP，不解析域名。
2. 将 `compose.yaml` 放到 NAS 项目目录，在同目录权限为 `600` 的 `.env` 中设置 `PANEL_URL=https://你的面板域名` 和 `PROBE_TOKEN=复制的凭证`。不要上传此文件。
3. 运行 `docker compose up -d`。若自行构建，在此源码目录运行 `docker build -t ghcr.io/deradream/forwardx-nas-probe:nas-v1 .` 后再启动。
4. 返回拓扑查看。每轮每个 IP 发一次 Echo，请求完成后等待 60 秒。无响应不等于入口离线；超过 3 分钟未收到结果时标记过期。面板重启清空最新样本，注册信息保留。该指标不代表全链路。

停用时在面板撤销并在 NAS 执行 `docker compose down`。
