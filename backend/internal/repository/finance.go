package repository

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"yingce/backend/internal/model"
)

var (
	ErrInsufficientCredits     = errors.New("积分不足，请先充值")
	ErrRedeemCodeInvalid       = errors.New("兑换码无效或已使用")
	ErrActiveTaskLimit         = errors.New("同时进行的任务数已达上限，请等待已有任务完成")
	ErrTaskNotRetryable        = errors.New("该任务当前状态不支持重试")
	ErrTaskBillingReview       = errors.New("上一次调用费用仍需核对")
	ErrBillingStateConflict    = errors.New("计费状态已变化，请刷新后重试")
	ErrBillingUsageUnavailable = errors.New("暂时无法获取用量，计费未完成")
	ErrBillingChargeLimit      = errors.New("本次费用超过授权上限，已拒绝扣费")
	ErrChannelModelInUse       = errors.New("该渠道模型正在被使用，无法删除或停用")
)

// 先抢占唯一业务键再更新账户，确保注册和签到奖励在多实例并发下只入账一次。
func (r *Repository) GrantCreditsOnce(userID string, entryType model.CreditLedgerType, amount int64, referenceKey string, note string) (*model.CreditAccount, bool, error) {
	var account model.CreditAccount
	granted := false
	err := r.db.Transaction(func(tx *gorm.DB) error {
		account = model.CreditAccount{UserID: userID}
		if err := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&account).Error; err != nil {
			return err
		}
		entry := model.CreditLedgerEntry{ID: newRepositoryID(), UserID: userID, Type: entryType, AmountMicrocredits: amount, ReferenceKey: &referenceKey, Note: note}
		created := tx.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "reference_key"}}, DoNothing: true}).Create(&entry)
		if created.Error != nil {
			return created.Error
		}
		if created.RowsAffected == 0 {
			return tx.First(&account, "user_id = ?", userID).Error
		}
		granted = true
		if err := tx.Model(&model.CreditAccount{}).Where("user_id = ?", userID).Updates(map[string]any{
			"available_microcredits": gorm.Expr("available_microcredits + ?", amount),
			"version":                gorm.Expr("version + 1"),
			"updated_at":             time.Now(),
		}).Error; err != nil {
			return err
		}
		if err := tx.First(&account, "user_id = ?", userID).Error; err != nil {
			return err
		}
		return tx.Model(&entry).Updates(map[string]any{
			"available_delta_microcredits": amount,
			"available_after_microcredits": account.AvailableMicrocredits,
			"reserved_after_microcredits":  account.ReservedMicrocredits,
		}).Error
	})
	return &account, granted, err
}

