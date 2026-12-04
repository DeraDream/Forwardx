package node

import (
	"encoding/base64"
	"net/url"
	"strings"
	"testing"
)

func identitySS(method, password, endpoint string) string {
	return "ss://" + base64.RawURLEncoding.EncodeToString([]byte(method+":"+password)) + "@" + endpoint
}
func requireSSIdentity(t *testing.T, link string) string {
	t.Helper()
	value, err := SSIdentity(link)
	if err != nil || value == "" {
		t.Fatalf("valid fixture identity unavailable: %v", err)
	}
	return value
}

func TestSSIdentityEquivalentEncodingsAndLabels(t *testing.T) {
	method, password, endpoint := "aes-256-gcm", "pa:ss+%", "example.com:8388"
	expected := requireSSIdentity(t, identitySS(method, password, endpoint))
	for name, link := range map[string]string{
		"raw userinfo":       "ss://aes-256-gcm:pa%3Ass%2B%25@EXAMPLE.COM:08388/#other",
		"standard padded":    "ss://" + base64.StdEncoding.EncodeToString([]byte(method+":"+password)) + "@example.com:8388#中文",
		"standard raw":       "ss://" + base64.RawStdEncoding.EncodeToString([]byte(method+":"+password)) + "@example.com:8388",
		"URL padded":         "ss://" + base64.URLEncoding.EncodeToString([]byte(method+":"+password)) + "@example.com:8388#%E9%A6%99%E6%B8%AF",
		"legacy full":        "ss://" + base64.StdEncoding.EncodeToString([]byte(method+":"+password+"@example.com:8388")) + "#legacy",
		"legacy URL full":    "ss://" + base64.RawURLEncoding.EncodeToString([]byte(method+":"+password+"@example.com:8388")),
		"escaped auth":       "ss://" + url.PathEscape(base64.StdEncoding.EncodeToString([]byte(method+":"+password))) + "@example.com:8388",
		"DNS trailing dot":   identitySS(method, password, "EXAMPLE.COM.:8388"),
		"ignored bad remark": identitySS(method, password, endpoint) + "#bad%remark",
	} {
		t.Run(name, func(t *testing.T) {
			if actual := requireSSIdentity(t, link); actual != expected {
				t.Fatal("equivalent SS connection not recognized")
			}
		})
	}
}
func TestSSIdentityPreservesEveryConnectionParameter(t *testing.T) {
	base := identitySS("aes-256-gcm", "password", "example.com:8388")
	for name, link := range map[string]string{
		"password case":     identitySS("aes-256-gcm", "Password", "example.com:8388"),
		"password spaces":   identitySS("aes-256-gcm", "password ", "example.com:8388"),
		"method":            identitySS("aes-128-gcm", "password", "example.com:8388"),
		"port":              identitySS("aes-256-gcm", "password", "example.com:8389"),
		"host":              identitySS("aes-256-gcm", "password", "other.example.com:8388"),
		"plugin":            base + "?plugin=obfs-local%3Bobfs%3Dhttp",
		"unknown parameter": base + "?unknown=1",
	} {
		t.Run(name, func(t *testing.T) {
			if requireSSIdentity(t, link) == requireSSIdentity(t, base) {
				t.Fatal("different connection was merged")
			}
		})
	}
	a := base + "?plugin=v2ray-plugin%3Btls%3Bhost%3Dcdn.example.com&x=a%20b#A"
	b := base + "/?x=a+b&plugin=v2ray-plugin;tls;host=cdn.example.com#B"
	if requireSSIdentity(t, a) != requireSSIdentity(t, b) {
		t.Fatal("query order or equivalent escaping changed identity")
	}
	if requireSSIdentity(t, base+"?x=1&x=2") == requireSSIdentity(t, base+"?x=2&x=1") {
		t.Fatal("repeated parameter order was discarded")
	}
	if requireSSIdentity(t, base+"?plugin=x;host=A") == requireSSIdentity(t, base+"?plugin=x;host=B") {
		t.Fatal("plugin parameter was discarded")
	}
}
func TestSS2022IdentityNeverTruncatesPSKChain(t *testing.T) {
	a := identitySS("2022-blake3-aes-128-gcm", "serverA:userKey", "example.com:443")
	b := identitySS("2022-blake3-aes-128-gcm", "serverB:userKey", "example.com:443")
	c := identitySS("2022-blake3-aes-128-gcm", "userKey", "example.com:443")
	if requireSSIdentity(t, a) == requireSSIdentity(t, b) || requireSSIdentity(t, a) == requireSSIdentity(t, c) {
		t.Fatal("SS2022 identity truncated the complete password")
	}
	legacy := "ss://" + base64.StdEncoding.EncodeToString([]byte("2022-blake3-aes-128-gcm:serverA:userKey@example.com:443"))
	if requireSSIdentity(t, a) != requireSSIdentity(t, legacy) {
		t.Fatal("SS2022 legacy spelling not recognized")
	}
}
func TestSSIdentityConservativePercentAndIPAddressHandling(t *testing.T) {
	a := identitySS("aes-256-gcm", "p%3Ass", "example.com:8388")
	b := identitySS("aes-256-gcm", "p:ss", "example.com:8388")
	if requireSSIdentity(t, a) == requireSSIdentity(t, b) {
		t.Fatal("password was decoded twice")
	}
	if requireSSIdentity(t, identitySS("aes-256-gcm", "\xff", "example.com:8388")) == requireSSIdentity(t, identitySS("aes-256-gcm", "\xfe", "example.com:8388")) {
		t.Fatal("binary passwords were lossy-normalized")
	}
	v6a := identitySS("aes-256-gcm", "p", "[2001:0DB8:0000:0000:0000:0000:0000:0001]:443")
	v6b := identitySS("aes-256-gcm", "p", "[2001:db8::1]:443")
	if requireSSIdentity(t, v6a) != requireSSIdentity(t, v6b) {
		t.Fatal("IPv6 representations were not normalized")
	}
	if requireSSIdentity(t, identitySS("aes-256-gcm", "p", "[::ffff:192.0.2.1]:443")) == requireSSIdentity(t, identitySS("aes-256-gcm", "p", "192.0.2.1:443")) {
		t.Fatal("different address families were conflated")
	}
	for _, link := range []string{"vless://id@example.com:443#name", "ssr://example", "vmess://example", "ss2022://example"} {
		value, err := SSIdentity(link)
		if value != "" || err != nil {
			t.Fatal("other protocol unexpectedly normalized")
		}
	}
	for _, link := range []string{"ss://invalid", identitySS("aes-256-gcm", "p", "example.com:+443"), identitySS("aes-256-gcm", "p", " example.com:443"), identitySS("aes-256-gcm", "p", "example.com:0"), identitySS("aes-256-gcm", "p", "example.com:443/path"), identitySS("aes-256-gcm", "p", "example.com:443") + "?x=%GG"} {
		value, err := SSIdentity(link)
		if value != "" || err == nil {
			t.Fatal("unreliable URI acquired an identity")
		}
		if strings.Contains(err.Error(), "ss://") {
			t.Fatal("identity error disclosed a URI")
		}
	}
}
