package database

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"yingce/backend/internal/assets"

	"yingce/backend/internal/model"

	"gorm.io/gorm"
)

type customSchemaMigration schemaMigration

func (customSchemaMigration) TableName() string { return "custom_schema_migrations" }

// Custom versions never consume an upstream migration number.
var customSchemaMigrations = []migration{
	{version: 101, name: "user_inspirations", checksum: "sha256:user-inspirations-v101", apply: func(tx *gorm.DB) error {
		return tx.AutoMigrate(&model.UserInspiration{})
	}},
	{version: 102, name: "workbench_skill_sources", checksum: "sha256:workbench-skill-sources-v102", apply: func(tx *gorm.DB) error {
		for _, target := range []any{&workbenchToolV102{}, &workbenchPresetV102{}} {
			if !tx.Migrator().HasTable(target) {
				continue
			}
			if !tx.Migrator().HasColumn(target, "SkillRefsJSON") {
				if err := tx.Migrator().AddColumn(target, "SkillRefsJSON"); err != nil {
					return err
				}
			}
		}
		return tx.AutoMigrate(&userEcommerceSkillV102{})
	}},
	{version: 103, name: "ecommerce_video_runs", checksum: "sha256:ecommerce-video-runs-v103", apply: func(tx *gorm.DB) error {
		return tx.AutoMigrate(&ecommerceVideoRunV103{})
	}},
	{version: 104, name: "retire_workbench_skill_bindings", checksum: "sha256:retire-workbench-skill-bindings-v104", apply: migrateRetireWorkbenchSkillBindings},
	{version: 121, name: "video_prompt_optimization_pricing", checksum: "sha256:video-prompt-optimization-pricing-v121", apply: func(tx *gorm.DB) error {
		return tx.AutoMigrate(&model.ChannelModelPriceTier{}, &model.LogicalModel{}, &model.BillingOrder{})
	}},
	{version: 122, name: "user_inspiration_references", checksum: "sha256:user-inspiration-references-v122", apply: func(tx *gorm.DB) error {
		return tx.AutoMigrate(&model.UserInspiration{})
	}},
	{version: 123, name: "user_inspiration_public_work_canvas", checksum: "sha256:user-inspiration-public-work-canvas-v123", apply: migrateUserInspirationPublicWork},
	{version: 124, name: "retire_inspiration_feed_tags", checksum: "sha256:retire-inspiration-feed-tags-v124", apply: migrateRetireInspirationFeedTags},
	{version: 128, name: "retire_creation_templates", checksum: "sha256:retire-creation-templates-v128", apply: func(tx *gorm.DB) error {
		return tx.Migrator().DropTable("creation_templates")
	}},
	{version: 129, name: "user_inspiration_review", checksum: "sha256:user-inspiration-review-v129", apply: func(tx *gorm.DB) error {
		if err := tx.AutoMigrate(&model.UserInspiration{}); err != nil {
			return err
		}
		if err := tx.Model(&model.UserInspiration{}).Where("1 = 1").Updates(map[string]any{"status": model.InspirationPending, "revision": 1, "review_note": "", "reviewed_by": "", "reviewed_at": nil}).Error; err != nil {
			return err
		}
		if tx.Migrator().HasColumn("user_inspirations", "description") {
			return tx.Exec("ALTER TABLE user_inspirations DROP COLUMN description").Error
		}
		return nil
	}},
	{version: 133, name: "retire_membership", checksum: "sha256:retire-membership-v133", apply: migrateRetireMembership},
	{version: 134, name: "wallet_product_offers", checksum: "sha256:wallet-product-offers-v134", apply: migrateWalletProductOffers},
	{version: 135, name: "retire_wallet_product_copy", checksum: "sha256:retire-wallet-product-copy-v135", apply: migrateRetireWalletProductCopy},
	{version: 136, name: "payment_invoice_requests", checksum: "sha256:payment-invoice-requests-v136", apply: func(tx *gorm.DB) error { return tx.AutoMigrate(&model.PaymentInvoiceRequest{}) }},
	{version: 137, name: "banner_presentation_countdown", checksum: "sha256:banner-presentation-countdown-v137", apply: migrateBannerPresentationCountdown},
	{version: 138, name: "topup_product_merchandising", checksum: "sha256:topup-product-merchandising-v138", apply: addColumnsIfTableExistsMigration(&model.TopupProduct{}, "Subtitle", "PerksJSON")},
	{version: 139, name: "database_backup_jobs", checksum: "sha256:database-backup-jobs-v139", apply: func(tx *gorm.DB) error { return tx.AutoMigrate(&model.DatabaseBackup{}) }},
	{version: 140, name: "banner_recurring_schedule", checksum: "sha256:banner-recurring-schedule-v140", apply: migrateBannerRecurringSchedule},
	{version: 141, name: "retire_discover_and_external_inspirations", checksum: "sha256:retire-discover-external-inspirations-v141", apply: migrateRetireDiscoverAndExternalInspirations},
	{version: 142, name: "admin_email_batches", checksum: "sha256:admin-email-batches-v142", apply: func(tx *gorm.DB) error {
		return tx.AutoMigrate(&model.EmailBatch{}, &model.EmailBatchRecipient{})
	}},
	{version: 143, name: "inspiration_playback_sources", checksum: "sha256:inspiration-playback-sources-v143", apply: migrateInspirationPlayback},
	{version: 145, name: "mcp_server_access_and_operations", checksum: "sha256:mcp-server-access-and-operations-v145", apply: func(tx *gorm.DB) error {
		return tx.AutoMigrate(&model.MCPAccessToken{}, &model.MCPOperation{})
	}},
	{version: 146, name: "retire_inspiration_external_sources", checksum: "sha256:retire-inspiration-external-sources-v146", apply: migrateRetireInspirationExternalSources},
	{version: 147, name: "mcp_install_credentials_and_access_policy", checksum: "sha256:mcp-install-credentials-and-access-policy-v147", apply: func(tx *gorm.DB) error {
		return tx.AutoMigrate(&model.MCPAccessToken{}, &model.MCPClientCredential{}, &model.MCPInstallGrant{})
	}},
	{version: 148, name: "workbench_template_fields", checksum: "sha256:workbench-template-fields-v148", apply: func(tx *gorm.DB) error {
		return tx.AutoMigrate(&model.WorkbenchPreset{})
	}},
	{version: 149, name: "account_totp", checksum: "sha256:account-totp-v149", apply: func(tx *gorm.DB) error {
		if err := tx.AutoMigrate(&model.AuthSession{}, &model.UserTOTP{}, &model.TOTPChallenge{}); err != nil {
			return err
		}
		admins := tx.Model(&model.User{}).Select("id").Where("role = ?", model.UserRoleAdmin)
		return tx.Where("user_id IN (?) AND totp_verified_at IS NULL", admins).Delete(&model.AuthSession{}).Error
	}},
	{version: 150, name: "auth_session_totp_columns", checksum: "sha256:auth-session-totp-columns-v150", apply: func(tx *gorm.DB) error {
		// 部分旧库已登记 149，单独补列，避免重放其中的管理员会话清理。
		migrator := tx.Migrator()
		for _, field := range []string{"TOTPVerifiedAt", "TOTPSetupUntil"} {
			if !migrator.HasColumn(&model.AuthSession{}, field) {
				if err := migrator.AddColumn(&model.AuthSession{}, field); err != nil {
					return err
				}
			}
		}
		return nil
	}},
	{version: 151, name: "database_backup_artifact_reconciled", checksum: "sha256:database-backup-artifact-reconciled-v151", apply: func(tx *gorm.DB) error {
		if !tx.Migrator().HasColumn(&model.DatabaseBackup{}, "ArtifactReconciled") {
			if err := tx.AutoMigrate(&model.DatabaseBackup{}); err != nil {
				return err
			}
		}
		// 迁移 139 已登记的旧库不会重建备份表，调度器只查询明确为 false 的记录。
		return tx.Model(&model.DatabaseBackup{}).Where("artifact_reconciled IS NULL").UpdateColumn("artifact_reconciled", false).Error
	}},
	{version: 152, name: "drama_revision_history", checksum: "sha256:drama-revision-history-v152", apply: func(tx *gorm.DB) error {
		return tx.AutoMigrate(&model.DramaRevision{}, &model.DramaRevisionResource{})
	}},
	{version: 153, name: "drama_history_media_hold", checksum: "sha256:drama-history-media-hold-v153", apply: func(tx *gorm.DB) error {
		if !tx.Migrator().HasColumn(&model.DramaEpisode{}, "HistoryMediaHeld") {
			return tx.Migrator().AddColumn(&model.DramaEpisode{}, "HistoryMediaHeld")
		}
		return nil
	}},
	{version: 154, name: "mcp_operation_source", checksum: "sha256:mcp-operation-source-v154", apply: func(tx *gorm.DB) error {
		if !tx.Migrator().HasColumn(&model.MCPOperation{}, "SourceName") {
			return tx.Migrator().AddColumn(&model.MCPOperation{}, "SourceName")
		}
		return nil
	}},
	{version: 155, name: "ecommerce_mcp_script", checksum: "sha256:ecommerce-mcp-script-v155", apply: func(tx *gorm.DB) error {
		if !tx.Migrator().HasColumn(&model.EcommerceProject{}, "MCPScriptJSON") {
			return tx.Migrator().AddColumn(&model.EcommerceProject{}, "MCPScriptJSON")
		}
		return nil
	}},
	{version: 156, name: "remake_and_persona", checksum: "sha256:remake-and-persona-v156", apply: func(tx *gorm.DB) error {
		return tx.AutoMigrate(&model.CreativeRecord{}, &model.CreativeRevision{}, &model.CreativeResource{}, &model.RemakeMediaJob{})
	}},
	{version: 157, name: "mcp_work_actions", checksum: "sha256:mcp-work-actions-v157", apply: func(tx *gorm.DB) error {
		return tx.AutoMigrate(&model.MCPWorkAction{})
	}},
	{version: 158, name: "mcp_client_consents", checksum: "sha256:mcp-client-consents-v158", apply: func(tx *gorm.DB) error {
		return tx.AutoMigrate(&model.MCPAccessToken{}, &model.MCPOperation{}, &model.MCPClientConsent{})
	}},
	{version: 159, name: "video_series", checksum: "sha256:video-series-v159", apply: func(tx *gorm.DB) error {
		return tx.AutoMigrate(&model.VideoSeries{}, &model.VideoSeriesResource{})
	}},
	{version: 160, name: "retire_inspiration_sponsors", checksum: "sha256:retire-inspiration-sponsors-v160", apply: func(tx *gorm.DB) error {
		for _, table := range []string{"inspiration_sponsor_receipts", "inspiration_sponsor_dailies", "inspiration_sponsors"} {
			if err := tx.Exec("DROP TABLE IF EXISTS " + table).Error; err != nil {
				return fmt.Errorf("清理灵感赞助表 %s：%w", table, err)
			}
		}
		return nil
	}},
	{version: 161, name: "wallet_pricing_cards", checksum: "sha256:wallet-pricing-cards-v161", apply: migrateWalletPricingCards},
	{version: 162, name: "drama_production_control", checksum: "sha256:drama-production-control-v162", apply: migrateDramaProductionControl},
	{version: 163, name: "agent_project_memories", checksum: "sha256:agent-project-memories-v163", apply: migrateAgentProjectMemories},
	{version: 164, name: "cloud_agent_runner_lease", checksum: "sha256:cloud-agent-runner-lease-v164", apply: func(tx *gorm.DB) error {
		// A previous binary's process does not own a migrated execution.
		return ensureColumns(tx, &model.CloudAgentExecution{}, "RunnerToken", "RunnerExpiresAt")
	}},
	{version: 165, name: "agent_productions", checksum: "sha256:agent-productions-v165", apply: func(tx *gorm.DB) error {
		// Historical conversations cannot be used to infer an owner's production
		// scope or spending authority. Start both relations empty on upgrade.
		return tx.AutoMigrate(&model.AgentProduction{}, &model.AgentProductionBinding{})
	}},
	{version: 166, name: "skill_entitlements", checksum: "sha256:skill-entitlements-v166", apply: func(tx *gorm.DB) error {
		// 旧技能默认免费，已有安装状态不能推断为购买或赠送记录。
		if err := ensureColumnsIfTableExists(tx, &model.Skill{}, "IsPaid", "PriceMicrocredits"); err != nil {
			return err
		}
		return tx.AutoMigrate(&model.SkillEntitlement{})
	}},
	{version: 167, name: "skill_display_settings", checksum: "sha256:skill-display-settings-v167", apply: addColumnsIfTableExistsMigration(&model.Skill{}, "CustomAuthorName", "InitialPurchaseCount")},
	{version: 168, name: "skill_governance", checksum: "sha256:skill-governance-v168", apply: func(tx *gorm.DB) error {
		return tx.AutoMigrate(&model.SkillUpdateCandidate{}, &model.AdminNotification{}, &model.SkillScriptApproval{}, &model.SkillScriptRun{})
	}},
	{version: 169, name: "quality_issues", checksum: "sha256:quality-issues-v169", apply: func(tx *gorm.DB) error {
		return tx.AutoMigrate(&model.QualityIssue{})
	}},
	{version: 170, name: "topup_product_marketing", checksum: "sha256:topup-product-marketing-v170", apply: migrateTopupProductMarketing},
}

