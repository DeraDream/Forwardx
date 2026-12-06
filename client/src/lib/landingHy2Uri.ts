export function buildPinnedHy2Uri(service: { password?: string; hy2Fingerprint?: string | null; hy2ObfsPassword?: string | null }, address: string, port: number, name: string) {
  const fingerprint = service.hy2Fingerprint || "";
  if (!service.password || !/^[\da-f]{64}$/i.test(fingerprint) || !Number.isInteger(port) || port < 1 || port > 65535) return "";
  const entry = address.trim();
  const authority = entry.includes(":") && !entry.startsWith("[") ? `[${entry}]` : entry;
  if (!/^(?:[a-z\d_.-]+|\[[\da-f:.]+\])$/i.test(authority)) return "";
  try {
    new URL(`https://${authority}`); // Validate bracketed IPv6 before emitting the URI.
    const params = new URLSearchParams({ insecure: "1", pinSHA256: fingerprint });
    if (service.hy2ObfsPassword) {
      params.set("obfs", "salamander");
      params.set("obfs-password", service.hy2ObfsPassword);
    }
    return `hysteria2://${encodeURIComponent(service.password)}@${authority}:${port}/?${params}#${encodeURIComponent(name)}`;
  } catch {
    return "";
  }
}
