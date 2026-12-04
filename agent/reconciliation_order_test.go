package main

import (
	"sync"
	"testing"
	"time"
)

func isolateReconciliationOrder(t *testing.T) {
	t.Helper()
	desiredReconcileMu.Lock()
	previousEpoch, previousRetired := currentDesiredConfigEpoch(), desiredRetiredConfigEpochs
	desiredConfigEpoch.Store("")
	desiredRetiredConfigEpochs = nil
	desiredReconcileMu.Unlock()
	desiredRevisionMu.Lock()
	received, applied := desiredLastReceivedRevision, desiredLastAppliedRevision
	receivedHash, appliedHash, aggregate := desiredLastReceivedHash, desiredLastAppliedHash, desiredLastAppliedAggregate
	desiredLastReceivedRevision, desiredLastAppliedRevision = 0, 0
	desiredLastReceivedHash, desiredLastAppliedHash, desiredLastAppliedAggregate = "", "", false
	desiredRevisionMu.Unlock()
	desiredActionRecordMu.Lock()
	records, loaded := desiredActionRecordsMem, desiredActionRecordsLoaded
	desiredActionRecordsMem, desiredActionRecordsLoaded = map[string]desiredActionRecord{}, true
	desiredActionRecordMu.Unlock()
	actionEpochMu.Lock()
	epochs, revisions := latestActionIssuedAt, latestActionConfigRevision
	latestActionIssuedAt, latestActionConfigRevision = map[string]int64{}, map[string]int64{}
	actionEpochMu.Unlock()
	queuedActionMu.Lock()
	queued, queuedRevisions := queuedActionKeys, queuedActionConfigRevision
	queuedActionKeys, queuedActionConfigRevision = map[string]int64{}, map[string]int64{}
	queuedActionMu.Unlock()
	heartbeatStateMu.Lock()
	cache, signatures := heartbeatStateCache, heartbeatStateSignatures
	heartbeatStateCache, heartbeatStateSignatures = heartbeatStateSnapshot{}, map[string]string{}
	heartbeatStateMu.Unlock()
	desiredRunningRuleMu.Lock()
	runningByPort, runningByRulePort := desiredRunningRulesByPort, desiredRunningRulesByRulePort
	desiredRunningRuleMu.Unlock()
	t.Cleanup(func() {
		desiredReconcileMu.Lock()
		defer desiredReconcileMu.Unlock()
		desiredConfigEpoch.Store(previousEpoch)
		desiredRetiredConfigEpochs = previousRetired
		desiredRunningRuleMu.Lock()
		desiredRunningRulesByPort, desiredRunningRulesByRulePort = runningByPort, runningByRulePort
		desiredRunningRuleMu.Unlock()
		desiredRevisionMu.Lock()
		desiredLastReceivedRevision, desiredLastAppliedRevision = received, applied
		desiredLastReceivedHash, desiredLastAppliedHash, desiredLastAppliedAggregate = receivedHash, appliedHash, aggregate
		desiredRevisionMu.Unlock()
		desiredActionRecordMu.Lock()
		desiredActionRecordsMem, desiredActionRecordsLoaded = records, loaded
		desiredActionRecordMu.Unlock()
		actionEpochMu.Lock()
		latestActionIssuedAt, latestActionConfigRevision = epochs, revisions
		actionEpochMu.Unlock()
		queuedActionMu.Lock()
		queuedActionKeys, queuedActionConfigRevision = queued, queuedRevisions
		queuedActionMu.Unlock()
		heartbeatStateMu.Lock()
		heartbeatStateCache, heartbeatStateSignatures = cache, signatures
		heartbeatStateMu.Unlock()
	})
}

func TestDesiredSnapshotRejectsOlderAndLegacyGenerations(t *testing.T) {
	isolateReconciliationOrder(t)
	if !rememberDesiredStateReceived(&desiredState{ConfigRevision: 20, ConfigHash: "new"}) {
		t.Fatal("new revision rejected")
	}
	for _, revision := range []int64{19, 0} {
		if rememberDesiredStateReceived(&desiredState{ConfigRevision: revision, ConfigHash: "old"}) {
			t.Fatalf("accepted revision %d", revision)
		}
	}
	received, _, hash, _ := desiredRevisionSnapshot()
	if received != 20 || hash != "new" {
		t.Fatalf("snapshot regressed: %d %s", received, hash)
	}
	if syncDesiredState(Config{}, &desiredState{ConfigRevision: 19}) != nil {
		t.Fatal("stale snapshot enqueued actions")
	}
}

