//go:build !linux

package main

import "net"

// Standard Agent releases target Linux. Keep development builds portable.
func listenUDPReplyConn(network, address string) (net.PacketConn, error) {
	return net.ListenPacket(network, address)
}
