//go:build linux && !iptablesonly

package main

import (
	"bytes"
	"errors"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestUDPReplyPacketInfoAndSessionIdentity(t *testing.T) {
	peer := &net.UDPAddr{IP: net.ParseIP("192.0.2.5"), Port: 45000}
	for _, tc := range []struct {
		name  string
		oob   []byte
		ip    string
		scope int
	}{
		{"IPv4 unicast not broadcast", unix.PktInfo4(&unix.Inet4Pktinfo{Ifindex: 3, Spec_dst: [4]byte{203, 0, 113, 10}, Addr: [4]byte{203, 0, 113, 255}}), "203.0.113.10", 0},
		{"IPv6", unix.PktInfo6(&unix.Inet6Pktinfo{Addr: netip.MustParseAddr("2001:db8::10").As16(), Ifindex: 3}), "2001:db8::10", 0},
		{"mapped IPv4", unix.PktInfo6(&unix.Inet6Pktinfo{Addr: netip.MustParseAddr("::ffff:203.0.113.10").As16()}), "203.0.113.10", 0},
		{"link local scope", unix.PktInfo6(&unix.Inet6Pktinfo{Addr: netip.MustParseAddr("fe80::10").As16(), Ifindex: 3}), "fe80::10", 3},
	} {
		t.Run(tc.name, func(t *testing.T) {
			addr, err := parseUDPReplyAddr(peer, tc.oob)
			if err != nil {
				t.Fatal(err)
			}
			if addr.localIP.String() != tc.ip || addr.ifIndex != tc.scope {
				t.Fatalf("unexpected reply metadata: %+v", addr)
			}
			other := *addr
			other.localIP = netip.MustParseAddr("203.0.113.11")
			if udpReplySessionKey(addr) == udpReplySessionKey(&other) {
				t.Fatal("different local destinations share a session")
			}
		})
	}
	for _, oob := range [][]byte{nil, {1, 2, 3}, unix.PktInfo4(&unix.Inet4Pktinfo{})[:8]} {
		if _, err := parseUDPReplyAddr(peer, oob); err == nil {
			t.Fatal("accepted missing/truncated packet info")
		}
	}
	if udpReplySessionKey(peer) != peer.String() {
		t.Fatal("plain UDP address fallback changed")
	}
}

// All of 127/8 routes locally on Linux. No public IPs, firewall changes or root
// privileges are needed to reproduce wildcard replies choosing the wrong IP.
func TestProtocolGuardUDPMultiIPReplySource(t *testing.T) {
	for _, tc := range []struct {
		name, network, listen string
		entries               []string
	}{
		{"IPv4 wildcard", "udp4", "0.0.0.0:0", []string{"127.0.0.1", "127.0.0.2"}},
		{"dual stack", "udp", "[::]:0", []string{"127.0.0.1", "127.0.0.2", "::1"}},
		{"explicit IPv4", "udp4", "127.0.0.2:0", []string{"127.0.0.2"}},
		{"explicit IPv6", "udp6", "[::1]:0", []string{"::1"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			backend, err := net.ListenPacket("udp4", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			defer backend.Close()
			backendDone := make(chan struct{})
			go func() {
				defer close(backendDone)
				buf := make([]byte, 2048)
				for {
					n, peer, err := backend.ReadFrom(buf)
					if err != nil {
						return
					}
					_, _ = backend.WriteTo(append([]byte(peer.String()+"|"), buf[:n]...), peer)
				}
			}()
			t.Cleanup(func() { backend.Close(); <-backendDone })
			wrapped, err := listenUDPReplyConn(tc.network, tc.listen)
			if err != nil {
				if strings.Contains(tc.listen, "::") && (errors.Is(err, unix.EAFNOSUPPORT) || errors.Is(err, unix.EADDRNOTAVAIL) || errors.Is(err, unix.EPROTONOSUPPORT)) {
					t.Skipf("IPv6 unavailable: %v", err)
				}
				t.Fatal(err)
			}
			server := newProtocolGuardServer(guardRule{RuleID: 9001, Protocol: "udp", TargetIP: "127.0.0.1", TargetPort: backend.LocalAddr().(*net.UDPAddr).Port})
			server.udpConn = wrapped
			done := make(chan struct{})
			go func() { defer close(done); server.serveUDP() }()
			defer func() {
				server.close()
				select {
				case <-done:
				case <-time.After(3 * time.Second):
					t.Error("Guard receive loop leaked")
				}
			}()
			clients := map[bool]*net.UDPConn{}
			for _, entry := range tc.entries {
				v4 := net.ParseIP(entry).To4() != nil
				if clients[v4] != nil {
					continue
				}
				network, host := "udp6", "::1"
				if v4 {
					network, host = "udp4", "127.0.0.1"
				}
				client, err := net.ListenUDP(network, &net.UDPAddr{IP: net.ParseIP(host)})
				if err != nil {
					t.Fatal(err)
				}
				clients[v4] = client
				defer client.Close()
			}
			sessions := map[string]string{}
			port := wrapped.LocalAddr().(*net.UDPAddr).Port
			for round := 0; round < 3; round++ {
				// Send to all addresses from the SAME source socket before reading replies.
				for _, entry := range tc.entries {
					client := clients[net.ParseIP(entry).To4() != nil]
					client.SetDeadline(time.Now().Add(3 * time.Second))
					if _, err := client.WriteToUDP([]byte(entry+"/"+strconv.Itoa(round)), &net.UDPAddr{IP: net.ParseIP(entry), Port: port}); err != nil {
						t.Fatal(err)
					}
				}
				seen := map[string]bool{}
				for _, entry := range tc.entries {
					buf := make([]byte, 2048)
					n, source, err := clients[net.ParseIP(entry).To4() != nil].ReadFromUDP(buf)
					if err != nil {
						t.Fatal(err)
					}
					parts := bytes.SplitN(buf[:n], []byte("|"), 2)
					if len(parts) != 2 {
						t.Fatalf("bad reply %q", buf[:n])
					}
					address, _, ok := strings.Cut(string(parts[1]), "/")
					if !ok || address != source.IP.String() || source.Port != port || seen[address] {
						t.Fatalf("wrong source or duplicate: %s %q", source, parts[1])
					}
					seen[address] = true
					upstream := string(parts[0])
					if previous := sessions[address]; previous != "" && previous != upstream {
						t.Fatal("session was not reused")
					}
					for other, previous := range sessions {
						if other != address && previous == upstream {
							t.Fatal("different entry IPs shared a backend session")
						}
					}
					sessions[address] = upstream
				}
			}
		})
	}
}
