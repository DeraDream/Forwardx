import assert from "node:assert/strict";
import test from "node:test";
import { forwardChainGroupForRule, resolveForwardChainRange } from "./forwardChainRange";

const template = { groupMode: "chain", entryGroupId: 9, members: [
  { id: 40, priority: 3, isEnabled: 1 },
  { id: 20, priority: 1, isEnabled: true },
  { id: 30, priority: 2, isEnabled: 0 },
  { id: 10, priority: 1, isEnabled: "1" },
] };

test("chain range is ordered by priority and stable ID, and either end can inherit template defaults", () => {
  const whole = resolveForwardChainRange(template);
  assert.equal(whole.entryGroupId, 9);
  assert.deepEqual(whole.members.map(member => member.id), [10, 20, 40]);
  assert.deepEqual(whole.orderedMembers.map(member => member.id), [10, 20, 30, 40]);
  const stop = resolveForwardChainRange(template, { chainEndMemberId: 20 });
  assert.equal(stop.entryGroupId, 9);
  assert.deepEqual(stop.members.map(member => member.id), [10, 20]);
  const start = resolveForwardChainRange(template, { chainStartMemberId: 20 });
  assert.equal(start.entryGroupId, 0);
  assert.deepEqual(start.members.map(member => member.id), [20, 40]);
  const same = forwardChainGroupForRule(template, { chainStartMemberId: 20, chainEndMemberId: 20 });
  assert.equal(same.entryGroupId, null);
  assert.deepEqual(same.members.map(member => member.id), [20]);
  assert.equal(template.members.length, 4);
});

test("removed or disabled anchors and reversed endpoints never fall back to the full chain", () => {
  for (const range of [{ chainStartMemberId: 99 }, { chainEndMemberId: 30 }, { chainStartMemberId: 40, chainEndMemberId: 10 }]) {
    const path = resolveForwardChainRange(template, range);
    assert.ok(path.error);
    assert.deepEqual(path.members, []);
  }
});
