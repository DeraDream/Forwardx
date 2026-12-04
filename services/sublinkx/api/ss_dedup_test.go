package api

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/gin-gonic/gin"
	"sublink/models"
)

func dedupSS(password, endpoint, remark string) string {
	return "ss://" + base64.RawURLEncoding.EncodeToString([]byte("aes-256-gcm:"+password)) + "@" + endpoint + "#" + url.PathEscape(remark)
}
func registerDedupRoutes(r *gin.Engine) { r.POST("/add", NodeAdd); r.POST("/import", NodeImport) }

func TestSSManualAddReusesLegacyNodeAndPreservesNameGroupsSubscriptions(t *testing.T) {
	d, r := publicationTestDB(t)
	registerDedupRoutes(r)
	old := models.Node{Name: "历史名称", Link: "ss://" + base64.StdEncoding.EncodeToString([]byte("aes-256-gcm:pass@ENTRY.EXAMPLE.COM:20001")) + "#old"}
	d.Create(&old)
	d.Exec("UPDATE nodes SET ss_fingerprint=NULL WHERE id=?", old.ID)
	first := models.Subcription{Name: "旧订阅", Config: "{}"}
	second := models.Subcription{Name: "新订阅", Config: "{}"}
	d.Create(&first)
	d.Create(&second)
	d.Model(&first).Association("Nodes").Append(&old)
	d.Model(&first).Update("node_order", strconv.Itoa(old.ID))
	originalGroup := models.GroupNode{Name: "旧分组"}
	d.Create(&originalGroup)
	d.Model(&old).Association("GroupNodes").Append(&originalGroup)
	w := performNodeFormRequest(r, "/add", url.Values{"name": {"新备注不覆盖旧名称"}, "link": {dedupSS("pass", "entry.example.com:20001", "不同备注")}, "group": {"新分组"}, "subscription_ids": {strconv.Itoa(second.ID)}})
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	var result struct {
		Data models.Node `json:"data"`
	}
	json.Unmarshal(w.Body.Bytes(), &result)
	if result.Data.ID != old.ID || !result.Data.Reused || result.Data.Name != old.Name {
		t.Fatalf("existing node not reused: %s", w.Body.String())
	}
	var count int64
	d.Model(&models.Node{}).Count(&count)
	if count != 1 {
		t.Fatal("duplicate inserted")
	}
	var actual models.Node
	d.Preload("GroupNodes").First(&actual, old.ID)
	if actual.Link != old.Link || len(actual.GroupNodes) != 2 || actual.SSFingerprint == nil {
		t.Fatal("legacy node changed or index/group missing")
	}
	assertSubscriptionNodeIDs(t, d, first.ID, []int{old.ID})
	assertSubscriptionNodeIDs(t, d, second.ID, []int{old.ID})
	// An empty destination selection must not unsubscribe an already existing node.
	w = performNodeFormRequest(r, "/add", url.Values{"name": {"again"}, "link": {dedupSS("pass", "entry.example.com:20001", "again")}, "subscription_ids": {""}})
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	assertSubscriptionNodeIDs(t, d, first.ID, []int{old.ID})
	assertSubscriptionNodeIDs(t, d, second.ID, []int{old.ID})
}

