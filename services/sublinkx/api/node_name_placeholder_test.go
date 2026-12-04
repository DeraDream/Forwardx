package api

import (
	"encoding/base64"
	"net/http"
	"net/url"
	"path/filepath"
	"testing"

	"sublink/models"

	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

// The web UI keeps the suggested name out of the real input value. A save
// with name="" must continue extracting the same remark on the API side.
func TestNodeAddSavesPlaceholderRemarkWithoutFillingName(t *testing.T) {
	previous := models.DB
	t.Cleanup(func() { models.DB = previous })
	database, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "node-name-placeholder.db")), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	closeTestDatabase(t, database)
	if err := database.AutoMigrate(&models.Node{}); err != nil {
		t.Fatal(err)
	}
	models.DB = database
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.POST("/nodes/add", NodeAdd)
	ss := "ss://YWVzLTI1Ni1nY206cGFzcw==@example.com:8388"
	vmess := "vmess://" + base64.RawURLEncoding.EncodeToString([]byte(`{"v":"2","ps":"日本 VMess 🐈","add":"example.com","port":"443","id":"11111111-1111-1111-1111-111111111111","net":"tcp"}`))
	for _, tc := range []struct{ label, link, manual, want string }{
		{"encoded Unicode", ss + "#" + url.PathEscape("香港 🇭🇰 + 中转#01"), "", "香港 🇭🇰 + 中转#01"},
		{"raw comma", ss + "#香港, 中转", "", "香港, 中转"},
		{"fragment hash", ss + "#香港#01", "", "香港#01"},
		{"decode once", ss + "#Tokyo%2520Node", "", "Tokyo%20Node"},
		{"VMess ps", vmess, "", "日本 VMess 🐈"},
		{"custom override", ss + "#链接备注", "我的自定义名称", "我的自定义名称"},
		{"missing remark retains original API fallback", ss, "", "example.com:8388"},
	} {
		t.Run(tc.label, func(t *testing.T) {
			// Name inference is tested on a fresh node. Equivalent SS links
			// with different remarks are intentionally reused by SS deduplication.
			if err := database.Where("1 = 1").Unscoped().Delete(&models.Node{}).Error; err != nil {
				t.Fatal(err)
			}
			response := performNodeFormRequest(router, "/nodes/add", url.Values{"link": {tc.link}, "name": {tc.manual}})
			if response.Code != http.StatusOK {
				t.Fatalf("save failed: %d %s", response.Code, response.Body.String())
			}
			var saved models.Node
			if err := database.Order("id DESC").First(&saved).Error; err != nil {
				t.Fatal(err)
			}
			if saved.Name != tc.want {
				t.Fatalf("saved name=%q, want %q", saved.Name, tc.want)
			}
			if saved.Link != tc.link {
				t.Fatal("name suggestion changed the original node URI")
			}
		})
	}
}
