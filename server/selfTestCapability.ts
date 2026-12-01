import * as db from "./db";
import { canDispatchAgentSelfTest, LIGHTWEIGHT_LATENCY_VERSION } from "./topologyTcpAgentCapability";

export async function requireSelfTestCapability(hostId: number, kind: string | undefined, method = "tcp", quick = false) {
  const host = await db.getHostById(hostId);
  if (!host) throw new Error(`探测源主机 #${hostId} 不存在`);
  if (!canDispatchAgentSelfTest(host.agentVersion, kind, method, quick)) {
    throw new Error(`${host.name} 的轻量 Agent 不支持此探测；普通 TCP/Ping 延迟探测需要 v${LIGHTWEIGHT_LATENCY_VERSION}+，完整诊断和隧道自测需要标准 Agent`);
  }
}
