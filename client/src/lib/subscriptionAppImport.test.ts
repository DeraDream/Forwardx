import assert from "node:assert/strict";
import test from "node:test";
import { clashSubscriptionImportUrl, egernProfileImportUrl, loonSubscriptionImportUrl, shadowrocketSubscriptionImportUrl, stashSubscriptionImportUrl } from "./subscriptionAppImport";

test("Loon import encodes the entire subscription URL, including its token and client type", () => {
  const source = "https://example.test/c/?token=secret&client=loon";
  assert.equal(loonSubscriptionImportUrl(source), `loon://import?sub=${encodeURIComponent(source)}`);
  assert.throws(() => loonSubscriptionImportUrl("javascript:alert(1)"), /HTTP\(S\)/);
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
