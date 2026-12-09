package main

import "testing"

func TestEndpointPingRejectsUnsafeBatch(t *testing.T) {
	for _, raw := range []string{
		`{}`, `{"id":"bad","ips":["1.1.1.1"]}`,
		`{"id":"12345678-1234-1234-1234-123456789012","ips":["127.0.0.1"]}`,
		`{"id":"12345678-1234-1234-1234-123456789012","ips":["192.168.1.1"]}`,
		`{"id":"12345678-1234-1234-1234-123456789012","ips":["example.com"]}`,
	} {
		startEndpointPing(Config{}, []byte(raw))
		if len(endpointPingBusy) != 0 {
			t.Fatalf("unsafe task accepted: %s", raw)
		}
	}
}
