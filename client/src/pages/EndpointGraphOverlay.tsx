type Entry = { id: number; name: string; label: string; at: string | null };
export function EndpointGraphOverlay({
  name,
  entries,
  positions,
  height,
}: {
  name: string;
  entries: Entry[];
  positions: Map<
    string,
    { x: number; y: number; width: number; height: number }
  >;
  height: number;
}) {
  const y = height / 2;
  return (
    <>
      <svg
        className="pointer-events-none absolute inset-0 h-full w-full"
        aria-label="用户端到入口的 ICMP 实测连线"
      >
        {entries.map((e) => {
          const p = positions.get(`host:${e.id}`);
          if (!p) return null;
          const end = p.y + p.height / 2;
          const x = (230 + p.x) / 2;
          const label =
            e.at && Date.now() - Date.parse(e.at) > 15000 ? "已过期" : e.label;
          return (
            <g key={e.id}>
              <path
                d={`M 230 ${y} C ${x} ${y}, ${x} ${end}, ${p.x} ${end}`}
                fill="none"
                stroke="var(--primary)"
                strokeWidth="1.5"
                markerEnd="url(#topology-arrow)"
              />
              <rect
                x={x - 48}
                y={(y + end) / 2 - 12}
                width="96"
                height="24"
                rx="6"
                fill="var(--card)"
                stroke="var(--border)"
              />
              <text
                x={x}
                y={(y + end) / 2 + 4}
                textAnchor="middle"
                fontSize="10"
                fill="var(--foreground)"
              >
                {label}
                <title>
                  {e.at
                    ? new Date(e.at).toLocaleTimeString()
                    : "等待 Agent 实测"}
                </title>
              </text>
            </g>
          );
        })}
      </svg>
      <div
        className="absolute w-[210px] rounded-xl border bg-card p-3 shadow-sm"
        style={{ left: 20, top: y - 45 }}
      >
        <strong className="block truncate text-sm">{name}</strong>
        <span className="text-xs text-muted-foreground">
          用户端 · ICMP 实时探测
        </span>
      </div>
    </>
  );
}
