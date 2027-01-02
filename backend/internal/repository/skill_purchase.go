package repository

import (
	"errors"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"yingce/backend/internal/model"
)

var (
	ErrSkillNotPurchasable      = errors.New("当前技能暂不支持购买")
	ErrSkillPriceChanged        = errors.New("技能解锁价格已更新，请刷新确认最新价格后再购买")
	ErrInsufficientTopupCredits = errors.New("实付充值积分不足，签到与赠送积分不可用于解锁付费技能")
	ErrSkillAlreadyUnlocked     = errors.New("你已拥有该技能的使用权限，可直接免费安装")
	ErrSkillGrantTargetInvalid  = errors.New("所选用户中有不存在或已停用的账号")
	ErrSkillActorForbidden      = errors.New("账号状态或技能操作权限已变化")
)

// 购买和赠送共用锁顺序。技能在交易中不可改价或下架，按 ID 依次锁定用户，
// 使同一用户的购买、赠送和停用串行，不阻塞其他用户购买同一技能。
func lockSkillSale(tx *gorm.DB, actorID, skillID string, recipients []string) (*model.Skill, map[string]model.UserRole, error) {
	if strings.TrimSpace(actorID) == "" {
		return nil, nil, ErrSkillActorForbidden
	}
	if strings.TrimSpace(skillID) == "" {
		return nil, nil, ErrSkillNotPurchasable
	}
	if tx.Dialector.Name() == "sqlite" {
		// SQLite 忽略行锁，先取得写锁再读取价格和权益，避免并发读事务升级失败。
		if err := tx.Exec("UPDATE skills SET status = status WHERE 1 = 0").Error; err != nil {
			return nil, nil, err
		}
	}
	var skill model.Skill
	err := tx.Clauses(clause.Locking{Strength: "SHARE"}).
		Select("id", "name", "owner_id", "current_version_id", "auto_update", "is_paid", "price_microcredits").
		Where("id = ? AND status = ? AND is_private = ?", skillID, model.SkillStatusEnabled, false).
		Take(&skill).Error
	if errors.Is(err, gorm.ErrRecordNotFound) || (err == nil && !skill.Paid()) {
		return nil, nil, ErrSkillNotPurchasable
	}
	if err != nil {
		return nil, nil, err
	}
	var users []model.User
	if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Select("id", "role").
		Where("id IN ? AND status = ?", append([]string{actorID}, recipients...), model.UserStatusActive).
		Order("id").Find(&users).Error; err != nil {
		return nil, nil, err
	}
	roles := make(map[string]model.UserRole, len(users))
	for _, user := range users {
		roles[user.ID] = user.Role
	}
	if _, ok := roles[actorID]; !ok {
		return nil, nil, ErrSkillActorForbidden
	}
	return &skill, roles, nil
}

// PurchaseSkill 在同一事务中扣实付积分、写流水、发放永久权益并按需安装。
func (r *Repository) PurchaseSkill(userID, skillID string, expectedPrice int64, autoInstall bool) (*model.SkillEntitlement, *model.CreditAccount, bool, error) {
	var entitlement model.SkillEntitlement
	var account model.CreditAccount
	var already bool
	err := r.db.Transaction(func(tx *gorm.DB) error {
		skill, roles, err := lockSkillSale(tx, userID, skillID, nil)
		if err != nil {
			return err
		}
		lookup := tx.Where("user_id = ? AND skill_id = ?", userID, skillID).Limit(1).Find(&entitlement)
		if lookup.Error != nil {
			return lookup.Error
		}
		already = lookup.RowsAffected == 1
		if already {
			// 获赠用户可能还没有钱包，重复确认不受当前余额或新价格影响。
			if err := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&model.CreditAccount{UserID: userID}).Error; err != nil {
				return err
			}
		} else {
			if skill.OwnerID == userID || roles[userID] == model.UserRoleAdmin {
				return ErrSkillAlreadyUnlocked
			}
			if expectedPrice != skill.PriceMicrocredits {
				return ErrSkillPriceChanged
			}
		}
		err = tx.Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("id = ? AND user_id = ? AND kind = ?", model.PersonalCreditAccountID(userID), userID, model.CreditAccountPersonal).
			Take(&account).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return ErrInsufficientTopupCredits
		}
		if err != nil {
			return err
		}
		if !already {
			// 显式指定实付来源，沿用钱包对来源余额和通用净余额的非负约束。
			price := skill.PriceMicrocredits
			delta := poolAllocation{General: generalSplit{Topup: -price}}
			account, err = applyAccountPoolDeltas(tx, model.BillingOrder{BillingAccountID: account.ID}, delta, poolAllocation{}, true, false)
			if errors.Is(err, ErrBillingStateConflict) {
				return ErrInsufficientTopupCredits
			}
			if err != nil {
				return err
			}
			now := time.Now()
			reference := "skill_purchase:" + userID + ":" + skillID
			entry := model.CreditLedgerEntry{
				ID: newRepositoryID(), AccountID: account.ID, UserID: userID, Type: model.CreditLedgerSkillPurchase,
				AmountMicrocredits: -price, AvailableDeltaMicrocredits: -price,
				AvailableAfterMicrocredits: account.AvailableMicrocredits, ReservedAfterMicrocredits: account.ReservedMicrocredits,
				Scene: string(model.CreditLedgerSkillPurchase), Note: skill.Name, ReferenceKey: &reference, CreatedAt: now,
			}
			if err := tx.Create(&entry).Error; err != nil {
				return err
			}
			entitlement = model.SkillEntitlement{
				ID: newRepositoryID(), UserID: userID, SkillID: skillID, Source: model.SkillEntitlementPurchase,
				PaidMicrocredits: price, LedgerEntryID: entry.ID, CreatedAt: now,
			}
			if err := tx.Create(&entitlement).Error; err != nil {
				return err
			}
		}
		if autoInstall {
			return installUnlockedSkill(tx, skill, []string{userID})
		}
		return nil
	})
	if err != nil {
		return nil, nil, false, err
	}
	return &entitlement, &account, already, nil
}

