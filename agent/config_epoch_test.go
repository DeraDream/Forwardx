package main

import "testing"

func TestConfigEpochAllowsSameURLDatabaseRollbackWithoutRevivingOldWork(t *testing.T) {
	isolateReconciliationOrder(t)
	if !acceptHeartbeatConfigEpoch(heartbeatResp{ConfigEpoch: "server-before-restore"}) {
		t.Fatal("first epoch rejected")
	}
	oldState := &desiredState{ConfigRevision: 900, ConfigEpoch: "server-before-restore", ConfigHash: "old"}
	if !rememberDesiredStateReceived(oldState) {
		t.Fatal("old timeline setup failed")
	}
	old := action{RuleID: 1, SourcePort: 25001, Op: "apply", IssuedAt: 100, ConfigRevision: 900, configEpoch: oldState.ConfigEpoch}
	if isOlderAction(old, true) || !reserveQueuedAction(old) {
		t.Fatal("old action setup failed")
	}
	buffer := actionIngressBuffer{}
	buffer.push(actionJob{action: old})
	// SSE alone cannot rebase a live revision sequence.
	if acceptDesiredStateConfigEpoch(&desiredState{ConfigRevision: 1, ConfigEpoch: "server-after-restore"}, false) {
		t.Fatal("SSE rebased a timeline without a heartbeat handshake")
	}
	restored := heartbeatResp{ConfigEpoch: "server-after-restore", ConfigRevision: 1, DesiredState: &desiredState{ConfigRevision: 1, ConfigEpoch: "server-after-restore"}}
	if !acceptHeartbeatConfigEpoch(restored) || !acceptHeartbeatReconciliation(restored, 900) {
		t.Fatal("restored database was permanently rejected")
	}
	if !rememberDesiredStateReceived(restored.DesiredState) {
		t.Fatal("restored state rejected")
	}
	if !isOlderAction(old, false) {
		t.Fatal("old epoch worker survived rollback")
	}
	next := old
	next.ConfigRevision, next.configEpoch = 1, "server-after-restore"
	if isOlderAction(next, true) || !reserveQueuedAction(next) {
		t.Fatal("new lower revision rejected")
	}
	buffer.push(actionJob{action: next})
	buffer.push(actionJob{action: old})
	pending, ok := buffer.pop()
	if !ok || pending.action.configEpoch != next.configEpoch {
		t.Fatal("old epoch displaced restored action")
	}
	releaseQueuedAction(old)
	if reserveQueuedAction(next) {
		t.Fatal("old epoch completion released new reservation")
	}
	rememberDesiredActionApplied(old)
	if acceptHeartbeatConfigEpoch(heartbeatResp{ConfigEpoch: old.configEpoch}) {
		t.Fatal("late response revived retired epoch")
	}
	if acceptHeartbeatConfigEpoch(heartbeatResp{ConfigEpoch: "server-after-restore", DesiredState: oldState}) {
		t.Fatal("inconsistent epoch metadata accepted")
	}
	received, applied, _, _ := desiredRevisionSnapshot()
	if received != 1 || applied != 0 {
		t.Fatalf("old epoch polluted restored acknowledgements: %d/%d", received, applied)
	}
}