func TestSSPublicationAdoptsLegacyIDAndRetainsMembershipsAcrossLostAcknowledgement(t *testing.T) {
	d, r := publicationTestDB(t)
	registerDedupRoutes(r)
	wanted := models.Subcription{Name: "新订阅", Config: "{}"}
	previous := models.Subcription{Name: "历史订阅", Config: "{}"}
	raw := models.NodeSubscription{Name: "原始"}
	d.Create(&wanted)
	d.Create(&previous)
	d.Create(&raw)
	before := models.Node{Name: "前", Link: "vless://before"}
	old := models.Node{Name: "手动节点名称", Link: dedupSS("pass", "ENTRY.EXAMPLE.COM:20001", "old")}
	after := models.Node{Name: "后", Link: "vless://after"}
	d.Create(&before)
	d.Create(&old)
	d.Create(&after)
	group := models.GroupNode{Name: "历史分组"}
	d.Create(&group)
	d.Model(&old).Association("GroupNodes").Append(&group)
	d.Model(&previous).Association("Nodes").Append([]models.Node{before, old, after})
	d.Model(&previous).Update("node_order", fmt.Sprintf("%d,%d,%d", before.ID, old.ID, after.ID))
	in := samplePublication()
	in.InitialPublish = true
	in.PreserveExistingName = true
	in = confirmPublicationForTest(t, r, in)
	for i := 0; i < 2; i++ {
		if i > 0 {
			in.AdoptionToken = ""
		} // Already-owned lost-ack replay needs no new consent.
		w := publicationJSON(t, r, "/sync", in)
		if w.Code != 200 {
			t.Fatal(w.Body.String())
		}
		var result struct {
			Data struct {
				NodeID  int      `json:"nodeId"`
				Adopted bool     `json:"adopted"`
				Name    string   `json:"name"`
				Keys    []string `json:"subscriptionKeys"`
			} `json:"data"`
		}
		json.Unmarshal(w.Body.Bytes(), &result)
		if result.Data.NodeID != old.ID || !result.Data.Adopted || result.Data.Name != old.Name {
			t.Fatalf("legacy adoption/replay failed: %s", w.Body.String())
		}
		assertSubscriptionNodeIDs(t, d, previous.ID, []int{before.ID, old.ID, after.ID})
		assertSubscriptionNodeIDs(t, d, wanted.ID, []int{old.ID})
	}
	var adopted models.Node
	d.Preload("GroupNodes").First(&adopted, old.ID)
	if len(adopted.GroupNodes) != 1 || adopted.GroupNodes[0].ID != group.ID {
		t.Fatal("publication adoption lost historical groups")
	}
	if adopted.Name != old.Name || *models.SSFingerprint(adopted.Link) != *models.SSFingerprint(old.Link) || !adopted.CreatedAt.Equal(old.CreatedAt) || adopted.ForwardRuleID == nil || *adopted.ForwardRuleID != 42 {
		t.Fatal("adoption replaced historical node data")
	}
	// After acknowledgement, normal explicit edits can change name/memberships.
	in.InitialPublish = false
	in.PreserveExistingName = false
	in.Name = "自定义发布名称"
	if w := publicationJSON(t, r, "/sync", in); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	assertSubscriptionNodeIDs(t, d, previous.ID, []int{before.ID, after.ID})
	w := performNodeFormRequest(r, "/add", url.Values{"name": {"再粘贴"}, "link": {dedupSS("pass", "entry.example.com:20001", "another")}})
	var result struct {
		Data models.Node `json:"data"`
	}
	json.Unmarshal(w.Body.Bytes(), &result)
	if w.Code != 200 || result.Data.ID != old.ID || !result.Data.Reused || result.Data.ForwardRuleID == nil {
		t.Fatal("manual paste duplicated a published node")
	}
	var count int64
	d.Model(&models.Node{}).Where("ss_fingerprint = ?", *models.SSFingerprint(in.Link)).Count(&count)
	if count != 1 {
		t.Fatal("semantic duplicate remains after publication")
	}
}

func TestSSConflictsNeverCreateOrStealNodes(t *testing.T) {
	d, r := publicationTestDB(t)
	registerDedupRoutes(r)
	d.Create(&models.Subcription{Name: "客户端", Config: "{}"})
	d.Create(&models.NodeSubscription{Name: "原始"})
	in := samplePublication()
	publicationJSON(t, r, "/sync", in)
	other := in
	other.RuleID = 43
	other.BindingID = "22345678-1234-4234-8234-123456789012"
	if w := publicationJSON(t, r, "/sync", other); w.Code != 409 {
		t.Fatalf("bound node stolen: %d %s", w.Code, w.Body.String())
	}
	var bound models.Node
	d.Where("forward_binding_id = ?", in.BindingID).First(&bound)
	if *bound.ForwardRuleID != 42 {
		t.Fatal("source ownership changed")
	}
	second := models.Node{Name: "另一个节点", Link: dedupSS("different", "entry.example.com:20002", "other")}
	d.Create(&second)
	changed := in
	changed.Link = second.Link
	if w := publicationJSON(t, r, "/sync", changed); w.Code != 409 {
		t.Fatal("source update introduced a duplicate")
	}
	var original models.Node
	d.First(&original, bound.ID)
	if original.Link != bound.Link {
		t.Fatal("failed conflict changed original node")
	}
	legacyA := models.Node{Name: "重复A", Link: dedupSS("legacy", "legacy.example.com:443", "A")}
	legacyB := models.Node{Name: "重复B", Link: dedupSS("legacy", "LEGACY.EXAMPLE.COM:443", "B")}
	d.Create(&legacyA)
	d.Create(&legacyB)
	request := url.Values{"name": {"第三个"}, "link": {dedupSS("legacy", "legacy.example.com:443", "C")}}
	if w := performNodeFormRequest(r, "/add", request); w.Code != 409 {
		t.Fatal("ambiguous legacy duplicates accepted")
	}
	other.Link = request.Get("link")
	if w := publicationJSON(t, r, "/sync", other); w.Code != 409 {
		t.Fatal("ambiguous legacy duplicates automatically adopted")
	}
	var count int64
	d.Model(&models.Node{}).Count(&count)
	if count != 4 {
		t.Fatalf("conflict changed node count: %d", count)
	}
}

