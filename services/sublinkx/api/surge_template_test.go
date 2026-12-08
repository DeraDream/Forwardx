package api

import "testing"

func TestSurgeTemplateDistinguishedFromLoon(t *testing.T) {
	for _, tc := range []struct{ file, content, want string }{
		{"surge.conf", "[Proxy Group]\nP = select,DIRECT\n", "surge"},
		{"custom.conf", "# Surge\n[Script]\n[MITM]\n", "surge"},
		{"custom.conf", "[URL Rewrite]\n", "surge"},
		{"surge.conf", "[Remote Rule]\n", "loon"},
		{"loon.conf", "[Proxy Group]\nP = select,DIRECT\n", "loon"},
		{"custom.conf", "policy_groups: []\n", "egern"},
	} {
		if got := detectVisualTemplateType(tc.file, tc.content); got != tc.want {
			t.Fatalf("%s: got %s, want %s", tc.file, got, tc.want)
		}
		if kind, err := validateVisualTemplate(tc.file, tc.content, tc.want); err != nil || kind != tc.want {
			t.Fatalf("%s: kind=%s err=%v", tc.file, kind, err)
		}
	}
	if _, err := validateVisualTemplate("surge.conf", "# Surge\n[Proxy Group]\n", "loon"); err == nil {
		t.Fatal("Surge must not accept requested Loon type")
	}
}
