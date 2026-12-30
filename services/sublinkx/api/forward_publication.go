package api

import (
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"unicode/utf16"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
	"sublink/models"
)

type publicationTarget struct {
	Key       string `json:"key"`
	Name      string `json:"name"`
	Kind      string `json:"kind"`
	NodeCount int    `json:"nodeCount"`
}

func ForwardPublicationOptions(c *gin.Context) {
	var clients []models.Subcription
	var raw []models.NodeSubscription
	if err := models.DB.Preload("Nodes").Find(&clients).Error; err != nil {
		c.JSON(503, gin.H{"msg": "订阅服务暂不可用"})
		return
	}
	if err := models.DB.Preload("Nodes").Find(&raw).Error; err != nil {
		c.JSON(503, gin.H{"msg": "订阅服务暂不可用"})
		return
	}
	result := []publicationTarget{}
	for _, s := range clients {
		result = append(result, publicationTarget{fmt.Sprintf("client:%d", s.ID), s.Name, "client", len(s.Nodes)})
	}
	for _, s := range raw {
		result = append(result, publicationTarget{fmt.Sprintf("raw:%d", s.ID), s.Name, "raw", len(s.Nodes)})
	}
	c.JSON(200, gin.H{"code": "00000", "data": result})
}

var publicationCreateMutex sync.Mutex

func ForwardPublicationCreateSubscription(c *gin.Context) {
	publicationCreateMutex.Lock()
	defer publicationCreateMutex.Unlock()
	// Never include subscription tokens in SQL error logs.
	database := models.DB.Session(&gorm.Session{Logger: logger.Discard})
	var input struct {
		Name string `json:"name"`
		Kind string `json:"kind"`
	}
	if c.ShouldBindJSON(&input) != nil || strings.TrimSpace(input.Name) == "" || len([]rune(input.Name)) > 128 {
		c.JSON(400, gin.H{"msg": "请填写有效的订阅名称"})
		return
	}
	name := strings.TrimSpace(input.Name)
	var count int64
	var model interface{} = &models.Subcription{}
	if input.Kind == "raw" {
		model = &models.NodeSubscription{}
	}
	if err := database.Model(model).Where("name = ?", name).Count(&count).Error; err != nil {
		c.JSON(503, gin.H{"msg": "读取订阅失败"})
		return
	}
	if count > 0 {
		c.JSON(409, gin.H{"msg": "同类型订阅名称已存在"})
		return
	}
	var id int
	if input.Kind == "client" {
		s := models.Subcription{Name: name, Config: `{"output_type":"clash"}`}
		s.EnsureToken()
		if err := database.Create(&s).Error; err != nil {
			c.JSON(400, gin.H{"msg": "创建订阅失败，名称可能已存在"})
			return
		}
		id = s.ID
	} else if input.Kind == "raw" {
		s := models.NodeSubscription{Name: name}
		s.EnsureToken()
		if err := database.Create(&s).Error; err != nil {
			c.JSON(400, gin.H{"msg": "创建订阅失败，名称可能已存在"})
			return
		}
		id = s.ID
	} else {
		c.JSON(400, gin.H{"msg": "订阅类型无效"})
		return
	}
	clearSubscriptionCache()
	c.JSON(200, gin.H{"code": "00000", "data": publicationTarget{fmt.Sprintf("%s:%d", input.Kind, id), name, input.Kind, 0}})
}

func publicationMemberships(tx *gorm.DB, nodeID int) ([]string, error) {
	keys := []string{}
	for _, kind := range []string{"client", "raw"} {
		table, column, parent := "subcription_nodes", "subcription_id", "subcriptions"
		var model interface{} = &models.Subcription{}
		if kind == "raw" {
			table, column, parent = "node_subscription_nodes", "node_subscription_id", "node_subscriptions"
			model = &models.NodeSubscription{}
		}
		var ids []int
		if err := tx.Model(model).Joins("JOIN "+table+" ON "+table+"."+column+" = "+parent+".id").Where(table+".node_id = ?", nodeID).Pluck(parent+".id", &ids).Error; err != nil {
			return nil, err
		}
		for _, id := range ids {
			keys = append(keys, fmt.Sprintf("%s:%d", kind, id))
		}
	}
	return keys, nil
}

