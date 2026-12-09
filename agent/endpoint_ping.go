package main

import (
	"encoding/json"
	"net/netip"
	"sync"
	"time"
)

var endpointPingBusy = make(chan struct{}, 1)

type endpointPingTask struct {
	ID  string   `json:"id"`
	IPs []string `json:"ips"`
}
type endpointPingRow struct {
	IP string `json:"ip"`
	Ms *int   `json:"ms"`
}

// Each event grants one bounded batch, not a persistent network test loop.
func startEndpointPing(cfg Config, raw []byte) {
	var task endpointPingTask
	if json.Unmarshal(raw, &task) != nil || len(task.ID) != 36 || len(task.IPs) == 0 || len(task.IPs) > 8 {
		return
	}
	for _, ip := range task.IPs {
		addr, err := netip.ParseAddr(ip)
		if err != nil || !addr.Unmap().IsGlobalUnicast() || addr.Unmap().IsPrivate() || addr.Zone() != "" {
			return
		}
	}
	select {
	case endpointPingBusy <- struct{}{}:
	default:
		return
	}
	go func() {
		defer func() { <-endpointPingBusy }()
		rows := make([]endpointPingRow, len(task.IPs))
		var wg sync.WaitGroup
		for i, ip := range task.IPs {
			wg.Add(1)
			go func(i int, ip string) {
				defer wg.Done()
				r := pingLatencyDetailed(ip, time.Second, 1)
				rows[i].IP = ip
				if r.Reachable {
					rows[i].Ms = &r.LatencyMs
				}
			}(i, ip)
		}
		wg.Wait()
		var ack struct {
			Accepted bool `json:"accepted"`
		}
		if err := post(cfg, "/api/agent/endpoint-ping", map[string]any{"id": task.ID, "rows": rows}, &ack); err != nil && shouldLogAgentReport("endpoint-ping", time.Minute) {
			logf("endpoint ping report failed: %v", err)
		}
	}()
}
