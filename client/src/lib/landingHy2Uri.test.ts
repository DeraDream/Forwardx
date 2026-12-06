import assert from "node:assert/strict";
import test from "node:test";
import { buildPinnedHy2Uri } from "./landingHy2Uri";

const pin = "ab".repeat(32);

test("HY2 shares the entry port with IPv6, escaped credentials, and a mandatory TLS pin", () => {
  const link = new URL(buildPinnedHy2Uri({ password: "auth@#/密码", hy2Fingerprint: pin, hy2ObfsPassword: "obfs # 42" }, "2001:db8::1", 8443, "中转"));
  assert.equal(link.protocol, "hysteria2:");
  assert.equal(link.hostname, "[2001:db8::1]");
  assert.equal(link.port, "8443");
  assert.equal(decodeURIComponent(link.username), "auth@#/密码");
  assert.equal(link.searchParams.get("pinSHA256"), pin);
  assert.equal(link.searchParams.get("insecure"), "1");
  assert.equal(link.searchParams.get("obfs"), "salamander");
  assert.equal(link.searchParams.get("obfs-password"), "obfs # 42");
  assert.equal(decodeURIComponent(link.hash.slice(1)), "中转");
});

test("HY2 never emits a link with insecure verification but no valid pin", () => {
  for (const fingerprint of [undefined, "", "not-a-pin"]) {
    assert.equal(buildPinnedHy2Uri({ password: "password", hy2Fingerprint: fingerprint }, "relay.example.com", 443, "HY2"), "");
  }
  assert.equal(buildPinnedHy2Uri({ password: "password", hy2Fingerprint: pin }, "relay.example.com/path", 443, ""), "");
  assert.equal(buildPinnedHy2Uri({ password: "password", hy2Fingerprint: pin }, "relay.example.com", 65536, ""), "");
});
