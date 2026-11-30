package database

import (
	"errors"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/model"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	_ "modernc.org/sqlite"
)

func createUnrelatedUpgradeTables(t *testing.T, db *gorm.DB) {
	t.Helper()
	if err := db.AutoMigrate(&model.DramaCast{}, &model.DramaEpisode{}, &model.DramaJob{}, &model.DramaSegment{}, &model.DramaTake{}, &model.ApiCallLog{}); err != nil {
		t.Fatal(err)
	}
}

func TestCurrentSchemaVersionMatchesMigrationPlan(t *testing.T) {
	if len(schemaMigrations) == 0 {
		t.Fatal("migration plan is empty")
	}
	for index, item := range schemaMigrations {
		if index > 0 && item.version <= schemaMigrations[index-1].version {
			t.Fatalf("migration versions must be strictly increasing: %d after %d", item.version, schemaMigrations[index-1].version)
		}
	}
	latest := schemaMigrations[len(schemaMigrations)-1].version
	if CurrentSchemaVersion != latest {
		t.Fatalf("supported schema version %d does not match latest migration %d", CurrentSchemaVersion, latest)
	}
	if len(customSchemaMigrations) == 0 {
		t.Fatal("custom migration plan is empty")
	}
	for index, item := range customSchemaMigrations {
		if index > 0 && item.version <= customSchemaMigrations[index-1].version {
			t.Fatalf("custom migration versions must be strictly increasing: %d after %d", item.version, customSchemaMigrations[index-1].version)
		}
	}
	if latest := customSchemaMigrations[len(customSchemaMigrations)-1].version; CurrentCustomSchemaVersion != latest {
		t.Fatalf("supported custom schema version %d does not match latest migration %d", CurrentCustomSchemaVersion, latest)
	}
}