func (r *Repository) CreditAccount(userID string) (*model.CreditAccount, error) {
	var account model.CreditAccount
	err := r.db.First(&account, "user_id = ?", userID).Error
	if err == nil {
		return &account, nil
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	account = model.CreditAccount{UserID: userID}
	if err := r.db.Clauses(clause.OnConflict{DoNothing: true}).Create(&account).Error; err != nil {
		return nil, err
	}
	return &account, nil
}

func (r *Repository) CreditAccounts(userIDs []string) ([]model.CreditAccount, error) {
	if len(userIDs) == 0 {
		return []model.CreditAccount{}, nil
	}
	var accounts []model.CreditAccount
	err := r.db.Where("user_id IN ?", userIDs).Find(&accounts).Error
	return accounts, err
}

func (r *Repository) CreditLedger(userID string, entryType string, limit int, offset int) ([]model.CreditLedgerEntry, int64, error) {
	var items []model.CreditLedgerEntry
	var total int64
	query := r.db.Model(&model.CreditLedgerEntry{}).Where("account_id = ? AND type <> ?", model.PersonalCreditAccountID(userID), model.CreditLedgerReserve)
	switch entryType {
	case "income":
		query = query.Where("type IN ?", []model.CreditLedgerType{model.CreditLedgerRedeem, model.CreditLedgerAdminGrant, model.CreditLedgerAdminAdjust, model.CreditLedgerSignupBonus, model.CreditLedgerCheckinBonus})
	case "consume":
		query = query.Where("type = ?", model.CreditLedgerConsume)
	case "refund":
		query = query.Where("type = ?", model.CreditLedgerRefund)
	}
	if err := query.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	if limit <= 0 || limit > 100 {
		limit = 30
	}
	if offset < 0 {
		offset = 0
	}
	err := query.Order("created_at desc").Limit(limit).Offset(offset).Find(&items).Error
	return items, total, err
}

type WalletActivity struct {
	Order             *model.BillingOrder
	Entry             *model.CreditLedgerEntry
	Note              string
	PaymentProviderID string
}

// WalletActivities 按订单分页，原始冻结、结算和差额退回流水只作为订单详情来源。
// 无法关联当前用户订单的流水仍单独保留，不能因关联缺失吞掉资金记录。
func (r *Repository) WalletActivities(userID string, entryType string, limit int, offset int) ([]WalletActivity, int64, error) {
	accountID := model.PersonalCreditAccountID(userID)
	orders := r.db.Model(&model.BillingOrder{}).
		Select("id AS item_id, 'billing' AS item_kind, CASE WHEN status = 'settled' THEN COALESCE(settled_at, created_at) WHEN status = 'refunded' THEN COALESCE(refunded_at, created_at) ELSE created_at END AS event_at").
		Where("billing_account_id = ?", accountID)
	ledger := r.db.Model(&model.CreditLedgerEntry{}).
		Select("id AS item_id, 'ledger' AS item_kind, created_at AS event_at").
		Where("account_id = ? AND type <> ?", accountID, model.CreditLedgerReserve).
		Where("NOT EXISTS (SELECT 1 FROM billing_orders b WHERE b.id = credit_ledger_entries.billing_order_id AND b.billing_account_id = credit_ledger_entries.account_id)")
	switch entryType {
	case "income":
		orders = orders.Where("1 = 0")
		ledger = ledger.Where("(type IN ? OR (type = ? AND amount_microcredits > 0))", []model.CreditLedgerType{
			model.CreditLedgerRedeem, model.CreditLedgerPaymentTopup, model.CreditLedgerAdminGrant,
			model.CreditLedgerAdminAdjust, model.CreditLedgerSignupBonus, model.CreditLedgerCheckinBonus, model.CreditLedgerReferral,
		}, model.CreditLedgerTeamTransfer)
	case "consume":
		orders = orders.Where("status = ?", model.BillingStatusSettled)
		ledger = ledger.Where("type = ?", model.CreditLedgerConsume)
	case "refund":
		orders = orders.Where("status = ?", model.BillingStatusRefunded)
		ledger = ledger.Where("type = ?", model.CreditLedgerRefund)
	}
	query := r.db.Table("(? UNION ALL ?) AS wallet_activity", orders, ledger)
	var total int64
	if err := query.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	if limit <= 0 || limit > 100 {
		limit = 30
	}
	if offset < 0 {
		offset = 0
	}
	var keys []struct {
		ItemID   string
		ItemKind string
	}
	if err := query.Select("item_id, item_kind").Order("event_at DESC, item_kind DESC, item_id DESC").Limit(limit).Offset(offset).Scan(&keys).Error; err != nil {
		return nil, 0, err
	}
	items := make([]WalletActivity, 0, len(keys))
	orderIDs, entryIDs := []string{}, []string{}
	for _, key := range keys {
		if key.ItemKind == "billing" {
			orderIDs = append(orderIDs, key.ItemID)
		} else {
			entryIDs = append(entryIDs, key.ItemID)
		}
	}
	orderByID := make(map[string]*model.BillingOrder, len(orderIDs))
	noteByOrderID := make(map[string]string, len(orderIDs))
	if len(orderIDs) > 0 {
		var selectedOrders []model.BillingOrder
		if err := r.db.Where("billing_account_id = ? AND id IN ?", accountID, orderIDs).Find(&selectedOrders).Error; err != nil {
			return nil, 0, err
		}
		for index := range selectedOrders {
			orderByID[selectedOrders[index].ID] = &selectedOrders[index]
		}
		var notes []model.CreditLedgerEntry
		if err := r.db.Select("billing_order_id", "type", "note").
			Where("account_id = ? AND billing_order_id IN ? AND note <> ''", accountID, orderIDs).
			Order("created_at DESC, id DESC").Find(&notes).Error; err != nil {
			return nil, 0, err
		}
		for _, entry := range notes {
			order := orderByID[entry.BillingOrderID]
			if order == nil || noteByOrderID[order.ID] != "" {
				continue
			}
			expectedType := model.CreditLedgerReserve
			if order.Status == model.BillingStatusSettled {
				expectedType = model.CreditLedgerConsume
			} else if order.Status == model.BillingStatusRefunded {
				expectedType = model.CreditLedgerRefund
			}
			if entry.Type == expectedType {
				noteByOrderID[order.ID] = entry.Note
			}
		}
	}
	entryByID := make(map[string]*model.CreditLedgerEntry, len(entryIDs))
	providerByEntryID := make(map[string]string, len(entryIDs))
	if len(entryIDs) > 0 {
		var selectedEntries []struct {
			model.CreditLedgerEntry
			PaymentProviderID string
		}
		if err := r.db.Model(&model.CreditLedgerEntry{}).
			Select("credit_ledger_entries.*, COALESCE(payment_orders.provider_id, '') AS payment_provider_id").
			Joins("LEFT JOIN payment_orders ON payment_orders.id = credit_ledger_entries.payment_order_id AND payment_orders.user_id = credit_ledger_entries.user_id").
			Where("credit_ledger_entries.account_id = ? AND credit_ledger_entries.id IN ?", accountID, entryIDs).
			Find(&selectedEntries).Error; err != nil {
			return nil, 0, err
		}
		for index := range selectedEntries {
			entryByID[selectedEntries[index].ID] = &selectedEntries[index].CreditLedgerEntry
			providerByEntryID[selectedEntries[index].ID] = selectedEntries[index].PaymentProviderID
		}
	}
	for _, key := range keys {
		if key.ItemKind == "billing" {
			if order := orderByID[key.ItemID]; order != nil {
				items = append(items, WalletActivity{Order: order, Note: noteByOrderID[key.ItemID]})
			}
		} else if entry := entryByID[key.ItemID]; entry != nil {
			items = append(items, WalletActivity{Entry: entry, Note: entry.Note, PaymentProviderID: providerByEntryID[key.ItemID]})
		}
	}
	return items, total, nil
}

func (r *Repository) CreditLedgerReferenceExists(referenceKey string) (bool, error) {
	var count int64
	err := r.db.Model(&model.CreditLedgerEntry{}).Where("reference_key = ?", referenceKey).Count(&count).Error
	return count > 0, err
}

func (r *Repository) CreateTaskWithCreditReservation(task *model.Task, order *model.BillingOrder, activeTaskLimit int, agentRunLimit ...int) error {
	return r.Transaction(func(repo *Repository) error {
		tx := repo.db
		if err := enforceAgentRunLimit(tx, task, agentRunLimit); err != nil {
			return err
		}
		if err := repo.requireCurrentCloudAgentParent(task); err != nil {
			return err
		}
		if err := New(tx).requireExclusiveCanvasAgent(task); err != nil {
			return err
		}
		if err := r.requireActiveLogicalModelForTask(tx, task); err != nil {
			return err
		}
		if err := enforceActiveTaskLimit(tx, task.UserID, activeTaskLimit); err != nil {
			return err
		}
		if err := reserveBillingOrder(tx, order); err != nil {
			return err
		}
		if err := tx.Create(task).Error; err != nil {
			return err
		}
		if task.Operation == "cloud_agent" && task.ProjectID != "" {
			repo.canvasChanged(task.UserID, task.ProjectID)
		}
		return nil
	})
}

func (r *Repository) CreateTaskWithActiveLimit(task *model.Task, activeTaskLimit int, agentRunLimit ...int) error {
	return r.Transaction(func(repo *Repository) error {
		tx := repo.db
		if err := enforceAgentRunLimit(tx, task, agentRunLimit); err != nil {
			return err
		}
		if err := repo.requireCurrentCloudAgentParent(task); err != nil {
			return err
		}
		if err := New(tx).requireExclusiveCanvasAgent(task); err != nil {
			return err
		}
		if err := r.requireActiveLogicalModelForTask(tx, task); err != nil {
			return err
		}
		if err := enforceActiveTaskLimit(tx, task.UserID, activeTaskLimit); err != nil {
			return err
		}
		if err := tx.Create(task).Error; err != nil {
			return err
		}
		if task.Operation == "cloud_agent" && task.ProjectID != "" {
			repo.canvasChanged(task.UserID, task.ProjectID)
		}
		return nil
	})
}

func (r *Repository) RetryTaskWithBilling(userID string, prepared *model.Task, order *model.BillingOrder, activeTaskLimit int, authorizeRelease ...func(*Repository, *model.Task, *model.BillingOrder) error) (*model.Task, error) {
	var task model.Task
	taskID := prepared.ID
	err := r.db.Transaction(func(tx *gorm.DB) error {
		// 与自动退款保持任务先于账户的锁顺序；重试资格也必须在预扣前确认。
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&task, "id = ? AND user_id = ?", taskID, userID).Error; err != nil {
			return err
		}
		if task.Status != model.TaskStatusFailed && task.Status != model.TaskStatusCancelled {
			return ErrTaskNotRetryable
		}
		if task.BillingOrderID != "" {
			var previous model.BillingOrder
			if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&previous, "id = ? AND user_id = ? AND task_id = ?", task.BillingOrderID, userID, task.ID).Error; err != nil {
				return err
			}
			switch previous.Status {
			case model.BillingStatusSettled, model.BillingStatusRefunded:
			case model.BillingStatusReserved, model.BillingStatusRunning, model.BillingStatusUncertain:
				if len(authorizeRelease) != 1 || authorizeRelease[0] == nil {
					return ErrTaskBillingReview
				}
				if err := authorizeRelease[0](New(tx), &task, &previous); err != nil {
					return err
				}
				// 旧执行证据将在重试时清空，必须先在同一事务中完成释放。
				if err := refundBillingOrder(tx, previous, "重试前退回：已确认上次请求未提交或上游明确失败"); err != nil {
					return err
				}
			default:
				return ErrTaskBillingReview
			}
		}
		if err := enforceActiveTaskLimit(tx, userID, activeTaskLimit); err != nil {
			return err
		}
		if order != nil {
			if err := reserveBillingOrder(tx, order); err != nil {
				return err
			}
		}
		updates := map[string]any{
			"status": model.TaskStatusQueued, "stage": "等待队列调度", "progress": 5, "error": "", "result_json": "",
			"execution_diagnostic_json": "", "cancellation_source": "", "cancellation_actor_id": "", "cancellation_requested_at": nil,
			"text_draft": "", "started_at": nil, "completed_at": nil,
			"provider_request_id": "", "poll_stage": "", "next_poll_at": nil,
			"provider_cancel_status": "", "provider_cancel_error": "", "provider_cancel_attempts": 0,
			"provider_cancel_requested_at": nil, "provider_cancelled_at": nil, "provider_cancel_next_check_at": nil,
			"route_run":                 gorm.Expr("route_run + ?", 1),
			"logical_model_revision_id": prepared.LogicalModelRevisionID, "route_id": prepared.RouteID,
			"channel_model_id": prepared.ChannelModelID, "input_json": prepared.InputJSON, "protocol_binding_json": prepared.ProtocolBindingJSON,
			"model": prepared.Model, "provider": prepared.Provider,
			"lease_owner": "", "lease_expires_at": nil, "updated_at": time.Now(),
		}
		if order != nil {
			updates["billing_order_id"] = order.ID
		} else {
			// 免费模式重试必须解除旧订单，避免任务执行阶段复用上一次的计费状态。
			updates["billing_order_id"] = ""
		}
		updated := tx.Model(&model.Task{}).
			Where("id = ? AND user_id = ? AND status IN ?", taskID, userID, []model.TaskStatus{model.TaskStatusFailed, model.TaskStatusCancelled}).
			Updates(updates)
		if updated.Error != nil {
			return updated.Error
		}
		if updated.RowsAffected != 1 {
			return ErrTaskNotRetryable
		}
		if err := tx.Delete(&model.TaskTextDelta{}, "user_id = ? AND task_id = ?", userID, taskID).Error; err != nil {
			return err
		}
		return tx.First(&task, "id = ? AND user_id = ?", taskID, userID).Error
	})
	return &task, err
}

func enforceActiveTaskLimit(tx *gorm.DB, userID string, activeTaskLimit int) error {
	var count int64
	if err := tx.Model(&model.Task{}).Where("user_id = ? AND status IN ?", userID, []model.TaskStatus{model.TaskStatusQueued, model.TaskStatusRunning}).Count(&count).Error; err != nil {
		return err
	}
	if count >= int64(activeTaskLimit) {
		return ErrActiveTaskLimit
	}
	return nil
}

func newRepositoryID() string {
	return randomRepositorySuffix()
}

func randomRepositorySuffix() string {
	var value [16]byte
	if _, err := rand.Read(value[:]); err != nil {
		return "fallback"
	}
	return hex.EncodeToString(value[:])
}
