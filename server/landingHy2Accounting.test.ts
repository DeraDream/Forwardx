import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hy2AccountingCommand, parseHy2AccountingStatus, parseHy2RuntimeFingerprint } from "./landingHy2Runtime";

test("HY2 status parsing accepts the Agent's compacted output without accepting partial tokens", () => {
  const pin = 'ab'.repeat(32);
  for (const separator of ['\n', '\r\n', ' | ']) {
    const message = `HY2_ACCOUNTING=unavailable${separator}HY2_FINGERPRINT=${pin}`;
    assert.equal(parseHy2AccountingStatus(message), 'unavailable');
    assert.equal(parseHy2RuntimeFingerprint(message), pin);
  }
  assert.equal(parseHy2RuntimeFingerprint(`HY2_FINGERPRINT=${pin}a`), null);
  assert.equal(parseHy2AccountingStatus('HY2_ACCOUNTING=ok-extra'), null);
});

test("HY2 accounting reports partial setup and refuses unverified removal", () => {
  const dir = mkdtempSync(join(tmpdir(), "hy2-fw-"));
  try {
    const fw = join(dir, "iptables");
    writeFileSync(fw, `#!/bin/sh
case "$*" in
  *" -S "*) if [ "$MODE" = unreadable ]; then exit 1; fi; if [ "$MODE" = remains ]; then echo '-A INPUT -m comment --comment "fwx-landing-37:in hy2"'; fi; exit 0 ;;
  *" -C "*) exit 1 ;;
  *" -I "*) [ "$MODE" != insertfail ]; exit $? ;;
  *) exit 0 ;;
esac
`, { mode: 0o755 });
    // The script still needs common POSIX utilities, but not a host firewall.
    for (const name of ["grep"]) writeFileSync(join(dir, name), `#!/bin/sh\nexec /usr/bin/${name} "$@"\n`, { mode: 0o755 });
    const run = (apply: boolean, mode: string) => spawnSync("/bin/sh", ["-c", `set -eu\n${hy2AccountingCommand(37, 12345, apply)}`], { encoding: "utf8", env: { PATH: dir, MODE: mode } });
    assert.match(run(true, "ok").stdout, /HY2_ACCOUNTING=ok/);
    assert.match(run(true, "insertfail").stdout, /HY2_ACCOUNTING=unavailable/);
    assert.match(run(true, "unreadable").stdout, /HY2_ACCOUNTING=unavailable/);
    assert.equal(run(false, "ok").status, 0);
    assert.notEqual(run(false, "unreadable").status, 0);
    assert.notEqual(run(false, "remains").status, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
