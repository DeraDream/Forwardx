package api

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sort"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
	"sublink/models"
)

const adoptionConsentTTL = 10 * time.Minute

var adoptionFallbackKey = func() []byte {
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		panic("cannot initialize SS adoption confirmation key")
	}
	return key
}()

type ssAdoptionCandidate struct {
	NodeID            int      `json:"nodeId"`
	Name              string   `json:"name"`
	SubscriptionNames []string `json:"subscriptionNames"`
	GroupNames        []string `json:"groupNames"`
	Token             string   `json:"token"`
	ExpiresAt         int64    `json:"expiresAt"`
}
type ssAdoptionRequired struct{ Candidate ssAdoptionCandidate }
type ssAdoptionChanged struct{}

func (e *ssAdoptionChanged) Error() string {
	return "旧节点或目标配置已变化，请重新保存并确认"
}
func (e *ssAdoptionRequired) Error() string {
	return "检测到已有 SS 节点，必须先由用户确认关联"
}

type adoptionClaims struct {
	Version   int    `json:"v"`
	NodeID    int    `json:"id"`
	Digest    string `json:"digest"`
	ExpiresAt int64  `json:"expiresAt"`
}

func adoptionKey() []byte {
	if value := os.Getenv("FORWARDX_SUBLINK_JWT_SECRET"); value != "" {
		return []byte(value)
	}
	return adoptionFallbackKey
}
func adoptionSignature(payload string) []byte {
	mac := hmac.New(sha256.New, adoptionKey())
	mac.Write([]byte("ss-adoption-v1:" + payload))
	return mac.Sum(nil)
}
func displayAdoptionName(value string) string {
	runes := []rune(value)
	if len(runes) > 256 {
		return string(runes[:256]) + "…"
	}
	return value
}

func adoptionSnapshot(tx *gorm.DB, n models.Node, input publicationSync) (ssAdoptionCandidate, string, error) {
	identity := models.SSFingerprint(input.Link)
	if identity == nil {
		return ssAdoptionCandidate{}, "", fmt.Errorf("SS 配置无法可靠识别")
	}
	var groups []models.GroupNode
	if err := tx.Model(&n).Association("GroupNodes").Find(&groups); err != nil {
		return ssAdoptionCandidate{}, "", err
	}
	sort.Slice(groups, func(i, j int) bool { return groups[i].ID < groups[j].ID })
	candidate := ssAdoptionCandidate{NodeID: n.ID, Name: displayAdoptionName(n.Name), SubscriptionNames: []string{}, GroupNames: []string{}}
	type entry struct {
		ID    string
		Name  string
		Order string
	}
	groupState := []entry{}
	subState := []entry{}
	for _, g := range groups {
		groupState = append(groupState, entry{fmt.Sprint(g.ID), g.Name, ""})
		candidate.GroupNames = append(candidate.GroupNames, displayAdoptionName(g.Name))
	}
	var clients []models.Subcription
	if err := tx.Joins("JOIN subcription_nodes ON subcription_nodes.subcription_id = subcriptions.id").Where("subcription_nodes.node_id = ?", n.ID).Order("subcriptions.id").Find(&clients).Error; err != nil {
		return candidate, "", err
	}
	for _, s := range clients {
		subState = append(subState, entry{fmt.Sprintf("client:%d", s.ID), s.Name, s.NodeOrder})
		candidate.SubscriptionNames = append(candidate.SubscriptionNames, "客户端订阅 · "+displayAdoptionName(s.Name))
	}
	var raw []models.NodeSubscription
	if err := tx.Joins("JOIN node_subscription_nodes ON node_subscription_nodes.node_subscription_id = node_subscriptions.id").Where("node_subscription_nodes.node_id = ?", n.ID).Order("node_subscriptions.id").Find(&raw).Error; err != nil {
		return candidate, "", err
	}
	for _, s := range raw {
		subState = append(subState, entry{fmt.Sprintf("raw:%d", s.ID), s.Name, s.NodeOrder})
		candidate.SubscriptionNames = append(candidate.SubscriptionNames, "原始订阅 · "+displayAdoptionName(s.Name))
	}
	// The signed proof covers connection identity and all old-node data relevant
	// to the takeover. Neither the URI nor its credentials leave this process.
	keys := append([]string{}, input.SubscriptionKeys...)
	sort.Strings(keys)
	unique := []string{}
	for _, key := range keys {
		if len(unique) == 0 || unique[len(unique)-1] != key {
			unique = append(unique, key)
		}
	}
	data, err := json.Marshal(struct {
		ID                                     int
		Name, Link, Created, Updated, Identity string
		Disabled                               bool
		Groups, Subscriptions                  []entry
		RuleName, RuleKind, GroupName, NewName string
		PreserveName                           bool
		Selected                               []string
	}{n.ID, n.Name, n.Link, n.CreatedAt.UTC().Format(time.RFC3339Nano), n.UpdatedAt.UTC().Format(time.RFC3339Nano), *identity, n.Disabled, groupState, subState, input.RuleName, input.RuleKind, input.GroupName, input.Name, input.PreserveExistingName, unique})
	if err != nil {
		return candidate, "", err
	}
	// Keep even the snapshot digest opaque: it must not become an offline
	// password oracle if a confirmation proof is accidentally disclosed.
	mac := hmac.New(sha256.New, adoptionKey())
	mac.Write([]byte("ss-adoption-snapshot-v1:"))
	mac.Write(data)
	return candidate, hex.EncodeToString(mac.Sum(nil)), nil
}

