package api

import (
	"encoding/base64"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"sublink/models"

	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func surgeSubscriptionFixture(t *testing.T) (*gorm.DB, string) {
	t.Helper()
	cwd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "template"), 0700); err != nil {
		t.Fatal(err)
	}
	// Use the actual bundled default, not a hand-written surrogate.
	template, err := os.ReadFile(filepath.Join(cwd, "..", "template", "surge.conf"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "template", "surge.conf"), template, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(dir); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chdir(cwd); err != nil {
			t.Error(err)
		}
	})

	previous := models.DB
	t.Cleanup(func() { models.DB = previous })
	database, err := gorm.Open(sqlite.Open(filepath.Join(dir, "surge.db")), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	closeTestDatabase(t, database)
	if err := database.AutoMigrate(&models.Subcription{}, &models.Node{}, &models.SubLogs{}); err != nil {
		t.Fatal(err)
	}
	models.DB = database
	return database, dir
}

func addSurgeFixtureSubscription(t *testing.T, database *gorm.DB, name, config string) models.Subcription {
	t.Helper()
	link := "ss://" + base64.RawURLEncoding.EncodeToString([]byte("aes-128-gcm:fixture-password")) + "@192.0.2.10:443#Fixture"
	sub := models.Subcription{Name: name, Config: config, Token: "fixture-" + name, Nodes: []models.Node{{Name: "Managed Node", Link: link}}}
	if err := database.Create(&sub).Error; err != nil {
		t.Fatal(err)
	}
	return sub
}

func surgeRequestContext(rawURL string) *gin.Context {
	context, _ := gin.CreateTestContext(httptest.NewRecorder())
	context.Request = httptest.NewRequest(http.MethodGet, rawURL, nil)
	context.Request.Header.Set("X-Forwarded-Proto", "https")
	context.Request.Header.Set("X-Forwarded-Host", "public.example")
	return context
}

func TestSurgeSubscriptionUsesDefaultWhenTemplatePathIsEmpty(t *testing.T) {
	database, _ := surgeSubscriptionFixture(t)
	for index, config := range []string{`{"output_type":"surge"}`, `{"output_type":"surge","surge":""}`, `{"output_type":"surge","surge":" \t "}`} {
		sub := addSurgeFixtureSubscription(t, database, fmt.Sprintf("default-%d", index), config)
		context := surgeRequestContext("http://internal/c/?token=" + sub.Token + "&client=surge")
		context.Set("subname", sub.Name)
		response, err := buildSurgeSubscription(context)
		if err != nil {
			t.Fatalf("empty template configuration must use the default, got %v", err)
		}
		body := string(response.body)
		for _, expected := range []string{"#!MANAGED-CONFIG https://public.example/c/?client=surge&token=" + sub.Token + " interval=86400 strict=false\n", "[Proxy]", "Managed Node = ss,", "FINAL,Proxy"} {
			if !strings.Contains(body, expected) {
				t.Fatalf("generated subscription missing %q", expected)
			}
		}
		if response.nodeCount != 1 {
			t.Fatalf("node count = %d", response.nodeCount)
		}
	}
}

func TestSurgeSubscriptionKeepsExplicitCustomTemplate(t *testing.T) {
	database, dir := surgeSubscriptionFixture(t)
	path := filepath.Join(dir, "custom.conf")
	content := "# Surge custom template\n[Proxy]\n[Proxy Group]\nCustom = select,DIRECT\n[Rule]\nFINAL,Custom\n"
	if err := os.WriteFile(path, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
	sub := addSurgeFixtureSubscription(t, database, "custom", fmt.Sprintf(`{"output_type":"surge","surge":%q}`, path))
	context := surgeRequestContext("http://internal/c/?token=" + sub.Token)
	context.Set("subname", sub.Name)
	response, err := buildSurgeSubscription(context)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(response.body), "FINAL,Custom") {
		t.Fatal("explicit custom template was replaced by the default")
	}
}

