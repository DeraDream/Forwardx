import { compareVersions, isIptablesOnlyAgentVersion } from "./agentRouteUtils";

function standaloneAtLeast(version: string | null | undefined, minimum: string) {
  return compareVersions(String(version).split("-iptables-only.")[1], minimum) >= 0;
}

export function canRunTopologyTcpTest(version: string | null | undefined) {
  return !isIptablesOnlyAgentVersion(version) || standaloneAtLeast(version, "1.0.9");
}

export const LIGHTWEIGHT_CHAIN_TCP_VERSION = "1.0.12";
export const LIGHTWEIGHT_LATENCY_VERSION = "1.0.13";

export function canDispatchAgentSelfTest(version: string | null | undefined, kind: string | undefined, method?: string, quick = false) {
  if (!isIptablesOnlyAgentVersion(version)) return true;
  if (kind === "topology-total") return canRunTopologyTcpTest(version);
  if (standaloneAtLeast(version, LIGHTWEIGHT_LATENCY_VERSION)) {
    if (kind === "diagnostic-hop") return quick && method === "ping";
    if (kind === undefined || kind === "forward-chain" || kind === "full-chain") {
      return method === "tcp" || method === "ping";
    }
  }
  return kind === "forward-chain" && method === "tcp" && standaloneAtLeast(version, LIGHTWEIGHT_CHAIN_TCP_VERSION);
}