func TestSSImportDeduplicatesWithinBatchAndAgainstHistoryOnlyForSS(t *testing.T) {
	d, r := publicationTestDB(t)
	registerDedupRoutes(r)
	original := models.Node{Name: "原节点", Link: dedupSS("pass", "entry.example.com:20001", "A")}
	d.Create(&original)
	entries := []nodeTransferNode{{Name: "新备注", Link: dedupSS("pass", "ENTRY.EXAMPLE.COM:20001", "B")}, {Name: "新SS", Link: dedupSS("new", "entry.example.com:20001", "C")}, {Name: "同配置另一备注", Link: dedupSS("new", "entry.example.com:20001", "D")}, {Name: "VLESS A", Link: "vless://id@example.com:443#A"}, {Name: "VLESS B", Link: "vless://id@example.com:443#B"}}
	payload, _ := json.Marshal(nodeTransferFile{Version: 1, Nodes: entries})
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, _ := writer.CreateFormFile("file", "nodes.json")
	part.Write(payload)
	writer.Close()
	req := httptest.NewRequest(http.MethodPost, "/import", &body)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	var response struct {
		Data struct {
			Created int `json:"created"`
			Skipped int `json:"skipped"`
		} `json:"data"`
	}
	json.Unmarshal(w.Body.Bytes(), &response)
	if response.Data.Created != 3 || response.Data.Skipped != 2 {
		t.Fatalf("import dedupe counts wrong: %s", w.Body.String())
	}
	var count int64
	d.Model(&models.Node{}).Count(&count)
	if count != 4 {
		t.Fatal("import inserted duplicates or merged non-SS nodes")
	}
}

func TestSSManualEditCannotIntroduceDuplicatesAndClearsIdentityOnProtocolChange(t *testing.T) {
	d, r := publicationTestDB(t)
	registerDedupRoutes(r)
	a := models.Node{Name: "A", Link: dedupSS("a", "example.com:443", "A")}
	b := models.Node{Name: "B", Link: dedupSS("b", "example.com:443", "B")}
	d.Create(&a)
	d.Create(&b)
	w := performNodeFormRequest(r, "/update", url.Values{"id": {strconv.Itoa(b.ID)}, "name": {"B"}, "link": {a.Link}})
	if w.Code != 409 {
		t.Fatal("manual edit created semantic duplicate")
	}
	legacy := models.Node{Name: "历史重复", Link: dedupSS("a", "example.com:443", "legacy")}
	d.Create(&legacy)
	unchanged := performNodeFormRequest(r, "/update", url.Values{"id": {strconv.Itoa(legacy.ID)}, "name": {"仅改备注"}, "link": {legacy.Link}})
	if unchanged.Code != 200 {
		t.Fatal("metadata edit of an existing legacy duplicate was unnecessarily blocked")
	}
	var row models.Node
	d.First(&row, b.ID)
	if row.Link != b.Link {
		t.Fatal("failed edit mutated node")
	}
	w = performNodeFormRequest(r, "/update", url.Values{"id": {strconv.Itoa(b.ID)}, "name": {"B renamed"}, "link": {b.Link}})
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	w = performNodeFormRequest(r, "/update", url.Values{"id": {strconv.Itoa(b.ID)}, "name": {"now VLESS"}, "link": {"vless://id@example.com:443#B"}})
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	d.First(&row, b.ID)
	if row.SSFingerprint != nil {
		t.Fatal("old SS identity survived a protocol change")
	}
}

