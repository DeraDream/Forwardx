package main

import (
	"net"
	"net/netip"
	"strconv"
)

// Carry the packet's local destination with the peer. The same client socket
// can contact multiple IPs of one wildcard listener concurrently.
type udpReplyAddr struct {
	net.Addr
	localIP netip.Addr
	ifIndex int
}

func udpReplySessionKey(addr net.Addr) string {
	if reply, ok := addr.(*udpReplyAddr); ok {
		return reply.Addr.String() + "@" + reply.localIP.String() + "%" + strconv.Itoa(reply.ifIndex)
	}
	return addr.String()
}
