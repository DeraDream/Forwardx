package main

import (
	"context"
	"sync/atomic"
	"testing"
	"time"
)

func TestHostNetworkCountersAndRate(t *testing.T) {
	rx, tx, ok := parseHostNetworkCounters("lo: 99 0 0 0 0 0 0 0 99 0 0 0 0 0 0 0\neth0: 100 0 0 0 0 0 0 0 125 0 0 0 0 0 0 0\nvlo: 10 0 0 0 0 0 0 0 15 0 0 0 0 0 0 0")
	if !ok || rx != 110 || tx != 140 {
		t.Fatalf("counters = %d, %d, %v", rx, tx, ok)
	}
	start := time.Now()
	previous := hostNetworkCounters{rx: rx, tx: tx, at: start}
	current := hostNetworkCounters{rx: rx + 1100, tx: tx + 2200, at: start.Add(1100 * time.Millisecond)}
	report, ok := measureHostNetworkRate(previous, current)
	if !ok || report.ElapsedMS != 1100 || report.SpeedIn < 999.99 || report.SpeedIn > 1000.01 || report.SpeedOut < 1999.99 || report.SpeedOut > 2000.01 {
		t.Fatalf("measured report: %+v, valid=%v", report, ok)
	}
	current.rx = 0
	if _, ok := measureHostNetworkRate(previous, current); ok {
		t.Fatal("accepted counter reset")
	}
}

func TestHostNetworkTelemetryKeepsSamplingWhileSenderIsBlocked(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	sampler := newHostNetworkSampler()
	const interval = 20 * time.Millisecond
	sampler.schedule.Store(&hostNetworkSchedule{panelURL: "panel", interval: interval, expiresAt: time.Now().Add(10 * time.Second)})
	base := time.Now()
	var reads atomic.Uint64
	go sampler.sample(ctx, "worker", func() (hostNetworkCounters, bool) {
		n := reads.Add(1)
		return hostNetworkCounters{rx: n * 20, tx: n * 40, at: base.Add(time.Duration(n-1) * interval)}, true
	})
	sampler.changed <- struct{}{}
	delivered := make(chan hostNetworkReport, 2)
	unblock := make(chan struct{})
	go sampler.send(ctx, func(report hostNetworkReport) {
		if report.Sequence == 1 {
			delivered <- report
			select {
			case <-unblock:
			case <-ctx.Done():
			}
		} else {
			select {
			case delivered <- report:
			case <-ctx.Done():
			}
		}
	})
	waitReport := func() hostNetworkReport {
		select {
		case report := <-delivered:
			return report
		case <-time.After(3 * time.Second):
			t.Fatal("no report received")
			return hostNetworkReport{}
		}
	}
	if got := waitReport(); got.Sequence != 1 {
		t.Fatalf("first sequence = %d", got.Sequence)
	}
	deadline := time.Now().Add(3 * time.Second)
	samplingContinued := false
	for time.Now().Before(deadline) {
		// The reader increments before sample() publishes its report, and
		// replacing a pending report briefly empties the channel. Observe an
		// eventual queued sample rather than asserting inside that window.
		if reads.Load() >= 6 && len(sampler.latest) == 1 {
			samplingContinued = true
			break
		}
		time.Sleep(time.Millisecond)
	}
	if !samplingContinued {
		t.Fatal("sampler stopped or did not retain only one pending sample")
	}
	close(unblock)
	if got := waitReport(); got.Sequence < 4 || got.ElapsedMS != 20 || got.SpeedIn != 1000 || got.SpeedOut != 2000 {
		t.Fatalf("report after unblock was not the latest one-window sample: %+v", got)
	}
}

func TestHostNetworkLeaseRenewalDoesNotResetCadence(t *testing.T) {
	sampler := newHostNetworkSampler()
	sampler.configure("panel", 1000)
	<-sampler.changed
	sampler.configure("panel", 1000)
	if len(sampler.changed) != 0 {
		t.Fatal("renewal reset the sampling cadence")
	}
	sampler.configure("panel", 0)
	if sampler.schedule.Load() != nil || len(sampler.changed) != 1 {
		t.Fatal("panel did not disable the sampler")
	}
}