func TestHeartbeatSnapshotOrderingIncludesSectionOnlyAndLegacyResponses(t *testing.T) {
	isolateReconciliationOrder(t)
	rememberDesiredStateReceived(&desiredState{ConfigRevision: 20})
	for _, tc := range []struct {
		name      string
		resp      heartbeatResp
		requested int64
		accept    bool
	}{
		{"old desired state", heartbeatResp{DesiredState: &desiredState{ConfigRevision: 19}}, 19, false},
		{"old sections without desired state", heartbeatResp{ConfigRevision: 19}, 19, false},
		{"same desired state delivered twice", heartbeatResp{ConfigRevision: 20, DesiredState: &desiredState{ConfigRevision: 20}}, 19, true},
		{"new sections", heartbeatResp{ConfigRevision: 21}, 19, true},
		{"old panel response overtaken by SSE", heartbeatResp{}, 19, false},
		{"old panel response without concurrent SSE", heartbeatResp{}, 20, true},
		{"inconsistent revision metadata", heartbeatResp{ConfigRevision: 21, DesiredState: &desiredState{ConfigRevision: 20}}, 20, false},
		{"legacy desired cannot downgrade versioned state", heartbeatResp{DesiredState: &desiredState{}}, 20, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := acceptHeartbeatReconciliation(tc.resp, tc.requested); got != tc.accept {
				t.Fatalf("accepted=%v", got)
			}
		})
	}
}

func TestSSEStaleSnapshotCannotOverwriteCachedRulesOrSignatures(t *testing.T) {
	isolateReconciliationOrder(t)
	handleAgentDesiredStatePush(Config{}, agentDesiredStatePush{
		DesiredState:    &desiredState{ConfigRevision: 22, ConfigHash: "latest"},
		RunningRules:    []runningRule{{RuleID: 22, SourcePort: 22022, ForwardType: "iptables"}},
		StateSignatures: map[string]string{"runningRules": "latest"},
	})
	handleAgentDesiredStatePush(Config{}, agentDesiredStatePush{
		DesiredState: &desiredState{ConfigRevision: 21, ConfigHash: "old"},
		RunningRules: []runningRule{}, StateSignatures: map[string]string{"runningRules": "old"},
	})
	snapshot := applyHeartbeatState(heartbeatResp{})
	if len(snapshot.RunningRules) != 1 || snapshot.RunningRules[0].RuleID != 22 || heartbeatStateSignaturePayload()["runningRules"] != "latest" {
		t.Fatalf("stale SSE overwrote cache: %+v", snapshot)
	}
}

func TestConcurrentSnapshotAcceptanceNeverRegressesSections(t *testing.T) {
	isolateReconciliationOrder(t)
	var workers sync.WaitGroup
	for revision := int64(1); revision <= 100; revision++ {
		workers.Add(1)
		go func(revision int64) {
			defer workers.Done()
			handleAgentDesiredStatePush(Config{}, agentDesiredStatePush{
				DesiredState: &desiredState{ConfigRevision: revision},
				RunningRules: []runningRule{{RuleID: int(revision), SourcePort: 23000 + int(revision), ForwardType: "iptables"}},
			})
		}(revision)
	}
	workers.Wait()
	snapshot := applyHeartbeatState(heartbeatResp{})
	received, _, _, _ := desiredRevisionSnapshot()
	if received != 100 || len(snapshot.RunningRules) != 1 || snapshot.RunningRules[0].RuleID != 100 {
		t.Fatalf("out-of-order snapshot won: revision=%d rules=%+v", received, snapshot.RunningRules)
	}
}

func TestActionGenerationUsesRevisionBeforeTimestampAndKeepsQueueReservation(t *testing.T) {
	isolateReconciliationOrder(t)
	newest := action{RuleID: 12, Op: "apply", SourcePort: 22012, Protocol: "tcp", ConfigRevision: 12, IssuedAt: 100}
	old := newest
	old.ConfigRevision, old.IssuedAt = 11, 999
	legacy := newest
	legacy.ConfigRevision, legacy.IssuedAt = 0, 1000
	if isOlderAction(newest, true) || !isOlderAction(old, true) || !isOlderAction(legacy, false) {
		t.Fatal("timestamp overrode configuration revision")
	}
	next := newest
	next.ConfigRevision++ // Identical timestamps are not duplicates across revisions.
	if !reserveQueuedAction(newest) || !reserveQueuedAction(next) || reserveQueuedAction(newest) {
		t.Fatal("queue generation ordering failed")
	}
	releaseQueuedAction(newest)
	if reserveQueuedAction(next) {
		t.Fatal("old completion released newer reservation")
	}
	releaseQueuedAction(next)
	if !reserveQueuedAction(next) {
		t.Fatal("current completion did not release reservation")
	}
	buffer := actionIngressBuffer{}
	buffer.push(actionJob{action: next})
	_, discarded := buffer.push(actionJob{action: old})
	if discarded == nil || discarded.action.ConfigRevision != old.ConfigRevision {
		t.Fatal("older ingress did not discard itself")
	}
	job, ok := buffer.pop()
	if !ok || job.action.ConfigRevision != next.ConfigRevision {
		t.Fatal("ingress replaced newest generation")
	}
}

