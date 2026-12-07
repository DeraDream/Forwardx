//go:build !iptablesonly

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os/exec"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const readOnlyCheckReportPath = "/api/agent/read-only-check-report"

var readOnlyCheckSlot = make(chan struct{}, 1)
var readOnlyCheckSeenMu sync.Mutex
var readOnlyCheckSeen = map[string]int64{}
var readOnlyCheckID = regexp.MustCompile(`^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$`)
var readOnlySocketProcess = regexp.MustCompile(`\("([^"\n]+)",pid=[0-9]+,`)

type agentReadOnlyRule struct {
	ID          int    `json:"id"`
	Port        int    `json:"port"`
	Protocol    string `json:"protocol"`
	ForwardType string `json:"forwardType"`
	Enabled     bool   `json:"enabled"`
	TargetIP    string `json:"targetIp"`
	TargetPort  int    `json:"targetPort"`
}

type agentReadOnlyService struct {
	ID       int    `json:"id"`
	Port     int    `json:"port"`
	Protocol string `json:"protocol"`
	Enabled  bool   `json:"enabled"`
}

type agentReadOnlyCheck struct {
	TaskID    string                `json:"taskId"`
	ExpiresAt int64                 `json:"expiresAt"`
	Preset    string                `json:"preset"`
	Rule      *agentReadOnlyRule    `json:"rule,omitempty"`
	Service   *agentReadOnlyService `json:"service,omitempty"`
}

type readOnlyCheckLine struct {
	Code  string `json:"code"`
	Value *int   `json:"value,omitempty"`
}

type readOnlyCheckReport struct {
	TaskID   string              `json:"taskId"`
	Sequence int                 `json:"sequence"`
	Status   string              `json:"status"`
	Lines    []readOnlyCheckLine `json:"lines"`
}

func decodeReadOnlyCheck(raw []byte, now time.Time) (agentReadOnlyCheck, bool) {
	var task agentReadOnlyCheck
	if len(raw) == 0 || len(raw) > 8192 {
		return task, false
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&task) != nil || decoder.Decode(new(any)) != io.EOF || !readOnlyCheckID.MatchString(task.TaskID) || task.ExpiresAt <= now.UnixMilli() || task.ExpiresAt > now.Add(30*time.Second).UnixMilli() {
		return task, false
	}
	validPort := func(port int) bool { return port >= 1 && port <= 65535 }
	switch task.Preset {
	case "verify_rule", "port_conflict":
		rule := task.Rule
		if task.Service != nil || rule == nil || rule.ID <= 0 || !validPort(rule.Port) || rule.TargetPort < 0 || rule.TargetPort > 65535 || len(rule.TargetIP) > 253 {
			return task, false
		}
		if rule.Protocol != "tcp" && rule.Protocol != "udp" && rule.Protocol != "both" {
			return task, false
		}
		switch rule.ForwardType {
		case "iptables", "nftables", "gost", "realm", "socat", "nginx":
			return task, true
		}
	case "service_status", "service_errors":
		service := task.Service
		return task, task.Rule == nil && service != nil && service.ID > 0 && validPort(service.Port) && (service.Protocol == "ss" || service.Protocol == "hy2")
	}
	return task, false
}

