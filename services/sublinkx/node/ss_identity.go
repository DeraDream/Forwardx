package node

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"net/netip"
	"net/url"
	"sort"
	"strconv"
	"strings"
)

// SSIdentity compares connection configurations, not labels or URI spelling.
// It intentionally retains the COMPLETE SS2022 password (including all PSKs),
// plugin options, unknown query parameters and repeated-value ordering.
// Non-SS and unrecognized/malformed links return no identity; callers retain
// their existing exact-match behavior rather than risk a false merge.
func SSIdentity(raw string) (string, error) {
	value := strings.TrimSpace(raw)
	if len(value) < 5 || !strings.EqualFold(value[:5], "ss://") {
		return "", nil
	}
	body := strings.SplitN(value[5:], "#", 2)[0]
	body, query, _ := strings.Cut(body, "?")
	at := strings.LastIndex(body, "@")
	legacy := at < 0
	if strings.ContainsAny(body, "\r\n\t") {
		return "", fmt.Errorf("SS identity: invalid control character")
	}
	if legacy {
		decoded, _, _, err := decodeSSPayload(body)
		if err != nil {
			return "", err
		}
		body = decoded
		at = strings.LastIndex(body, "@")
	}
	if at <= 0 || at == len(body)-1 {
		return "", fmt.Errorf("SS identity: invalid authority")
	}
	auth, endpoint := body[:at], body[at+1:]
	if legacy {
		var innerQuery string
		endpoint, innerQuery, _ = strings.Cut(endpoint, "?")
		if innerQuery != "" {
			if query != "" {
				return "", fmt.Errorf("SS identity: ambiguous queries")
			}
			query = innerQuery
		}
	} else {
		if strings.ContainsAny(auth, " \r\n\t") {
			return "", fmt.Errorf("SS identity: invalid userinfo")
		}
		decoded, err := url.PathUnescape(auth)
		if err != nil {
			return "", fmt.Errorf("SS identity: invalid auth escape")
		}
		auth = decoded
	}
	if !strings.Contains(auth, ":") {
		decoded, _, _, err := decodeSSPayload(auth)
		if err != nil {
			return "", err
		}
		auth = decoded
	}
	method, password, ok := strings.Cut(auth, ":")
	if !ok || method == "" || password == "" {
		return "", fmt.Errorf("SS identity: missing credentials")
	}
	for _, c := range method {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-') {
			return "", fmt.Errorf("SS identity: invalid method")
		}
	}
	// SIP002 permits an optional slash before the query, not an arbitrary path.
	endpoint = strings.TrimSuffix(endpoint, "/")
	if strings.ContainsAny(endpoint, " \r\n\t") {
		return "", fmt.Errorf("SS identity: invalid endpoint")
	}
	portText := endpoint[strings.LastIndex(endpoint, ":")+1:]
	for _, digit := range portText {
		if digit < '0' || digit > '9' {
			return "", fmt.Errorf("SS identity: invalid port")
		}
	}
	host, port, err := parseEndpoint(endpoint)
	if err != nil {
		return "", fmt.Errorf("SS identity: invalid endpoint")
	}
	if ip, parseErr := netip.ParseAddr(host); parseErr == nil {
		host = ip.String()
	} else {
		host = strings.ToLower(strings.TrimSuffix(host, "."))
	}
	params := url.Values{}
	for _, part := range strings.Split(query, "&") {
		if part == "" {
			continue
		}
		key, val, _ := strings.Cut(part, "=")
		key, err = url.QueryUnescape(key)
		if err != nil {
			return "", fmt.Errorf("SS identity: invalid query")
		}
		val, err = url.QueryUnescape(val)
		if err != nil {
			return "", fmt.Errorf("SS identity: invalid query")
		}
		params[key] = append(params[key], val)
	}
	// Encode sorts keys, but does NOT sort repeated values or plugin contents.
	keys := make([]string, 0, len(params))
	for key := range params {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	fields := []string{"ss-identity-v1", strings.ToLower(method), password, host, strconv.Itoa(port)}
	for _, key := range keys {
		fields = append(fields, key, strconv.Itoa(len(params[key])))
		fields = append(fields, params[key]...)
	}
	hash := sha256.New()
	for _, field := range fields {
		var size [8]byte
		binary.BigEndian.PutUint64(size[:], uint64(len(field)))
		hash.Write(size[:])
		hash.Write([]byte(field))
	}
	return "ss:v1:" + hex.EncodeToString(hash.Sum(nil)), nil
}
