export const READ_ONLY_CHECK_AGENT_VERSION = "2.2.257";
export const READ_ONLY_CHECK_PRESETS = ["verify_rule", "port_conflict", "service_status", "service_errors"] as const;
export type ReadOnlyCheckPreset = typeof READ_ONLY_CHECK_PRESETS[number];

export const READ_ONLY_CHECK_LABELS: Record<ReadOnlyCheckPreset, string> = {
  verify_rule: "核对规则",
  port_conflict: "查端口冲突",
  service_status: "服务状态",
  service_errors: "最近启动错误",
};

export type ReadOnlyCheckStatus = "pending" | "running" | "success" | "warning" | "error" | "timeout";
export type ReadOnlyCheckSource = "standard" | "snapshot" | "lightweight";
export type ReadOnlyCheckResult = {
  id: string;
  preset: ReadOnlyCheckPreset;
  hostName: string;
  resourceLabel: string;
  source: ReadOnlyCheckSource;
  status: ReadOnlyCheckStatus;
  lines: string[];
  observedAt: string | null;
};

export type AgentExecutionCheckTarget = {
  sourceId: number;
  resourceId: number;
  hostId: number;
  hostName: string;
  label: string;
  light: boolean;
  presets: Array<{ id: ReadOnlyCheckPreset; source: ReadOnlyCheckSource }>;
};

export type AgentDispatchProgress = {
  hostId: number;
  hostName: string;
  revision: number | null;
  dispatchedAt: string | null;
  receivedRevision: number | null;
  appliedRevision: number | null;
  phase: "unknown" | "awaiting_receipt" | "awaiting_apply" | "applied";
};

// The Agent sends these fixed codes, never command text, file contents or stderr.
// Keep their meanings in sync with agent/readonly_checks_standard.go.
export const READ_ONLY_CHECK_LINES = {
  started: "Agent 已开始本机只读检查。",
  reading_rule: "读取该端口的 Agent 规则记录。",
  rule_record_missing: "未找到这条规则的本机管理记录。",
  rule_record_mismatch: "本机记录的端口、协议、工具或目标与面板配置不一致。",
  rule_record_matches: "本机管理记录的已核对字段与面板配置一致。",
  target_not_compared: "该规则的目标由 DNS 或落地切换决定，不用保存的地址判断漂移。",
  local_target_port: "Agent 记录的目标端口：",
  rule_disabled: "面板期望此规则停用；本次仅报告该规则的本机记录。",
  reading_kernel: "检查对应的内核转发条目。",
  kernel_matches: "已找到与本机记录对应的内核转发条目。",
  kernel_mismatch: "未找到与本机记录一致的完整内核转发条目。",
  kernel_unavailable: "无法读取内核转发条目，不能判断是否已生效。",
  reading_sockets: "读取选定端口的本机监听。",
  sockets_unavailable: "无法读取该端口的监听信息。",
  no_socket: "未发现这个端口上所选协议的本机监听。",
  some_socket: "这个端口存在本机监听，未能归属给所选规则。",
  runtime_socket: "这个端口由预期的转发程序监听。",
  runtime_socket_mismatch: "未能确认所需协议均由预期的转发程序监听。",
  reading_dnat: "核对选定端口上的外部 DNAT 条目。",
  external_dnat: "发现可能与该端口冲突的外部转发条目。",
  no_external_dnat: "未发现所选端口、协议的外部 DNAT 条目。",
  dnat_unavailable: "外部 DNAT 读取不完整，不能判断是否冲突。",
  reading_service: "读取该落地服务的 systemd 状态。",
  service_unavailable: "无法读取该服务的 systemd 状态。",
  service_missing: "本机未找到该落地服务的 systemd 单元。",
  service_active: "systemd 回报该服务正在运行。",
  service_inactive: "systemd 回报该服务当前未运行。",
  service_pid: "服务主进程 PID：",
  service_restarts: "systemd 记录的重启次数：",
  owned_listeners: "已确认所需协议的监听属于该服务主进程。",
  owner_unconfirmed: "未能确认所需协议的监听都属于该服务主进程。",
  reading_journal: "读取该服务最近 24 小时内最多 80 条 journal 记录。",
  journal_unavailable: "无法读取该服务的 journal。",
  no_recent_errors: "本次读取的记录未见明显的启动错误。",
  journal_address_in_use: "近期记录出现端口占用或绑定失败。",
  journal_permission: "近期记录出现权限或文件读取错误。",
  journal_certificate: "近期记录出现 TLS 或证书错误。",
  journal_configuration: "近期记录出现配置错误。",
  journal_other_error: "近期有其他错误，未回传原始日志内容。",
  check_timeout: "检查超过时间限制，已停止。",
} as const;