func migrateTopupProductMarketing(tx *gorm.DB) error {
	if err := ensureColumnsIfTableExists(tx, &model.TopupProduct{}, "CardTheme", "UrgencyText", "ShowUnitValue"); err != nil {
		return err
	}
	if tx.Dialector.Name() == "postgres" && tx.Migrator().HasTable(&model.TopupProduct{}) && tx.Migrator().HasColumn(&model.TopupProduct{}, "Subtitle") {
		if err := tx.Exec("ALTER TABLE topup_products ALTER COLUMN subtitle TYPE varchar(48)").Error; err != nil {
			return err
		}
	}
	return nil
}

func migrateAgentProjectMemories(tx *gorm.DB) error {
	// 旧会话没有可验证的项目或分支边界，保留空值，不从历史正文推测归属。
	run := &model.CloudAgentExecution{}
	if err := ensureColumns(tx, run, "MemoryScope"); err != nil {
		return err
	}
	if !tx.Migrator().HasIndex(run, "MemoryScope") {
		if err := tx.Migrator().CreateIndex(run, "MemoryScope"); err != nil {
			return err
		}
	}
	return tx.AutoMigrate(&model.AgentProjectMemory{}, &model.AgentProjectMemoryRevision{})
}

// V143 has already been applied locally. Retain its ledger identity and schema
// only for migration replay; these fields are not part of the runtime model.
type userInspirationV143 struct {
	model.UserInspiration
	PlaybackSource      string `gorm:"size:16;not null;default:file"`
	DouyinVideoID       string `gorm:"size:32"`
	SourceURL           string `gorm:"size:2000"`
	SourceAuthor        string `gorm:"size:160"`
	SourceInspirationID string `gorm:"size:64;index:idx_user_inspirations_source_inspiration_id"`
}

