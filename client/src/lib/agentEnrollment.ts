export function enrollmentPanelUrl(value: string): string | null {
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const local = host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
    if ((url.protocol !== "https:" && !(url.protocol === "http:" && local)) || url.username || url.password || url.search || url.hash) return null;
    return url.toString().replace(/\/+$/, "");
  } catch { return null; }
}

const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
export function buildAgentEnrollmentCommand(panelUrl: string, key: string, flavor: "standard" | "iptables-only", localPackage = "/root/forwardx-light") {
  const panel = enrollmentPanelUrl(panelUrl);
  if (!panel || !/^fxe_[a-f0-9]{32}_[a-f0-9]{64}$/.test(key)) return null;
  const script = `curl -fsSL --max-redirs 0 --proto '=https,http' ${quote(`${panel}/api/agent/discovery.sh`)} | PANEL_URL=${quote(panel)} FORWARDX_ENROLLMENT_KEY=${quote(key)} bash -s -- ${flavor}${flavor === "iptables-only" ? ` ${quote(localPackage)}` : ""}`;
  return `bash -o pipefail -c ${quote(script)}`;
}