func TestSS2022ManualReuseKeepsCompletePasswordIdentity(t *testing.T) {
	d, r := publicationTestDB(t)
	registerDedupRoutes(r)
	method := "2022-blake3-aes-128-gcm"
	link := func(password, remark string) string {
		return "ss://" + base64.RawURLEncoding.EncodeToString([]byte(method+":"+password)) + "@example.com:443#" + remark
	}
	old := models.Node{Name: "2022 旧节点", Link: link("serverA:userKey", "old")}
	d.Create(&old)
	legacy := "ss://" + base64.StdEncoding.EncodeToString([]byte(method+":serverA:userKey@example.com:443")) + "#new"
	w := performNodeFormRequest(r, "/add", url.Values{"name": {"新备注"}, "link": {legacy}})
	var result struct {
		Data models.Node `json:"data"`
	}
	json.Unmarshal(w.Body.Bytes(), &result)
	if w.Code != 200 || result.Data.ID != old.ID || !result.Data.Reused {
		t.Fatal("SS2022 equivalent encoding not reused")
	}
	w = performNodeFormRequest(r, "/add", url.Values{"name": {"不同服务端密钥"}, "link": {link("serverB:userKey", "other")}})
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	var count int64
	d.Model(&models.Node{}).Count(&count)
	if count != 2 {
		t.Fatal("SS2022 server PSK was incorrectly ignored")
	}
}

func TestSSAdoptionLongHistoricalNameRequiresExplicitOverrideWithoutMutatingHistory(t *testing.T) {
	d, r := publicationTestDB(t)
	d.Create(&models.Subcription{Name: "客户端", Config: "{}"})
	d.Create(&models.NodeSubscription{Name: "原始"})
	old := models.Node{Name: strings.Repeat("猫", 129), Link: dedupSS("pass", "entry.example.com:20001", "old")}
	d.Create(&old)
	in := samplePublication()
	in.InitialPublish = true
	in.PreserveExistingName = true
	w := publicationJSON(t, r, "/sync", in)
	if w.Code != 409 || !bytes.Contains(w.Body.Bytes(), []byte("name_limit")) {
		t.Fatal("long historical name was silently overwritten")
	}
	var n models.Node
	d.First(&n, old.ID)
	if n.ForwardRuleID != nil || n.Name != old.Name {
		t.Fatal("failed adoption mutated history")
	}
	in.PreserveExistingName = false
	in.Name = "明确指定的新名称"
	in = confirmPublicationForTest(t, r, in)
	w = publicationJSON(t, r, "/sync", in)
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	d.First(&n, old.ID)
	if n.Name != in.Name || n.ForwardRuleID == nil {
		t.Fatal("explicit name override did not adopt original ID")
	}
}

func TestSSIndexBackfillPreservesLegacyDuplicatesAndDoesNotRewriteNodeMetadata(t *testing.T) {
	d, r := publicationTestDB(t)
	var first models.Node
	for i := 0; i < 205; i++ {
		n := models.Node{Name: fmt.Sprint(i), Link: dedupSS("same-password", "example.com:443", fmt.Sprint(i))}
		if err := d.Create(&n).Error; err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			first = n
		}
	}
	bad := models.Node{Name: "未解析", Link: "ss://invalid"}
	other := models.Node{Name: "其他协议", Link: "vless://id@example.com:443"}
	d.Create(&bad)
	d.Create(&other)
	d.Exec("UPDATE nodes SET ss_fingerprint=NULL")
	if err := models.BackfillSSNodeFingerprints(); err != nil {
		t.Fatal(err)
	}
	var total, indexed int64
	d.Model(&models.Node{}).Count(&total)
	d.Model(&models.Node{}).Where("ss_fingerprint <> ''").Count(&indexed)
	if total != 207 || indexed != 205 {
		t.Fatal("backfill removed duplicates or missed a batch")
	}
	var n models.Node
	d.First(&n, first.ID)
	if n.Name != first.Name || n.Link != first.Link || !n.UpdatedAt.Equal(first.UpdatedAt) {
		t.Fatal("index backfill changed historical metadata")
	}
	r.GET("/get", NodeGet)
	w := publicationJSON(t, r, "/get?all=1", nil)
	if w.Code != 200 || bytes.Contains(w.Body.Bytes(), []byte("ss:v1:")) || bytes.Contains(w.Body.Bytes(), []byte("SSFingerprint")) {
		t.Fatal("internal identity was exposed")
	}
}