func (userInspirationV143) TableName() string { return "user_inspirations" }

func migrateInspirationPlayback(tx *gorm.DB) error {
	if err := tx.AutoMigrate(&userInspirationV143{}); err != nil {
		return err
	}
	if err := tx.Model(&model.UserInspiration{}).Where("playback_source IS NULL OR playback_source = ''").UpdateColumn("playback_source", "file").Error; err != nil {
		return err
	}
	// Keyset batches keep migration memory bounded even when snapshots are large.
	last := ""
	for {
		rows := []model.UserInspiration{}
		if err := tx.Select("id", "canvas_snapshot", "canvas_resources").Where("id > ? AND canvas_snapshot <> ''", last).Order("id").Limit(25).Find(&rows).Error; err != nil {
			return err
		}
		if len(rows) == 0 {
			break
		}
		for index := range rows {
			row := &rows[index]
			assets.RefreshInspirationPreview(row)
			if err := tx.Model(&model.UserInspiration{}).Where("id = ?", row.ID).UpdateColumns(map[string]any{"preview_image": row.PreviewImage, "preview_video": row.PreviewVideo}).Error; err != nil {
				return err
			}
			last = row.ID
		}
	}
	for _, statement := range []string{
		"CREATE INDEX IF NOT EXISTS idx_inspiration_public_page ON user_inspirations (status, created_at DESC, id)",
		"CREATE INDEX IF NOT EXISTS idx_inspiration_owner_page ON user_inspirations (owner_id, created_at DESC, id)",
	} {
		if err := tx.Exec(statement).Error; err != nil {
			return err
		}
	}
	return nil
}

func migrateRetireInspirationExternalSources(tx *gorm.DB) error {
	if !tx.Migrator().HasTable(&model.UserInspiration{}) {
		return nil
	}
	if err := tx.Exec("DROP INDEX IF EXISTS idx_user_inspirations_source_inspiration_id").Error; err != nil {
		return err
	}
	for _, column := range []string{"playback_source", "douyin_video_id", "source_url", "source_author", "source_inspiration_id"} {
		if tx.Migrator().HasColumn(&userInspirationV143{}, column) {
			if err := tx.Exec("ALTER TABLE user_inspirations DROP COLUMN " + column).Error; err != nil {
				return err
			}
		}
	}
	return nil
}

func migrateRetireDiscoverAndExternalInspirations(tx *gorm.DB) error {
	if tx.Migrator().HasTable(&model.SystemSetting{}) {
		var setting model.SystemSetting
		err := tx.Where("key = ?", "feature_availability").Take(&setting).Error
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		if err == nil && strings.TrimSpace(setting.ValueJSON) != "" {
			var fields map[string]json.RawMessage
			if err := json.Unmarshal([]byte(setting.ValueJSON), &fields); err != nil || fields == nil {
				return errors.New("功能开放配置格式无效，停止清理发现与外部灵感")
			}
			_, hadHall := fields["homeHallMode"]
			_, hadSources := fields["inspirationSourcesVisible"]
			if hadHall || hadSources {
				delete(fields, "homeHallMode")
				delete(fields, "inspirationSourcesVisible")
				payload, err := json.Marshal(fields)
				if err != nil {
					return err
				}
				if err := tx.Model(&model.SystemSetting{}).Where("key = ?", setting.Key).UpdateColumn("value_json", string(payload)).Error; err != nil {
					return err
				}
			}
		}
		if err := tx.Where("key IN ?", []string{"inspiration_feed", "inspiration_feed_sync"}).Delete(&model.SystemSetting{}).Error; err != nil {
			return err
		}
	}
	// Only retired catalog records are removed. Cloned user canvases, resources,
	// inspirations and the immutable migration ledgers remain untouched.
	for _, table := range []string{"discover_canvas_likes", "discover_canvas_clones", "discover_canvases", "inspiration_feed_entries"} {
		if err := tx.Migrator().DropTable(table); err != nil {
			return fmt.Errorf("清理退场灵感表 %s：%w", table, err)
		}
	}
	return nil
}

