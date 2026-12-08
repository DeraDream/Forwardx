package node

import (
	"strings"
	"testing"
)

func TestBuiltinSurgeSubscriptionTemplate(t *testing.T) {
	path := "../template/surge.conf"
	output, err := EncodeSurge([]string{testSSLink("Managed Surge Node")}, SqlConfig{Surge: path})
	if err != nil {
		t.Fatal(err)
	}
	for _, expected := range []string{"# Surge", "[Proxy]", "[Proxy Group]", "Managed Surge Node", "FINAL,Proxy", "url=http://www.gstatic.com/generate_204"} {
		if !strings.Contains(output, expected) {
			t.Fatalf("built-in Surge subscription missing %q:\n%s", expected, output)
		}
	}
	for _, line := range strings.Split(output, "\n") {
		if strings.HasPrefix(line, "Proxy = ") || strings.HasPrefix(line, "Auto = ") {
			if !strings.Contains(line, "Managed Surge Node") {
				t.Fatalf("built-in group has not received subscription nodes: %s", line)
			}
		}
	}
}
