//go:build !iptablesonly

package main

import (
	"encoding/json"
	"testing"
)

func TestSSEGuardRecoverySyncPreservesOmissionAndRejectsStaleSnapshots(t *testing.T) {
	isolateReconciliationOrder(t)
	base := guardRule{RuleID: 45, ListenPort: 24045, TargetIP: "127.0.0.1", TargetPort: 24046, Protocol: "tcp", RateLimitScope: t.Name(), LimitIn: 1024}
	server := newProtocolGuardServer(base)
	protocolGuardMu.Lock()
	previous := protocolGuards
	protocolGuards = map[string]*protocolGuardServer{guardID(base): server}
	protocolGuardMu.Unlock()
	generation := protocolGuardSyncGeneration.Load()
	t.Cleanup(func() {
		server.close()
		protocolGuardMu.Lock()
		protocolGuards = previous
		protocolGuardMu.Unlock()
		protocolGuardSyncGeneration.Store(generation)
	})
	updated := base
	updated.LimitIn = 4096
	handleAgentDesiredStatePush(Config{}, agentDesiredStatePush{
		DesiredState: &desiredState{ConfigRevision: 30}, GuardRules: []guardRule{updated},
		StateSignatures: map[string]string{"guardRules": "guard-30"},
	})
	if protocolGuardSyncGeneration.Load() == generation {
		t.Fatal("SSE did not restore Guard reconciliation")
	}
	limiter := server.rateLimiter(protocolGuardRateIn)
	limiter.mu.Lock()
	rate := limiter.bytesPerSecond
	limiter.mu.Unlock()
	if rate != 4096 {
		t.Fatalf("SSE Guard configuration not applied: %d", rate)
	}
	currentGeneration := protocolGuardSyncGeneration.Load()
	// Old panels omit GuardRules. Do not interpret absence as an empty snapshot.
	handleAgentDesiredStatePush(Config{}, agentDesiredStatePush{DesiredState: &desiredState{ConfigRevision: 31}})
	if protocolGuardSyncGeneration.Load() != currentGeneration {
		t.Fatal("omitted Guard section scheduled destructive sync")
	}
	handleAgentDesiredStatePush(Config{}, agentDesiredStatePush{DesiredState: &desiredState{ConfigRevision: 29}, GuardRules: []guardRule{}})
	handleAgentDesiredStatePush(Config{}, agentDesiredStatePush{GuardRules: []guardRule{}})
	if protocolGuardSyncGeneration.Load() != currentGeneration {
		t.Fatal("stale Guard snapshot advanced sync")
	}
	if heartbeatStateSignaturePayload()["guardRules"] != "guard-30" {
		t.Fatal("Guard signature lost")
	}
	select {
	case <-server.done:
		t.Fatal("omitted/stale snapshot stopped Guard")
	default:
	}
	// Explicit [] in the current versioned snapshot removes obsolete listeners.
	var clear agentDesiredStatePush
	if err := json.Unmarshal([]byte(`{"desiredState":{"configRevision":32},"guardRules":[],"stateSignatures":{"guardRules":"empty"}}`), &clear); err != nil {
		t.Fatal(err)
	}
	if clear.GuardRules == nil {
		t.Fatal("empty Guard section was decoded as omitted")
	}
	handleAgentDesiredStatePush(Config{}, clear)
	select {
	case <-server.done:
	default:
		t.Fatal("explicit empty Guard section did not stop obsolete listener")
	}
}