func migrateBannerRecurringSchedule(tx *gorm.DB) error {
	if !tx.Migrator().HasTable(&model.BannerAnnouncement{}) {
		return nil
	}
	if !tx.Migrator().HasColumn(&model.BannerAnnouncement{}, "Schedule") {
		if err := tx.Migrator().AddColumn(&model.BannerAnnouncement{}, "Schedule"); err != nil {
			return fmt.Errorf("添加常驻通知周期时间表字段：%w", err)
		}
	}
	return nil
}

func migrateWalletPricingCards(tx *gorm.DB) error {
	m := tx.Migrator()
	if m.HasTable(&model.SystemSetting{}) {
		if err := tx.Where("key = ?", "membership_sales").Delete(&model.SystemSetting{}).Error; err != nil {
			return err
		}
	}
	if err := tx.Exec("DROP INDEX IF EXISTS idx_payment_orders_membership_ends_at").Error; err != nil {
		return err
	}
	for _, target := range []struct {
		table   string
		columns []string
	}{
		{"users", []string{"membership_until"}},
		{"payment_orders", []string{"membership_days", "membership_group", "membership_starts_at", "membership_ends_at", "promotion_display"}},
		{"topup_products", []string{"membership_days", "membership_group", "badge_color", "card_theme", "urgency_text", "promotion_display", "show_unit_value"}},
	} {
		for _, column := range target.columns {
			if !m.HasColumn(target.table, column) {
				continue
			}
			if err := tx.Exec("ALTER TABLE " + target.table + " DROP COLUMN " + column).Error; err != nil {
				return fmt.Errorf("清理字段 %s.%s：%w", target.table, column, err)
			}
		}
	}
	if !m.HasTable(&model.TopupProduct{}) {
		return nil
	}
	if err := tx.Where("kind = ?", "membership").Delete(&model.TopupProduct{}).Error; err != nil {
		return err
	}
	if err := ensureColumns(tx, &model.TopupProduct{}, "UsageEstimate"); err != nil {
		return err
	}
	if err := tx.Exec("UPDATE topup_products SET subtitle = substr(subtitle, 1, 24), revision = revision + 1 WHERE length(subtitle) > 24").Error; err != nil {
		return err
	}
	if tx.Dialector.Name() == "postgres" {
		if err := tx.Exec("ALTER TABLE topup_products ALTER COLUMN subtitle TYPE varchar(24)").Error; err != nil {
			return err
		}
	}
	// 旧目录同类可有多个主推。优先保留已上架且按目录顺序排在最前的套餐。
	if err := tx.Exec(`WITH ranked AS (
		SELECT id, ROW_NUMBER() OVER (
			PARTITION BY kind ORDER BY CASE WHEN enabled THEN 0 ELSE 1 END, sort_order, amount_fen, created_at, id
		) AS position FROM topup_products WHERE featured = TRUE
	) UPDATE topup_products SET featured = FALSE, revision = revision + 1
	WHERE id IN (SELECT id FROM ranked WHERE position > 1)`).Error; err != nil {
		return err
	}
	return tx.Exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_topup_products_featured_kind ON topup_products(kind) WHERE featured = TRUE").Error
}

func migrateBannerPresentationCountdown(tx *gorm.DB) error {
	if !tx.Migrator().HasTable(&model.BannerAnnouncement{}) {
		return tx.AutoMigrate(&model.BannerAnnouncement{})
	}
	hadStylePreset := tx.Migrator().HasColumn(&model.BannerAnnouncement{}, "StylePreset")
	for _, field := range []string{"StylePreset", "Palette", "LabelText", "CTALabel", "CountdownMode", "CountdownAt"} {
		if !tx.Migrator().HasColumn(&model.BannerAnnouncement{}, field) {
			if err := tx.Migrator().AddColumn(&model.BannerAnnouncement{}, field); err != nil {
				return fmt.Errorf("添加公告展示字段 %s：%w", field, err)
			}
		}
	}
	// Only legacy rows need a presentation inferred from their former visual type.
	if hadStylePreset {
		return nil
	}
	return tx.Exec(`UPDATE banner_announcements SET style_preset = CASE notice_type
		WHEN 'notice' THEN 'aurora'
		WHEN 'activity' THEN 'festival'
		WHEN 'update' THEN 'ocean'
		WHEN 'warning' THEN 'sunset'
		ELSE 'graphite' END`).Error
}

// Keep migration 134 executable without restoring removed runtime fields.
type walletProductCopyV134 struct {
	SellingPoints string `gorm:"column:selling_points;type:text;not null;default:'[]'"`
}

func (walletProductCopyV134) TableName() string { return "topup_products" }

func migrateRetireWalletProductCopy(tx *gorm.DB) error {
	if !tx.Migrator().HasTable("topup_products") {
		return nil
	}
	for _, column := range []string{"description", "selling_points"} {
		if tx.Migrator().HasColumn("topup_products", column) {
			if err := tx.Exec("ALTER TABLE topup_products DROP COLUMN " + column).Error; err != nil {
				return fmt.Errorf("移除套餐介绍字段 %s：%w", column, err)
			}
		}
	}
	return nil
}