func handleAgentReadOnlyCheckEvent(cfg Config, panelURL string, raw []byte) {
	now := encryptedResponseNow(panelURL)
	task, ok := decodeReadOnlyCheck(raw, now)
	if !ok || panelURL != currentPanelURL(cfg) {
		return
	}
	select {
	case readOnlyCheckSlot <- struct{}{}:
	default:
		return // no unbounded queue and no delayed execution after reconnect
	}
	readOnlyCheckSeenMu.Lock()
	for id, expires := range readOnlyCheckSeen {
		if expires <= now.UnixMilli() {
			delete(readOnlyCheckSeen, id)
		}
	}
	if _, duplicate := readOnlyCheckSeen[task.TaskID]; duplicate || len(readOnlyCheckSeen) >= 64 {
		readOnlyCheckSeenMu.Unlock()
		<-readOnlyCheckSlot
		return
	}
	readOnlyCheckSeen[task.TaskID] = task.ExpiresAt
	readOnlyCheckSeenMu.Unlock()
	go func() {
		defer func() { <-readOnlyCheckSlot }()
		remaining := time.UnixMilli(task.ExpiresAt).Sub(encryptedResponseNow(panelURL))
		if remaining <= 0 || panelURL != currentPanelURL(cfg) {
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), min(16*time.Second, remaining))
		defer cancel()
		client := *agentSyncHTTPClient
		client.Timeout = 2 * time.Second
		report := readOnlyCheckReport{TaskID: task.TaskID, Lines: make([]readOnlyCheckLine, 0, 12)}
		send := func(status string) {
			if panelURL != currentPanelURL(cfg) || encryptedResponseNow(panelURL).UnixMilli() >= task.ExpiresAt {
				return
			}
			report.Sequence++
			report.Status = status
			// Cumulative, bounded snapshots make a lost intermediate report harmless.
			_ = postWithClientToPanelURL(&client, cfg, panelURL, readOnlyCheckReportPath, report, &map[string]any{})
		}
		emit := func(line readOnlyCheckLine) {
			if len(report.Lines) >= 15 {
				return
			}
			report.Lines = append(report.Lines, line)
			send("running")
		}
		inspect := func(timeout time.Duration, name string, args ...string) ([]byte, error) {
			if panelURL != currentPanelURL(cfg) {
				return nil, context.Canceled
			}
			return runReadOnlyCheckCommand(ctx, timeout, name, args...)
		}
		emit(readOnlyCheckLine{Code: "started"})
		status := runAgentReadOnlyCheck(task, inspect, emit)
		if ctx.Err() != nil {
			report.Lines = append(report.Lines, readOnlyCheckLine{Code: "check_timeout"})
			status = "timeout"
		}
		send(status)
	}()
}

// Callers below select fixed binaries and arguments; the task supplies only
// resource data. Raw output stays local and is bounded even on abnormal hosts.
func runReadOnlyCheckCommand(ctx context.Context, timeout time.Duration, name string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.WaitDelay = time.Second
	output := &pluginAgentTaskOutput{limit: 2 * 1024 * 1024}
	cmd.Stdout, cmd.Stderr = output, io.Discard
	err := cmd.Run()
	if output.truncated {
		return nil, errors.New("read-only check output is too large")
	}
	return output.buffer.Bytes(), err
}

type readOnlyInspect func(time.Duration, string, ...string) ([]byte, error)

func runAgentReadOnlyCheck(task agentReadOnlyCheck, inspect readOnlyInspect, emit func(readOnlyCheckLine)) string {
	line := func(code string) { emit(readOnlyCheckLine{Code: code}) }
	number := func(code string, n int) {
		if n >= 0 && n <= 2_147_483_647 {
			emit(readOnlyCheckLine{Code: code, Value: &n})
		}
	}
	switch task.Preset {
	case "verify_rule":
		return checkSavedForwardRule(*task.Rule, inspect, line, number)
	case "port_conflict":
		return checkForwardPortUse(*task.Rule, inspect, line)
	case "service_status":
		return checkManagedLandingStatus(*task.Service, inspect, line, number)
	case "service_errors":
		return checkManagedLandingJournal(*task.Service, inspect, line)
	default:
		return "error"
	}
}