func ForwardPublicationState(c *gin.Context) {
	id, err := strconv.Atoi(c.Query("ruleId"))
	if err != nil || id <= 0 {
		c.JSON(400, gin.H{"msg": "规则 ID 无效"})
		return
	}
	var n models.Node
	binding := c.Query("bindingId")
	if binding == "" {
		c.JSON(400, gin.H{"msg": "缺少发布绑定标识"})
		return
	}
	err = models.DB.Where("forward_binding_id = ?", binding).First(&n).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		c.JSON(200, gin.H{"code": "00000", "data": nil})
		return
	}
	if err != nil {
		c.JSON(503, gin.H{"msg": "读取关联节点失败"})
		return
	}
	keys, err := publicationMemberships(models.DB, n.ID)
	if err != nil {
		c.JSON(503, gin.H{"msg": "读取订阅关系失败"})
		return
	}
	c.JSON(200, gin.H{"code": "00000", "data": gin.H{"nodeId": n.ID, "name": n.Name, "subscriptionKeys": keys}})
}

type publicationSync struct {
	RuleID               int      `json:"ruleId"`
	BindingID            string   `json:"bindingId"`
	RuleName             string   `json:"ruleName"`
	RuleKind             string   `json:"ruleKind"`
	GroupName            string   `json:"groupName"`
	Name                 string   `json:"name"`
	Link                 string   `json:"link"`
	Disabled             bool     `json:"disabled"`
	Remove               bool     `json:"remove"`
	Detach               bool     `json:"detach"`
	NodeID               int      `json:"nodeId"`
	Pause                bool     `json:"pause"`
	UpdateMemberships    bool     `json:"updateMemberships"`
	InitialPublish       bool     `json:"initialPublish"`
	PreserveExistingName bool     `json:"preserveExistingName"`
	AdoptionToken        string   `json:"adoptionToken"`
	SubscriptionKeys     []string `json:"subscriptionKeys"`
}

func repairPublicationOrders(tx *gorm.DB, keys []string) error {
	seen := map[string]bool{}
	for _, key := range keys {
		if seen[key] {
			continue
		}
		seen[key] = true
		parts := strings.Split(key, ":")
		if len(parts) != 2 {
			continue
		}
		id, _ := strconv.Atoi(parts[1])
		var nodes []models.Node
		var order string
		var model interface{}
		if parts[0] == "client" {
			var s models.Subcription
			if err := tx.Preload("Nodes").First(&s, id).Error; err != nil {
				if errors.Is(err, gorm.ErrRecordNotFound) {
					continue
				}
				return err
			}
			nodes = s.Nodes
			order = s.NodeOrder
			model = &s
		} else {
			var s models.NodeSubscription
			if err := tx.Preload("Nodes").First(&s, id).Error; err != nil {
				if errors.Is(err, gorm.ErrRecordNotFound) {
					continue
				}
				return err
			}
			nodes = s.Nodes
			order = s.NodeOrder
			model = &s
		}
		allowed := map[string]bool{}
		for _, n := range nodes {
			allowed[strconv.Itoa(n.ID)] = true
		}
		ids := []string{}
		for _, old := range strings.Split(order, ",") {
			if allowed[old] {
				ids = append(ids, old)
				delete(allowed, old)
			}
		}
		for _, n := range nodes {
			id := strconv.Itoa(n.ID)
			if allowed[id] {
				ids = append(ids, id)
				delete(allowed, id)
			}
		}
		if err := tx.Model(model).Update("node_order", strings.Join(ids, ",")).Error; err != nil {
			return err
		}
	}
	return nil
}