func TestAuthorizedPanelSwitchStartsNewRevisionScopeAndRejectsOldWork(t *testing.T) {
	isolateReconciliationOrder(t)
	previousURL := currentPanelURL(Config{})
	t.Cleanup(func() { runtimePanelURL.Store(previousURL) })
	setRuntimePanelURL("https://old-controller.example")
	old := action{controllerURL: currentPanelURL(Config{}), RuleID: 1, SourcePort: 24001, Op: "apply", ConfigRevision: 900, IssuedAt: 100}
	rememberDesiredStateReceived(&desiredState{ConfigRevision: 900, ConfigHash: "old"})
	isOlderAction(old, true)
	reserveQueuedAction(old)
	buffer := actionIngressBuffer{}
	buffer.push(actionJob{action: old})
	setRuntimePanelURL("https://new-controller.example")
	syncPanelURLFromResponse(old.controllerURL, old.controllerURL)
	if currentPanelURL(Config{}) != "https://new-controller.example" {
		t.Fatal("old HTTP response switched back to the previous controller")
	}
	if !isOlderAction(old, false) {
		t.Fatal("old controller's queued work survived migration")
	}
	if !rememberDesiredStateReceived(&desiredState{ConfigRevision: 1, ConfigHash: "new"}) {
		t.Fatal("new panel database was required to exceed old revision")
	}
	next := old
	next.controllerURL, next.ConfigRevision = currentPanelURL(Config{}), 1
	if isOlderAction(next, true) || !reserveQueuedAction(next) {
		t.Fatal("new controller action rejected")
	}
	buffer.push(actionJob{action: next})
	buffer.push(actionJob{action: old})
	pending, ok := buffer.pop()
	if !ok || pending.action.controllerURL != next.controllerURL || pending.action.ConfigRevision != 1 {
		t.Fatal("old controller ingress displaced the new controller's lower revision")
	}
	releaseQueuedAction(old)
	if reserveQueuedAction(next) {
		t.Fatal("old controller completion released new reservation")
	}
	rememberDesiredActionApplied(old)
	handleAgentDesiredStatePush(Config{}, agentDesiredStatePush{controllerURL: old.controllerURL, DesiredState: &desiredState{ConfigRevision: 999}, RunningRules: []runningRule{{RuleID: 999}}})
	received, applied, hash, _ := desiredRevisionSnapshot()
	if received != 1 || applied != 0 || hash != "new" {
		t.Fatalf("old controller polluted new revision scope: %d/%d %s", received, applied, hash)
	}
}

func TestDesiredPushSchedulerDoesNotReplaceNewerPendingGeneration(t *testing.T) {
	started, release, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
	var mu sync.Mutex
	var revisions []int64
	scheduler := newDesiredStatePushScheduler(func(_ Config, push agentDesiredStatePush) {
		revision := push.DesiredState.ConfigRevision
		mu.Lock()
		revisions = append(revisions, revision)
		mu.Unlock()
		if revision == 1 {
			close(started)
			<-release
		} else {
			close(done)
		}
	})
	scheduler.schedule(Config{}, agentDesiredStatePush{DesiredState: &desiredState{ConfigRevision: 1}})
	<-started
	scheduler.schedule(Config{}, agentDesiredStatePush{DesiredState: &desiredState{ConfigRevision: 3, IssuedAt: 10}})
	scheduler.schedule(Config{}, agentDesiredStatePush{DesiredState: &desiredState{ConfigRevision: 2, IssuedAt: 100}})
	close(release)
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("scheduler did not finish")
	}
	mu.Lock()
	defer mu.Unlock()
	if len(revisions) != 2 || revisions[1] != 3 {
		t.Fatalf("processed stale pending push: %v", revisions)
	}
}
