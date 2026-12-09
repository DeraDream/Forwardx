import test from "node:test";
import assert from "node:assert/strict";
import { requestTopologyFullscreen } from "./useTopologyFullscreen";

test("fullscreen supports native and gracefully falls back on unsupported phones", async () => {
  let called = false;
  assert.equal(
    await requestTopologyFullscreen({
      requestFullscreen: async () => {
        called = true;
      },
    }),
    "native",
  );
  assert.equal(called, true);
  assert.equal(
    await requestTopologyFullscreen({
      requestFullscreen: undefined,
    } as unknown as Pick<HTMLElement, "requestFullscreen">),
    "overlay",
  );
  assert.equal(
    await requestTopologyFullscreen({
      requestFullscreen: async () => {
        throw new Error("Permission denied");
      },
    }),
    "overlay",
  );
});
