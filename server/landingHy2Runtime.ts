import { renderHy2ServerConfig } from "./landingHy2";

const version = "2.14.0";
// SHA-256 digests from the official release metadata. Do not execute an unverified download.
const amd64Hash = "fc25edff9948708cb00a4ff01f3bccde677660aca050133bb1ad46c6860362d2";
const arm64Hash = "e7c52241299fe85aba11e9d36e85d8d88ddbb5799ac0e33d272219d20e313bab";
const binary = `/opt/forwardx/hysteria/${version}/hysteria`;

export function hy2AccountingCommand(id: number, port: number, applying: boolean) {
  // Count this local UDP service, not transit traffic. A target-less mangle
  // rule only increments counters; it does not accept, drop or mark packets.
  const rule = `"$chain" -p udp "$flag" ${port} -m comment --comment "fwx-landing-${id}:$direction hy2"`;
  const check = `"$fw" -w 3 -t mangle -C ${rule} 2>/dev/null`;
  return `accounting_ok=1; accounting_backends=0
  for fw in iptables ip6tables; do
    command -v "$fw" >/dev/null 2>&1 || continue
    # An installed but unavailable backend cannot prove that cleanup succeeded.
    if ! "$fw" -w 3 -t mangle -S INPUT >/dev/null 2>&1 || ! "$fw" -w 3 -t mangle -S OUTPUT >/dev/null 2>&1; then accounting_ok=0; continue; fi
    accounting_backends=$((accounting_backends + 1))
    for direction in in out; do
      case "$direction" in in) chain=INPUT; flag=--dport ;; out) chain=OUTPUT; flag=--sport ;; esac
      ${applying
        ? `${check} || "$fw" -w 3 -t mangle -I ${rule} >/dev/null 2>&1 || accounting_ok=0`
        : `while ${check}; do "$fw" -w 3 -t mangle -D ${rule} >/dev/null 2>&1 || { accounting_ok=0; break; }; done
      # Listing distinguishes a missing rule from an unreadable firewall.
      if ! rules=$("$fw" -w 3 -t mangle -S "$chain" 2>/dev/null); then accounting_ok=0
      elif printf '%s\\n' "$rules" | grep -Fq -- "fwx-landing-${id}:$direction hy2"; then accounting_ok=0; fi`}
    done
  done
  [ "$accounting_backends" -gt 0 ] || accounting_ok=0
  ${applying ? 'if [ "$accounting_ok" = 1 ]; then echo HY2_ACCOUNTING=ok; else echo HY2_ACCOUNTING=unavailable; fi' : 'if [ "$accounting_ok" != 1 ]; then echo "[hy2] cannot verify firewall accounting cleanup" >&2; exit 1; fi'}`;
}