func checkSavedForwardRule(rule agentReadOnlyRule, inspect readOnlyInspect, line func(string), number func(string, int)) string {
	line("reading_rule")
	port := strconv.Itoa(rule.Port)
	if readRuleIDByPort(port) != rule.ID {
		line("rule_record_missing")
		if !rule.Enabled {
			line("rule_disabled")
		}
		return "warning"
	}
	if !rule.Enabled {
		line("rule_disabled")
		return "warning"
	}
	actualIP, actualPort, actualProtocol, stored := readTargetInfo(port)
	wantIP := net.ParseIP(kernelCleanAddress(rule.TargetIP))
	number("local_target_port", actualPort)
	if !stored || readForwardTypeByPort(port) != rule.ForwardType || normalizeRuntimeProtocol(actualProtocol) != rule.Protocol ||
		(rule.TargetPort > 0 && rule.TargetPort != actualPort) || (wantIP != nil && !wantIP.Equal(net.ParseIP(kernelCleanAddress(actualIP)))) {
		line("rule_record_mismatch")
		return "warning"
	}
	line("rule_record_matches")
	if wantIP == nil {
		line("target_not_compared")
	}
	if rule.ForwardType == "iptables" || rule.ForwardType == "nftables" {
		line("reading_kernel")
		binary := "nft"
		if rule.ForwardType == "iptables" {
			binary = iptablesAgentBinaryForTarget(actualIP)
		}
		if net.ParseIP(kernelCleanAddress(actualIP)) == nil || actualPort <= 0 || !commandExists(binary) {
			line("kernel_unavailable")
			return "error"
		}
		snapshot := newKernelForwardSnapshot()
		readFailed := false
		snapshot.inspect = func(timeout time.Duration, name string, args ...string) ([]byte, error) {
			out, err := inspect(timeout, name, args...)
			readFailed = readFailed || err != nil
			return out, err
		}
		present := snapshot.kernelRuleApplyPresent(rule.ForwardType, rule.ID, rule.Port, actualIP, actualPort, rule.Protocol)
		if readFailed {
			line("kernel_unavailable")
			return "error"
		}
		if present {
			line("kernel_matches")
			return "success"
		}
		line("kernel_mismatch")
		return "warning"
	}
	line("reading_sockets")
	snapshot, ok := inspectReadOnlySockets(inspect, rule.Port)
	if !ok {
		line("sockets_unavailable")
		return "error"
	}
	if checkRuntimeSocketOwner(snapshot, rule) {
		line("runtime_socket")
		return "success"
	}
	line("runtime_socket_mismatch")
	return "warning"
}

func inspectReadOnlySockets(inspect readOnlyInspect, port int) (*runtimeListenSnapshot, bool) {
	out, err := inspect(3*time.Second, "ss", "-H", "-ltnup", "sport = :"+strconv.Itoa(port))
	if err != nil {
		return nil, false
	}
	snapshot := &runtimeListenSnapshot{tcpPorts: map[int][]string{}, udpPorts: map[int][]string{}}
	snapshot.parseSSListenOutput(string(out))
	return snapshot, true
}

func checkRuntimeSocketOwner(snapshot *runtimeListenSnapshot, rule agentReadOnlyRule) bool {
	names := map[string][]string{
		"realm": {"realm"}, "socat": {"socat"}, "nginx": {"nginx", "forwardx-nginx"}, "gost": {"gost", "forwardx-runtime", "forwardx-runtim", "forwardx-runt"},
	}[rule.ForwardType]
	if len(names) == 0 {
		return false
	}
	for _, proto := range runtimeProtocols(rule.Protocol) {
		lines := snapshot.tcpPorts[rule.Port]
		if proto == "udp" {
			lines = snapshot.udpPorts[rule.Port]
		}
		if len(lines) == 0 {
			return false
		}
		for _, socket := range lines {
			owners := readOnlySocketProcess.FindAllStringSubmatch(socket, -1)
			if len(owners) == 0 {
				return false
			}
			for _, owner := range owners {
				if !slices.Contains(names, owner[1]) {
					return false
				}
			}
		}
	}
	return true
}

func checkForwardPortUse(rule agentReadOnlyRule, inspect readOnlyInspect, line func(string)) string {
	line("reading_sockets")
	sockets, ok := inspectReadOnlySockets(inspect, rule.Port)
	status := "success"
	if !ok {
		line("sockets_unavailable")
		status = "error"
	} else {
		found := false
		for _, proto := range runtimeProtocols(rule.Protocol) {
			found = found || sockets.protocolPortReady(rule.Port, proto, nil)
		}
		if !found {
			line("no_socket")
		} else if readRuleIDByPort(strconv.Itoa(rule.Port)) == rule.ID && checkRuntimeSocketOwner(sockets, rule) {
			line("runtime_socket")
		} else {
			line("some_socket")
			status = "warning"
		}
	}
	line("reading_dnat")
	if !commandExists("nft") && !commandExists("iptables") && !commandExists("ip6tables") {
		line("dnat_unavailable")
		if status == "success" {
			status = "error"
		}
		return status
	}
	report := inspectExternalForwardPorts(inspect)
	if report.Error != "" {
		line("dnat_unavailable")
		if status == "success" {
			status = "error"
		}
		return status
	}
	for _, port := range report.Ports {
		if port.Port == rule.Port && runtimeProtocolsOverlap(port.Protocol, rule.Protocol) {
			line("external_dnat")
			return "warning"
		}
	}
	line("no_external_dnat")
	return status
}