func ForwardPublicationSync(c *gin.Context) {
	nodeMutationMutex.Lock()
	defer nodeMutationMutex.Unlock()
	var input publicationSync
	if c.ShouldBindJSON(&input) != nil || input.RuleID <= 0 || len(input.BindingID) != 36 || len(input.SubscriptionKeys) > 100 || len(input.AdoptionToken) > 2048 {
		c.JSON(400, gin.H{"msg": "发布参数无效"})
		return
	}
	var nodeID int
	var resultName string
	var resultKeys []string
	adopted := false
	mutated := false
	// Generated URIs contain credentials; suppress SQL parameter logging.
	err := models.DB.Session(&gorm.Session{Logger: logger.Discard}).Transaction(func(tx *gorm.DB) error {
		var n models.Node
		err := tx.Where("forward_binding_id = ?", input.BindingID).First(&n).Error
		exists := err == nil
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		previousKeys := []string{}
		if exists && (input.Remove || input.UpdateMemberships) {
			previousKeys, err = publicationMemberships(tx, n.ID)
			if err != nil {
				return err
			}
		}
		if input.Detach {
			if !exists {
				return nil
			}
			if input.NodeID <= 0 || n.ID != input.NodeID || n.ForwardRuleID == nil || *n.ForwardRuleID != input.RuleID {
				return fmt.Errorf("节点关联状态已变化，请刷新后重试")
			}
			mutated = true
			return tx.Model(&n).Updates(map[string]interface{}{"forward_rule_id": nil, "forward_binding_id": nil, "forward_rule_name": "", "forward_rule_kind": "", "forward_group_name": ""}).Error
		}
		if input.Remove {
			if !exists {
				return nil
			}
			for _, table := range []string{"subcription_nodes", "node_subscription_nodes", "group_node_nodes"} {
				if err := tx.Exec("DELETE FROM "+table+" WHERE node_id = ?", n.ID).Error; err != nil {
					return err
				}
			}
			mutated = true
			if err := tx.Unscoped().Delete(&n).Error; err != nil {
				return err
			}
			return repairPublicationOrders(tx, previousKeys)
		}
		if input.Pause {
			if exists && !n.Disabled {
				mutated = true
				return tx.Model(&n).Update("disabled", true).Error
			}
			return nil
		}
		if strings.TrimSpace(input.Name) == "" || !strings.HasPrefix(input.Link, "ss://") || (input.RuleKind != "port" && input.RuleKind != "chain") {
			return fmt.Errorf("缺少完整的 SS 发布配置")
		}
		if !exists {
			matches, err := models.FindSSNodeMatches(tx, input.Link, 0)
			if err != nil {
				return err
			}
			if len(matches) > 1 {
				return models.SSConflict(matches, false)
			}
			if len(matches) == 0 && input.AdoptionToken != "" {
				return &ssAdoptionChanged{}
			}
			if len(matches) == 1 {
				if matches[0].ForwardBindingID != nil || matches[0].ForwardRuleID != nil {
					return models.SSConflict(matches, true)
				}
				if input.PreserveExistingName && len(utf16.Encode([]rune(matches[0].Name))) > 128 {
					return &models.SSIdentityConflict{IDs: []int{matches[0].ID}, Reason: "name_limit"}
				}
				candidate, valid, err := adoptionDecision(tx, matches[0], input)
				if err != nil {
					return err
				}
				if !valid {
					return &ssAdoptionRequired{Candidate: candidate}
				}
				n = matches[0]
				exists = true
				adopted = true
				n.ForwardAdopted = true
			}
		} else {
			oldIdentity, newIdentity := models.SSFingerprint(n.Link), models.SSFingerprint(input.Link)
			if oldIdentity == nil || newIdentity == nil || *oldIdentity != *newIdentity {
				matches, err := models.FindSSNodeMatches(tx, input.Link, n.ID)
				if err != nil {
					return err
				}
				if len(matches) > 0 {
					return models.SSConflict(matches, false)
				}
			}
			adopted = input.InitialPublish && n.ForwardAdopted
		}
		if adopted {
			previousKeys, err = publicationMemberships(tx, n.ID)
			if err != nil {
				return err
			}
			input.SubscriptionKeys = append(previousKeys, input.SubscriptionKeys...)
			if input.PreserveExistingName && strings.TrimSpace(n.Name) != "" {
				if len(utf16.Encode([]rune(n.Name))) > 128 {
					return &models.SSIdentityConflict{IDs: []int{n.ID}, Reason: "name_limit"}
				}
				input.Name = n.Name
				input.Link = strings.SplitN(input.Link, "#", 2)[0] + "#" + url.PathEscape(n.Name)
			}
		}
		// Validate targets before touching the node. Membership updates and the
		// generated URI commit atomically in the subscription database.
		clients := []models.Subcription{}
		raw := []models.NodeSubscription{}
		if input.UpdateMemberships || !exists || adopted {
			seen := map[string]bool{}
			for _, key := range input.SubscriptionKeys {
				if seen[key] {
					continue
				}
				seen[key] = true
				if len(seen) > 100 {
					return fmt.Errorf("订阅关联数量超过限制")
				}
				parts := strings.Split(key, ":")
				if len(parts) != 2 {
					return fmt.Errorf("订阅标识无效")
				}
				id, err := strconv.Atoi(parts[1])
				if err != nil || id <= 0 {
					return fmt.Errorf("订阅标识无效")
				}
				if parts[0] == "client" {
					var s models.Subcription
					if tx.First(&s, id).Error != nil {
						return fmt.Errorf("所选订阅不存在")
					}
					clients = append(clients, s)
				} else if parts[0] == "raw" {
					var s models.NodeSubscription
					if tx.First(&s, id).Error != nil {
						return fmt.Errorf("所选订阅不存在")
					}
					raw = append(raw, s)
				} else {
					return fmt.Errorf("订阅类型无效")
				}
			}
		}
		needsSave := !exists || n.Name != input.Name || n.Link != input.Link || n.Disabled != input.Disabled || n.ForwardRuleID == nil || *n.ForwardRuleID != input.RuleID || n.ForwardRuleName != input.RuleName || n.ForwardRuleKind != input.RuleKind || n.ForwardGroupName != input.GroupName
		n.Name = input.Name
		n.Link = input.Link
		n.Disabled = input.Disabled
		n.ForwardRuleID = &input.RuleID
		n.ForwardBindingID = &input.BindingID
		n.ForwardRuleName = input.RuleName
		n.ForwardRuleKind = input.RuleKind
		n.ForwardGroupName = input.GroupName
		if needsSave {
			if err := tx.Save(&n).Error; err != nil {
				return err
			}
			mutated = true
		}
		nodeID = n.ID
		resultName = n.Name
		if adopted {
			resultKeys = input.SubscriptionKeys
		}
		if input.UpdateMemberships || !exists || adopted {
			mutated = true
			// Preserve other nodes and their ordering. Only this generated node's
			// membership is changed; refresh-only reconciliation never undoes edits
			// made directly in the subscription editor.
			for _, table := range []string{"subcription_nodes", "node_subscription_nodes"} {
				if err := tx.Exec("DELETE FROM "+table+" WHERE node_id = ?", n.ID).Error; err != nil {
					return err
				}
			}
			for i := range clients {
				if err := tx.Model(&clients[i]).Association("Nodes").Append(&n); err != nil {
					return err
				}
			}
			for i := range raw {
				if err := tx.Model(&raw[i]).Association("Nodes").Append(&n); err != nil {
					return err
				}
			}
			if err := repairPublicationOrders(tx, append(previousKeys, input.SubscriptionKeys...)); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		if respondAdoptionRequired(c, err) {
			return
		}
		if respondSSConflict(c, err) {
			return
		}
		c.JSON(http.StatusBadRequest, gin.H{"msg": "发布同步失败，请检查订阅和节点配置"})
		return
	}
	if mutated {
		clearSubscriptionCache()
	}
	c.JSON(200, gin.H{"code": "00000", "data": gin.H{"nodeId": nodeID, "adopted": adopted, "name": resultName, "subscriptionKeys": resultKeys}})
}

func rejectManagedNodeMutation(c *gin.Context, id int) bool {
	var n models.Node
	if err := models.DB.First(&n, id).Error; err != nil {
		return false
	}
	if n.ForwardRuleID == nil {
		return false
	}
	c.JSON(http.StatusConflict, gin.H{"msg": "此节点由转发规则维护，请前往关联转发编辑或停止发布"})
	return true
}
