package main

import (
	"context"
	"fmt"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

const hostNetworkMetricsPath = "/api/agent/host-network-metrics"
const hostNetworkMetricsLease = 20 * time.Second

var hostNetworkTelemetry = newHostNetworkSampler()

type hostNetworkSchedule struct {
	panelURL  string
	interval  time.Duration
	expiresAt time.Time
}

type hostNetworkCounters struct {
	rx, tx uint64
	at     time.Time
}

type hostNetworkReport struct {
	panelURL  string
	at        time.Time
	Producer  string  `json:"producer"`
	Sequence  uint64  `json:"sequence"`
	ElapsedMS float64 `json:"elapsedMs"`
	AgeMS     int64   `json:"ageMs"`
	SpeedIn   float64 `json:"speedIn"`
	SpeedOut  float64 `json:"speedOut"`
}

type hostNetworkSampler struct {
	schedule atomic.Pointer[hostNetworkSchedule]
	changed  chan struct{}
	latest   chan hostNetworkReport
}

func newHostNetworkSampler() *hostNetworkSampler {
	return &hostNetworkSampler{changed: make(chan struct{}, 1), latest: make(chan hostNetworkReport, 1)}
}

func (s *hostNetworkSampler) configure(panelURL string, intervalMS int) {
	var next *hostNetworkSchedule
	if intervalMS >= 1_000 && intervalMS <= 10_000 && panelURL != "" {
		next = &hostNetworkSchedule{panelURL: panelURL, interval: time.Duration(intervalMS) * time.Millisecond, expiresAt: time.Now().Add(hostNetworkMetricsLease)}
	}
	previous := s.schedule.Swap(next)
	// A renewal must not reset the sampling ticker every heartbeat.
	if (previous == nil && next == nil) || (previous != nil && next != nil && previous.panelURL == next.panelURL && previous.interval == next.interval && time.Now().Before(previous.expiresAt)) {
		return
	}
	select {
	case s.changed <- struct{}{}:
	default:
	}
}

func readHostNetworkCounters() (hostNetworkCounters, bool) {
	payload, err := os.ReadFile("/proc/net/dev")
	if err != nil {
		return hostNetworkCounters{}, false
	}
	rx, tx, ok := parseHostNetworkCounters(string(payload))
	return hostNetworkCounters{rx: rx, tx: tx, at: time.Now()}, ok
}

func parseHostNetworkCounters(payload string) (rx, tx uint64, ok bool) {
	for _, line := range strings.Split(payload, "\n") {
		name, counters, hasInterface := strings.Cut(line, ":")
		if !hasInterface || strings.TrimSpace(name) == "lo" {
			continue
		}
		fields := strings.Fields(counters)
		if len(fields) < 16 {
			continue
		}
		in, inErr := strconv.ParseUint(fields[0], 10, 64)
		out, outErr := strconv.ParseUint(fields[8], 10, 64)
		if inErr == nil && outErr == nil {
			rx, tx, ok = rx+in, tx+out, true
		}
	}
	return
}

func measureHostNetworkRate(previous, current hostNetworkCounters) (hostNetworkReport, bool) {
	elapsed := current.at.Sub(previous.at)
	if previous.at.IsZero() || elapsed <= 0 || current.rx < previous.rx || current.tx < previous.tx {
		return hostNetworkReport{}, false
	}
	return hostNetworkReport{at: current.at, ElapsedMS: float64(elapsed) / float64(time.Millisecond), SpeedIn: float64(current.rx-previous.rx) / elapsed.Seconds(), SpeedOut: float64(current.tx-previous.tx) / elapsed.Seconds()}, true
}

// Only the sampler writes to this queue. A slow sender can retain at most one
// in-flight report and one pending report, which is replaced on each tick.
func (s *hostNetworkSampler) offer(report hostNetworkReport) {
	select {
	case <-s.latest:
	default:
	}
	s.latest <- report
}

func (s *hostNetworkSampler) sample(ctx context.Context, producer string, read func() (hostNetworkCounters, bool)) {
	var ticker *time.Ticker
	var ticks <-chan time.Time
	var active *hostNetworkSchedule
	var previous hostNetworkCounters
	var sequence uint64
	stop := func() {
		if ticker != nil {
			ticker.Stop()
		}
		ticker, ticks, active, previous = nil, nil, nil, hostNetworkCounters{}
	}
	defer stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-s.changed:
			stop()
			if next := s.schedule.Load(); next != nil && time.Now().Before(next.expiresAt) {
				active = next
				ticker = time.NewTicker(next.interval)
				ticks = ticker.C
				if counters, ok := read(); ok {
					previous = counters
				}
			}
		case <-ticks:
			lease := s.schedule.Load()
			if lease == nil || !time.Now().Before(lease.expiresAt) {
				stop()
				continue
			}
			if lease.panelURL != active.panelURL || lease.interval != active.interval {
				continue // The pending configuration wake resets the baseline.
			}
			current, ok := read()
			if !ok {
				previous = hostNetworkCounters{}
				continue
			}
			report, ok := measureHostNetworkRate(previous, current)
			previous = current
			if ok && report.ElapsedMS <= float64(lease.interval.Milliseconds()*2) {
				sequence++
				report.panelURL, report.Producer, report.Sequence = lease.panelURL, producer, sequence
				s.offer(report)
			}
		}
	}
}

func (s *hostNetworkSampler) send(ctx context.Context, send func(hostNetworkReport)) {
	for {
		select {
		case <-ctx.Done():
			return
		case report := <-s.latest:
			now := time.Now()
			lease := s.schedule.Load()
			if lease != nil && lease.panelURL == report.panelURL && now.Before(lease.expiresAt) && now.Sub(report.at) <= lease.interval*2 {
				report.AgeMS = now.Sub(report.at).Milliseconds()
				send(report)
			}
		}
	}
}

func startHostNetworkTelemetry(cfg Config) {
	producer := fmt.Sprintf("%s:%d:%d", agentBootID, os.Getpid(), agentProcessStartedAt.UnixNano())
	go hostNetworkTelemetry.sample(context.Background(), producer, readHostNetworkCounters)
	client := *agentSyncHTTPClient
	client.Timeout = 4 * time.Second
	go hostNetworkTelemetry.send(context.Background(), func(report hostNetworkReport) {
		if currentPanelURL(cfg) == report.panelURL {
			// Lossy telemetry: skip a failed frame rather than retrying and delaying the latest one.
			_ = postOnceWithClientToPanelURL(&client, cfg, report.panelURL, hostNetworkMetricsPath, report, &struct{}{})
		}
	})
}
