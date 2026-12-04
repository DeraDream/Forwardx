// These persisted configuration fields are serialized into integer-valued Go
// Agent messages. SQLite INTEGER affinity alone does not reject fractions.
export const CONFIG_PORT_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  forward_rules: ["sourcePort", "targetPort", "gostRelayPort", "tunnelExitPort", "udpOverTcpPort"],
  tunnels: ["listenPort", "mimicPort", "portRangeStart", "portRangeEnd"],
  tunnel_hops: ["listenPort", "mimicPort"],
  tunnel_exit_nodes: ["listenPort", "mimicPort"],
  forward_rule_tunnel_exits: ["tunnelExitPort"],
  forward_groups: ["sourcePort", "targetPort", "udpOverTcpPort"],
  landing_services: ["port", "previousPort", "latencyTargetPort"],
  full_chains: ["port"],
  hosts: ["agentProbePort", "portRangeStart", "portRangeEnd"],
  host_probe_services: ["targetPort"],
};

export function assertIntegerConfigPorts(table: string, data: Record<string, unknown>) {
  for (const field of CONFIG_PORT_COLUMNS[table] || []) {
    const value = data[field];
    if (value === undefined || value === null) continue;
    const port = typeof value === "number" || (typeof value === "string" && value.trim()) ? Number(value) : NaN;
    // Zero is retained for existing automatic-allocation/disabled sentinels;
    // public input schemas enforce stricter bounds where required.
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(`端口必须是 0-65535 之间的整数：${table}.${field}`);
    }
  }
}