export function landingHy2RuntimeAction(service: { id: number; port: number; hostId: number; name: string; password: string; hy2ObfsPassword?: string | null; hy2Fingerprint?: string | null; isEnabled?: boolean; status?: string }) {
  const { id, port } = service;
  if (!Number.isSafeInteger(id) || id < 1 || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  const dir = `/etc/forwardx/hysteria/${id}`;
  const unit = `forwardx-hy2-${id}.service`;
  const unitFile = `/etc/systemd/system/${unit}`;
  const action = {
    statusType: "runtime", forwardType: `landing-hy2-service-${id}`, landingServiceId: id,
    sourcePort: port, protocol: "udp", reportStatus: true, captureOutput: true,
  };
  if (service.isEnabled === false) return { ...action, op: "remove", forceRuntimeSync: service.status !== "disabled", commands: [[
    "set -eu",
    `if [ -f ${unitFile} ] || systemctl is-active --quiet ${unit}; then systemctl disable --now ${unit}; fi`,
    `if systemctl is-active --quiet ${unit}; then echo '[hy2] service still running' >&2; exit 1; fi`,
    hy2AccountingCommand(id, port, false),
    `rm -f ${unitFile} ${dir}/config.yaml`,
    "systemctl daemon-reload",
    ...(service.status === "removing" ? [`rm -rf ${dir}`] : []),
  ].join("\n")] };

  const config = renderHy2ServerConfig({
    hostId: service.hostId, name: service.name, port, password: service.password,
    certificate: { mode: "selfSigned", cert: `${dir}/tls/cert.pem`, key: `${dir}/tls/key.pem` },
    obfsPassword: service.hy2ObfsPassword || undefined,
  });
  const unitConfig = `[Unit]\nDescription=ForwardX Hysteria2 landing service ${id}\nAfter=network-online.target\nWants=network-online.target\n[Service]\nType=simple\nExecStart=${binary} server -c ${dir}/config.yaml\nRestart=on-failure\nRestartSec=2\nNoNewPrivileges=true\nCapabilityBoundingSet=CAP_NET_BIND_SERVICE\nPrivateTmp=true\nProtectSystem=strict\nProtectHome=true\nProtectKernelTunables=true\nProtectControlGroups=true\n[Install]\nWantedBy=multi-user.target\n`;
  const config64 = Buffer.from(config).toString("base64");
  const unit64 = Buffer.from(unitConfig).toString("base64");
  return { ...action, op: "apply", forceRuntimeSync: !service.hy2Fingerprint || service.status !== "running", commands: [[
    "set -eu",
    "umask 077",
    `for bin in systemctl openssl ss sha256sum base64 awk grep tr mktemp install cmp; do command -v "$bin" >/dev/null || { echo "[hy2] missing dependency: $bin" >&2; exit 1; }; done`,
    `if ! systemctl is-active --quiet ${unit}; then sockets=$(ss -H -a -u -n 'sport = :${port}'); if [ -n "$sockets" ]; then echo '[hy2] UDP port already in use' >&2; exit 1; fi; fi`,
    `install -d -m 700 ${dir}`,
    `tmp=$(mktemp -d ${dir}/.deploy.XXXXXX)`,
    `trap 'rm -rf "$tmp"' EXIT`,
    `if [ ! -x ${binary} ]; then
      command -v curl >/dev/null || { echo '[hy2] missing dependency: curl' >&2; exit 1; }
      case "$(uname -m)" in
        x86_64|amd64) arch=amd64; hash=${amd64Hash} ;;
        aarch64|arm64) arch=arm64; hash=${arm64Hash} ;;
        *) echo '[hy2] unsupported CPU architecture' >&2; exit 1 ;;
      esac
      curl -fsSL --proto '=https' --retry 2 --retry-max-time 65 --connect-timeout 10 --max-time 55 "https://github.com/HyNetworks/hysteria/releases/download/app/v${version}/hysteria-linux-$arch" -o "$tmp/hysteria"
      printf '%s  %s\\n' "$hash" "$tmp/hysteria" | sha256sum --check --status || { echo '[hy2] runtime checksum mismatch' >&2; exit 1; }
      install -d -m 755 /opt/forwardx/hysteria/${version}
      install -m 755 "$tmp/hysteria" ${binary}."$$"
      mv -f ${binary}."$$" ${binary}
    fi`,
    `if [ ! -e ${dir}/tls ]; then
      mkdir "$tmp/tls"
      if ! openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -sha256 -nodes -days 3650 -subj '/CN=ForwardX Hysteria2 ${id}' -keyout "$tmp/tls/key.pem" -out "$tmp/tls/cert.pem" >"$tmp/openssl.log" 2>&1; then echo '[hy2] failed to generate TLS certificate' >&2; exit 1; fi
      mv -T "$tmp/tls" ${dir}/tls
    fi`,
    `test -s ${dir}/tls/cert.pem && test -s ${dir}/tls/key.pem || { echo '[hy2] incomplete TLS files; refusing to replace pinned certificate' >&2; exit 1; }`,
    `fingerprint=$(openssl x509 -sha256 -fingerprint -noout -in ${dir}/tls/cert.pem | awk -F= '{print $2}' | tr -d ':')`,
    `printf '%s\\n' "$fingerprint" | grep -Eq '^[0-9A-Fa-f]{64}$' || { echo '[hy2] unable to read TLS certificate fingerprint' >&2; exit 1; }`,
    `printf '%s' '${config64}' | base64 -d > "$tmp/config.yaml"`,
    `printf '%s' '${unit64}' | base64 -d > "$tmp/unit"`,
    "changed=0",
    `if ! cmp -s "$tmp/config.yaml" ${dir}/config.yaml; then mv -f "$tmp/config.yaml" ${dir}/config.yaml; changed=1; fi`,
    `if ! cmp -s "$tmp/unit" ${unitFile}; then install -m 644 "$tmp/unit" ${unitFile}; systemctl daemon-reload; changed=1; fi`,
    hy2AccountingCommand(id, port, true),
    `systemctl enable ${unit} >/dev/null 2>&1`,
    `if [ "$changed" = 1 ]; then systemctl restart ${unit}; else systemctl start ${unit}; fi`,
    `i=0; while [ "$i" -lt 30 ]; do
      pid=$(systemctl show -p MainPID --value ${unit})
      sockets=$(ss -H -a -u -n -p 'sport = :${port}')
      if [ "$pid" -gt 0 ] && printf '%s\\n' "$sockets" | grep -Fq "pid=$pid,"; then printf 'HY2_FINGERPRINT=%s\\n' "$fingerprint"; exit 0; fi
      sleep 0.3; i=$((i+1))
    done; echo '[hy2] service did not bind its UDP port; check systemd journal' >&2; exit 1`,
  ].join("\n")] };
}

export function parseHy2AccountingStatus(message: string) {
  return message.match(/(?:^|\r?\n|\s\|\s)HY2_ACCOUNTING=(ok|unavailable)(?=\r?\n|\s\|\s|$)/)?.[1] ?? null;
}

export function parseHy2RuntimeFingerprint(message: string) {
  return message.match(/(?:^|\r?\n|\s\|\s)HY2_FINGERPRINT=([a-f\d]{64})(?=\r?\n|\s\|\s|$)/i)?.[1]?.toLowerCase() ?? null;
}
