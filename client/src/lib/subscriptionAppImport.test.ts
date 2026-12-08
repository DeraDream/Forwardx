import assert from "node:assert/strict";
import test from "node:test";
import { clashSubscriptionImportUrl, egernProfileImportUrl, loonSubscriptionImportUrl, shadowrocketSubscriptionImportUrl, stashSubscriptionImportUrl, surgeProfileImportUrl } from "./subscriptionAppImport";

test("Loon import encodes the entire subscription URL, including its token and client type", () => {
  const source = "https://example.test/c/?token=secret&client=loon";
  assert.equal(loonSubscriptionImportUrl(source), `loon://import?sub=${encodeURIComponent(source)}`);
  assert.throws(() => loonSubscriptionImportUrl("javascript:alert(1)"), /HTTP\(S\)/);
});

test("Surge installs the full configuration using its native app scheme", () => {
  const source = "https://example.test/c/?token=fixture-token&client=surge";
  const link = surgeProfileImportUrl(source);
  assert.equal(link, `surge:///install-config?url=${encodeURIComponent(source)}`);
  const parsed = new URL(link);
  assert.equal(parsed.protocol, "surge:");
  assert.equal(parsed.pathname, "/install-config");
  assert.equal(parsed.searchParams.get("url"), source);
  assert.equal(parsed.searchParams.size, 1, "nested client/token parameters must not leak into the outer query");
  assert.doesNotMatch(link, /install-module/);
  for (const unsafe of ["javascript:alert(1)", "file:///etc/passwd", "data:text/plain,config", "surge:///start"]) {
    assert.throws(() => surgeProfileImportUrl(unsafe), /HTTP\(S\)/);
  }
});

test("Surge import roundtrips encoded tokens, unicode paths and extra query parameters", () => {
  const source = "https://example.test/订阅/c/?token=fixture%2Btoken%26value&client=surge&name=香港%20节点";
  const nested = new URL(surgeProfileImportUrl(source)).searchParams.get("url")!;
  assert.equal(nested, new URL(source).toString());
  assert.equal(new URL(nested).searchParams.get("token"), "fixture+token&value");
  assert.equal(new URL(nested).searchParams.get("client"), "surge");
  assert.equal(new URL(nested).searchParams.get("name"), "香港 节点");
});

test("Egern Universal Link carries the profile URL and encoded display name", () => {
  const source = "https://example.test/c/?token=secret&client=egern";
  const link = egernProfileImportUrl(source, "香港 & 新加坡");
  assert.equal(link, `https://egernapp.com/profiles/new?name=${encodeURIComponent("香港 & 新加坡")}&url=${encodeURIComponent(source)}`);
  assert.deepEqual(new URL(link).searchParams.get("url"), source);
  assert.throws(() => egernProfileImportUrl("javascript:alert(1)", "test"), /HTTP\(S\)/);
});

test("iOS client links preserve the selected subscription format and token", () => {
  const clash = "https://example.test/c/?token=secret&client=clash";
  const v2ray = "https://example.test/c/?token=secret&client=v2ray";
  assert.equal(stashSubscriptionImportUrl(clash), `stash://install-config?url=${encodeURIComponent(clash)}`);
  assert.equal(clashSubscriptionImportUrl(clash), `clash://install-config?url=${encodeURIComponent(clash)}`);
  assert.equal(shadowrocketSubscriptionImportUrl(v2ray), `shadowrocket://add/sub://${btoa(v2ray)}`);
  for (const build of [stashSubscriptionImportUrl, clashSubscriptionImportUrl, shadowrocketSubscriptionImportUrl]) {
    assert.throws(() => build("javascript:alert(1)"), /HTTP\(S\)/);
  }
});
