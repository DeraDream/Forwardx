import assert from "node:assert/strict";
import test from "node:test";
import { createAgentConfigStateReader } from "./agentConfigEpoch";

test("same-address database rollback and process restart establish a fresh configuration timeline", async () => {
  let revision = 900;
  const read = createAgentConfigStateReader(async () => revision);
  const first = await read();
  revision++;
  assert.equal((await read()).epoch, first.epoch);
  revision = 1;
  const restored = await read();
  assert.notEqual(restored.epoch, first.epoch);
  assert.equal(restored.revision, 1);
  revision++;
  assert.equal((await read()).epoch, restored.epoch);
  const restarted = createAgentConfigStateReader(async () => revision);
  assert.notEqual((await restarted()).epoch, restored.epoch);
});

test("revision reads are serialized so query completion races cannot simulate a rollback", async () => {
  let active = 0;
  let next = 0;
  const read = createAgentConfigStateReader(async () => {
    assert.equal(active++, 0);
    const revision = ++next;
    await new Promise(resolve => setTimeout(resolve, revision === 1 ? 10 : 1));
    active--;
    return revision;
  });
  const states = await Promise.all(Array.from({ length: 10 }, () => read()));
  assert.equal(new Set(states.map(state => state.epoch)).size, 1);
  assert.deepEqual(states.map(state => state.revision), [1,2,3,4,5,6,7,8,9,10]);
});
