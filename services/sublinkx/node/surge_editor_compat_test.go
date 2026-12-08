package node

import (
	"reflect"
	"strings"
	"testing"
)

func TestSurgeEditorSmartQuotedParametersAndComments(t *testing.T) {
	line := `Smart = smart,DIRECT,include-other-group="A,B",external-policy-modifier="test-url=https://example.com/a,b,tfo=true",policy-regex-filter="(HK|JP)",url=https://example.com/test // editor note`
	output, injected := injectSurgePolicyGroupLine(line, []string{"Managed Node"}, nil)
	if !injected {
		t.Fatal("Surge smart group did not receive subscription nodes")
	}
	for _, expected := range []string{
		`Smart = smart, DIRECT, Managed Node,`,
		`include-other-group="A,B"`,
		`external-policy-modifier="test-url=https://example.com/a,b,tfo=true"`,
		`policy-regex-filter="(HK|JP)"`,
		`url=https://example.com/test // editor note`,
	} {
		if !strings.Contains(output, expected) {
			t.Fatalf("missing native field %q: %s", expected, output)
		}
	}
	if isSurgeInjectableGroupType("smart") {
		t.Fatal("Surge-only smart type leaked into the helper shared with Loon")
	}
	subnet := "Network = subnet,default=DIRECT,SSID:Home=DIRECT # preserve"
	if got, injected := injectSurgePolicyGroupLine(subnet, []string{"Managed Node"}, nil); injected || got != subnet {
		t.Fatalf("subnet mappings must not receive literal members: %q", got)
	}
}

func TestSurgeNativeCSVAndInlineComments(t *testing.T) {
	input := `select,"Node,A",external-policy-modifier="tfo=true,test-url=https://x",regex=(HK,JP)`
	want := []string{"select", `"Node,A"`, `external-policy-modifier="tfo=true,test-url=https://x"`, "regex=(HK,JP)"}
	if got := splitSurgeCSV(input); !reflect.DeepEqual(got, want) {
		t.Fatalf("native CSV = %#v, want %#v", got, want)
	}
	for _, tc := range []struct{ line, content, comment string }{
		{`G = select,DIRECT,url=https://example.com/a#x # note`, `G = select,DIRECT,url=https://example.com/a#x`, "# note"},
		{`G = select,DIRECT,filter="a # b" ; note`, `G = select,DIRECT,filter="a # b"`, "; note"},
		{`G = select,DIRECT,url=https://example.com/a // note`, `G = select,DIRECT,url=https://example.com/a`, "// note"},
	} {
		content, comment := splitSurgeInlineComment(tc.line)
		if content != tc.content || comment != tc.comment {
			t.Fatalf("split %q: %q, %q", tc.line, content, comment)
		}
	}
}
