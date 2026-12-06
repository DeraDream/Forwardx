package main

import "testing"

func TestLandingFirewallCountersAddIPv6OnlyForHY2(t *testing.T) {
	v4 := []byte(`Chain INPUT (policy ACCEPT 0 packets, 0 bytes)
      2     240            udp  --  * *  0.0.0.0/0  0.0.0.0/0  udp dpt:39881 /* fwx-landing-37:in hy2 */
      3     540            udp  --  * *  0.0.0.0/0  0.0.0.0/0  udp spt:39881 /* fwx-landing-37:out hy2 */
      6     360 CONNMARK   tcp  --  * *  0.0.0.0/0  0.0.0.0/0  /* fwx-landing-14:conn */
      2     826 CONNMARK   tcp  --  * *  0.0.0.0/0  0.0.0.0/0  /* fwx-landing-14:in */
     99    9999            udp                                  /* fwx-landing-37:allow */`)
	v6 := []byte(`      3     390            udp  --  * *  ::/0  ::/0  udp dpt:39881 /* fwx-landing-37:in hy2 */
      4     940            udp  --  * *  ::/0  ::/0  udp spt:39881 /* fwx-landing-37:out hy2 */
      7    9100 CONNMARK   tcp  --  * *  ::/0  ::/0  /* fwx-landing-14:out */`)
	got := map[int]trafficCounters{}
	appendLandingIptablesCounters(got, v4, false)
	appendLandingIptablesCounters(got, v6, true)
	if len(got) != 2 || got[37] != (trafficCounters{In: 630, Out: 1480}) || got[14] != (trafficCounters{In: 826, Connections: 6}) {
		t.Fatalf("unexpected landing counters: %+v", got)
	}
}
