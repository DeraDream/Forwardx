import assert from "node:assert/strict";
import test from "node:test";
import { assertLandingSSCredentials, generateLandingSSPassword } from "./landingSSCredentials";

for (const [method, size] of [
  ["2022-blake3-aes-128-gcm", 16],
  ["2022-blake3-aes-256-gcm", 32],
  ["2022-blake3-chacha20-poly1305", 32],
] as const) {
  test(`${method} generates and validates a ${size}-byte Base64 key`, () => {
    const password = generateLandingSSPassword(method);
    assert.equal(Buffer.from(password, "base64").length, size);
    assert.equal(Buffer.from(password, "base64").toString("base64"), password);
    assert.doesNotThrow(() => assertLandingSSCredentials("ss2022", method, password, true));
    assert.throws(() => assertLandingSSCredentials("ss2022", method, `${password}!`, true), /Base64/);
    assert.throws(() => assertLandingSSCredentials("ss2022", method, "A".repeat(28), true), /Base64/);
  });
}

test("regular SS remains compatible and external credentials are not rewritten", () => {
  assert.match(generateLandingSSPassword(), /^[\w-]{28}$/);
  assert.doesNotThrow(() => assertLandingSSCredentials("ss", "aes-256-gcm", "custom-password", true));
  assert.throws(() => assertLandingSSCredentials("ss2022", "aes-256-gcm", "custom-password", true), /加密方式/);
  assert.doesNotThrow(() => assertLandingSSCredentials("ss2022", "2022-blake3-aes-128-gcm", "identity:key", false));
});