func TestPromptOptimizationMigrationPreservesExistingPrices(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:" + t.Name() + "?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := db.AutoMigrate(&model.ChannelModelPriceTier{}, &model.LogicalModel{}, &model.BillingOrder{}); err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{
		&model.ChannelModelPriceTier{ID: "tier", ChannelModelID: "channel-model", SelectorKey: "{}", UnitPriceMicrocredits: 123},
		&model.LogicalModel{ID: "logical", Code: "video", UnitPriceMicrocredits: 456},
		&model.BillingOrder{ID: "order", IdempotencyKey: "existing", AmountMicrocredits: 789},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, column := range []struct {
		row  any
		name string
	}{
		{&model.ChannelModelPriceTier{}, "prompt_optimization_price_microcredits"},
		{&model.LogicalModel{}, "prompt_optimization_price_microcredits"},
		{&model.BillingOrder{}, "prompt_optimization_enabled"},
		{&model.BillingOrder{}, "prompt_optimization_fee_microcredits"},
	} {
		if err := db.Migrator().DropColumn(column.row, column.name); err != nil {
			t.Fatal(err)
		}
	}
	found := false
	for _, item := range customSchemaMigrations {
		if item.version == 121 {
			found = true
			for range 2 {
				if err := item.apply(db); err != nil {
					t.Fatal(err)
				}
			}
		}
	}
	if !found {
		t.Fatal("prompt optimization migration missing")
	}
	var tier model.ChannelModelPriceTier
	var logical model.LogicalModel
	var order model.BillingOrder
	for _, row := range []any{&tier, &logical, &order} {
		if err := db.First(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	if tier.UnitPriceMicrocredits != 123 || logical.UnitPriceMicrocredits != 456 || order.AmountMicrocredits != 789 || tier.PromptOptimizationPriceMicrocredits != 0 || logical.PromptOptimizationPriceMicrocredits != 0 || order.PromptOptimizationEnabled || order.PromptOptimizationFeeMicrocredits != 0 {
		t.Fatalf("existing pricing changed: tier=%+v logical=%+v order=%+v", tier, logical, order)
	}
}

func TestRetiredMigrationsPreserveExistingLedgerAndSkipNewInstallations(t *testing.T) {
	db, err := gorm.Open(sqlite.Dialector{DriverName: "sqlite", DSN: "file:" + t.Name() + "?mode=memory&cache=shared"}, &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	for _, table := range []string{
		"novel_projects", "novel_workflows", "novel_workflow_steps", "novel_project_import_receipts",
		"novel_chapters", "novel_chapter_candidates", "novel_chapter_batches", "novel_chapter_versions",
		"novel_plan_nodes", "novel_plan_versions", "novel_plan_candidates", "novel_plan_batches",
		"novel_reference_books", "novel_reference_chapters", "novel_reference_runs", "novel_reference_entries",
		"novel_reference_entry_versions", "novel_story_analyses", "novel_story_analysis_versions", "novel_audit_reports",
	} {
		if db.Migrator().HasTable(table) {
			t.Fatalf("new installation created retired table %s", table)
		}
	}
	var retiredCount int64
	if err := db.Model(&customSchemaMigration{}).Where("version BETWEEN ? AND ?", 105, 120).Count(&retiredCount).Error; err != nil || retiredCount != 0 {
		t.Fatalf("new installation fabricated retired migration records: %d, %v", retiredCount, err)
	}
	var roots int64
	if err := db.Model(&model.SkillCurationRoot{}).Where("id = ?", "novel").Count(&roots).Error; err != nil || roots != 0 {
		t.Fatalf("retired skill category was seeded: %d, %v", roots, err)
	}
	for _, column := range []string{"novel_project_id", "novel_chapter_id"} {
		if db.Migrator().HasColumn(&model.CloudAgentExecution{}, column) {
			t.Fatalf("retired Agent column was created: %s", column)
		}
	}
	appliedAt := time.Date(2026, 11, 15, 0, 0, 0, 0, time.UTC)
	for _, item := range retiredCustomSchemaMigrations {
		record := customSchemaMigration{Version: item.version, Name: item.name, Checksum: item.checksum, AppliedAt: appliedAt}
		if err := db.Create(&record).Error; err != nil {
			t.Fatal(err)
		}
	}
	// Existing data is removed by the operator's explicit cleanup, never during startup.
	if err := db.Exec("CREATE TABLE novel_projects (id TEXT PRIMARY KEY, name TEXT)").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Exec("INSERT INTO novel_projects (id, name) VALUES ('existing', 'Keep until cleanup')").Error; err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	for _, item := range retiredCustomSchemaMigrations {
		var actual customSchemaMigration
		if err := db.First(&actual, "version = ?", item.version).Error; err != nil {
			t.Fatal(err)
		}
		if err := validateMigrationRecord(schemaMigration(actual), item); err != nil || !actual.AppliedAt.Equal(appliedAt) {
			t.Fatalf("published migration was rewritten: %+v, %v", actual, err)
		}
	}
	var names []string
	if err := db.Table("novel_projects").Pluck("name", &names).Error; err != nil || len(names) != 1 || names[0] != "Keep until cleanup" {
		t.Fatalf("startup modified retired user data: %v, %v", names, err)
	}
	for _, field := range []string{"checksum", "name"} {
		original := retiredCustomSchemaMigrations[0]
		if err := db.Model(&customSchemaMigration{}).Where("version = ?", original.version).Update(field, "modified").Error; err != nil {
			t.Fatal(err)
		}
		if err := MigrateSchema(db); err == nil {
			t.Fatalf("accepted changed retired migration %s", field)
		}
		if _, err := ReadSchemaStatus(db); err == nil {
			t.Fatalf("schema readiness accepted changed retired migration %s", field)
		}
		if err := db.Model(&customSchemaMigration{}).Where("version = ?", original.version).Updates(map[string]any{"name": original.name, "checksum": original.checksum}).Error; err != nil {
			t.Fatal(err)
		}
	}
}

func TestWorkbenchSkillSourcesMigrationPreservesToolsAndScopesInstallations(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:" + t.Name() + "?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	for _, table := range []string{"workbench_tools", "workbench_presets"} {
		if err := db.Exec("CREATE TABLE " + table + " (id text PRIMARY KEY, name text)").Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Exec("INSERT INTO " + table + " (id, name) VALUES ('existing', '原数据')").Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, migration := range customSchemaMigrations {
		if migration.name != "workbench_skill_sources" {
			continue
		}
		for i := 0; i < 2; i++ {
			if err := migration.apply(db); err != nil {
				t.Fatal(err)
			}
		}
	}
	for _, table := range []string{"workbench_tools", "workbench_presets"} {
		if !db.Migrator().HasColumn(table, "skill_refs_json") {
			t.Fatalf("missing skill refs: %s", table)
		}
		var name string
		if err := db.Table(table).Select("name").Where("id = ?", "existing").Scan(&name).Error; err != nil || name != "原数据" {
			t.Fatal(name, err)
		}
	}
	for _, userID := range []string{"one", "two"} {
		if err := db.Create(&userEcommerceSkillV102{UserID: userID, SkillID: "same-managed-skill"}).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Create(&userEcommerceSkillV102{UserID: "one", SkillID: "same-managed-skill"}).Error; err == nil {
		t.Fatal("duplicate installation accepted")
	}
}

func TestRetireWorkbenchSkillBindingsPreservesCatalogAndMigrationHistory(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:" + t.Name() + "?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	if err := db.Where("version = ?", 104).Delete(&customSchemaMigration{}).Error; err != nil {
		t.Fatal(err)
	}
	var history []customSchemaMigration
	if err := db.Where("version IN ?", []int64{101, 102, 103}).Order("version").Find(&history).Error; err != nil {
		t.Fatal(err)
	}
	for _, table := range []string{"workbench_tools", "workbench_presets"} {
		for _, row := range []map[string]any{
			{"id": "bound", "name": "保留名称", "skill_refs_json": `[{"source":"library","skillId":"keep-skill"}]`, "version": 7},
			{"id": "empty", "name": "未绑定", "skill_refs_json": "[]", "version": 3},
		} {
			if err := db.Table(table).Create(row).Error; err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := db.Create(&userEcommerceSkillV102{UserID: "owner", SkillID: "keep-skill"}).Error; err != nil {
		t.Fatal(err)
	}
	for attempt := 0; attempt < 2; attempt++ {
		if err := MigrateSchema(db); err != nil {
			t.Fatal(err)
		}
	}
	for _, table := range []string{"workbench_tools", "workbench_presets"} {
		var rows []struct {
			ID, Name, SkillRefsJSON string
			Version                 int
		}
		if err := db.Table(table).Order("id").Find(&rows).Error; err != nil || len(rows) != 2 {
			t.Fatalf("catalog rows %s: %+v %v", table, rows, err)
		}
		if rows[0].ID != "bound" || rows[0].Name != "保留名称" || rows[0].SkillRefsJSON != "[]" || rows[0].Version != 8 || rows[1].Version != 3 {
			t.Fatalf("unexpected retirement result %s: %+v", table, rows)
		}
	}
	var installations int64
	if err := db.Model(&userEcommerceSkillV102{}).Count(&installations).Error; err != nil || installations != 1 {
		t.Fatalf("skill installation changed: %d %v", installations, err)
	}
	for _, before := range history {
		var after customSchemaMigration
		if err := db.First(&after, "version = ?", before.Version).Error; err != nil || after.Name != before.Name || after.Checksum != before.Checksum || !after.AppliedAt.Equal(before.AppliedAt) {
			t.Fatalf("released migration changed: before=%+v after=%+v err=%v", before, after, err)
		}
	}
}

func TestUserInspirationMigrationCreatesOwnerImportIdentity(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:" + t.Name() + "?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	var found bool
	for _, item := range customSchemaMigrations {
		if item.name != "user_inspirations" {
			continue
		}
		found = true
		for attempt := 0; attempt < 2; attempt++ {
			if err := item.apply(db); err != nil {
				t.Fatal(err)
			}
		}
	}
	if !found || !db.Migrator().HasTable(&model.UserInspiration{}) || !db.Migrator().HasIndex(&model.UserInspiration{}, "idx_user_inspirations_owner_client") {
		t.Fatal("user inspirations migration or owner import identity index missing")
	}
	clientID := "custom:old-local-entry"
	first := model.UserInspiration{ID: "first", OwnerID: "owner", ClientID: &clientID, Mode: "image", Title: "title", Image: "/inspirations/a.png", Prompt: "prompt"}
	if err := db.Create(&first).Error; err != nil {
		t.Fatal(err)
	}
	var stored model.UserInspiration
	if err := db.First(&stored, "id = ?", first.ID).Error; err != nil || stored.Title != "title" {
		t.Fatalf("migration must persist the entry: %#v %v", stored, err)
	}
	first.ID = "duplicate"
	if err := db.Create(&first).Error; err == nil {
		t.Fatal("duplicate import identity must be rejected")
	}
	first.ID, first.OwnerID = "other-owner", "other"
	if err := db.Create(&first).Error; err != nil {
		t.Fatalf("another owner must have its own import identity: %v", err)
	}
}

func TestUserInspirationReferencesMigrationPreservesExistingRows(t *testing.T) {
	db, err := gorm.Open(sqlite.Dialector{DriverName: "sqlite", DSN: "file:" + t.Name() + "?mode=memory&cache=shared"}, &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := db.AutoMigrate(&model.UserInspiration{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Migrator().DropColumn(&model.UserInspiration{}, "References"); err != nil {
		t.Fatal(err)
	}
	if err := db.Exec("INSERT INTO user_inspirations (id, owner_id, mode, title, image, prompt) VALUES (?, ?, ?, ?, ?, ?)", "old", "owner", "image", "保留旧灵感", "/inspirations/cover.webp", "正文").Error; err != nil {
		t.Fatal(err)
	}
	found := false
	for _, migration := range customSchemaMigrations {
		if migration.name != "user_inspiration_references" {
			continue
		}
		found = true
		for attempt := 0; attempt < 2; attempt++ {
			if err := migration.apply(db); err != nil {
				t.Fatal(err)
			}
		}
	}
	var stored model.UserInspiration
	if !found || !db.Migrator().HasColumn(&model.UserInspiration{}, "References") {
		t.Fatal("references migration missing")
	}
	if err := db.First(&stored, "id = ?", "old").Error; err != nil || stored.Title != "保留旧灵感" || len(stored.References) != 0 {
		t.Fatalf("existing inspiration changed: %#v %v", stored, err)
	}
	stored.References = []model.InspirationReference{{Kind: "image", URL: "https://example.com/ref.png"}}
	if err := db.Save(&stored).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.First(&stored, "id = ?", "old").Error; err != nil || len(stored.References) != 1 {
		t.Fatalf("reference not persisted: %#v %v", stored, err)
	}
}

func TestUserInspirationPublicWorkMigrationDropsRetiredColumns(t *testing.T) {
	db, err := gorm.Open(sqlite.Dialector{DriverName: "sqlite", DSN: "file:" + t.Name() + "?mode=memory&cache=shared"}, &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := db.Exec(`CREATE TABLE user_inspirations (
		id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, client_id TEXT,
		visibility TEXT NOT NULL DEFAULT 'private', mode TEXT NOT NULL,
		title TEXT NOT NULL, description TEXT, image TEXT NOT NULL,
		prompt TEXT NOT NULL, prompt_zh TEXT, category TEXT, tags TEXT,
		ratio TEXT, "references" TEXT, created_at DATETIME, updated_at DATETIME
	)`).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Exec(`INSERT INTO user_inspirations (id, owner_id, mode, title, image, prompt, visibility, prompt_zh, tags, ratio) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		"old", "owner", "image", "旧灵感", "/inspirations/cover.webp", "正文", "private", "中文", `["tag"]`, "16:9").Error; err != nil {
		t.Fatal(err)
	}
	for attempt := 0; attempt < 2; attempt++ {
		if err := migrateUserInspirationPublicWork(db); err != nil {
			t.Fatal(err)
		}
	}
	for _, field := range []string{"WorkURL", "CoverResourceID", "WorkResourceID", "CanvasID"} {
		if !db.Migrator().HasColumn(&model.UserInspiration{}, field) {
			t.Fatalf("missing new column %s", field)
		}
	}
	for _, field := range []string{"Visibility", "PromptZh", "Tags", "Ratio"} {
		if db.Migrator().HasColumn(&userInspirationV123{}, field) {
			t.Fatalf("retired column %s still present", field)
		}
	}
	var stored model.UserInspiration
	if err := db.First(&stored, "id = ?", "old").Error; err != nil || stored.WorkURL != "/inspirations/cover.webp" || stored.Image != "/inspirations/cover.webp" || stored.Prompt != "正文" {
		t.Fatalf("existing inspiration changed: %#v %v", stored, err)
	}
	if err := db.Exec(`CREATE TABLE inspiration_feed_entries (
		id TEXT PRIMARY KEY, source_id TEXT NOT NULL, mode TEXT NOT NULL,
		title TEXT NOT NULL, description TEXT, image TEXT NOT NULL,
		prompt TEXT NOT NULL, category TEXT, tags TEXT, credit TEXT,
		source_url TEXT, content_hash TEXT NOT NULL, published_at DATETIME,
		first_seen_at DATETIME NOT NULL, created_at DATETIME, updated_at DATETIME
	)`).Error; err != nil {
		t.Fatal(err)
	}
	for attempt := 0; attempt < 2; attempt++ {
		if err := migrateRetireInspirationFeedTags(db); err != nil {
			t.Fatal(err)
		}
	}
	if db.Migrator().HasColumn(&inspirationFeedEntryV124{}, "Tags") || !db.Migrator().HasColumn(&model.InspirationFeedEntry{}, "Prompt") {
		t.Fatal("feed tags migration did not preserve the feed table")
	}
}

type channelModelProtocolV58 struct {
	ID       string `gorm:"primaryKey;size:36"`
	Protocol string `gorm:"size:32;index"`
}

func (channelModelProtocolV58) TableName() string { return "channel_models" }

func TestMigrateChannelModelProtocolLengthPreservesExistingRows(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:migration-channel-protocol-length?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&channelModelProtocolV58{}); err != nil {
		t.Fatal(err)
	}
	legacy := channelModelProtocolV58{ID: "existing", Protocol: "chat-completion"}
	if err := db.Create(&legacy).Error; err != nil {
		t.Fatal(err)
	}
	if err := migrateChannelModelProtocolLength(db); err != nil {
		t.Fatalf("migrateChannelModelProtocolLength() error = %v", err)
	}
	statement := &gorm.Statement{DB: db}
	if err := statement.Parse(&model.ChannelModel{}); err != nil {
		t.Fatal(err)
	}
	protocolField := statement.Schema.LookUpField("Protocol")
	if protocolField == nil || protocolField.Size != 64 {
		t.Fatalf("protocol field size = %#v, want 64", protocolField)
	}
	var stored struct {
		Protocol string
	}
	if err := db.Table("channel_models").Select("protocol").Where("id = ?", legacy.ID).Scan(&stored).Error; err != nil {
		t.Fatal(err)
	}
	if stored.Protocol != legacy.Protocol {
		t.Fatalf("existing protocol = %q, want %q", stored.Protocol, legacy.Protocol)
	}
}

func TestMigrateSchemaRecordsAndValidatesVersion(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:migration-version?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	status, err := ReadSchemaStatus(db)
	if err != nil {
		t.Fatal(err)
	}
	if !status.Ready || status.Current != CurrentSchemaVersion {
		t.Fatalf("unexpected schema status: %#v", status)
	}
	if !db.Migrator().HasTable(&model.UploadReservation{}) {
		t.Fatal("upload reservation migration missing")
	}
	if !db.Migrator().HasIndex(&model.DramaSettingsPreset{}, "idx_drama_settings_presets_user_updated") || !db.Migrator().HasIndex(&model.DramaSettingsPreset{}, "idx_drama_settings_presets_user_name") {
		t.Fatal("short drama settings preset migration missing")
	}
	if !db.Migrator().HasTable(&model.WorkbenchTool{}) || !db.Migrator().HasTable(&model.WorkbenchPreset{}) {
		t.Fatal("schema migration v54 did not create workbench tool and preset tables")
	}
	if !db.Migrator().HasIndex(&model.WorkbenchTool{}, "idx_workbench_tools_kind_enabled_sort") {
		t.Fatal("schema migration v54 did not create the workbench catalog index")
	}
	if !db.Migrator().HasIndex(&model.WorkbenchPreset{}, "idx_workbench_presets_tool_enabled_sort") {
		t.Fatal("schema migration v54 did not create the workbench preset index")
	}
	if !db.Migrator().HasIndex(&schemaMigration{}, "idx_schema_migrations_applied_at") {
		t.Fatal("schema migration v2 did not create the applied_at index")
	}
	if !db.Migrator().HasIndex(&model.ProjectAssetCandidate{}, "idx_project_asset_candidates_pending_identity") {
		t.Fatal("schema migration v3 did not create candidate identity index")
	}
	if !db.Migrator().HasTable(&model.AgentProfile{}) || !db.Migrator().HasIndex(&model.AgentProfile{}, "idx_agent_profiles_scope") {
		t.Fatal("schema migration v15 did not create scoped Agent profiles")
	}
	if !db.Migrator().HasTable(&model.AgentLesson{}) || !db.Migrator().HasIndex(&model.AgentLesson{}, "idx_agent_lessons_status") {
		t.Fatal("schema migration v16 did not create Agent lessons")
	}
	if !db.Migrator().HasIndex(&model.AgentLesson{}, "idx_agent_lessons_author_status") {
		t.Fatal("schema migration v17 did not create owner status index")
	}
	if !db.Migrator().HasTable(&model.AgentMemorySetting{}) {
		t.Fatal("schema migration v18 did not create agent memory settings")
	}
	if !db.Migrator().HasColumn(&model.PaymentProviderConfig{}, "plugin_version") || !db.Migrator().HasColumn(&model.PaymentOrder{}, "plugin_version") {
		t.Fatal("schema migration v19 did not add payment plugin version columns")
	}
	if !db.Migrator().HasTable(&model.BannerAnnouncement{}) {
		t.Fatal("schema migration v20 did not create banner announcements")
	}
	if !db.Migrator().HasColumn(&model.BannerAnnouncement{}, "title_runs") {
		t.Fatal("schema migration v21 did not create banner announcements title_runs")
	}
	if !db.Migrator().HasColumn(&model.BannerAnnouncement{}, "notice_type") {
		t.Fatal("schema migration v22 did not create banner announcements notice_type")
	}
	if !db.Migrator().HasTable(&model.AuthVerification{}) ||
		!db.Migrator().HasTable(&model.NotificationQuota{}) ||
		!db.Migrator().HasTable(&model.SMSChannel{}) ||
		!db.Migrator().HasTable(&model.SMSRecord{}) {
		t.Fatal("schema migration v35 did not create auth notification tables")
	}
	if !db.Migrator().HasColumn(&model.User{}, "phone") ||
		!db.Migrator().HasColumn(&model.User{}, "email_verified_at") ||
		!db.Migrator().HasColumn(&model.User{}, "phone_verified_at") ||
		!db.Migrator().HasColumn(&model.EmailVerificationCode{}, "attempts") {
		t.Fatal("schema migration v35 did not add authentication verification fields")
	}
	if !db.Migrator().HasTable(&model.CloudAgentGeminiCache{}) {
		t.Fatal("schema migration v36 did not create Gemini cache table")
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatalf("migration should be idempotent: %v", err)
	}
}

func TestMigrateSchemaV118PreservesLegacyDramaVideoLengths(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:" + t.Name() + "?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	for _, statement := range []string{
		"ALTER TABLE drama_segments DROP COLUMN prompt_content_duration_ms",
		"ALTER TABLE drama_segments DROP COLUMN video_content_duration_ms",
		"ALTER TABLE drama_takes DROP COLUMN content_duration_ms",
		"DELETE FROM schema_migrations WHERE version = 118",
		"INSERT INTO drama_segments (id, video_resource_id, prompt_seconds, video_seconds) VALUES ('segment', 'video', 15, 15)",
		"INSERT INTO drama_takes (id, owner_id, kind, resource_id, duration_ms) VALUES ('take', 'segment', 'video', 'video', 14940)",
	} {
		if err := db.Exec(statement).Error; err != nil {
			t.Fatal(err)
		}
	}
	for range 2 {
		if err := MigrateSchema(db); err != nil {
			t.Fatal(err)
		}
	}
	var segment model.DramaSegment
	if err := db.Where("prompt_content_duration_ms IS NULL AND video_content_duration_ms IS NULL").First(&segment, "id = ?", "segment").Error; err != nil {
		t.Fatal(err)
	}
	var take model.DramaTake
	if err := db.Where("content_duration_ms IS NULL").First(&take, "id = ?", "take").Error; err != nil {
		t.Fatal(err)
	}
	if segment.VideoResourceID != "video" || segment.PromptSeconds != 15 || segment.VideoSeconds != 15 || take.ResourceID != "video" || take.DurationMs != 14940 {
		t.Fatalf("unexpected migrated segment and take: %+v, %+v", segment, take)
	}
}

func TestMigrateSchemaV56UpgradesProviderCatalogV55(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:migration-sql-perf-v56?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	var catalogMigration schemaMigration
	if err := db.First(&catalogMigration, "version = ?", 55).Error; err != nil {
		t.Fatal(err)
	}
	if catalogMigration.Name != "provider_catalog_source" || catalogMigration.Checksum != "sha256:provider-catalog-source-v55" {
		t.Fatalf("provider catalog migration identity changed: %#v", catalogMigration)
	}
	for _, item := range []struct {
		entity any
		index  string
	}{
		{&model.ApiCallLog{}, "idx_api_logs_created_epoch"},
		{&model.ApiCallLog{}, "idx_api_logs_user_created"},
		{&model.Task{}, "idx_tasks_created_epoch"},
		{&model.Task{}, "idx_tasks_user_project_created"},
		{&model.CreditLedgerEntry{}, "idx_credit_ledger_user_type"},
	} {
		if err := db.Migrator().DropIndex(item.entity, item.index); err != nil {
			t.Fatal(err)
		}
	}
	for _, entity := range []any{&model.ApiCallLog{}, &model.Task{}} {
		if err := db.Migrator().DropColumn(entity, "CreatedAtEpoch"); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Where("version = ?", 56).Delete(&schemaMigration{}).Error; err != nil {
		t.Fatal(err)
	}
	createdAt := time.Date(2026, 10, 15, 12, 30, 0, 0, time.UTC)
	for _, table := range []string{"api_call_logs", "tasks"} {
		if err := db.Table(table).Create(map[string]any{"id": "legacy-" + table, "created_at": createdAt}).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatalf("upgrade from provider catalog v55: %v", err)
	}
	for _, table := range []string{"api_call_logs", "tasks"} {
		var epoch int64
		if err := db.Table(table).Select("created_at_epoch").Where("id = ?", "legacy-"+table).Scan(&epoch).Error; err != nil {
			t.Fatal(err)
		}
		if epoch != createdAt.Unix() {
			t.Fatalf("%s legacy timestamp = %d, want %d", table, epoch, createdAt.Unix())
		}
	}
	for _, item := range []struct {
		entity any
		index  string
	}{
		{&model.ApiCallLog{}, "idx_api_logs_user_created"},
		{&model.Task{}, "idx_tasks_user_project_created"},
		{&model.CreditLedgerEntry{}, "idx_credit_ledger_user_type"},
	} {
		if !db.Migrator().HasIndex(item.entity, item.index) {
			t.Fatalf("v56 did not restore %s", item.index)
		}
	}
	var after schemaMigration
	if err := db.First(&after, "version = ?", 55).Error; err != nil {
		t.Fatal(err)
	}
	if after != catalogMigration {
		t.Fatalf("v56 rewrote provider catalog migration: before=%#v after=%#v", catalogMigration, after)
	}
	if !db.Migrator().HasColumn(&model.ModelChannel{}, "CatalogProviderID") || !db.Migrator().HasColumn(&model.ChannelModel{}, "CatalogModelKey") {
		t.Fatal("provider catalog columns missing after v56 upgrade")
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatalf("v56 upgrade should be idempotent: %v", err)
	}
}

func TestMigrateSchemaNormalizesLegacyWorkbenchMigrationV51(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:migration-legacy-workbench-v51?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	// 旧账本只到工作台迁移（记为 51），不包含之后新增的迁移。
	if err := db.Where("version >= ? AND version <> ?", 51, workbenchToolsMigrationVersion).Delete(&schemaMigration{}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&schemaMigration{}).Where("version = ?", 54).Updates(map[string]any{
		"version":  51,
		"name":     workbenchToolsMigrationName,
		"checksum": legacyWorkbenchToolsMigrationChecksum,
	}).Error; err != nil {
		t.Fatal(err)
	}

	if err := MigrateSchema(db); err != nil {
		t.Fatalf("legacy workbench migration should be normalized: %v", err)
	}
	status, err := ReadSchemaStatus(db)
	if err != nil {
		t.Fatal(err)
	}
	if !status.Ready || status.Current != CurrentSchemaVersion {
		t.Fatalf("unexpected normalized schema status: %#v", status)
	}
	var normalized schemaMigration
	if err := db.First(&normalized, "version = ?", workbenchToolsMigrationVersion).Error; err != nil {
		t.Fatal(err)
	}
	if normalized.Name != workbenchToolsMigrationName || normalized.Checksum != workbenchToolsMigrationChecksum {
		t.Fatalf("normalized workbench migration = %#v", normalized)
	}
	for _, item := range schemaMigrations {
		var count int64
		if err := db.Model(&schemaMigration{}).Where("version = ? AND name = ? AND checksum = ?", item.version, item.name, item.checksum).Count(&count).Error; err != nil {
			t.Fatal(err)
		}
		if item.version != workbenchToolsMigrationVersion && count != 1 {
			t.Fatalf("migration %d was not restored: %#v", item.version, item)
		}
	}
}

func TestMigrateSchemaV35UpgradesExistingDatabase(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:migration-auth-notifications-v35?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}

	for _, table := range []any{&model.AuthVerification{}, &model.NotificationQuota{}, &model.SMSChannel{}, &model.SMSRecord{}} {
		if err := db.Migrator().DropTable(table); err != nil {
			t.Fatal(err)
		}
	}
	for _, column := range []string{"phone", "email_verified_at", "phone_verified_at"} {
		if err := db.Migrator().DropColumn(&model.User{}, column); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Migrator().DropColumn(&model.EmailVerificationCode{}, "attempts"); err != nil {
		t.Fatal(err)
	}
	if err := db.Where("version = ?", 35).Delete(&schemaMigration{}).Error; err != nil {
		t.Fatal(err)
	}

	if err := MigrateSchema(db); err != nil {
		t.Fatalf("upgrade from v34: %v", err)
	}
	for _, table := range []any{&model.AuthVerification{}, &model.NotificationQuota{}, &model.SMSChannel{}, &model.SMSRecord{}} {
		if !db.Migrator().HasTable(table) {
			t.Fatalf("migration v35 did not restore table %T", table)
		}
	}
	for _, column := range []string{"phone", "email_verified_at", "phone_verified_at"} {
		if !db.Migrator().HasColumn(&model.User{}, column) {
			t.Fatalf("migration v35 did not restore users.%s", column)
		}
	}
	if !db.Migrator().HasColumn(&model.EmailVerificationCode{}, "attempts") {
		t.Fatal("migration v35 did not restore email verification attempts")
	}
}

func TestMigrateSchemaV15UpgradesExistingDatabase(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:migration-agent-profiles-v15?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	if err := db.Migrator().DropTable(&model.AgentProfile{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Where("version = ?", 15).Delete(&schemaMigration{}).Error; err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatalf("upgrade from v14: %v", err)
	}
	if !db.Migrator().HasTable(&model.AgentProfile{}) || !db.Migrator().HasIndex(&model.AgentProfile{}, "idx_agent_profiles_scope") {
		t.Fatal("v15 upgrade did not install Agent profile table and scope index")
	}
	status, err := ReadSchemaStatus(db)
	if err != nil || !status.Ready || status.Current != CurrentSchemaVersion {
		t.Fatalf("unexpected upgraded schema status: %+v, %v", status, err)
	}
}

func TestMigrateSchemaV16UpgradesExistingDatabase(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:migration-agent-lessons-v16?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	if err := db.Migrator().DropTable(&model.AgentLesson{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Where("version = ?", 16).Delete(&schemaMigration{}).Error; err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatalf("upgrade from v15: %v", err)
	}
	if !db.Migrator().HasTable(&model.AgentLesson{}) || !db.Migrator().HasIndex(&model.AgentLesson{}, "idx_agent_lessons_status") {
		t.Fatal("v16 upgrade did not install Agent lesson table and status index")
	}
	status, err := ReadSchemaStatus(db)
	if err != nil || !status.Ready || status.Current != CurrentSchemaVersion {
		t.Fatalf("unexpected upgraded schema status: %+v, %v", status, err)
	}
}

func TestMigrateSchemaV17UpgradesExistingDatabase(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:migration-agent-lessons-v17?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	if err := db.Migrator().DropIndex(&model.AgentLesson{}, "idx_agent_lessons_author_status"); err != nil {
		t.Fatal(err)
	}
	if err := db.Where("version = ?", 17).Delete(&schemaMigration{}).Error; err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatalf("upgrade from v16: %v", err)
	}
	if !db.Migrator().HasIndex(&model.AgentLesson{}, "idx_agent_lessons_author_status") {
		t.Fatal("v17 upgrade did not install owner status index")
	}
	status, err := ReadSchemaStatus(db)
	if err != nil || !status.Ready || status.Current != CurrentSchemaVersion {
		t.Fatalf("unexpected upgraded schema status: %+v, %v", status, err)
	}
}

func TestMigrateSchemaV18UpgradesExistingDatabase(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:migration-agent-memory-settings-v18?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	if err := db.Migrator().DropTable(&model.AgentMemorySetting{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Where("version = ?", 18).Delete(&schemaMigration{}).Error; err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatalf("upgrade from v17: %v", err)
	}
	if !db.Migrator().HasTable(&model.AgentMemorySetting{}) {
		t.Fatal("v18 upgrade did not install agent memory settings")
	}
	status, err := ReadSchemaStatus(db)
	if err != nil || !status.Ready || status.Current != CurrentSchemaVersion {
		t.Fatalf("unexpected upgraded schema status: %+v, %v", status, err)
	}
}

func TestMigrateSchemaV19AddsPaymentPluginVersion(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:migration-payment-plugin-version-v19?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	if err := db.Migrator().DropColumn(&model.PaymentProviderConfig{}, "PluginVersion"); err != nil {
		t.Fatal(err)
	}
	if err := db.Migrator().DropColumn(&model.PaymentOrder{}, "PluginVersion"); err != nil {
		t.Fatal(err)
	}
	if err := db.Where("version = ?", 19).Delete(&schemaMigration{}).Error; err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatalf("upgrade from v18: %v", err)
	}
	if !db.Migrator().HasColumn(&model.PaymentProviderConfig{}, "plugin_version") {
		t.Fatal("v19 upgrade did not add payment_provider_configs.plugin_version")
	}
	if !db.Migrator().HasColumn(&model.PaymentOrder{}, "plugin_version") {
		t.Fatal("v19 upgrade did not add payment_orders.plugin_version")
	}
	status, err := ReadSchemaStatus(db)
	if err != nil || !status.Ready || status.Current != CurrentSchemaVersion {
		t.Fatalf("unexpected upgraded schema status: %+v, %v", status, err)
	}
}

func TestMigrateSchemaV20UpgradesExistingDatabaseWithBannerAnnouncements(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:migration-banner-announcements-v20?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	if !db.Migrator().HasTable(&model.BannerAnnouncement{}) {
		t.Fatal("v20 migration did not create banner_announcements table")
	}
	// 模拟旧库升级：删表 + 删除 v20 记录，重跑迁移应能重建。
	if err := db.Migrator().DropTable(&model.BannerAnnouncement{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Where("version = ?", 20).Delete(&schemaMigration{}).Error; err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatalf("upgrade from v19: %v", err)
	}
	if !db.Migrator().HasTable(&model.BannerAnnouncement{}) {
		t.Fatal("v20 upgrade did not reinstall banner_announcements table")
	}
	status, err := ReadSchemaStatus(db)
	if err != nil || !status.Ready || status.Current != CurrentSchemaVersion {
		t.Fatalf("unexpected upgraded schema status: %+v, %v", status, err)
	}
}

func TestMigrateSchemaV21AddsBannerAnnouncementTitleRuns(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:migration-banner-title-runs-v21?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	if !db.Migrator().HasColumn(&model.BannerAnnouncement{}, "title_runs") {
		t.Fatal("v21 migration did not add banner_announcements.title_runs")
	}
	legacy := &model.BannerAnnouncement{ID: "legacy-banner", Title: "旧库通知", Status: "active"}
	if err := db.Create(legacy).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Migrator().DropColumn(&model.BannerAnnouncement{}, "title_runs"); err != nil {
		t.Fatal(err)
	}
	if err := db.Where("version = ?", 21).Delete(&schemaMigration{}).Error; err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatalf("upgrade from v20: %v", err)
	}
	if !db.Migrator().HasColumn(&model.BannerAnnouncement{}, "title_runs") {
		t.Fatal("v21 upgrade did not restore banner_announcements.title_runs")
	}
	var stored model.BannerAnnouncement
	if err := db.First(&stored, "id = ?", "legacy-banner").Error; err != nil {
		t.Fatal(err)
	}
	if stored.Title != "旧库通知" {
		t.Fatalf("legacy banner lost during upgrade: %+v", stored)
	}
	status, err := ReadSchemaStatus(db)
	if err != nil || !status.Ready || status.Current != CurrentSchemaVersion {
		t.Fatalf("unexpected upgraded schema status: %+v, %v", status, err)
	}
}

func TestMigrateSchemaV22AddsBannerAnnouncementNoticeType(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:migration-banner-notice-type-v22?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	if !db.Migrator().HasColumn(&model.BannerAnnouncement{}, "notice_type") {
		t.Fatal("v22 migration did not add banner_announcements.notice_type")
	}
	legacy := &model.BannerAnnouncement{ID: "legacy-banner-v21", Title: "旧库通知", TitleRunsJSON: `[{"text":"旧库通知"}]`, Status: "active"}
	if err := db.Create(legacy).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Migrator().DropColumn(&model.BannerAnnouncement{}, "notice_type"); err != nil {
		t.Fatal(err)
	}
	if err := db.Where("version = ?", 22).Delete(&schemaMigration{}).Error; err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatalf("upgrade from v21: %v", err)
	}
	if !db.Migrator().HasColumn(&model.BannerAnnouncement{}, "notice_type") {
		t.Fatal("v22 upgrade did not restore banner_announcements.notice_type")
	}
	var stored model.BannerAnnouncement
	if err := db.First(&stored, "id = ?", "legacy-banner-v21").Error; err != nil {
		t.Fatal(err)
	}
	if stored.Title != "旧库通知" || stored.TitleRunsJSON != `[{"text":"旧库通知"}]` {
		t.Fatalf("legacy banner lost during upgrade: %+v", stored)
	}
	status, err := ReadSchemaStatus(db)
	if err != nil || !status.Ready || status.Current != CurrentSchemaVersion {
		t.Fatalf("unexpected upgraded schema status: %+v, %v", status, err)
	}
}

func TestMigrateSchemaV23BackfillsCanvasRevisions(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:migration-canvas-revisions-v23?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	if err := db.Migrator().DropTable(&model.CanvasSnapshotResource{}, &model.CanvasSnapshot{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Migrator().DropColumn(&model.CanvasProject{}, "Revision"); err != nil {
		t.Fatal(err)
	}
	if err := db.Exec(`INSERT INTO canvas_projects (id, user_id, title, payload_json) VALUES ('legacy', 'owner', 'Existing canvas', '{"nodes":[]}')`).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Where("version = ?", 23).Delete(&schemaMigration{}).Error; err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	var project model.CanvasProject
	if err := db.First(&project, "id = ?", "legacy").Error; err != nil {
		t.Fatal(err)
	}
	if project.Revision != 1 || project.PayloadJSON != `{"nodes":[]}` {
		t.Fatalf("legacy canvas changed: %+v", project)
	}
	if !db.Migrator().HasTable(&model.CanvasSnapshot{}) || !db.Migrator().HasTable(&model.CanvasSnapshotResource{}) {
		t.Fatal("history tables missing")
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatalf("migration not idempotent: %v", err)
	}
}

func TestMigrateSchemaV8AllowsReusingArchivedLogicalModelCode(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:migration-logical-model-active-code?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Exec(`CREATE TABLE logical_models (id text PRIMARY KEY, code text NOT NULL, archived_at datetime)`).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Exec(`CREATE UNIQUE INDEX idx_logical_models_code ON logical_models(code)`).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Exec(`INSERT INTO logical_models(id, code, archived_at) VALUES ('archived', 'gpt-image-2', CURRENT_TIMESTAMP)`).Error; err != nil {
		t.Fatal(err)
	}
	if err := migrateSchemaV8(db); err != nil {
		t.Fatal(err)
	}
	if err := db.Exec(`INSERT INTO logical_models(id, code, archived_at) VALUES ('active', 'gpt-image-2', NULL)`).Error; err != nil {
		t.Fatalf("reusing archived code after migration: %v", err)
	}
	if err := db.Exec(`INSERT INTO logical_models(id, code, archived_at) VALUES ('duplicate', 'gpt-image-2', NULL)`).Error; err == nil {
		t.Fatal("active logical model code must remain unique")
	}
}

func TestMigrateSchemaV12AddsAgentTokenChargeLimit(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:migration-agent-token-charge-limit?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Exec(`CREATE TABLE billing_orders (id text PRIMARY KEY)`).Error; err != nil {
		t.Fatal(err)
	}
	if err := migrateSchemaV12(db); err != nil {
		t.Fatal(err)
	}
	if !db.Migrator().HasColumn(&model.BillingOrder{}, "ChargeLimitMicrocredits") {
		t.Fatal("migration v12 did not add Agent token charge limit")
	}
}

func TestMigrateSchemaRejectsChecksumMismatch(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:migration-checksum?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&schemaMigration{}).Where("version = ?", CurrentSchemaVersion).Update("checksum", "changed").Error; err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err == nil || !strings.Contains(err.Error(), "校验和不一致") {
		t.Fatalf("expected checksum mismatch, got %v", err)
	}
	if err := RequireSchemaVersion(db); err == nil || !strings.Contains(err.Error(), "校验和不一致") {
		t.Fatalf("schema verification must reject checksum mismatch, got %v", err)
	}
}

func TestMigrateSchemaV3NormalizesLegacyAccessoryCategory(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:migration-asset-taxonomy?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.Asset{}, &model.ProjectAssetCandidate{}); err != nil {
		t.Fatal(err)
	}
	asset := model.Asset{ID: "asset-1", UserID: "user-1", Kind: "image", Category: model.AssetCategory("accessory"), Title: "旧配饰"}
	candidate := model.ProjectAssetCandidate{ID: "candidate-1", ProjectID: "project-1", Name: "旧配饰候选", Category: model.AssetCategory("accessory"), Status: "pending_confirmation"}
	if err := db.Create(&asset).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&candidate).Error; err != nil {
		t.Fatal(err)
	}
	if err := migrateSchemaV3(db); err != nil {
		t.Fatal(err)
	}
	if err := db.First(&asset, "id = ?", asset.ID).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.First(&candidate, "id = ?", candidate.ID).Error; err != nil {
		t.Fatal(err)
	}
	if asset.Category != model.AssetCategoryProp || candidate.Category != model.AssetCategoryProp {
		t.Fatalf("legacy accessory categories = %q/%q, want prop/prop", asset.Category, candidate.Category)
	}
	if candidate.NameKey != model.AssetCandidateNameKey(candidate.Name) {
		t.Fatalf("candidate name key = %q", candidate.NameKey)
	}
}

func TestMigrateSchemaV4AddsResourceUploadKeyToExistingSchema(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:migration-resource-upload-key?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Exec(`CREATE TABLE resources (id TEXT PRIMARY KEY, user_id TEXT NOT NULL)`).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.ModelChannel{}, &model.ChannelModel{}, &model.ChannelModelPriceTier{}, &model.BillingOrder{}, &model.OAuthState{}); err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&schemaMigration{}); err != nil {
		t.Fatal(err)
	}
	for _, item := range schemaMigrations[:3] {
		if err := db.Create(&schemaMigration{Version: item.version, Name: item.name, Checksum: item.checksum, AppliedAt: time.Now().UTC()}).Error; err != nil {
			t.Fatal(err)
		}
	}

	if err := MigrateSchema(db); err != nil {
		t.Fatalf("migrate existing schema: %v", err)
	}
	if !db.Migrator().HasColumn(&model.Resource{}, "upload_key") {
		t.Fatal("resource upload_key column was not added")
	}
	if !db.Migrator().HasIndex(&model.Resource{}, "idx_resources_user_upload_key") {
		t.Fatal("resource upload key index was not added")
	}
	var status SchemaStatus
	status, err = ReadSchemaStatus(db)
	if err != nil {
		t.Fatal(err)
	}
	if !status.Ready || status.Current != CurrentSchemaVersion {
		t.Fatalf("unexpected schema status: %#v", status)
	}

	firstKey := "same-upload"
	if err := db.Exec(`INSERT INTO resources (id, user_id, upload_key) VALUES (?, ?, ?)`, "resource-1", "user-1", firstKey).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Exec(`INSERT INTO resources (id, user_id, upload_key) VALUES (?, ?, ?)`, "resource-2", "user-1", firstKey).Error; err == nil {
		t.Fatal("duplicate resource upload key should be rejected")
	}
}

func TestMigrateSchemaRepairsLegacyAssetFoldersMigrationOrder(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:migration-legacy-v6-order?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.Resource{}, &model.Asset{}, &model.AssetFolder{}, &model.ModelChannel{}, &model.ChannelModel{}, &model.ChannelModelPriceTier{}, &model.BillingOrder{}, &model.OAuthState{}); err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&schemaMigration{}); err != nil {
		t.Fatal(err)
	}
	for _, item := range schemaMigrations[:5] {
		if err := db.Create(&schemaMigration{Version: item.version, Name: item.name, Checksum: item.checksum, AppliedAt: time.Now().UTC()}).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Create(&schemaMigration{Version: 6, Name: "asset_library_folders", Checksum: assetLibraryFoldersChecksum, AppliedAt: time.Now().UTC()}).Error; err != nil {
		t.Fatal(err)
	}

	if err := MigrateSchema(db); err != nil {
		t.Fatalf("repair legacy migration order: %v", err)
	}
	if !db.Migrator().HasColumn(&model.Resource{}, "playback_status") || !db.Migrator().HasColumn(&model.Resource{}, "playback_object_key") || !db.Migrator().HasColumn(&model.Resource{}, "playback_error") {
		t.Fatal("legacy database did not receive resource playback columns")
	}
	status, err := ReadSchemaStatus(db)
	if err != nil {
		t.Fatal(err)
	}
	if !status.Ready || status.Current != CurrentSchemaVersion {
		t.Fatalf("unexpected repaired schema status: %#v", status)
	}
	var applied schemaMigration
	if err := db.First(&applied, "version = ?", 6).Error; err != nil {
		t.Fatal(err)
	}
	if applied.Name != "asset_library_folders" || applied.Checksum != assetLibraryFoldersChecksum {
		t.Fatalf("historical migration 6 must be preserved: %#v", applied)
	}
	var playback schemaMigration
	if err := db.First(&playback, "version = ?", 7).Error; err != nil {
		t.Fatal(err)
	}
	if playback.Name != "resource_playback_variant" || playback.Checksum != resourcePlaybackChecksum {
		t.Fatalf("migration 7 must supply playback schema: %#v", playback)
	}
}

func TestMigrateSchemaRollsBackFailedMigration(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:migration-rollback?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}

	original := schemaMigrations
	schemaMigrations = append(append([]migration(nil), original...), migration{
		version:  CurrentSchemaVersion + 1,
		name:     "rollback_probe",
		checksum: "sha256:rollback-probe",
		apply: func(tx *gorm.DB) error {
			if err := tx.Exec("CREATE TABLE migration_rollback_probe (id INTEGER PRIMARY KEY)").Error; err != nil {
				return err
			}
			return errors.New("forced migration failure")
		},
	})
	t.Cleanup(func() { schemaMigrations = original })

	if err := MigrateSchema(db); err == nil || !strings.Contains(err.Error(), "forced migration failure") {
		t.Fatalf("expected forced migration failure, got %v", err)
	}
	if db.Migrator().HasTable("migration_rollback_probe") {
		t.Fatal("failed migration left a partial table behind")
	}
	var count int64
	if err := db.Model(&schemaMigration{}).Where("version = ?", CurrentSchemaVersion+1).Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("failed migration was recorded: %d", count)
	}
}

func TestRequireSchemaVersionRejectsUninitializedDatabase(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:migration-uninitialized?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	if err := RequireSchemaVersion(db); err == nil || !strings.Contains(err.Error(), "请先执行 migrate-schema up") {
		t.Fatalf("expected missing migration error, got %v", err)
	}
}

func TestMigrateSchemaV13AddsCloudAgentCanvasMutation(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:migration-cloud-agent-canvas-mutation?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	if !db.Migrator().HasTable(&model.CloudAgentCanvasMutation{}) {
		t.Fatal("migration v13 did not create cloud agent canvas mutation table")
	}
	for _, field := range []string{"RunID", "BeforeSnapshotHash", "AfterSnapshotHash", "BeforeJSON", "HasSubmittedTask", "Status"} {
		if !db.Migrator().HasColumn(&model.CloudAgentCanvasMutation{}, field) {
			t.Fatalf("migration v13 did not add %s", field)
		}
	}
}

func TestMigrateSchemaV30AddsBuiltinTools(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:migration-builtin-tools-v30?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	if !db.Migrator().HasTable(&model.Tool{}) {
		t.Fatal("migration v30 did not create tools table")
	}
}

func TestMigrateSchemaV31AddsToolUserActions(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:migration-tool-user-actions-v31?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	if !db.Migrator().HasTable(&model.ToolFavorite{}) {
		t.Fatal("migration v31 did not create tool_favorites table")
	}
}

func TestToolsUpgradeFromMain29PreservesMigrationChecksums(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:tools-main29-upgrade?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&schemaMigration{}); err != nil {
		t.Fatal(err)
	}
	for _, item := range schemaMigrations {
		if item.version > 29 {
			break
		}
		if err := item.apply(db); err != nil {
			t.Fatal(err)
		}
		if err := db.Create(&schemaMigration{Version: item.version, Name: item.name, Checksum: item.checksum, AppliedAt: time.Now()}).Error; err != nil {
			t.Fatal(err)
		}
	}
	// The initial migration uses today's model registry; restore the actual v29
	// boundary so this test proves that v30/v31 create the new tables.
	if err := db.Migrator().DropTable(&model.ToolFavorite{}, &model.Tool{}); err != nil {
		t.Fatal(err)
	}
	if db.Migrator().HasTable(&model.Tool{}) || db.Migrator().HasTable(&model.ToolFavorite{}) {
		t.Fatal("tool tables must not exist before upgrading v29")
	}
	for range 2 {
		if err := MigrateSchema(db); err != nil {
			t.Fatal(err)
		}
	}
	for _, version := range []int64{28, 29} {
		var record schemaMigration
		if err := db.First(&record, version).Error; err != nil {
			t.Fatal(err)
		}
		expected := map[int64]string{28: "sha256:agent-execution-journal-v28", 29: "sha256:agent-resource-leases-v29-20260919"}
		if record.Checksum != expected[version] {
			t.Fatal("main checksum changed")
		}
	}
	if !db.Migrator().HasTable(&model.Tool{}) || !db.Migrator().HasTable(&model.ToolFavorite{}) {
		t.Fatal("tools tables missing")
	}
}