// GrantSkill 整批校验后再写入，保留已有权益的原始来源、金额和时间。
func (r *Repository) GrantSkill(actorID, skillID string, userIDs []string, autoInstall bool, note string, audit *model.AdminAuditEvent) (granted, already, installed []string, err error) {
	if len(userIDs) == 0 {
		return nil, nil, nil, ErrSkillGrantTargetInvalid
	}
	for _, id := range userIDs {
		if strings.TrimSpace(id) == "" {
			return nil, nil, nil, ErrSkillGrantTargetInvalid
		}
	}
	userIDs = uniqueStrings(userIDs)
	granted, already, installed = []string{}, []string{}, []string{}
	err = r.db.Transaction(func(tx *gorm.DB) error {
		skill, roles, err := lockSkillSale(tx, actorID, skillID, userIDs)
		if err != nil {
			return err
		}
		if roles[actorID] != model.UserRoleAdmin {
			return ErrSkillActorForbidden
		}
		var existing []string
		if err := tx.Model(&model.SkillEntitlement{}).Where("skill_id = ? AND user_id IN ?", skillID, userIDs).
			Pluck("user_id", &existing).Error; err != nil {
			return err
		}
		unlocked := make(map[string]bool, len(existing))
		for _, id := range existing {
			unlocked[id] = true
		}
		now := time.Now()
		var grants []model.SkillEntitlement
		for _, id := range userIDs {
			role, ok := roles[id]
			if !ok {
				return ErrSkillGrantTargetInvalid
			}
			if unlocked[id] || role == model.UserRoleAdmin || id == skill.OwnerID {
				already = append(already, id)
				continue
			}
			granted = append(granted, id)
			grants = append(grants, model.SkillEntitlement{
				ID: newRepositoryID(), UserID: id, SkillID: skillID, Source: model.SkillEntitlementAdminGrant,
				GrantedByUserID: actorID, Note: note, CreatedAt: now,
			})
		}
		if len(grants) > 0 {
			if err := tx.CreateInBatches(&grants, 50).Error; err != nil {
				return err
			}
		}
		if autoInstall {
			if err := installUnlockedSkill(tx, skill, userIDs); err != nil {
				return err
			}
			installed = userIDs
		}
		if audit != nil {
			return tx.Create(audit).Error
		}
		return nil
	})
	if err != nil {
		return nil, nil, nil, err
	}
	return granted, already, installed, nil
}

// 已安装的版本和偏好保持不变。重装只更新安装字段，保留收藏、个人分类及 Agent 设置。
func installUnlockedSkill(tx *gorm.DB, skill *model.Skill, userIDs []string) error {
	states := make([]model.UserSkillState, 0, len(userIDs))
	for _, id := range userIDs {
		states = append(states, model.UserSkillState{
			ID: newRepositoryID(), UserID: id, SkillID: skill.ID, Added: true,
			InstalledVersionID: skill.CurrentVersionID, AutoUpdate: skill.AutoUpdate,
		})
	}
	return tx.Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "user_id"}, {Name: "skill_id"}},
		DoUpdates: clause.AssignmentColumns([]string{"added", "installed_version_id", "auto_update", "updated_at"}),
		Where:     clause.Where{Exprs: []clause.Expression{gorm.Expr("user_skill_states.added IS NOT TRUE")}},
	}).CreateInBatches(&states, 50).Error
}
