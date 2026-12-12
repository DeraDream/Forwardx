import assert from "node:assert/strict";
import test from "node:test";
import { getDiskVolumes, updateDiskVolumes } from "./agentDiskVolumes";

test("live volume details are host scoped and cleared on unmount or agent downgrade", () => {
  const volumes = [{ mount: "/vol4", used: 92, total: 100, usage: 92 }];
  updateDiskVolumes(1, volumes);
  assert.deepEqual(getDiskVolumes(1), volumes);
  assert.deepEqual(getDiskVolumes(2), []);
  for (const empty of [[], undefined, [{ mount: "/bad" }]]) {
    updateDiskVolumes(1, volumes);
    updateDiskVolumes(1, empty);
    assert.deepEqual(getDiskVolumes(1), []);
  }
});
