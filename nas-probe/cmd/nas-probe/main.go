package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	probe "github.com/DeraDream/Forwardx/nas-probe"
)

type row struct {
	IP    string   `json:"ip"`
	Ms    *float64 `json:"ms"`
	Error bool     `json:"error"`
}

var client = &http.Client{Timeout: 10 * time.Second, CheckRedirect: func(req *http.Request, via []*http.Request) error { return http.ErrUseLastResponse }}

func request(method, url, token string, body []byte, result any) error {
	req, err := http.NewRequest(method, url, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("panel HTTP %d", resp.StatusCode)
	}
	if result != nil {
		return json.NewDecoder(io.LimitReader(resp.Body, 16384)).Decode(result)
	}
	return nil
}
func cycle(base, token string) error {
	var ips []string
	if err := request("GET", base+"/targets", token, nil, &ips); err != nil {
		return err
	}
	if len(ips) > 64 {
		return fmt.Errorf("too many targets")
	}
	rows := make([]row, len(ips))
	slots := make(chan struct{}, 4)
	var wg sync.WaitGroup
	for i, ip := range ips {
		slots <- struct{}{}
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer func() { <-slots }()
			r, err := probe.Ping(context.Background(), ip)
			rows[i] = row{IP: ip, Error: err != nil}
			if r.Success {
				ms := float64(r.Latency) / float64(time.Millisecond)
				rows[i].Ms = &ms
			}
		}()
	}
	wg.Wait()
	b, err := json.Marshal(rows)
	if err != nil {
		return err
	}
	return request("POST", base+"/report", token, b, nil)
}
func main() {
	base := strings.TrimRight(os.Getenv("PANEL_URL"), "/")
	u, err := url.Parse(base)
	token := os.Getenv("PROBE_TOKEN")
	if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || len(token) != 64 {
		log.Fatal("set HTTPS PANEL_URL and PROBE_TOKEN")
	}
	for {
		if err := cycle(base+"/api/nas-probe", token); err != nil {
			log.Print(err)
		}
		time.Sleep(time.Minute)
	}
}