func TestSurgeClientReportsTemplateFailureAsHTTPErrorAndRecovers(t *testing.T) {
	database, dir := surgeSubscriptionFixture(t)
	path := filepath.Join(dir, "missing.conf")
	sub := addSurgeFixtureSubscription(t, database, "missing", fmt.Sprintf(`{"output_type":"surge","surge":%q}`, path))
	router := gin.New()
	router.GET("/c/", GetClient)
	request := func() *httptest.ResponseRecorder {
		response := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "http://internal/c/?client=surge&token="+sub.Token, nil)
		req.Header.Set("X-Forwarded-Proto", "https")
		req.Header.Set("X-Forwarded-Host", "public.example")
		router.ServeHTTP(response, req)
		return response
	}
	failed := request()
	if failed.Code != http.StatusInternalServerError {
		t.Fatalf("template failure masqueraded as a valid subscription: HTTP %d", failed.Code)
	}
	if failed.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("failed subscription downloads must not be cached")
	}
	if !strings.Contains(failed.Body.String(), "订阅生成失败") {
		t.Fatal("missing actionable generation error")
	}
	if err := os.WriteFile(path, []byte("# Surge\n[Proxy]\n[Proxy Group]\nCustom=select,DIRECT\n[Rule]\nFINAL,Custom\n"), 0600); err != nil {
		t.Fatal(err)
	}
	recovered := request()
	if recovered.Code != http.StatusOK || !strings.Contains(recovered.Body.String(), "FINAL,Custom") {
		t.Fatalf("subscription did not recover after fixing the template: HTTP %d", recovered.Code)
	}
	if !strings.HasPrefix(recovered.Body.String(), "#!MANAGED-CONFIG https://public.example/") {
		t.Fatal("successful response needs an absolute public update URL")
	}

	// GetClient records access asynchronously; finish these writes before the
	// fixture restores the package-global database used by other tests.
	deadline := time.Now().Add(2 * time.Second)
	for {
		var current models.Subcription
		if err := database.First(&current, sub.ID).Error; err != nil {
			t.Fatal(err)
		}
		if current.AccessCount >= 2 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("subscription access writes did not finish")
		}
		time.Sleep(time.Millisecond)
	}
}

func TestSurgeManagedURLIncludesSchemeOriginAndClient(t *testing.T) {
	for _, tc := range []struct{ request, proto, host, want string }{
		{"http://internal:8080/c/?token=fixture", "https, http", "public.example, internal", "https://public.example/c/?client=surge&token=fixture"},
		{"https://direct.example/c/?token=fixture&client=surge", "", "", "https://direct.example/c/?client=surge&token=fixture"},
		{"http://direct.example/c/?token=fixture", "", "", "http://direct.example/c/?client=surge&token=fixture"},
	} {
		context, _ := gin.CreateTestContext(httptest.NewRecorder())
		context.Request = httptest.NewRequest(http.MethodGet, tc.request, nil)
		context.Request.Header.Set("X-Forwarded-Proto", tc.proto)
		context.Request.Header.Set("X-Forwarded-Host", tc.host)
		got := subscriptionClientURL(context, "surge")
		if got != tc.want {
			t.Fatalf("update URL = %q, want %q", got, tc.want)
		}
		parsed, err := url.Parse(got)
		if err != nil || !parsed.IsAbs() || parsed.Host == "" {
			t.Fatal("managed URL must be absolute")
		}
	}
}

func TestSurgeManagedHeaderIsCanonicalAndPreservesNativeOptions(t *testing.T) {
	profile := "\uFEFF#!MANAGED-CONFIG old.example/c/?token=old interval=3600 strict=true\n# reference to #!MANAGED-CONFIG stays a comment\n[Rule]\nFINAL,DIRECT\n"
	got := surgeManagedConfig(profile, "https://public.example/c/?client=surge&token=fixture")
	if !strings.HasPrefix(got, "#!MANAGED-CONFIG https://public.example/c/?client=surge&token=fixture interval=3600 strict=true\n") {
		t.Fatal("invalid managed-config header")
	}
	if strings.Contains(got, "token=old") {
		t.Fatal("imported template update token must not leak into generated subscriptions")
	}
	if !strings.Contains(got, "# reference to #!MANAGED-CONFIG stays a comment") {
		t.Fatal("ordinary comments must not be removed")
	}
	if surgeManagedConfig(got, "https://public.example/c/?client=surge&token=fixture") != got {
		t.Fatal("managed header rewriting must be idempotent")
	}
}

func TestSurgeCacheKeyTracksPublicManagedURL(t *testing.T) {
	path := filepath.Join(t.TempDir(), "surge.conf")
	if err := os.WriteFile(path, []byte("[Rule]\nFINAL,DIRECT\n"), 0600); err != nil {
		t.Fatal(err)
	}
	sub := models.Subcription{ID: 1, Config: fmt.Sprintf(`{"surge":%q}`, path)}
	first := surgeRequestContext("http://internal/c/?token=fixture-one")
	second := surgeRequestContext("http://internal/c/?token=fixture-two")
	third := surgeRequestContext("http://internal/c/?token=fixture-one")
	third.Request.Header.Set("X-Forwarded-Host", "another.example")
	keyA, okA := subscriptionCacheKey(first, sub, "surge")
	keyB, okB := subscriptionCacheKey(second, sub, "surge")
	keyC, okC := subscriptionCacheKey(third, sub, "surge")
	if !okA || !okB || !okC || keyA == keyB || keyA == keyC {
		t.Fatal("Surge cache must not reuse another token or public origin in its managed header")
	}
}
