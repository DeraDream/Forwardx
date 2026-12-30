package api

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strconv"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"sublink/models"
)

func publicationTestDB(t *testing.T) (*gorm.DB, *gin.Engine) {
	t.Helper()
	previous := models.DB
	t.Cleanup(func() { models.DB = previous })
	database, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "publication.db")), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	closeTestDatabase(t, database)
	if err := database.AutoMigrate(&models.Node{}, &models.GroupNode{}, &models.Subcription{}, &models.NodeSubscription{}); err != nil {
		t.Fatal(err)
	}
	models.DB = database
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.POST("/sync", ForwardPublicationSync)
	r.POST("/check", ForwardPublicationCheckAdoption)
	r.GET("/state", ForwardPublicationState)
	r.GET("/options", ForwardPublicationOptions)
	r.POST("/create", ForwardPublicationCreateSubscription)
	r.POST("/update", NodeUpdadte)
	r.POST("/disabled", NodeSetDisabled)
	r.DELETE("/delete", NodeDel)
	return database, r
}
func publicationJSON(t *testing.T, r *gin.Engine, path string, body interface{}) *httptest.ResponseRecorder {
	t.Helper()
	method := http.MethodGet
	var data []byte
	if body != nil {
		method = http.MethodPost
		var err error
		data, err = json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
	}
	req := httptest.NewRequest(method, path, bytes.NewReader(data))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	return w
}
func confirmPublicationForTest(t *testing.T, r *gin.Engine, input publicationSync) publicationSync {
	t.Helper()
	w := publicationJSON(t, r, "/check", input)
	if w.Code != 200 {
		t.Fatalf("confirmation preview: %d %s", w.Code, w.Body.String())
	}
	var response struct {
		Data struct {
			Adoption *ssAdoptionCandidate `json:"adoption"`
		} `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	if response.Data.Adoption == nil {
		t.Fatal("expected a legacy-node confirmation")
	}
	input.AdoptionToken = response.Data.Adoption.Token
	return input
}

func samplePublication() publicationSync {
	return publicationSync{RuleID: 42, BindingID: "12345678-1234-4234-8234-123456789012", RuleName: "香港转发", RuleKind: "chain", GroupName: "广港链", Name: "香港转发", Link: "ss://YWVzLTI1Ni1nY206cGFzcw@entry.example.com:20001#香港转发", UpdateMemberships: true, SubscriptionKeys: []string{"client:1", "raw:1"}}
}

func TestForwardPublicationUpsertMembershipAndManagedGuards(t *testing.T) {
	d, r := publicationTestDB(t)
	client := models.Subcription{Name: "客户端", Config: "{}"}
	raw := models.NodeSubscription{Name: "原始"}
	if err := d.Create(&client).Error; err != nil {
		t.Fatal(err)
	}
	if err := d.Create(&raw).Error; err != nil {
		t.Fatal(err)
	}
	manual := models.Node{Name: "手动", Link: "ss://manual"}
	d.Create(&manual)
	d.Model(&client).Association("Nodes").Append(&manual)
	in := samplePublication()
	for i := 0; i < 3; i++ {
		w := publicationJSON(t, r, "/sync", in)
		if w.Code != 200 {
			t.Fatalf("sync: %d %s", w.Code, w.Body.String())
		}
	}
	var n models.Node
	if err := d.Where("forward_binding_id = ?", in.BindingID).First(&n).Error; err != nil {
		t.Fatal(err)
	}
	originalID := n.ID
	updatedAt := n.UpdatedAt
	in.UpdateMemberships = false
	if w := publicationJSON(t, r, "/sync", in); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	d.First(&n, originalID)
	if !n.UpdatedAt.Equal(updatedAt) {
		t.Fatal("unchanged background refresh rewrote the node")
	}
	in.UpdateMemberships = true
	var count int64
	d.Model(&models.Node{}).Where("forward_binding_id = ?", in.BindingID).Count(&count)
	if count != 1 {
		t.Fatalf("duplicated nodes: %d", count)
	}
	assertSubscriptionNodeIDs(t, d, client.ID, []int{manual.ID, n.ID})
	var nr models.NodeSubscription
	d.Preload("Nodes").First(&nr, raw.ID)
	if len(nr.Nodes) != 1 || nr.Nodes[0].ID != n.ID {
		t.Fatal("raw membership missing")
	}
	// A renamed rule/changed entry updates the same node and metadata.
	in.Name = "新名称"
	in.RuleName = "新规则"
	in.Link = "ss://YWVzLTI1Ni1nY206cGFzcw@entry.example.com:30001#new"
	in.RuleID = 84
	if w := publicationJSON(t, r, "/sync", in); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	d.First(&n, originalID)
	if n.ID != originalID || n.Name != in.Name || n.Link != in.Link || *n.ForwardRuleID != 84 || n.ForwardGroupName != "广港链" {
		t.Fatalf("source metadata not synchronized: %+v", n)
	}
	w := performNodeFormRequest(r, "/update", url.Values{"id": {strconv.Itoa(n.ID)}, "name": {"手动编辑"}, "link": {in.Link}})
	if w.Code != http.StatusOK {
		t.Fatalf("managed node update failed: %d %s", w.Code, w.Body.String())
	}
	d.First(&n, originalID)
	if n.Name != "手动编辑" || n.ForwardRuleID == nil || *n.ForwardRuleID != 84 {
		t.Fatalf("managed node update lost changes or source: %+v", n)
	}
	w = performNodeFormRequest(r, "/disabled", url.Values{"id": {strconv.Itoa(n.ID)}, "disabled": {"true"}})
	if w.Code != http.StatusConflict {
		t.Fatalf("managed disable allowed: %d", w.Code)
	}
	req := httptest.NewRequest(http.MethodDelete, "/delete?id="+strconv.Itoa(n.ID), nil)
	w = httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code != http.StatusConflict {
		t.Fatal("managed deletion allowed")
	}
	if w := publicationJSON(t, r, "/sync", map[string]interface{}{"ruleId": 84, "bindingId": in.BindingID, "detach": true, "nodeId": n.ID + 1}); w.Code == 200 {
		t.Fatal("detached the wrong node")
	}
	if w := publicationJSON(t, r, "/sync", map[string]interface{}{"ruleId": 84, "bindingId": in.BindingID, "detach": true, "nodeId": n.ID}); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	d.First(&n, originalID)
	if n.ForwardRuleID != nil || n.ForwardBindingID != nil || n.Name != "手动编辑" {
		t.Fatalf("detach did not preserve node or clear source: %+v", n)
	}
	assertSubscriptionNodeIDs(t, d, client.ID, []int{manual.ID, n.ID})
	state := publicationJSON(t, r, "/state?ruleId=84&bindingId="+in.BindingID, nil)
	if state.Code != 200 || !bytes.Contains(state.Body.Bytes(), []byte(`"data":null`)) {
		t.Fatal(state.Body.String())
	}
}

func TestForwardPublicationRefreshPreservesDirectSubscriptionEditsAndStopIsScoped(t *testing.T) {
	d, r := publicationTestDB(t)
	client := models.Subcription{Name: "客户端", Config: "{}"}
	raw := models.NodeSubscription{Name: "原始"}
	d.Create(&client)
	d.Create(&raw)
	in := samplePublication()
	if w := publicationJSON(t, r, "/sync", in); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	var n models.Node
	d.Where("forward_binding_id = ?", in.BindingID).First(&n)
	// The subscription editor can remove membership; background metadata refresh
	// must not put the node back into that subscription.
	d.Model(&client).Association("Nodes").Delete(&n)
	in.UpdateMemberships = false
	in.Disabled = true
	if w := publicationJSON(t, r, "/sync", in); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	d.First(&n, n.ID)
	if !n.Disabled {
		t.Fatal("source disabled state not reflected")
	}
	var count int64
	d.Table("subcription_nodes").Where("node_id = ?", n.ID).Count(&count)
	if count != 0 {
		t.Fatal("refresh undid subscription edit")
	}
	manual := models.Node{Name: "独立节点", Link: "ss://manual"}
	d.Create(&manual)
	d.Model(&raw).Association("Nodes").Append(&manual)
	in.Remove = true
	for i := 0; i < 2; i++ {
		if w := publicationJSON(t, r, "/sync", in); w.Code != 200 {
			t.Fatal(w.Body.String())
		}
	}
	d.Unscoped().Model(&models.Node{}).Where("forward_binding_id = ?", in.BindingID).Count(&count)
	if count != 0 {
		t.Fatal("stopped node still present")
	}
	var sub models.NodeSubscription
	d.Preload("Nodes").First(&sub, raw.ID)
	if len(sub.Nodes) != 1 || sub.Nodes[0].ID != manual.ID {
		t.Fatal("stop removed unrelated nodes")
	}
}

func TestForwardPublicationInvalidTargetRollsBackAndPauseHidesOldNode(t *testing.T) {
	d, r := publicationTestDB(t)
	d.Create(&models.Subcription{Name: "客户端", Config: "{}"})
	d.Create(&models.NodeSubscription{Name: "原始"})
	in := samplePublication()
	publicationJSON(t, r, "/sync", in)
	var original models.Node
	d.Where("forward_binding_id = ?", in.BindingID).First(&original)
	in.SubscriptionKeys = []string{"client:999"}
	in.Name = "should rollback"
	if w := publicationJSON(t, r, "/sync", in); w.Code != 400 {
		t.Fatal("missing subscription accepted")
	}
	var after models.Node
	d.First(&after, original.ID)
	if after.Name != original.Name || after.Link != original.Link {
		t.Fatal("failed update changed node")
	}
	assertSubscriptionNodeIDs(t, d, 1, []int{original.ID})
	in.Pause = true
	if w := publicationJSON(t, r, "/sync", in); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	d.First(&after, original.ID)
	if !after.Disabled {
		t.Fatal("failed publication not paused")
	}
}

func TestForwardPublicationOptionsAndInlineCreateHideTokens(t *testing.T) {
	_, r := publicationTestDB(t)
	for _, kind := range []string{"client", "raw"} {
		w := publicationJSON(t, r, "/create", map[string]string{"name": "新订阅", "kind": kind})
		if w.Code != 200 {
			t.Fatal(w.Body.String())
		}
	}
	if w := publicationJSON(t, r, "/create", map[string]string{"name": "新订阅", "kind": "client"}); w.Code != 409 {
		t.Fatal("duplicate subscription name accepted")
	}
	w := publicationJSON(t, r, "/options", nil)
	if w.Code != 200 || bytes.Contains(w.Body.Bytes(), []byte("Token")) || !bytes.Contains(w.Body.Bytes(), []byte("client:1")) || !bytes.Contains(w.Body.Bytes(), []byte("raw:1")) {
		t.Fatal(w.Body.String())
	}
}