func adoptionDecision(tx *gorm.DB, n models.Node, input publicationSync) (ssAdoptionCandidate, bool, error) {
	candidate, digest, err := adoptionSnapshot(tx, n, input)
	if err != nil {
		return candidate, false, err
	}
	if len(input.AdoptionToken) <= 2048 {
		parts := strings.Split(input.AdoptionToken, ".")
		if len(parts) == 2 {
			signature, err := base64.RawURLEncoding.DecodeString(parts[1])
			if err == nil && hmac.Equal(signature, adoptionSignature(parts[0])) {
				raw, err := base64.RawURLEncoding.DecodeString(parts[0])
				var claims adoptionClaims
				if err == nil && json.Unmarshal(raw, &claims) == nil && claims.Version == 1 && claims.NodeID == n.ID && claims.Digest == digest && claims.ExpiresAt > time.Now().Unix() && claims.ExpiresAt <= time.Now().Add(adoptionConsentTTL+time.Minute).Unix() {
					candidate.Token = input.AdoptionToken
					candidate.ExpiresAt = claims.ExpiresAt
					return candidate, true, nil
				}
			}
		}
	}
	candidate.ExpiresAt = time.Now().Add(adoptionConsentTTL).Unix()
	raw, _ := json.Marshal(adoptionClaims{1, n.ID, digest, candidate.ExpiresAt})
	payload := base64.RawURLEncoding.EncodeToString(raw)
	candidate.Token = payload + "." + base64.RawURLEncoding.EncodeToString(adoptionSignature(payload))
	return candidate, false, nil
}

func respondAdoptionRequired(c *gin.Context, err error) bool {
	var changed *ssAdoptionChanged
	if errors.As(err, &changed) {
		c.JSON(409, gin.H{"code": "SS_ADOPTION_CHANGED", "msg": changed.Error()})
		return true
	}
	var required *ssAdoptionRequired
	if !errors.As(err, &required) {
		return false
	}
	c.JSON(409, gin.H{"code": "SS_ADOPTION_REQUIRED", "msg": required.Error(), "adoption": required.Candidate})
	return true
}

func ForwardPublicationCheckAdoption(c *gin.Context) {
	nodeMutationMutex.Lock()
	defer nodeMutationMutex.Unlock()
	var input publicationSync
	if c.ShouldBindJSON(&input) != nil || !strings.HasPrefix(input.Link, "ss://") || len(input.AdoptionToken) > 2048 || len(input.SubscriptionKeys) > 100 {
		c.JSON(400, gin.H{"msg": "确认参数无效"})
		return
	}
	var candidate *ssAdoptionCandidate
	accepted := false
	err := models.DB.Session(&gorm.Session{Logger: logger.Discard}).Transaction(func(tx *gorm.DB) error {
		var owned models.Node
		if input.BindingID != "" {
			err := tx.Where("forward_binding_id = ?", input.BindingID).First(&owned).Error
			if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
				return err
			}
			if err == nil {
				return nil
			} // Existing ownership does not require a new takeover.
		}
		matches, err := models.FindSSNodeMatchesReadOnly(tx, input.Link, 0)
		if err != nil {
			return err
		}
		if len(matches) > 1 {
			return models.SSConflict(matches, false)
		}
		if len(matches) == 0 {
			if input.AdoptionToken != "" {
				return &ssAdoptionChanged{}
			}
			return nil
		}
		n := matches[0]
		if n.ForwardRuleID != nil || n.ForwardBindingID != nil {
			return models.SSConflict(matches, true)
		}
		if input.PreserveExistingName && len(utf16.Encode([]rune(n.Name))) > 128 {
			return &models.SSIdentityConflict{IDs: []int{n.ID}, Reason: "name_limit"}
		}
		value, valid, err := adoptionDecision(tx, n, input)
		if err != nil {
			return err
		}
		candidate = &value
		accepted = valid
		return nil
	})
	if err != nil {
		if respondAdoptionRequired(c, err) {
			return
		}
		if respondSSConflict(c, err) {
			return
		}
		c.JSON(503, gin.H{"msg": "读取旧节点确认信息失败"})
		return
	}
	c.JSON(200, gin.H{"code": "00000", "data": gin.H{"adoption": candidate, "accepted": accepted}})
}
