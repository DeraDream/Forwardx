import assert from "node:assert/strict";
import test from "node:test";
import { hy2DraftInput, renderHy2ServerConfig } from "./landingHy2";

const base = { hostId: 1, name: "香港 HY2", port: 21001, password: `password\"# :[]` };
const acme = { mode: "acme", domain: "hy.example.com", email: "ops@example.com" };
const selfSigned = { mode: "selfSigned", cert: "/etc/hysteria/server.crt", key: "/etc/hysteria/server.key" };

test("HY2 ACME output uses a UDP QUIC listener, password authentication and HTTP-01", () => {
  const draft = hy2DraftInput.parse({ ...base, certificate: acme, obfsPassword: "some-obfs-password" });
  assert.deepEqual(JSON.parse(renderHy2ServerConfig(draft)), {
    listen: ":21001",
    acme: { domains: ["hy.example.com"], email: "ops@example.com", type: "http" },
    auth: { type: "password", password: base.password },
    obfs: { type: "salamander", salamander: { password: "some-obfs-password" } },
  });
});

test("HY2 self-signed mode needs no domain and uses explicit files", () => {
  const draft = hy2DraftInput.parse({ ...base, certificate: selfSigned });
  const config = JSON.parse(renderHy2ServerConfig(draft));
  assert.deepEqual(config.tls, { cert: selfSigned.cert, key: selfSigned.key });
  assert.equal(config.acme, undefined);
  assert.equal(config.obfs, undefined);
});

test("HY2 drafts reject invalid ports, auth, domain, email, and certificate paths", () => {
  for (const changes of [
    { port: 0 }, { port: 65536 }, { port: 2.5 }, { name: " " }, { password: "short" },
    { password: "password\n" }, { obfsPassword: base.password },
    { certificate: { ...acme, domain: "203.0.113.1" } }, { certificate: { ...acme, domain: "*.example.com" } },
    { certificate: { ...acme, email: "invalid" } }, { certificate: { ...selfSigned, cert: "relative.pem" } },
    { certificate: { ...selfSigned, key: selfSigned.cert } },
    { certificate: { ...selfSigned, key: "/etc/../etc/test.key" } },
  ]) assert.equal(hy2DraftInput.safeParse({ ...base, certificate: acme, ...changes }).success, false, JSON.stringify(changes));
});
