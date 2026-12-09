// Package probe contains the isolated NAS-side measurement primitives.
package probe

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"os/exec"
	"regexp"
	"strconv"
	"time"
)

// Result is an ICMP echo measurement, not an application or end-to-end latency.
type Result struct {
	Latency time.Duration
	Success bool
}

var pingTime = regexp.MustCompile(`(?:^|\s)time[=<]([0-9]+(?:\.[0-9]+)?)\s*ms(?:\s|$)`)

// Ping measures an IP address using the system ping utility. Only literal IPs
// are accepted so a target cannot be interpreted as an option or shell input.
func Ping(ctx context.Context, address string) (Result, error) {
	ip, err := netip.ParseAddr(address)
	if err != nil || ip.Zone() != "" {
		return Result{}, errors.New("invalid target IP address")
	}
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	output, err := exec.CommandContext(ctx, "ping", "-n", "-c", "1", "-W", "2", ip.String()).CombinedOutput()
	if ctx.Err() != nil {
		return Result{}, ctx.Err()
	}
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 {
			return Result{Success: false}, nil
		}
		return Result{}, fmt.Errorf("ping execution failed: %w", err)
	}
	return parsePing(output)
}

func parsePing(output []byte) (Result, error) {
	match := pingTime.FindSubmatch(output)
	if match == nil {
		return Result{}, errors.New("ping returned no latency")
	}
	ms, err := strconv.ParseFloat(string(match[1]), 64)
	if err != nil || ms < 0 || ms > 60000 {
		return Result{}, errors.New("invalid ping latency")
	}
	return Result{Latency: time.Duration(ms * float64(time.Millisecond)), Success: true}, nil
}