func migrateWalletProductOffers(tx *gorm.DB) error {
	for _, target := range []struct {
		entity any
		fields []string
	}{
		{&model.TopupProduct{}, []string{"Revision", "ReferenceAmountFen", "BadgeText", "Featured", "BonusCreditsMicrocredits", "BonusStorageBytes"}},
		{&walletProductCopyV134{}, []string{"SellingPoints"}},
		{&model.PaymentOrder{}, []string{"ProductRevision", "ReferenceAmountFen", "BonusCreditsMicrocredits", "BonusStorageBytes"}},
	} {
		if !tx.Migrator().HasTable(target.entity) {
			continue
		}
		for _, field := range target.fields {
			if !tx.Migrator().HasColumn(target.entity, field) {
				if err := tx.Migrator().AddColumn(target.entity, field); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

// A retired, never-published feature may be removed only before it has any
// financial history. Refuse instead of erasing an entitlement or guessing a refund.
func migrateRetireMembership(tx *gorm.DB) error {
	for _, table := range []string{"membership_credit_allocations", "membership_credit_ledgers", "membership_credit_grants", "membership_subscription_terms"} {
		if !tx.Migrator().HasTable(table) {
			continue
		}
		var count int64
		if err := tx.Table(table).Count(&count).Error; err != nil {
			return err
		}
		if count != 0 {
			return fmt.Errorf("会员退场前发现 %s 有 %d 条权益或资金记录，拒绝删除", table, count)
		}
	}
	if tx.Migrator().HasTable("payment_orders") {
		query := tx.Table("payment_orders").Where("product_kind = ?", "membership")
		for _, column := range []string{"membership_offer_id", "membership_snapshot_json"} {
			if tx.Migrator().HasColumn("payment_orders", column) {
				query = query.Or("COALESCE(" + column + ", '') <> ''")
			}
		}
		if tx.Migrator().HasTable("topup_products") {
			query = query.Or("product_id IN (?)", tx.Table("topup_products").Select("id").Where("kind = ?", "membership"))
		}
		var count int64
		if err := query.Count(&count).Error; err != nil {
			return err
		}
		if count != 0 {
			return fmt.Errorf("会员退场前发现 %d 条关联支付订单，拒绝删除", count)
		}
	}
	if tx.Migrator().HasTable("credit_ledger_entries") {
		var count int64
		if err := tx.Table("credit_ledger_entries").Where("type IN ?", []string{"membership_grant", "membership_expire"}).Count(&count).Error; err != nil {
			return err
		}
		if count != 0 {
			return fmt.Errorf("会员退场前发现 %d 条会员积分流水，拒绝删除", count)
		}
	}
	if tx.Migrator().HasTable("billing_orders") {
		for _, column := range []string{"model_credit_reserved_microcredits", "model_credit_consumed_microcredits", "model_credit_refunded_microcredits", "expired_refund_microcredits", "membership_discount_basis_points"} {
			if !tx.Migrator().HasColumn("billing_orders", column) {
				continue
			}
			query := tx.Table("billing_orders").Where("COALESCE(" + column + ", 0) <> 0")
			if column == "membership_discount_basis_points" {
				query = query.Where(column+" <> ?", 10000)
			}
			var count int64
			if err := query.Count(&count).Error; err != nil {
				return err
			}
			if count != 0 {
				return fmt.Errorf("会员退场前发现账单 %s 有非空会员资金，拒绝删除", column)
			}
		}
	}
	if tx.Migrator().HasTable("membership_offers") && tx.Migrator().HasTable("topup_products") {
		var count int64
		if err := tx.Table("membership_offers AS offers").Joins("JOIN topup_products p ON p.id = offers.product_id").Where("COALESCE(p.kind, '') <> ?", "membership").Count(&count).Error; err != nil {
			return err
		}
		if count != 0 {
			return errors.New("会员规格引用了其他类型商品，拒绝删除")
		}
	}
	if tx.Migrator().HasTable("topup_products") {
		if err := tx.Exec("DELETE FROM topup_products WHERE kind = ?", "membership").Error; err != nil {
			return err
		}
	}
	for _, table := range []string{"membership_credit_allocations", "membership_credit_ledgers", "membership_credit_grants", "membership_subscription_terms", "membership_offers", "membership_plans"} {
		if tx.Migrator().HasTable(table) {
			if err := tx.Migrator().DropTable(table); err != nil {
				return err
			}
		}
	}
	for _, target := range []struct{ table, column string }{
		{"payment_orders", "membership_offer_id"},
		{"payment_orders", "membership_snapshot_json"},
		{"billing_orders", "membership_channel_model_id"},
		{"billing_orders", "logical_model_id"},
		{"billing_orders", "model_credit_reserved_microcredits"},
		{"billing_orders", "model_credit_consumed_microcredits"},
		{"billing_orders", "model_credit_refunded_microcredits"},
		{"billing_orders", "expired_refund_microcredits"},
		{"billing_orders", "wallet_refunded_microcredits"},
		{"billing_orders", "membership_discount_basis_points"},
	} {
		if !tx.Migrator().HasTable(target.table) || !tx.Migrator().HasColumn(target.table, target.column) {
			continue
		}
		index := "idx_" + target.table + "_" + target.column
		if tx.Migrator().HasIndex(target.table, index) {
			if err := tx.Migrator().DropIndex(target.table, index); err != nil {
				return err
			}
		}
		if err := tx.Exec("ALTER TABLE " + target.table + " DROP COLUMN " + target.column).Error; err != nil {
			return fmt.Errorf("移除会员专属列 %s.%s：%w", target.table, target.column, err)
		}
	}
	return nil
}

// Retired migrations remain verifiable for existing databases; new databases do not execute or record them.
var retiredCustomSchemaMigrations = []migration{
	{version: 130, name: "membership_plans_and_entitlements", checksum: "sha256:membership-plans-and-entitlements-v130"},
	{version: 131, name: "membership_channel_model_identity", checksum: "sha256:membership-channel-model-identity-v131"},
	{version: 132, name: "membership_badge_color", checksum: "sha256:membership-badge-color-v132"},
	{version: 105, name: "novel_creation", checksum: "sha256:novel-creation-v105-20261114"},
	{version: 106, name: "novel_skill_category", checksum: "sha256:novel-skill-category-v106-20261114"},
	{version: 107, name: "novel_chapter_workspace", checksum: "sha256:novel-chapter-workspace-v107-20261114"},
	{version: 108, name: "novel_writing_operations", checksum: "sha256:novel-writing-operations-v108-20261115"},
	{version: 109, name: "novel_planning", checksum: "sha256:novel-planning-v109-20261115"},
	{version: 110, name: "novel_reference_learning", checksum: "sha256:novel-reference-learning-v110-20261115"},
	{version: 111, name: "novel_reference_structure", checksum: "sha256:novel-reference-structure-v111-20261115"},
	{version: 112, name: "novel_story_state", checksum: "sha256:novel-story-state-v112-20261115"},
	{version: 113, name: "novel_chapter_audit", checksum: "sha256:novel-chapter-audit-v113-20261115"},
	{version: 114, name: "novel_plan_refinement", checksum: "sha256:novel-plan-refinement-v114-20261115"},
	{version: 115, name: "novel_chapter_refinement", checksum: "sha256:novel-chapter-refinement-v115-20261115"},
	{version: 116, name: "novel_plan_batches", checksum: "sha256:novel-plan-batches-v116-20261115"},
	{version: 117, name: "novel_chapter_batches", checksum: "sha256:novel-chapter-batches-v117-20261115"},
	{version: 118, name: "novel_project_import", checksum: "sha256:novel-project-import-v118-20261115"},
	{version: 119, name: "cloud_agent_novel_scope", checksum: "sha256:cloud-agent-novel-scope-v119-20261115"},
	{version: 120, name: "novel_workflows", checksum: "sha256:novel-workflows-v120-20261115"},
	{version: 125, name: "creation_templates", checksum: "sha256:creation-templates-v125"},
	{version: 126, name: "creation_template_review", checksum: "sha256:creation-template-review-v126"},
	{version: 127, name: "creation_template_description", checksum: "sha256:creation-template-description-v127"},
	{version: 144, name: "inspiration_sponsors", checksum: "sha256:inspiration-sponsors-v144"},
}

// Historical schemas keep released migrations executable after the runtime feature is removed.
type workbenchToolV102 struct {
	model.WorkbenchTool
	SkillRefsJSON string `gorm:"type:text"`
}

func (workbenchToolV102) TableName() string { return "workbench_tools" }

type workbenchPresetV102 struct {
	model.WorkbenchPreset
	SkillRefsJSON string `gorm:"type:text"`
}

func (workbenchPresetV102) TableName() string { return "workbench_presets" }

type userEcommerceSkillV102 struct {
	UserID               string `gorm:"primaryKey;size:36"`
	SkillID              string `gorm:"primaryKey;size:128"`
	InstalledContentHash string `gorm:"size:64"`
	CreatedAt            time.Time
	UpdatedAt            time.Time
}

func (userEcommerceSkillV102) TableName() string { return "user_ecommerce_skills" }

// userInspirationV123 保留已退场列的读取映射，供迁移安全删除旧库字段。
type userInspirationV123 struct {
	Visibility string `gorm:"column:visibility"`
	PromptZh   string `gorm:"column:prompt_zh"`
	Tags       string `gorm:"column:tags"`
	Ratio      string `gorm:"column:ratio"`
}

func (userInspirationV123) TableName() string { return "user_inspirations" }

type inspirationFeedEntryV124 struct {
	Tags string `gorm:"column:tags"`
}

func (inspirationFeedEntryV124) TableName() string { return "inspiration_feed_entries" }

func migrateUserInspirationPublicWork(tx *gorm.DB) error {
	if !tx.Migrator().HasTable(&model.UserInspiration{}) {
		return nil
	}
	for _, field := range []string{"WorkURL", "CoverResourceID", "WorkResourceID", "CanvasID"} {
		if !tx.Migrator().HasColumn(&model.UserInspiration{}, field) {
			if err := tx.Migrator().AddColumn(&model.UserInspiration{}, field); err != nil {
				return err
			}
		}
	}
	if err := tx.Exec("UPDATE user_inspirations SET work_url = image WHERE mode = ? AND (work_url IS NULL OR work_url = '')", "image").Error; err != nil {
		return err
	}
	if err := tx.Exec("DROP INDEX IF EXISTS idx_user_inspirations_visibility").Error; err != nil {
		return err
	}
	for _, retired := range []struct {
		field, column string
	}{
		{"Visibility", "visibility"},
		{"PromptZh", "prompt_zh"},
		{"Tags", "tags"},
		{"Ratio", "ratio"},
	} {
		if !tx.Migrator().HasColumn(&userInspirationV123{}, retired.field) {
			continue
		}
		if err := tx.Exec("ALTER TABLE user_inspirations DROP COLUMN " + retired.column).Error; err != nil {
			return err
		}
	}
	return nil
}

func migrateRetireInspirationFeedTags(tx *gorm.DB) error {
	if !tx.Migrator().HasTable(&model.InspirationFeedEntry{}) || !tx.Migrator().HasColumn(&inspirationFeedEntryV124{}, "Tags") {
		return nil
	}
	return tx.Exec("ALTER TABLE inspiration_feed_entries DROP COLUMN tags").Error
}

type ecommerceVideoRunV103 struct {
	ID             string `gorm:"primaryKey;size:36"`
	UserID         string `gorm:"size:36;not null;uniqueIndex:idx_ecommerce_video_idempotency,priority:1;index:idx_ecommerce_video_project,priority:1"`
	ProjectID      string `gorm:"size:80;not null;index:idx_ecommerce_video_project,priority:2"`
	IdempotencyKey string `gorm:"size:80;not null;uniqueIndex:idx_ecommerce_video_idempotency,priority:2"`
	RequestHash    string `gorm:"size:64;not null"`
	Status         string `gorm:"size:24;not null;index:idx_ecommerce_video_claim,priority:1"`
	Stage          string `gorm:"size:24;not null"`
	CurrentSegment int
	SegmentCount   int
	TargetSeconds  int
	RequestJSON    string     `gorm:"type:text;not null"`
	PlanJSON       string     `gorm:"type:text;not null"`
	PlannerTaskID  string     `gorm:"size:36"`
	CurrentTaskID  string     `gorm:"size:36"`
	RenderTaskID   string     `gorm:"size:36"`
	Error          string     `gorm:"type:text"`
	Version        int64      `gorm:"not null;default:1"`
	LeaseOwner     string     `gorm:"size:80"`
	LeaseExpiresAt *time.Time `gorm:"index:idx_ecommerce_video_claim,priority:2"`
	CreatedAt      time.Time  `gorm:"index:idx_ecommerce_video_project,priority:3"`
	UpdatedAt      time.Time
}

func (ecommerceVideoRunV103) TableName() string { return "ecommerce_video_runs" }

func migrateRetireWorkbenchSkillBindings(tx *gorm.DB) error {
	for _, table := range []string{"workbench_tools", "workbench_presets"} {
		if !tx.Migrator().HasTable(table) || !tx.Migrator().HasColumn(table, "skill_refs_json") {
			continue
		}
		if err := tx.Table(table).
			Where("skill_refs_json IS NOT NULL AND TRIM(skill_refs_json) NOT IN ?", []string{"", "[]", "null"}).
			Updates(map[string]any{"skill_refs_json": "[]", "version": gorm.Expr("version + 1"), "updated_at": time.Now().UTC()}).Error; err != nil {
			return fmt.Errorf("清理工作台技能绑定 %s：%w", table, err)
		}
	}
	return nil
}

// These are the identities actually shipped by the mixed-ledger branch.
// They are accepted only while converting that history, never by normal validation.
var mixedOfficialMigrations = []struct {
	version                       int64
	target                        int64
	name, checksum, localChecksum string
}{
	{123, 101, "creation_conversation_history", "sha256:creation-conversation-history-v101", "sha256:creation-conversation-history-v123"},
	{124, 102, "wechat_oauth", "sha256:wechat-oauth-v102", "sha256:wechat-oauth-v124"},
	{125, 103, "mcp_tenant_boundaries", "sha256:mcp-tenant-boundaries-v103", "sha256:mcp-tenant-boundaries-v125"},
	{126, 104, "agent_storage_limits", "sha256:agent-storage-limits-v104", "sha256:agent-storage-limits-v126"},
	{127, 105, "image_usage_billing", "sha256:image-usage-billing-v105", "sha256:image-usage-billing-v127"},
	{128, 106, "team_workspaces", "sha256:team-workspaces-v106", ""},
	{129, 107, "company_workgroups", "sha256:company-workgroups-v107", ""},
	{130, 108, "shared_workspace_content", "sha256:shared-workspace-content-v108", ""},
}

// normalizeCustomMigrationLedger runs under MigrateSchema's transaction and lock.
// It moves only fully identified history; it never replays business migrations.
func normalizeCustomMigrationLedger(tx *gorm.DB) error {
	var rows []schemaMigration
	if err := tx.Where("version >= ?", 101).Order("version").Find(&rows).Error; err != nil {
		return fmt.Errorf("读取旧定制迁移账本：%w", err)
	}
	custom := make(map[int64]migration)
	for _, items := range [][]migration{customSchemaMigrations, retiredCustomSchemaMigrations} {
		for _, item := range items {
			if item.version <= 122 {
				custom[item.version] = item
			}
		}
	}
	official := make(map[int64]migration, len(schemaMigrations))
	for _, item := range schemaMigrations {
		official[item.version] = item
	}
	legacy := false
	for _, row := range rows {
		// A future upstream migration may reuse an old custom name or number.
		// Its full current identity takes precedence over historical detection.
		if item, ok := official[row.Version]; ok && row.Name == item.name && row.Checksum == item.checksum {
			continue
		}
		if item, ok := custom[row.Version]; ok && row.Name == item.name {
			legacy = true
		}
		for _, item := range mixedOfficialMigrations {
			if row.Version == item.version && row.Name == item.name {
				legacy = true
			}
		}
	}
	if !legacy {
		return nil
	}
	var targets int64
	if err := tx.Model(&customSchemaMigration{}).Count(&targets).Error; err != nil {
		return err
	}
	if targets != 0 {
		return fmt.Errorf("定制迁移目标账本已有记录，拒绝覆盖旧迁移历史")
	}
	type relocation struct {
		source schemaMigration
		target schemaMigration
		custom bool
	}
	moves := make([]relocation, 0, len(rows))
	seen := make(map[int64]bool)
	var last int64
	for _, row := range rows {
		last = row.Version
		seen[row.Version] = true
		if item, ok := custom[row.Version]; ok {
			if err := validateMigrationRecord(row, item); err != nil {
				return err
			}
			if err := validateMixedMigrationStructure(tx, row.Name); err != nil {
				return fmt.Errorf("旧定制迁移 %d 结构不完整：%w", row.Version, err)
			}
			moves = append(moves, relocation{source: row, target: row, custom: true})
			continue
		}
		found := false
		for _, item := range mixedOfficialMigrations {
			if row.Version != item.version {
				continue
			}
			found = true
			if row.Name != item.name || (row.Checksum != item.checksum && (item.localChecksum == "" || row.Checksum != item.localChecksum)) {
				return fmt.Errorf("旧官方迁移 %d 名称或校验和不匹配", row.Version)
			}
			if err := validateMixedMigrationStructure(tx, row.Name); err != nil {
				return fmt.Errorf("旧官方迁移 %d 结构不完整：%w", row.Version, err)
			}
			target := row
			target.Version, target.Checksum = item.target, item.checksum
			moves = append(moves, relocation{source: row, target: target})
			break
		}
		if !found {
			return fmt.Errorf("旧混合账本含未知迁移 %d（%s），拒绝转换", row.Version, row.Name)
		}
	}
	for _, item := range customSchemaMigrations {
		if item.version <= 122 && item.version <= last && !seen[item.version] {
			return fmt.Errorf("旧定制账本缺少迁移 %d（%s）", item.version, item.name)
		}
	}
	for _, item := range mixedOfficialMigrations {
		if item.version <= last && !seen[item.version] {
			return fmt.Errorf("旧官方账本缺少迁移 %d（%s）", item.version, item.name)
		}
	}
	// Validate every source before removing any row. The enclosing transaction
	// restores both ledgers if a later insert, migration, or verification fails.
	for _, move := range moves {
		result := tx.Where("version = ? AND name = ? AND checksum = ?", move.source.Version, move.source.Name, move.source.Checksum).Delete(&schemaMigration{})
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return fmt.Errorf("旧迁移 %d 转换影响 %d 行", move.source.Version, result.RowsAffected)
		}
	}
	for _, move := range moves {
		table := "schema_migrations"
		if move.custom {
			table = "custom_schema_migrations"
		}
		if err := tx.Table(table).Create(&move.target).Error; err != nil {
			return fmt.Errorf("写入 %s 迁移 %d：%w", table, move.target.Version, err)
		}
	}
	return nil
}

func validateMixedMigrationStructure(tx *gorm.DB, name string) error {
	type columnCheck struct {
		entity   any
		columns  []string
		optional bool
	}
	var tables []any
	var columns []columnCheck
	switch name {
	case "inspiration_playback_sources":
		columns = []columnCheck{{&model.UserInspiration{}, []string{"preview_image", "preview_video"}, false}}
	case "retire_inspiration_external_sources":
		for _, column := range []string{"playback_source", "douyin_video_id", "source_url", "source_author", "source_inspiration_id"} {
			if tx.Migrator().HasColumn(&userInspirationV143{}, column) {
				return fmt.Errorf("灵感退场字段尚未清理：%s", column)
			}
		}
	case "user_inspirations":
		tables = []any{&model.UserInspiration{}}
		columns = []columnCheck{{&model.UserInspiration{}, []string{"owner_id", "client_id"}, false}}
	case "workbench_skill_sources":
		tables = []any{&userEcommerceSkillV102{}}
		columns = []columnCheck{{&workbenchToolV102{}, []string{"skill_refs_json"}, true}, {&workbenchPresetV102{}, []string{"skill_refs_json"}, true}}
	case "ecommerce_video_runs":
		tables = []any{&ecommerceVideoRunV103{}}
	case "video_prompt_optimization_pricing":
		columns = []columnCheck{
			{&model.ChannelModelPriceTier{}, []string{"prompt_optimization_price_microcredits"}, false},
			{&model.LogicalModel{}, []string{"prompt_optimization_price_microcredits"}, false},
			{&model.BillingOrder{}, []string{"prompt_optimization_enabled", "prompt_optimization_fee_microcredits"}, false},
		}
	case "user_inspiration_references":
		columns = []columnCheck{{&model.UserInspiration{}, []string{"references"}, false}}
	case "creation_conversation_history":
		tables = []any{&model.CreationConversation{}, &model.CreationConversationMessage{}, &model.CreationConversationResource{}}
	case "wechat_oauth":
		columns = []columnCheck{{&model.OAuthState{}, []string{"purpose", "client_id", "profile_json"}, true}}
	case "mcp_tenant_boundaries":
		tables = []any{&model.MCPConnection{}, &model.MCPConnectionGrant{}, &model.MCPStorageUsage{}}
		columns = []columnCheck{{&model.MCPConnection{}, []string{"tools_summary_json", "tool_policies_json", "revision"}, false}}
	case "agent_storage_limits":
		tables = []any{&model.AgentStorageUsage{}}
	case "image_usage_billing":
		columns = []columnCheck{
			{&imageBillingChannelModelPriceTierColumns{}, []string{"image_pricing", "cost_image_pricing"}, true},
			{&imageBillingOrderColumns{}, []string{"image_pricing", "cost_image_pricing", "image_usage", "image_input_images", "image_max_output_images"}, true},
			{&imageBillingLogicalModelColumns{}, []string{"image_pricing"}, true},
		}
	case "team_workspaces":
		tables = teamModels()
		columns = []columnCheck{
			{&model.CreditAccount{}, []string{"id", "kind"}, false},
			{&model.CreditLedgerEntry{}, []string{"account_id"}, true},
			{&model.BillingOrder{}, []string{"billing_account_id"}, true},
		}
	case "company_workgroups":
		columns = []columnCheck{{&model.Team{}, []string{"parent_id"}, false}}
	case "shared_workspace_content":
		tables = []any{&model.Task{}, &model.Asset{}}
		if tx.Migrator().HasTable("team_canvases") {
			return fmt.Errorf("共享工作区旧表尚未完成转换")
		}
	}
	for _, entity := range tables {
		if !tx.Migrator().HasTable(entity) {
			return fmt.Errorf("缺少迁移结果表 %T", entity)
		}
	}
	for _, check := range columns {
		if check.optional && !tx.Migrator().HasTable(check.entity) {
			continue
		}
		for _, column := range check.columns {
			if !tx.Migrator().HasColumn(check.entity, column) {
				return fmt.Errorf("缺少迁移结果字段 %T.%s", check.entity, column)
			}
		}
	}
	return nil
}

func migrateCustomSchema(tx *gorm.DB, after, through int64) error {
	for _, item := range customSchemaMigrations {
		if item.version <= after || (through > 0 && item.version > through) {
			continue
		}
		var row customSchemaMigration
		err := tx.First(&row, "version = ?", item.version).Error
		if err == nil {
			if err := validateMigrationRecord(schemaMigration(row), item); err != nil {
				return err
			}
			continue
		}
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return fmt.Errorf("读取定制迁移 %d：%w", item.version, err)
		}
		if err := item.apply(tx); err != nil {
			return fmt.Errorf("执行定制迁移 %d（%s）：%w", item.version, item.name, err)
		}
		if err := tx.Create(&customSchemaMigration{Version: item.version, Name: item.name, Checksum: item.checksum, AppliedAt: time.Now().UTC()}).Error; err != nil {
			return fmt.Errorf("记录定制迁移 %d：%w", item.version, err)
		}
	}
	return nil
}

// All ledgers reject unknown identities, including retired and future entries.
// A migration run may fill missing entries; readiness requires the whole plan.
func validateLedgerRecords(db *gorm.DB, table string, required, retired []migration, complete bool) error {
	expected := make(map[int64]migration, len(required)+len(retired))
	for _, items := range [][]migration{required, retired} {
		for _, item := range items {
			if _, exists := expected[item.version]; exists {
				return fmt.Errorf("%s 迁移编号 %d 重复", table, item.version)
			}
			expected[item.version] = item
		}
	}
	var rows []schemaMigration
	if err := db.Table(table).Order("version").Find(&rows).Error; err != nil {
		return fmt.Errorf("读取 %s：%w", table, err)
	}
	seen := make(map[int64]bool, len(rows))
	for _, row := range rows {
		item, ok := expected[row.Version]
		if !ok {
			return fmt.Errorf("%s 包含未知迁移 %d（%s）", table, row.Version, row.Name)
		}
		if err := validateMigrationRecord(row, item); err != nil {
			return fmt.Errorf("%s：%w", table, err)
		}
		seen[row.Version] = true
	}
	if complete {
		for _, item := range required {
			if !seen[item.version] {
				return fmt.Errorf("%s 缺少迁移记录 %d（%s）", table, item.version, item.name)
			}
		}
	}
	return nil
}
