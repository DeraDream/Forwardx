type ChainChild = { id: number; hostId: number; forwardType?: string; tunnelId?: number | null };

const kernelForwarders = new Set(["iptables", "nftables"]);

export function chainRuleEntryChildren(input: {
  entryGroupId: number;
  firstHostId: number;
  entryHostIds?: ReadonlySet<number>;
  protocol?: string;
  forwardType?: string;
  hasTunnelHop: boolean;
  children: ReadonlyArray<ChainChild>;
}) {
  // A user-space relay can complete the TCP handshake locally. ICMP against
  // a UDP rule's next-hop IP does not traverse that rule either.
  if (input.protocol === "udp" || input.hasTunnelHop || !kernelForwarders.has(input.forwardType || "")) return [];
  const entryIds = input.entryGroupId > 0 ? input.entryHostIds : new Set([input.firstHostId]);
  return input.children.filter(child => entryIds?.has(child.hostId)
    && kernelForwarders.has(child.forwardType || "") && !child.tunnelId);
}
