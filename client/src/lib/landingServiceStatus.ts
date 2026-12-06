type LandingStatus = {
  label: string;
  title: string;
  variant: "default" | "secondary" | "destructive";
};

export function resolveLandingServiceStatus(service: {
  status?: string | null;
  statusMessage?: string | null;
  isEnabled?: boolean;
  isExternal?: boolean;
  agentOnline?: boolean | null;
  hostPaused?: boolean;
}): LandingStatus {
  const status = service.status || "pending";
  const labels: Record<string, string> = {
    running: "运行中", disabled: "已停用", stopping: "停用中", removing: "删除中", error: "错误", pending: "部署中",
  };
  const last = labels[status] || "待确认";
  if (service.isExternal || status === "external") {
    const label = service.isEnabled === false ? "已停用" : "外部";
    return { label, title: "外部服务不由 Agent 托管", variant: "secondary" };
  }
  if (service.agentOnline !== true) {
    const label = service.agentOnline === false ? "Agent 离线" : "待确认";
    return { label, title: `${label}，当前状态无法确认（上次：${last}）`, variant: "secondary" };
  }
  if ((service.hostPaused || service.isEnabled === false) && (status === "running" || status === "pending")) {
    return { label: "停用中", title: "已请求停用，等待 Agent 确认", variant: "secondary" };
  }
  return { label: last, title: service.statusMessage || last, variant: status === "running" ? "default" : status === "error" ? "destructive" : "secondary" };
}
