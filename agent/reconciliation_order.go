package main

import (
	"sync"
	"sync/atomic"
)

// Serialize acceptance, cached-section updates and action enqueueing across SSE
// and heartbeat. Merely checking a revision before taking the cache lock leaves
// a check/use race in which an older heartbeat can overwrite a newer SSE push.
// Workers never hold this mutex and remain asynchronous.
var desiredReconcileMu sync.Mutex
var desiredConfigEpoch atomic.Value
var desiredRetiredConfigEpochs []string // guarded by desiredReconcileMu

func currentDesiredConfigEpoch() string {
	value, _ := desiredConfigEpoch.Load().(string)
	return value
}

func actionMessageIsObsolete(a action) bool {
	return controllerMessageIsObsolete(a.controllerURL) || a.configEpoch != currentDesiredConfigEpoch()
}

func desiredPushEpoch(push agentDesiredStatePush) string {
	if push.DesiredState == nil {
		return ""
	}
	return push.DesiredState.ConfigEpoch
}

// Only a correlated full-heartbeat response can switch an established epoch.
// SSE from a new server asks for that handshake, never silently rebases IDs.
func acceptDesiredConfigEpoch(epoch string, allowSwitch bool) bool {
	current := currentDesiredConfigEpoch()
	if epoch == current {
		return true
	}
	if epoch == "" {
		return false
	}
	for _, retired := range desiredRetiredConfigEpochs {
		if epoch == retired {
			return false
		}
	}
	received, _, _, _ := desiredRevisionSnapshot()
	if !allowSwitch && (current != "" || received > 0) {
		return false
	}
	if current != "" {
		desiredRetiredConfigEpochs = append(desiredRetiredConfigEpochs, current)
		if len(desiredRetiredConfigEpochs) > 64 {
			desiredRetiredConfigEpochs = desiredRetiredConfigEpochs[len(desiredRetiredConfigEpochs)-64:]
		}
	}
	resetDesiredControllerOrdering()
	desiredConfigEpoch.Store(epoch)
	return true
}

func acceptDesiredStateConfigEpoch(state *desiredState, allowSwitch bool) bool {
	if state == nil {
		return currentDesiredConfigEpoch() == ""
	}
	return acceptDesiredConfigEpoch(state.ConfigEpoch, allowSwitch)
}

func acceptHeartbeatConfigEpoch(resp heartbeatResp) bool {
	epoch := resp.ConfigEpoch
	if resp.DesiredState != nil {
		if epoch != "" && resp.DesiredState.ConfigEpoch != epoch {
			return false
		}
		epoch = resp.DesiredState.ConfigEpoch
	}
	return acceptDesiredConfigEpoch(epoch, true)
}

func controllerMessageIsObsolete(panelURL string) bool {
	return panelURL != "" && panelURL != currentPanelURL(Config{})
}

// Revisions are local to a panel database, not globally ordered. An authorized
// panel URL switch/migration starts a new ordering scope. In-flight work keeps
// its original controller identity and is rejected instead of reviving it.
// Caller holds desiredReconcileMu; existing runtime listeners are not stopped.
func resetDesiredControllerOrdering() {
	desiredRevisionMu.Lock()
	desiredLastReceivedRevision, desiredLastAppliedRevision = 0, 0
	desiredLastReceivedHash, desiredLastAppliedHash = "", ""
	desiredLastAppliedAggregate = false
	desiredRevisionMu.Unlock()
	actionEpochMu.Lock()
	latestActionIssuedAt, latestActionConfigRevision = map[string]int64{}, map[string]int64{}
	actionEpochMu.Unlock()
	queuedActionMu.Lock()
	queuedActionKeys, queuedActionConfigRevision = map[string]int64{}, map[string]int64{}
	queuedActionMu.Unlock()
	heartbeatStateMu.Lock()
	heartbeatStateCache, heartbeatStateSignatures = heartbeatStateSnapshot{}, map[string]string{}
	heartbeatStateMu.Unlock()
	if !iptablesOnlyBuild {
		protocolGuardSyncGeneration.Add(1)
		advanceProtocolGuardSyncWaiter()
	}
}

func desiredStateRevisionIsStale(state *desiredState) bool {
	if state == nil {
		return false
	}
	if controllerMessageIsObsolete(state.controllerURL) || state.ConfigEpoch != currentDesiredConfigEpoch() {
		return true
	}
	desiredRevisionMu.Lock()
	defer desiredRevisionMu.Unlock()
	return desiredLastReceivedRevision > 0 && state.ConfigRevision < desiredLastReceivedRevision
}

// Called with desiredReconcileMu held. requestRevision also protects responses
// from older panels that do not include top-level revision metadata: if an SSE
// arrived while the HTTP request was in flight, refresh instead of applying an
// undated cached snapshot.
func acceptHeartbeatReconciliation(resp heartbeatResp, requestRevision int64) bool {
	latest, _, _, _ := desiredRevisionSnapshot()
	revision := resp.ConfigRevision
	if resp.DesiredState != nil {
		if revision > 0 && resp.DesiredState.ConfigRevision > 0 && revision != resp.DesiredState.ConfigRevision {
			return false
		}
		revision = resp.DesiredState.ConfigRevision
		if desiredStateRevisionIsStale(resp.DesiredState) {
			return false
		}
	}
	if revision > 0 {
		return revision >= latest
	}
	return requestRevision >= latest
}

func compareDesiredPushGeneration(a, b agentDesiredStatePush) int {
	var first, second action
	if a.DesiredState != nil {
		first = action{ConfigRevision: a.DesiredState.ConfigRevision, IssuedAt: a.DesiredState.IssuedAt}
	}
	if b.DesiredState != nil {
		second = action{ConfigRevision: b.DesiredState.ConfigRevision, IssuedAt: b.DesiredState.IssuedAt}
	}
	return compareActionGeneration(first, second)
}

// Configuration revisions take precedence over timestamps. Legacy messages
// continue to use IssuedAt until a versioned action is seen for that identity.
func compareActionGeneration(a, b action) int {
	if a.ConfigRevision > 0 || b.ConfigRevision > 0 {
		if a.ConfigRevision < b.ConfigRevision {
			return -1
		}
		if a.ConfigRevision > b.ConfigRevision {
			return 1
		}
	}
	if a.IssuedAt < b.IssuedAt {
		return -1
	}
	if a.IssuedAt > b.IssuedAt {
		return 1
	}
	return 0
}