func TestSSLegacySchemaUpgradeRetainsExistingRowsAndAmbiguity(t *testing.T) {
	d, r := publicationTestDB(t)
	registerDedupRoutes(r)
	if err := d.Exec("DROP TABLE nodes").Error; err != nil {
		t.Fatal(err)
	}
	if err := d.Exec("CREATE TABLE nodes (id INTEGER PRIMARY KEY AUTOINCREMENT,created_at datetime,updated_at datetime,deleted_at datetime,name text,link text,disabled numeric)").Error; err != nil {
		t.Fatal(err)
	}
	for _, id := range []int{7, 19} {
		if err := d.Exec("INSERT INTO nodes(id,name,link,disabled,created_at,updated_at) VALUES(?,?,?,0,?,?)", id, fmt.Sprintf("旧节点%d", id), dedupSS("old", "example.com:443", fmt.Sprint(id)), "2020-01-01T00:00:00Z", "2020-01-01T00:00:00Z").Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := d.AutoMigrate(&models.Node{}); err != nil {
		t.Fatal(err)
	}
	if err := models.BackfillSSNodeFingerprints(); err != nil {
		t.Fatal(err)
	}
	var rows []models.Node
	d.Order("id").Find(&rows)
	if len(rows) != 2 || rows[0].ID != 7 || rows[1].ID != 19 || rows[0].SSFingerprint == nil || rows[1].SSFingerprint == nil || *rows[0].SSFingerprint != *rows[1].SSFingerprint {
		t.Fatal("upgrade rewrote or deleted historical duplicate nodes")
	}
	w := performNodeFormRequest(r, "/add", url.Values{"name": {"新增"}, "link": {dedupSS("old", "example.com:443", "new")}})
	if w.Code != 409 {
		t.Fatal("upgraded duplicate rows were not surfaced")
	}
}

func TestSSConcurrentManualPasteAndPublicationProduceOneNode(t *testing.T) {
	d, r := publicationTestDB(t)
	registerDedupRoutes(r)
	d.Create(&models.Subcription{Name: "客户端", Config: "{}"})
	d.Create(&models.NodeSubscription{Name: "原始"})
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			var w *httptest.ResponseRecorder
			if i%2 == 0 {
				w = performNodeFormRequest(r, "/add", url.Values{"name": {fmt.Sprintf("手动%d", i)}, "link": {dedupSS("pass", "entry.example.com:20001", fmt.Sprint(i))}})
			} else {
				in := samplePublication()
				in.InitialPublish = true
				in.PreserveExistingName = true
				w = publicationJSON(t, r, "/sync", in)
			}
			if w.Code != 200 && !(i%2 == 1 && w.Code == 409 && bytes.Contains(w.Body.Bytes(), []byte("SS_ADOPTION_REQUIRED"))) {
				t.Errorf("concurrent write: %d %s", w.Code, w.Body.String())
			}
		}(i)
	}
	wg.Wait()
	var count int64
	d.Model(&models.Node{}).Count(&count)
	if count != 1 {
		t.Fatalf("concurrent duplicate count=%d", count)
	}
	var n models.Node
	d.First(&n)
	if n.ForwardBindingID == nil {
		in := samplePublication()
		in.InitialPublish = true
		in.PreserveExistingName = true
		in = confirmPublicationForTest(t, r, in)
		if w := publicationJSON(t, r, "/sync", in); w.Code != 200 {
			t.Fatal(w.Body.String())
		}
		d.First(&n)
	}
	if n.ForwardRuleID == nil || *n.ForwardRuleID != 42 {
		t.Fatal("concurrent adoption lost source binding")
	}
}
