package api

import (
	"encoding/base64"
	"encoding/json"
	"reflect"
	"strings"
	"testing"
	"time"

	"sublink/models"
)

func TestSSAdoptionPreviewAndUnconfirmedRetriesNeverModifyHistory(t *testing.T) {
	d, r := publicationTestDB(t)
	client := models.Subcription{Name: "旧订阅", Config: "{}"}
	raw := models.NodeSubscription{Name: "原始"}
	d.Create(&client)
	d.Create(&raw)
	old := models.Node{Name: "手动旧节点", Link: samplePublication().Link, Disabled: true}
	d.Create(&old)
	group := models.GroupNode{Name: "旧分组"}
	d.Create(&group)
	d.Model(&old).Association("GroupNodes").Append(&group)
	d.Model(&client).Association("Nodes").Append(&old)
	d.Model(&client).Update("node_order", "1")
	d.Model(&old).UpdateColumn("ss_fingerprint", nil)
	var before models.Node
	d.First(&before, old.ID)
	input := samplePublication()
	input.InitialPublish = true
	input.PreserveExistingName = true
	confirmed := confirmPublicationForTest(t, r, input)
	if strings.Contains(confirmed.AdoptionToken, "aes-256-gcm:pass") || strings.Contains(confirmed.AdoptionToken, "ss://") {
		t.Fatal("proof exposed connection credentials")
	}
	for _, token := range []string{"", "forged", confirmed.AdoptionToken + "tampered"} {
		attempt := input
		attempt.AdoptionToken = token
		w := publicationJSON(t, r, "/sync", attempt)
		if w.Code != 409 || !strings.Contains(w.Body.String(), "SS_ADOPTION_REQUIRED") {
			t.Fatalf("unconfirmed takeover: %d %s", w.Code, w.Body.String())
		}
	}
	var after models.Node
	d.First(&after, old.ID)
	if !reflect.DeepEqual(before, after) {
		t.Fatal("preview/cancel/retry mutated legacy node (including its index)")
	}
	assertSubscriptionNodeIDs(t, d, client.ID, []int{old.ID})
	var oldSub models.Subcription
	d.First(&oldSub, client.ID)
	if oldSub.NodeOrder != "1" {
		t.Fatal("cancel changed subscription order")
	}
	w := publicationJSON(t, r, "/sync", confirmed)
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	d.First(&after, old.ID)
	if after.ForwardRuleID == nil || *after.ForwardRuleID != input.RuleID || after.Name != old.Name {
		t.Fatal("explicit confirmation did not adopt original ID/name")
	}
}

func TestSSAdoptionProofRejectsChangedNodeOrOperation(t *testing.T) {
	for _, change := range []string{"name", "linkRemark", "disabled", "subscription", "group", "target", "selected", "newName", "sourceName", "expiry", "otherNode"} {
		t.Run(change, func(t *testing.T) {
			d, r := publicationTestDB(t)
			client := models.Subcription{Name: "旧订阅", Config: "{}"}
			d.Create(&client)
			d.Create(&models.NodeSubscription{Name: "原始"})
			old := models.Node{Name: "旧节点", Link: samplePublication().Link}
			d.Create(&old)
			input := samplePublication()
			input.InitialPublish = true
			input.PreserveExistingName = true
			input = confirmPublicationForTest(t, r, input)
			switch change {
			case "name":
				d.Model(&old).Update("name", "另一个名称")
			case "linkRemark":
				d.Model(&old).Update("link", old.Link+"new")
			case "disabled":
				d.Model(&old).Update("disabled", true)
			case "subscription":
				d.Model(&client).Association("Nodes").Append(&old)
			case "group":
				g := models.GroupNode{Name: "新增分组"}
				d.Create(&g)
				d.Model(&old).Association("GroupNodes").Append(&g)
			case "target":
				input.Link = strings.Replace(input.Link, ":20001", ":20002", 1)
			case "selected":
				input.SubscriptionKeys = []string{"client:1"}
			case "newName":
				input.Name = "新自定义名称"
				input.PreserveExistingName = false
			case "sourceName":
				input.RuleName = "另一个源规则"
			case "expiry":
				parts := strings.Split(input.AdoptionToken, ".")
				data, _ := base64.RawURLEncoding.DecodeString(parts[0])
				var claims adoptionClaims
				json.Unmarshal(data, &claims)
				claims.ExpiresAt = time.Now().Add(-time.Minute).Unix()
				data, _ = json.Marshal(claims)
				payload := base64.RawURLEncoding.EncodeToString(data)
				input.AdoptionToken = payload + "." + base64.RawURLEncoding.EncodeToString(adoptionSignature(payload))
			case "otherNode":
				d.Delete(&old)
				replacement := models.Node{Name: old.Name, Link: old.Link}
				d.Create(&replacement)
			}
			var before []models.Node
			d.Order("id").Find(&before)
			w := publicationJSON(t, r, "/sync", input)
			if w.Code != 409 || !(strings.Contains(w.Body.String(), "SS_ADOPTION_REQUIRED") || strings.Contains(w.Body.String(), "SS_ADOPTION_CHANGED")) {
				t.Fatalf("changed proof accepted: %d %s", w.Code, w.Body.String())
			}
			var after []models.Node
			d.Order("id").Find(&after)
			if !reflect.DeepEqual(before, after) {
				t.Fatal("rejected confirmation mutated nodes")
			}
		})
	}
}

func TestSSAdoptionProofCannotBeReusedToStealOwnership(t *testing.T) {
	d, r := publicationTestDB(t)
	d.Create(&models.Subcription{Name: "订阅", Config: "{}"})
	d.Create(&models.NodeSubscription{Name: "原始"})
	old := models.Node{Name: "旧节点", Link: samplePublication().Link}
	d.Create(&old)
	input := confirmPublicationForTest(t, r, samplePublication())
	if w := publicationJSON(t, r, "/sync", input); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	input.RuleID++
	input.BindingID = "22345678-1234-4234-8234-123456789012"
	if w := publicationJSON(t, r, "/sync", input); w.Code != 409 || !strings.Contains(w.Body.String(), "SS_NODE_CONFLICT") {
		t.Fatal("confirmation stole another source's node")
	}
}