func landingCheckUnit(service agentReadOnlyService) string {
	return "forwardx-" + service.Protocol + "-" + strconv.Itoa(service.ID) + ".service"
}

func socketBelongsToPID(snapshot *runtimeListenSnapshot, port int, protocol string, pid int) bool {
	if pid <= 0 {
		return false
	}
	pidMarker := ",pid=" + strconv.Itoa(pid) + ","
	for _, proto := range runtimeProtocols(protocol) {
		lines := snapshot.tcpPorts[port]
		if proto == "udp" {
			lines = snapshot.udpPorts[port]
		}
		found := false
		for _, socket := range lines {
			found = found || strings.Contains(socket, pidMarker)
		}
		if !found {
			return false
		}
	}
	return true
}

func checkManagedLandingStatus(service agentReadOnlyService, inspect readOnlyInspect, line func(string), number func(string, int)) string {
	line("reading_service")
	out, err := inspect(3*time.Second, "systemctl", "show", "--property=LoadState,ActiveState,MainPID,NRestarts", "--", landingCheckUnit(service))
	fields := map[string]string{}
	for _, entry := range strings.Split(string(out), "\n") {
		if key, value, ok := strings.Cut(entry, "="); ok {
			fields[key] = strings.TrimSpace(value)
		}
	}
	if fields["LoadState"] == "not-found" {
		line("service_missing")
		if service.Enabled {
			return "warning"
		}
		return "success"
	}
	if err != nil || fields["ActiveState"] == "" {
		line("service_unavailable")
		return "error"
	}
	if fields["ActiveState"] != "active" {
		line("service_inactive")
		if service.Enabled {
			return "warning"
		}
		return "success"
	}
	line("service_active")
	pid, _ := strconv.Atoi(fields["MainPID"])
	if pid > 0 {
		number("service_pid", pid)
	}
	if n, err := strconv.Atoi(fields["NRestarts"]); err == nil {
		number("service_restarts", n)
	}
	line("reading_sockets")
	sockets, ok := inspectReadOnlySockets(inspect, service.Port)
	if !ok {
		line("sockets_unavailable")
		return "error"
	}
	protocol := "both"
	if service.Protocol == "hy2" {
		protocol = "udp"
	}
	if socketBelongsToPID(sockets, service.Port, protocol, pid) {
		line("owned_listeners")
		if service.Enabled {
			return "success"
		}
		return "warning"
	}
	line("owner_unconfirmed")
	return "warning"
}

func checkManagedLandingJournal(service agentReadOnlyService, inspect readOnlyInspect, line func(string)) string {
	line("reading_journal")
	out, err := inspect(4*time.Second, "journalctl", "--unit="+landingCheckUnit(service), "--since=24 hours ago", "--lines=80", "--no-pager", "--output=cat")
	if err != nil {
		line("journal_unavailable")
		return "error"
	}
	patterns := []struct {
		code  string
		terms []string
	}{
		{"journal_address_in_use", []string{"address already in use", "failed to bind", "port is already in use"}},
		{"journal_permission", []string{"permission denied", "operation not permitted", "cannot open"}},
		{"journal_certificate", []string{"failed to load certificate", "certificate expired", "invalid certificate", "incomplete tls files", "failed to generate tls certificate"}},
		{"journal_configuration", []string{"invalid config", "configuration error", "failed to load config", "parse config"}},
		{"journal_other_error", []string{"error", "failed", "fatal", "panic"}},
	}
	found := false
	lowerOutput := bytes.ToLower(out)
	for _, pattern := range patterns {
		for _, phrase := range pattern.terms {
			if bytes.Contains(lowerOutput, []byte(phrase)) {
				line(pattern.code)
				found = true
				break
			}
		}
	}
	if found {
		return "warning"
	}
	line("no_recent_errors")
	return "success"
}
