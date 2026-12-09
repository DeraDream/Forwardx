package probe

import (
	"context"
	"testing"
	"time"
)

func TestParsePing(t *testing.T) {
	for _, tc := range []struct {
		output string
		want   time.Duration
		ok     bool
	}{
		{"64 bytes from 192.0.2.1: icmp_seq=1 ttl=64 time=12.34 ms\n", 12340 * time.Microsecond, true},
		{"64 bytes from ::1: icmp_seq=1 ttl=64 time<1 ms\n", time.Millisecond, true},
		{"100% packet loss", 0, false},
		{"time=999999 ms\n", 0, false},
	} {
		got, err := parsePing([]byte(tc.output))
		if (err == nil) != tc.ok || (tc.ok && (!got.Success || got.Latency != tc.want)) {
			t.Errorf("parsePing(%q) = %+v, %v", tc.output, got, err)
		}
	}
}

func TestRejectInvalidTarget(t *testing.T) {
	for _, target := range []string{"-c", "example.com", "127.0.0.1; echo bad", "fe80::1%eth0"} {
		if _, err := Ping(context.Background(), target); err == nil {
			t.Errorf("expected invalid target %q to fail", target)
		}
	}
}
