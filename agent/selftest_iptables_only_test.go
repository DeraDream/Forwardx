//go:build iptablesonly

package main

import (
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestStandaloneAllowsOnlySupportedTCPDials(t *testing.T) {
	valid := selfTest{TestID: 1, RuleID: 7, Kind: "topology-total", ForwardType: "topology-total",
		Method: "tcp", Protocol: "tcp", TargetIP: "192.0.2.1", TargetPort: 443}
	if !allowedIptablesOnlySelfTest(valid) {
		t.Fatal("topology total TCP test must be supported")
	}
	for _, kind := range []string{"forward-chain", "forward-chain-target"} {
		chain := valid
		chain.Kind, chain.ForwardType, chain.SourcePort = kind, "forward-chain", chain.TargetPort
		if !allowedIptablesOnlySelfTest(chain) {
			t.Fatalf("rule TCP job must be supported: %+v", chain)
		}
		invalid := chain
		invalid.Method, invalid.Protocol = "ping", "ping"
		if !allowedIptablesOnlySelfTest(invalid) {
			t.Fatalf("chain Ping must be supported: %+v", invalid)
		}
	}
	for _, job := range []selfTest{
		{TestID: 2, Kind: "forward-chain", ForwardType: "forward-chain", Method: "ping", Protocol: "ping", TargetIP: "127.0.0.1"},
		{TestID: 3, Kind: "full-chain", ForwardType: "full-chain", Method: "tcp", Protocol: "tcp", TargetIP: "127.0.0.1", TargetPort: 443},
		{TestID: 4, Kind: "diagnostic-hop", ForwardType: "diagnostic", Quick: true, Method: "ping", Protocol: "ping", TargetIP: "127.0.0.1"},
		{TestID: 5, RuleID: 7, ForwardType: "iptables", Method: "tcp", Protocol: "tcp", SourcePort: 1234, TargetIP: "127.0.0.1", TargetPort: 443},
	} {
		if !allowedIptablesOnlySelfTest(job) {
			t.Fatalf("latency job rejected: %+v", job)
		}
	}
	for _, mutate := range []func(*selfTest){
		func(v *selfTest) { v.Kind = "diagnostic-hop" },
		func(v *selfTest) { v.Kind = "forward-chain" },
		func(v *selfTest) { v.ForwardType = "iptables" },
		func(v *selfTest) { v.Method = "ping" },
		func(v *selfTest) { v.SourcePort = 443 },
		func(v *selfTest) { v.TargetPort = 0 },
		func(v *selfTest) { v.TunnelID = 3 },
		func(v *selfTest) { v.WireGuardPeerID = "wg" },
	} {
		candidate := valid
		mutate(&candidate)
		if allowedIptablesOnlySelfTest(candidate) {
			t.Fatalf("unexpected unsupported job accepted: %+v", candidate)
		}
	}
}

func TestStandaloneLatencyProbeDialsAndReportsOriginalTestID(t *testing.T) {
	const token = "local-chain-probe-test"
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	port := listener.Addr().(*net.TCPAddr).Port
	type report struct {
		TestID          int  `json:"testId"`
		TargetReachable bool `json:"targetReachable"`
	}
	reports := make(chan report, 2)
	panel := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var env envelope
		if err := json.NewDecoder(r.Body).Decode(&env); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		plain, err := decrypt(env, token)
		var request struct {
			Path    string `json:"path"`
			Payload report `json:"payload"`
		}
		if err != nil || json.Unmarshal(plain, &request) != nil || request.Path != "/api/agent/selftest-result" {
			http.Error(w, "invalid probe report", http.StatusBadRequest)
			return
		}
		reports <- request.Payload
		response, err := encrypt(map[string]any{"success": true}, token)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		_ = json.NewEncoder(w).Encode(response)
	}))
	defer panel.Close()
	jobs := []selfTest{
		{RuleID: 184, Kind: "forward-chain", ForwardType: "forward-chain", SourcePort: port},
		{RuleID: 184, Kind: "forward-chain-target", ForwardType: "forward-chain", SourcePort: port},
		{Kind: "forward-chain", ForwardType: "forward-chain", SourcePort: port},
		{Kind: "full-chain", ForwardType: "full-chain"},
		{RuleID: 184, ForwardType: "iptables", SourcePort: 12345},
		{RuleID: 184, ForwardType: "nftables", SourcePort: 12345},
	}
	for i, job := range jobs {
		testID := i + 10
		job.TestID, job.Method, job.Protocol = testID, "tcp", "tcp"
		job.TargetIP, job.TargetPort = "127.0.0.1", port
		handleSelfTest(Config{PanelURL: panel.URL, Token: token}, job)
		select {
		case got := <-reports:
			if got.TestID != testID || !got.TargetReachable {
				t.Fatalf("unexpected %s result: %+v", job.Kind, got)
			}
		default:
			t.Fatalf("no result for %s", job.Kind)
		}
	}
}
