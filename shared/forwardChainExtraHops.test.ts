import assert from "node:assert/strict";
import test from "node:test";
import { resolveForwardChainWithExtraHops } from "./forwardChainExtraHops";

const group = { entryGroupId: 9, members: [
  { id: 1, hostId: 11, priority: 1 },
  { id: 2, hostId: 12, priority: 2 },
  { id: 3, hostId: 13, priority: 3 },
] };

test("appends ordered rule-specific nodes after the selected template range without mutation", () => {
  const extras = [{ id: 1, hostId: 15, priority: 2 }, { id: 2, hostId: 14, priority: 1 }];
  const path = resolveForwardChainWithExtraHops(group, { chainEndMemberId: 2 }, extras, [10]);
  assert.equal(path.error, null);
  assert.deepEqual(path.nodes.map(node => [node.kind, node.member.hostId]), [
    ["template", 11], ["template", 12], ["extra", 14], ["extra", 15],
  ]);
  assert.deepEqual(extras.map(hop => hop.hostId), [15, 14]);
  assert.equal(group.members.length, 3);
});

test("rejects duplicate hosts against selected template, entries and other extra hops", () => {
  for (const hops of [
    [{ id: 1, hostId: 11, priority: 1 }],
    [{ id: 1, hostId: 10, priority: 1 }],
    [{ id: 1, hostId: 14, priority: 1 }, { id: 2, hostId: 14, priority: 2 }],
  ]) {
    const path = resolveForwardChainWithExtraHops(group, null, hops, [10]);
    assert.ok(path.error);
    assert.deepEqual(path.nodes, []);
  }
});

test("invalid extra identities and invalid template ranges fail closed", () => {
  assert.ok(resolveForwardChainWithExtraHops(group, null, [
    { id: 1, hostId: 14, priority: 1 }, { id: 1, hostId: 15, priority: 2 },
  ]).error);
  const path = resolveForwardChainWithExtraHops(group, { chainEndMemberId: 99 }, [{ id: 1, hostId: 14, priority: 1 }]);
  assert.ok(path.error);
  assert.deepEqual(path.nodes, []);
});
