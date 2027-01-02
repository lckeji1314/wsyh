package repository

import (
	"strings"
	"time"

	"yingce/backend/internal/model"
)

// SkillEntitlementsByIDs 仅查当前账号。安装、收藏与解锁是独立关系。
func (r *Repository) SkillEntitlementsByIDs(userID string, ids []string) (map[string]model.SkillEntitlement, error) {
	result := make(map[string]model.SkillEntitlement)
	if len(ids) == 0 {
		return result, nil
	}
	var rows []model.SkillEntitlement
	if err := r.db.Select("id", "user_id", "skill_id", "source", "created_at").
		Where("user_id = ? AND skill_id IN ?", userID, ids).Find(&rows).Error; err != nil {
		return nil, err
	}
	for _, row := range rows {
		result[row.SkillID] = row
	}
	return result, nil
}

type SkillSales struct {
	PurchaseCount       int64 `json:"purchaseCount"`
	GrantCount          int64 `json:"grantCount"`
	RevenueMicrocredits int64 `json:"revenueMicrocredits"`
}

// 按成交时的实付金额汇总。技能改价和卸载不影响历史收入。
func (r *Repository) SkillSalesByIDs(ids []string) (map[string]SkillSales, error) {
	result := make(map[string]SkillSales)
	if len(ids) == 0 {
		return result, nil
	}
	var rows []struct {
		SkillID    string
		SkillSales `gorm:"embedded"`
	}
	err := r.db.Model(&model.SkillEntitlement{}).
		Select(`skill_id, SUM(CASE WHEN source = ? THEN 1 ELSE 0 END) AS purchase_count,
            SUM(CASE WHEN source = ? THEN 1 ELSE 0 END) AS grant_count,
            SUM(CASE WHEN source = ? THEN paid_microcredits ELSE 0 END) AS revenue_microcredits`,
			model.SkillEntitlementPurchase, model.SkillEntitlementAdminGrant, model.SkillEntitlementPurchase).
		Where("skill_id IN ?", ids).Group("skill_id").Scan(&rows).Error
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		result[row.SkillID] = row.SkillSales
	}
	return result, nil
}

type AdminSkillPurchaseRecord struct {
	ID               string    `json:"id"`
	SkillID          string    `json:"skillId"`
	UserID           string    `json:"userId"`
	Username         string    `json:"username"`
	DisplayName      string    `json:"displayName"`
	Email            string    `json:"email,omitempty"`
	Source           string    `json:"source"`
	PaidMicrocredits int64     `json:"paidMicrocredits"`
	LedgerEntryID    string    `json:"ledgerEntryId,omitempty"`
	GrantedByUserID  string    `json:"grantedByUserId,omitempty"`
	GrantedByName    string    `json:"grantedByName,omitempty"`
	Note             string    `json:"note,omitempty"`
	IsInstalled      bool      `json:"isInstalled"`
	CreatedAt        time.Time `json:"createdAt"`
}

func (r *Repository) SkillPurchaseRecords(skillID, source, keyword string, page, pageSize int) ([]AdminSkillPurchaseRecord, int64, error) {
	query := r.db.Table("skill_entitlements AS e").
		Joins("LEFT JOIN users AS u ON u.id = e.user_id").Where("e.skill_id = ?", skillID)
	if source != "" {
		query = query.Where("e.source = ?", source)
	}
	if keyword != "" {
		pattern := "%" + escapeLikeValue(strings.ToLower(keyword)) + "%"
		query = query.Where(`(LOWER(u.username) LIKE ? ESCAPE '\' OR LOWER(u.display_name) LIKE ? ESCAPE '\' OR LOWER(u.email) LIKE ? ESCAPE '\')`, pattern, pattern, pattern)
	}
	var total int64
	if err := query.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	records := make([]AdminSkillPurchaseRecord, 0, pageSize)
	err := query.Select(`e.*, u.username, u.display_name, u.email,
        COALESCE(NULLIF(grantor.display_name, ''), grantor.username, '') AS granted_by_name,
        COALESCE(state.added, FALSE) AS is_installed`).
		Joins("LEFT JOIN users AS grantor ON grantor.id = e.granted_by_user_id").
		Joins("LEFT JOIN user_skill_states AS state ON state.user_id = e.user_id AND state.skill_id = e.skill_id").
		Order("e.created_at DESC, e.id DESC").Offset((page - 1) * pageSize).Limit(pageSize).Scan(&records).Error
	return records, total, err
}
