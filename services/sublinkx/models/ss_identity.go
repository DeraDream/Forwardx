package models

import (
	"fmt"
	"strings"

	"gorm.io/gorm"
	"sublink/node"
)

type SSIdentityConflict struct {
	IDs    []int
	Bound  bool
	Reason string
}

func (e *SSIdentityConflict) Error() string {
	ids := make([]string, 0, len(e.IDs))
	for index, id := range e.IDs {
		if index >= 20 {
			ids = append(ids, fmt.Sprintf("…共 %d 个节点", len(e.IDs)))
			break
		}
		ids = append(ids, fmt.Sprintf("#%d", id))
	}
	if e.Reason == "name_limit" {
		return fmt.Sprintf("历史节点 %s 的名称超过 128 字符，请填写较短的自定义发布名称后再关联", strings.Join(ids, "、"))
	}
	if e.Bound {
		return fmt.Sprintf("相同 SS/SS2022 配置已关联其他转发（节点 %s），不能重复发布或抢占关联", strings.Join(ids, "、"))
	}
	if len(e.IDs) == 1 {
		return fmt.Sprintf("已存在相同 SS/SS2022 配置（节点 %s），请使用已有节点", strings.Join(ids, "、"))
	}
	return fmt.Sprintf("发现多个相同 SS/SS2022 节点（%s），请先整理重复节点，再重试关联", strings.Join(ids, "、"))
}
func SSFingerprint(link string) *string {
	fingerprint, err := node.SSIdentity(link)
	if err != nil || fingerprint == "" {
		return nil
	}
	return &fingerprint
}
func (n *Node) BeforeSave(tx *gorm.DB) error {
	if n.Link != "" {
		n.SSFingerprint = SSFingerprint(n.Link)
	}
	return nil
}

// Indexed lookups also lazily backfill pre-upgrade rows. The index is NOT
// unique: existing duplicates are preserved and surfaced, never auto-deleted.
// API writers serialize lookup+write to prevent new duplicate races.
func FindSSNodeMatches(tx *gorm.DB, link string, excludeID int) ([]Node, error) {
	return findSSNodeMatches(tx, link, excludeID, true)
}

// Confirmation previews must never mutate even the legacy index column.
func FindSSNodeMatchesReadOnly(tx *gorm.DB, link string, excludeID int) ([]Node, error) {
	return findSSNodeMatches(tx, link, excludeID, false)
}

func findSSNodeMatches(tx *gorm.DB, link string, excludeID int, backfill bool) ([]Node, error) {
	wanted := SSFingerprint(link)
	if wanted == nil {
		return nil, nil
	}
	var candidates []Node
	q := tx.Where("ss_fingerprint = ? OR (ss_fingerprint IS NULL AND LOWER(link) LIKE 'ss://%')", *wanted)
	if excludeID > 0 {
		q = q.Where("id <> ?", excludeID)
	}
	if err := q.Order("id").Find(&candidates).Error; err != nil {
		return nil, err
	}
	result := []Node{}
	for _, n := range candidates {
		actual := SSFingerprint(n.Link)
		if actual == nil && backfill {
			if err := tx.Exec("UPDATE nodes SET ss_fingerprint = '' WHERE id = ?", n.ID).Error; err != nil {
				return nil, err
			}
		} else if actual != nil && backfill && (n.SSFingerprint == nil || *n.SSFingerprint != *actual) {
			if err := tx.Exec("UPDATE nodes SET ss_fingerprint = ? WHERE id = ?", *actual, n.ID).Error; err != nil {
				return nil, err
			}
			n.SSFingerprint = actual
		}
		if actual != nil && *actual == *wanted {
			result = append(result, n)
		}
	}
	return result, nil
}

// Backfill only the new index column; preserve IDs, names, ordering and links.
func BackfillSSNodeFingerprints() error {
	var batch []Node
	return DB.Select("id", "link").Where("ss_fingerprint IS NULL AND LOWER(link) LIKE 'ss://%'").FindInBatches(&batch, 200, func(_ *gorm.DB, _ int) error {
		return DB.Transaction(func(tx *gorm.DB) error {
			for _, n := range batch {
				value := ""
				if fingerprint := SSFingerprint(n.Link); fingerprint != nil {
					value = *fingerprint
				}
				if err := tx.Exec("UPDATE nodes SET ss_fingerprint = ? WHERE id = ?", value, n.ID).Error; err != nil {
					return err
				}
			}
			return nil
		})
	}).Error
}

func SSConflict(nodes []Node, bound bool) error {
	ids := make([]int, 0, len(nodes))
	for _, n := range nodes {
		ids = append(ids, n.ID)
	}
	return &SSIdentityConflict{IDs: ids, Bound: bound}
}
