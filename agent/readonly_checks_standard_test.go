//go:build !iptablesonly

package main

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"slices"
	"testing"
	"time"
)

func TestReadOnlyCheckTaskAcceptsOnlyFixedScopedPresets(t *testing.T) {
	now := time.Now()
	base := map[string]any{
		"taskId": "e84c4bcd-f915-4bdf-9979-c6455414a90a", "expiresAt": now.Add(20 * time.Second).UnixMilli(),
		"preset": "service_status", "service": map[string]any{"id": 18, "port": 33080, "protocol": "ss", "enabled": true},
	}
	test := func(values map[string]any, accepted bool) {
		t.Helper()
		body, err := json.Marshal(values)
		if err != nil {
			t.Fatal(err)
		}
		if _, ok := decodeReadOnlyCheck(body, now); ok != accepted {
			t.Fatalf("accepted=%v for %s; want %v", ok, body, accepted)
		}
	}
	test(base, true)
	for key, value := range map[string]any{"command": "unexpected field", "expiresAt": now.UnixMilli(), "preset": "other"} {
		change := map[string]any{}
		for k, v := range base {
			change[k] = v
		}
		change[key] = value
		test(change, false)
	}
	base["service"] = map[string]any{"id": 18, "port": 33080, "protocol": "not-a-managed-service", "enabled": true}
	test(base, false)
}

func TestReadOnlyLandingCheckScopesUnitAndVerifiesPIDForExpectedTransport(t *testing.T) {
	for _, tc := range []struct{ proto, sockets, want string }{
		{"ss", "tcp LISTEN 0 128 0.0.0.0:33080 0.0.0.0:* users:((\"ssserver\",pid=301,fd=7))\nudp UNCONN 0 0 0.0.0.0:33080 0.0.0.0:* users:((\"ssserver\",pid=301,fd=8))", "success"},
		{"ss", "udp UNCONN 0 0 0.0.0.0:33080 0.0.0.0:* users:((\"ssserver\",pid=301,fd=8))", "warning"},
		{"hy2", "udp UNCONN 0 0 0.0.0.0:33080 0.0.0.0:* users:((\"hysteria\",pid=301,fd=8))", "success"},
		{"hy2", "udp UNCONN 0 0 0.0.0.0:33080 0.0.0.0:* users:((\"something\",pid=1301,fd=8))", "warning"},
	} {
		var codes []string
		inspect := func(_ time.Duration, name string, args ...string) ([]byte, error) {
			switch name {
			case "systemctl":
				if !reflect.DeepEqual(args, []string{"show", "--property=LoadState,ActiveState,MainPID,NRestarts", "--", "forwardx-" + tc.proto + "-18.service"}) {
					t.Fatalf("unexpected systemd request %q", args)
				}
				return []byte("LoadState=loaded\nActiveState=active\nMainPID=301\nNRestarts=2\n"), nil
			case "ss":
				if !reflect.DeepEqual(args, []string{"-H", "-ltnup", "sport = :33080"}) {
					t.Fatalf("unexpected socket request %q", args)
				}
				return []byte(tc.sockets), nil
			default:
				t.Fatalf("unexpected program: %s", name)
				return nil, errors.New("unexpected command")
			}
		}
		service := agentReadOnlyService{ID: 18, Port: 33080, Protocol: tc.proto, Enabled: true}
		result := runAgentReadOnlyCheck(agentReadOnlyCheck{Preset: "service_status", Service: &service}, inspect, func(line readOnlyCheckLine) { codes = append(codes, line.Code) })
		if result != tc.want || slices.Contains(codes, "owned_listeners") != (tc.want == "success") {
			t.Fatalf("%s: %s -> %s, codes %v", tc.proto, tc.sockets, result, codes)
		}
	}
}

func TestReadOnlyCheckDoesNotAssumeListenerOwnershipFromPortOrNameSubstring(t *testing.T) {
	snapshot := &runtimeListenSnapshot{tcpPorts: map[int][]string{}, udpPorts: map[int][]string{}}
	rule := agentReadOnlyRule{Port: 33080, ForwardType: "nginx", Protocol: "tcp"}
	snapshot.parseSSListenOutput(`tcp LISTEN 0 128 0.0.0.0:33080 0.0.0.0:* users:(("forwardx-nginx",pid=301,fd=7))`)
	if !checkRuntimeSocketOwner(snapshot, rule) {
		t.Fatal("expected runtime not recognized")
	}
	snapshot.parseSSListenOutput(`tcp LISTEN 0 128 127.0.0.1:33080 0.0.0.0:* users:(("other-nginx",pid=302,fd=7))`)
	if checkRuntimeSocketOwner(snapshot, rule) {
		t.Fatal("another listener was incorrectly included in the expected runtime")
	}
}

func TestReadOnlyJournalReturnsOnlyKnownSummaries(t *testing.T) {
	inspect := func(_ time.Duration, program string, args ...string) ([]byte, error) {
		if program != "journalctl" || !reflect.DeepEqual(args, []string{"--unit=forwardx-hy2-12.service", "--since=24 hours ago", "--lines=80", "--no-pager", "--output=cat"}) {
			t.Fatalf("wrong journal scope: %s %q", program, args)
		}
		return []byte("Loaded certificate.\nERROR: address already in use, password=[fixture]"), nil
	}
	var codes []string
	result := checkManagedLandingJournal(agentReadOnlyService{ID: 12, Protocol: "hy2"}, inspect, func(msg string) { codes = append(codes, msg) })
	if result != "warning" || !reflect.DeepEqual(codes, []string{"reading_journal", "journal_address_in_use", "journal_other_error"}) {
		t.Fatalf("%s: unexpected summary %v", result, codes)
	}
}

func TestReadOnlyCommandStopsOnDeadline(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err := runReadOnlyCheckCommand(ctx, time.Second, "true")
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("expected canceled command, got %v", err)
	}
}
