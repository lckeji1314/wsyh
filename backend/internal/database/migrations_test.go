package database

import (
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/model"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	_ "modernc.org/sqlite"
)

func TestRetireDiscoverAndExternalInspirationsUpgrade(t *testing.T) {
	db, err := gorm.Open(sqlite.Dialector{DriverName: "sqlite", DSN: "file:" + t.Name() + "?mode=memory&cache=shared"}, &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	connection, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = connection.Close() })
	assertRetireDiscoverUpgrade(t, db)
}

func TestDatabaseBackupReconciliationUpgrade(t *testing.T) {
	for _, state := range []string{"missing_column", "nullable_column"} {
		t.Run(state, func(t *testing.T) {
			db, err := gorm.Open(sqlite.Dialector{DriverName: "sqlite", DSN: ":memory:"}, &gorm.Config{})
			if err != nil {
				t.Fatal(err)
			}
			conn, err := db.DB()
			if err != nil {
				t.Fatal(err)
			}
			conn.SetMaxOpenConns(1)
			t.Cleanup(func() { _ = conn.Close() })
			if err := MigrateSchema(db); err != nil {
				t.Fatal(err)
			}
			var original customSchemaMigration
			if err := db.First(&original, "version = ?", 139).Error; err != nil {
				t.Fatal(err)
			}
			// 模拟已登记 139 的旧库，升级时不应重放旧迁移。
			if err := db.Delete(&customSchemaMigration{}, "version = ?", 151).Error; err != nil {
				t.Fatal(err)
			}
			job := model.DatabaseBackup{ID: "pending", ScheduleSlot: "first", Status: "succeeded", LocalOwner: "local", Filename: "backup-pending.zip.age", LocalAvailable: true}
			if err := db.Create(&job).Error; err != nil {
				t.Fatal(err)
			}
			if state == "missing_column" {
				if err := db.Migrator().DropColumn(&model.DatabaseBackup{}, "ArtifactReconciled"); err != nil {
					t.Fatal(err)
				}
			} else {
				if err := db.Model(&job).UpdateColumn("artifact_reconciled", nil).Error; err != nil {
					t.Fatal(err)
				}
				done := model.DatabaseBackup{ID: "done", ScheduleSlot: "second", Status: job.Status, LocalOwner: job.LocalOwner, Filename: "backup-done.zip.age", ArtifactReconciled: true}
				if err := db.Create(&done).Error; err != nil {
					t.Fatal(err)
				}
			}
			for range 2 {
				if err := MigrateSchema(db); err != nil {
					t.Fatal(err)
				}
			}
			var candidates []model.DatabaseBackup
			if err := db.Where("local_owner = ? AND status = ? AND artifact_reconciled = ? AND filename <> ''", job.LocalOwner, job.Status, false).Find(&candidates).Error; err != nil {
				t.Fatal(err)
			}
			if len(candidates) != 1 || candidates[0].ID != job.ID || candidates[0].Filename != job.Filename || !candidates[0].LocalAvailable || !candidates[0].UpdatedAt.Equal(job.UpdatedAt) {
				t.Fatalf("unexpected backup recovery candidates: %+v", candidates)
			}
			if state == "nullable_column" {
				var done model.DatabaseBackup
				if err := db.First(&done, "id = ?", "done").Error; err != nil || !done.ArtifactReconciled {
					t.Fatalf("reconciled backup changed: %v", err)
				}
			}
			var preserved customSchemaMigration
			if err := db.First(&preserved, "version = ?", 139).Error; err != nil || preserved.Checksum != original.Checksum || !preserved.AppliedAt.Equal(original.AppliedAt) {
				t.Fatalf("migration 139 was changed: %v", err)
			}
		})
	}
}

func TestTOTPUpgradePreservesMemberSessions(t *testing.T) {
	db, err := gorm.Open(sqlite.Dialector{DriverName: "sqlite", DSN: "file:" + t.Name() + "?mode=memory&cache=shared"}, &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	conn, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	if err := db.AutoMigrate(&model.User{}, &model.AuthSession{}, &model.SystemSetting{}, &customSchemaMigration{}); err != nil {
		t.Fatal(err)
	}
	for _, col := range []string{"TOTPVerifiedAt", "TOTPSetupUntil"} {
		if err := db.Migrator().DropColumn(&model.AuthSession{}, col); err != nil {
			t.Fatal(err)
		}
	}
	for _, role := range []model.UserRole{model.UserRoleAdmin, model.UserRoleUser} {
		if err := db.Create(&model.User{ID: string(role), Username: string(role), Role: role}).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Exec("INSERT INTO auth_sessions(id, user_id) VALUES (?, ?)", string(role), string(role)).Error; err != nil {
			t.Fatal(err)
		}
	}
	for range 2 {
		if err := db.Transaction(func(tx *gorm.DB) error { return migrateCustomSchema(tx, 148, 149) }); err != nil {
			t.Fatal(err)
		}
	}
	var sessions []model.AuthSession
	if err := db.Find(&sessions).Error; err != nil || len(sessions) != 1 || sessions[0].UserID != string(model.UserRoleUser) {
		t.Fatalf("unexpected sessions after migration: %v", err)
	}
	if !db.Migrator().HasColumn(&model.AuthSession{}, "TOTPVerifiedAt") || !db.Migrator().HasColumn(&model.AuthSession{}, "TOTPSetupUntil") || !db.Migrator().HasTable(&model.UserTOTP{}) || !db.Migrator().HasTable(&model.TOTPChallenge{}) {
		t.Fatal("missing two-step verification schema")
	}

	// 早期 149 已登记，但只创建了 totp_verified_at。升级时不能重放 149 的会话清理。
	if err := db.Migrator().DropColumn(&model.AuthSession{}, "TOTPSetupUntil"); err != nil {
		t.Fatal(err)
	}
	if err := db.Exec("INSERT INTO auth_sessions(id, user_id) VALUES (?, ?)", "existing-admin", string(model.UserRoleAdmin)).Error; err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := db.Transaction(func(tx *gorm.DB) error { return migrateCustomSchema(tx, 148, 150) }); err != nil {
			t.Fatal(err)
		}
	}
	var retained int64
	if err := db.Model(&model.AuthSession{}).Where("totp_setup_until IS NULL AND totp_verified_at IS NULL").Count(&retained).Error; err != nil || retained != 2 {
		t.Fatalf("repair should preserve existing sessions without new grants: count=%d err=%v", retained, err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	until := now.Add(5 * time.Minute)
	session := model.AuthSession{ID: "new-admin", UserID: string(model.UserRoleAdmin), TOTPVerifiedAt: &now, TOTPSetupUntil: &until}
	if err := db.Create(&session).Error; err != nil {
		t.Fatal(err)
	}
	var saved model.AuthSession
	if err := db.First(&saved, "id = ?", session.ID).Error; err != nil || saved.TOTPSetupUntil == nil || !saved.TOTPSetupUntil.Equal(until) || saved.TOTPVerifiedAt == nil || !saved.TOTPVerifiedAt.Equal(now) {
		t.Fatalf("two-step session fields did not round-trip after upgrade: %v", err)
	}
}

func TestWorkbenchTemplateFieldsMigrationPreservesPresets(t *testing.T) {
	db, err := gorm.Open(sqlite.Dialector{DriverName: "sqlite", DSN: "file:" + t.Name() + "?mode=memory&cache=shared"}, &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	connection, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = connection.Close() })
	if err := db.AutoMigrate(&model.WorkbenchPreset{}); err != nil {
		t.Fatal(err)
	}
	preset := model.WorkbenchPreset{ID: "existing", ToolID: "tool", Name: "已有预设", PromptTemplate: "管理员自己的正文", Version: 7, Enabled: true}
	if err := db.Create(&preset).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Migrator().DropColumn(&model.WorkbenchPreset{}, "FieldsJSON"); err != nil {
		t.Fatal(err)
	}
	var apply func(*gorm.DB) error
	for _, step := range customSchemaMigrations {
		if step.name == "workbench_template_fields" {
			apply = step.apply
		}
	}
	if apply == nil {
		t.Fatal("template fields migration missing")
	}
	for range 2 {
		if err := apply(db); err != nil {
			t.Fatal(err)
		}
	}
	var saved model.WorkbenchPreset
	if err := db.First(&saved, "id = ?", preset.ID).Error; err != nil {
		t.Fatal(err)
	}
	if !db.Migrator().HasColumn(&model.WorkbenchPreset{}, "FieldsJSON") || saved.PromptTemplate != preset.PromptTemplate || saved.Version != 7 || !saved.Enabled {
		t.Fatalf("existing preset changed: %+v", saved)
	}
}

func TestInspirationPlaybackMigrationPreservesExistingSnapshot(t *testing.T) {
	db, err := gorm.Open(sqlite.Dialector{DriverName: "sqlite", DSN: "file:" + t.Name() + "?mode=memory&cache=shared"}, &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	connection, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = connection.Close() })
	if err := db.AutoMigrate(&model.UserInspiration{}); err != nil {
		t.Fatal(err)
	}
	snapshot := `{"nodes":[{"type":"image","metadata":{"content":"https://example.com/image.png"}},{"type":"video","metadata":{"content":"https://example.com/video.mp4"}}]}`
	row := model.UserInspiration{ID: "legacy", OwnerID: "owner", Mode: "canvas", Title: "Legacy", CanvasID: "canvas", CanvasSnapshot: snapshot, Status: model.InspirationApproved, Revision: 7}
	if err := db.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := migrateInspirationPlayback(db); err != nil {
			t.Fatal(err)
		}
	}
	var saved model.UserInspiration
	if err := db.First(&saved, "id = ?", row.ID).Error; err != nil {
		t.Fatal(err)
	}
	if saved.CanvasSnapshot != snapshot || saved.Revision != 7 || saved.Status != model.InspirationApproved || saved.PreviewVideo != "https://example.com/video.mp4" || saved.PreviewImage != "https://example.com/image.png" {
		t.Fatalf("migration changed content: %#v", saved)
	}
	if db.Migrator().HasColumn(&model.UserInspiration{}, "has_references") {
		t.Fatal("computed summary field persisted")
	}
}

func TestRetireInspirationSourcesAndSponsorsPreservesPreviewAndMigrationHistory(t *testing.T) {
	db, err := gorm.Open(sqlite.Dialector{DriverName: "sqlite", DSN: "file:" + t.Name() + "?mode=memory&cache=shared"}, &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	connection, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = connection.Close() })
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	retiredTables := []string{"inspiration_sponsors", "inspiration_sponsor_dailies", "inspiration_sponsor_receipts"}
	for _, table := range retiredTables {
		if db.Migrator().HasTable(table) {
			t.Fatalf("new installation created retired table %s", table)
		}
	}
	// Simulate an existing database with V144 recorded, before the two cleanup steps.
	legacy := customSchemaMigration{Version: 144, Name: "inspiration_sponsors", Checksum: "sha256:inspiration-sponsors-v144", AppliedAt: time.Now().UTC().Truncate(time.Second)}
	if err := db.Create(&legacy).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&userInspirationV143{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Where("version IN ?", []int64{146, 160}).Delete(&customSchemaMigration{}).Error; err != nil {
		t.Fatal(err)
	}
	snapshot := `{"nodes":[{"type":"image","metadata":{"content":"https://example.com/image.png"}}]}`
	row := model.UserInspiration{ID: "retained", OwnerID: "owner", Mode: "canvas", Title: "Retained", CanvasID: "canvas", CanvasSnapshot: snapshot, PreviewImage: "https://example.com/image.png", Status: model.InspirationApproved, Revision: 3}
	if err := db.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	for _, statement := range []string{
		"CREATE TABLE inspiration_sponsors (id TEXT PRIMARY KEY, inspiration_id TEXT)",
		"CREATE TABLE inspiration_sponsor_dailies (sponsor_id TEXT, day TEXT, PRIMARY KEY (sponsor_id, day))",
		"CREATE TABLE inspiration_sponsor_receipts (id TEXT PRIMARY KEY)",
		"INSERT INTO inspiration_sponsors VALUES ('old', 'retained')",
		"INSERT INTO inspiration_sponsor_dailies VALUES ('old', '2026-12-11')",
		"INSERT INTO inspiration_sponsor_receipts VALUES ('old')",
	} {
		if err := db.Exec(statement).Error; err != nil {
			t.Fatal(err)
		}
	}
	for range 2 {
		if err := MigrateSchema(db); err != nil {
			t.Fatal(err)
		}
		if err := RequireSchemaVersion(db); err != nil {
			t.Fatal(err)
		}
	}
	var saved model.UserInspiration
	if err := db.First(&saved, "id = ?", row.ID).Error; err != nil {
		t.Fatal(err)
	}
	if saved.CanvasSnapshot != snapshot || saved.PreviewImage != row.PreviewImage || saved.Revision != 3 || saved.Status != model.InspirationApproved {
		t.Fatal("retirement changed retained work")
	}
	for _, column := range []string{"playback_source", "douyin_video_id", "source_url", "source_author", "source_inspiration_id"} {
		if db.Migrator().HasColumn(&userInspirationV143{}, column) {
			t.Fatalf("retired column remains: %s", column)
		}
	}
	for _, index := range []string{"idx_inspiration_public_page", "idx_inspiration_owner_page"} {
		if !db.Migrator().HasIndex(&model.UserInspiration{}, index) {
			t.Fatalf("pagination index missing: %s", index)
		}
	}
	if db.Migrator().HasIndex(&userInspirationV143{}, "idx_user_inspirations_source_inspiration_id") {
		t.Fatal("retired source index remains")
	}
	for _, table := range retiredTables {
		if db.Migrator().HasTable(table) {
			t.Fatalf("retired table remains: %s", table)
		}
	}
	var ledger customSchemaMigration
	if err := db.First(&ledger, "version = ?", legacy.Version).Error; err != nil || ledger.Name != legacy.Name || ledger.Checksum != legacy.Checksum || !ledger.AppliedAt.Equal(legacy.AppliedAt) {
		t.Fatalf("published migration changed: %+v, %v", ledger, err)
	}
}

func assertRetireDiscoverUpgrade(t *testing.T, db *gorm.DB) {
	t.Helper()
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	retiredTables := []string{"discover_canvases", "discover_canvas_likes", "discover_canvas_clones", "inspiration_feed_entries"}
	for _, table := range retiredTables {
		if db.Migrator().HasTable(table) {
			t.Fatalf("fresh database recreated retired table %s", table)
		}
		for _, value := range Models() {
			parsed := &gorm.Statement{DB: db}
			if err := parsed.Parse(value); err != nil {
				t.Fatal(err)
			}
			if parsed.Schema.Table == table {
				t.Fatalf("retired table %s remains in active models", table)
			}
		}
	}
	// Reconstruct the pre-retirement tables and ledger while retaining all
	// unrelated migrations. This exercises the real upgrade entry point.
	if err := db.AutoMigrate(&model.DiscoverCanvas{}, &model.DiscoverCanvasLike{}, &model.DiscoverCanvasClone{}, &model.InspirationFeedEntry{}); err != nil {
		t.Fatal(err)
	}
	for _, table := range retiredTables {
		if table == "inspiration_feed_entries" {
			if err := db.Create(&model.InspirationFeedEntry{ID: "external", SourceID: "youmind", Mode: "image", Title: "外部", Image: "/old.webp", Prompt: "external", ContentHash: "hash", FirstSeenAt: time.Now()}).Error; err != nil {
				t.Fatal(err)
			}
		} else if err := db.Table(table).Create(map[string]any{"id": "retired"}).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Where("version = ?", 141).Delete(&customSchemaMigration{}).Error; err != nil {
		t.Fatal(err)
	}
	features := `{"homeHallMode":"both","inspirationSourcesVisible":true,"creditsEnabled":false,"custom":{"number":9007199254740993}}`
	for _, setting := range []model.SystemSetting{
		{Key: "inspiration_feed", ValueJSON: `{"enabled":true}`},
		{Key: "inspiration_feed_sync", ValueJSON: `{"lastError":"old"}`},
		{Key: "feature_availability", ValueJSON: features, UpdatedBy: "original-admin"},
		{Key: "unrelated-setting", ValueJSON: `{"keep":true}`},
	} {
		if err := db.Save(&setting).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, status := range []string{model.InspirationPending, model.InspirationApproved, model.InspirationRejected} {
		entry := model.UserInspiration{ID: "user:" + status, OwnerID: "owner", Mode: "canvas", Title: status, Status: status, Revision: 7, CanvasID: "user-canvas", CanvasSnapshot: `{"nodes":[]}`, CanvasResources: []string{"user-resource"}, References: []model.InspirationReference{{Kind: "image", ResourceID: "user-resource"}}}
		if err := db.Create(&entry).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Create(&model.Resource{ID: "user-resource", UserID: "owner", ObjectKey: "user-upload.webp"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.CanvasProject{ID: "user-canvas", UserID: "owner", Title: "Copied canvas", PayloadJSON: `{"nodes":[]}`}).Error; err != nil {
		t.Fatal(err)
	}
	var before []model.UserInspiration
	if err := db.Order("id").Find(&before).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.SystemSetting{}).Where("key = ?", "feature_availability").UpdateColumn("value_json", "not-json").Error; err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err == nil {
		t.Fatal("invalid feature configuration must abort cleanup")
	}
	for _, table := range retiredTables {
		var count int64
		if err := db.Table(table).Count(&count).Error; err != nil || count != 1 {
			t.Fatalf("failed migration changed %s: count=%d err=%v", table, count, err)
		}
	}
	if err := db.Model(&model.SystemSetting{}).Where("key = ?", "feature_availability").UpdateColumn("value_json", features).Error; err != nil {
		t.Fatal(err)
	}
	for attempt := 0; attempt < 2; attempt++ {
		if err := MigrateSchema(db); err != nil {
			t.Fatal(err)
		}
		if err := RequireSchemaVersion(db); err != nil {
			t.Fatal(err)
		}
		for _, table := range retiredTables {
			if db.Migrator().HasTable(table) {
				t.Fatalf("retired table %s survived/reappeared", table)
			}
		}
	}
	var after []model.UserInspiration
	if err := db.Order("id").Find(&after).Error; err != nil || !reflect.DeepEqual(before, after) {
		t.Fatalf("user inspirations changed: %v", err)
	}
	for _, table := range []string{"resources", "canvas_projects"} {
		var count int64
		if err := db.Table(table).Where("user_id = ?", "owner").Count(&count).Error; err != nil || count != 1 {
			t.Fatalf("user content changed in %s: %d %v", table, count, err)
		}
	}
	var deleted int64
	if err := db.Model(&model.SystemSetting{}).Where("key IN ?", []string{"inspiration_feed", "inspiration_feed_sync"}).Count(&deleted).Error; err != nil || deleted != 0 {
		t.Fatalf("external settings survived: %d %v", deleted, err)
	}
	var setting model.SystemSetting
	if err := db.Where("key = ?", "feature_availability").First(&setting).Error; err != nil {
		t.Fatal(err)
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal([]byte(setting.ValueJSON), &fields); err != nil || len(fields) != 2 || string(fields["creditsEnabled"]) != "false" || string(fields["custom"]) != `{"number":9007199254740993}` || setting.UpdatedBy != "original-admin" {
		t.Fatalf("unrelated flags changed: %s %v", setting.ValueJSON, err)
	}
	var historical int64
	if err := db.Table("schema_migrations").Where("version IN ?", []int64{87, 121}).Count(&historical).Error; err != nil || historical != 2 {
		t.Fatalf("historical ledger identities removed: %d %v", historical, err)
	}
}

func createUnrelatedUpgradeTables(t *testing.T, db *gorm.DB) {
	t.Helper()
	if err := db.AutoMigrate(&model.DramaCast{}, &model.DramaEpisode{}, &model.DramaShot{}, &model.DramaJob{}, &model.DramaSegment{}, &model.DramaTake{}, &model.ApiCallLog{}, &model.EcommerceProject{},
		&model.User{}, &model.TopupProduct{}, &model.PaymentOrder{}, &model.CloudAgentExecution{}); err != nil {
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

func TestBannerPresentationMigrationPreservesLegacyContentAndCustomizations(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:" + t.Name() + "?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	type legacyBanner struct {
		ID            string `gorm:"primaryKey"`
		Title         string
		TitleRunsJSON string `gorm:"column:title_runs"`
		NoticeType    string
		Link          string
		Status        string
		SortOrder     int
		StartsAt      *time.Time
		EndsAt        *time.Time
		CreatedBy     string
		CreatedAt     time.Time
		UpdatedAt     time.Time
	}
	if err := db.Table("banner_announcements").AutoMigrate(&legacyBanner{}); err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&schemaMigration{}, &customSchemaMigration{}); err != nil {
		t.Fatal(err)
	}
	historical := map[int64][2]string{
		20: {"banner_announcements", "sha256:banner-announcements-v20-20260917"},
		21: {"banner_announcement_title_runs", "sha256:banner-announcement-title-runs-v21-20260917"},
		22: {"banner_announcement_notice_type", "sha256:banner-announcement-notice-type-v22-20260917"},
		49: {"banner_sort_order", "sha256:banner-sort-order-v49-20261010"},
	}
	for _, item := range schemaMigrations {
		if identity, ok := historical[item.version]; ok {
			if item.name != identity[0] || item.checksum != identity[1] {
				t.Fatalf("historical identity changed: %+v", item)
			}
			if err := db.Create(&schemaMigration{Version: item.version, Name: item.name, Checksum: item.checksum, AppliedAt: time.Now()}).Error; err != nil {
				t.Fatal(err)
			}
		}
	}
	now := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	start, end := now.Add(-time.Hour), now.Add(time.Hour)
	for i, noticeType := range []string{"notice", "activity", "update", "warning", "other", ""} {
		row := legacyBanner{ID: fmt.Sprintf("banner-%d", i), Title: "活动🚀", TitleRunsJSON: `[{"text":"活动🚀","color":"#FFE58F"}]`, NoticeType: noticeType, Link: "/projects", Status: "active", SortOrder: i - 3, StartsAt: &start, EndsAt: &end, CreatedBy: "admin", CreatedAt: now.Add(-2 * time.Hour), UpdatedAt: now}
		if i%2 == 1 {
			row.Status, row.EndsAt = "disabled", nil
		}
		if err := db.Table("banner_announcements").Create(&row).Error; err != nil {
			t.Fatal(err)
		}
	}
	var before []legacyBanner
	if err := db.Table("banner_announcements").Order("id").Find(&before).Error; err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := db.Transaction(func(tx *gorm.DB) error { return migrateCustomSchema(tx, 136, 137) }); err != nil {
			t.Fatal(err)
		}
	}
	var after []legacyBanner
	if err := db.Table("banner_announcements").Order("id").Find(&after).Error; err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(before, after) {
		t.Fatalf("migration changed existing fields: before=%+v after=%+v", before, after)
	}
	var banners []model.BannerAnnouncement
	if err := db.Order("id").Find(&banners).Error; err != nil {
		t.Fatal(err)
	}
	wantPresets := []string{"aurora", "festival", "ocean", "sunset", "graphite", "graphite"}
	if len(banners) != len(wantPresets) {
		t.Fatalf("rows=%d", len(banners))
	}
	for i, banner := range banners {
		if banner.StylePreset != wantPresets[i] || banner.Palette != nil || banner.LabelText != "" || banner.CTALabel != "" || banner.CountdownMode != "none" || banner.CountdownAt != nil {
			t.Fatalf("migration defaults for %s: %+v", banner.ID, banner)
		}
	}
	paletteJSON := `{"background":"#000000","gradient":"#112233","foreground":"#FFFFFF","accent":"#ABCDEF"}`
	if err := db.Model(&model.BannerAnnouncement{}).Where("id = ?", "banner-0").Updates(map[string]any{"style_preset": "graphite", "palette": paletteJSON}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Transaction(migrateBannerPresentationCountdown); err != nil {
		t.Fatal(err)
	}
	var customized model.BannerAnnouncement
	if err := db.First(&customized, "id = ?", "banner-0").Error; err != nil {
		t.Fatal(err)
	}
	if customized.StylePreset != "graphite" || customized.Palette == nil || customized.Palette.Accent != "#ABCDEF" {
		t.Fatalf("repeated migration erased customizations: %+v", customized)
	}
	for version, identity := range historical {
		var record schemaMigration
		if err := db.First(&record, "version = ?", version).Error; err != nil {
			t.Fatal(err)
		}
		if record.Name != identity[0] || record.Checksum != identity[1] {
			t.Fatalf("historical ledger changed: %+v", record)
		}
	}
	var count int64
	if err := db.Model(&customSchemaMigration{}).Where("version = ?", 137).Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("migration record count=%d err=%v", count, err)
	}
}

func TestPaymentInvoiceMigrationPreservesPaymentDataAndEnforcesOneRequest(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:" + t.Name() + "?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, _ := db.DB()
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := db.AutoMigrate(&customSchemaMigration{}, &model.PaymentOrder{}, &model.CreditAccount{}, &model.CreditLedgerEntry{}); err != nil {
		t.Fatal(err)
	}
	order := model.PaymentOrder{ID: "paid", UserID: "owner", IdempotencyKey: "paid", MerchantOrderNo: "paid", AmountFen: 1000, ChargeAmountFen: 1001, ChargeCurrency: "CNY", CreditsMicrocredits: 120_000_000, BonusCreditsMicrocredits: 20_000_000, Status: model.PaymentOrderCredited}
	account := model.CreditAccount{UserID: "owner", AvailableMicrocredits: 120_000_000}
	ledger := model.CreditLedgerEntry{ID: "ledger", UserID: "owner", PaymentOrderID: order.ID, AmountMicrocredits: 120_000_000, Type: model.CreditLedgerPaymentTopup}
	for _, row := range []any{&order, &account, &ledger} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	// Compare persisted values on both sides, including database defaults and timestamp precision.
	for _, row := range []any{&order, &account, &ledger} {
		if err := db.First(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 2; i++ {
		if err := db.Transaction(func(tx *gorm.DB) error { return migrateCustomSchema(tx, 135, 136) }); err != nil {
			t.Fatal(err)
		}
	}
	var savedOrder model.PaymentOrder
	var savedAccount model.CreditAccount
	var savedLedger model.CreditLedgerEntry
	if err := db.First(&savedOrder, "id = ?", order.ID).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.First(&savedAccount, "id = ?", account.ID).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.First(&savedLedger, "id = ?", ledger.ID).Error; err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(order, savedOrder) || !reflect.DeepEqual(account, savedAccount) || !reflect.DeepEqual(ledger, savedLedger) {
		t.Fatal("invoice migration changed payment or account data")
	}
	row := model.PaymentInvoiceRequest{ID: "first", PaymentOrderID: order.ID, UserID: "owner", Revision: 1, BuyerType: "personal", InvoiceType: "ordinary", Title: "Owner", Email: "owner@example.invalid", Status: "pending", DeliveryStatus: "not_sent"}
	if err := db.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	row.ID = "duplicate"
	if err := db.Create(&row).Error; err == nil {
		t.Fatal("duplicate invoice order accepted")
	}
	var count int64
	if err := db.Model(&customSchemaMigration{}).Where("version = ?", 136).Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("invoice migration record=%d %v", count, err)
	}
}

func TestWalletProductOffersMigrationPreservesExistingAmounts(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: "file:" + t.Name() + "?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := db.AutoMigrate(&model.TopupProduct{}, &model.PaymentOrder{}); err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{
		&model.TopupProduct{ID: "credits", Name: "Credits", AmountFen: 9900, Currency: "CNY", CreditsMicrocredits: 100_000_000, Enabled: true, SaleStrategy: model.TopupSaleStrategyInventory, StockTotal: 5, StockRemaining: 3},
		&model.TopupProduct{ID: "storage", Name: "Storage", Kind: model.TopupProductKindStorage, AmountFen: 500, Currency: "USD", StorageBytes: 10 << 30, StorageDurationDays: 31},
		&model.PaymentOrder{ID: "old", UserID: "user", IdempotencyKey: "old", MerchantOrderNo: "old", ProductID: "credits", AmountFen: 9900, Currency: "CNY", ChargeAmountFen: 1390, ChargeCurrency: "USD", CreditsMicrocredits: 100_000_000, Status: model.PaymentOrderPending},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, target := range []struct {
		table   string
		columns []string
	}{
		{"topup_products", []string{"revision", "reference_amount_fen", "badge_text", "featured", "selling_points", "bonus_credits_microcredits", "bonus_storage_bytes"}},
		{"payment_orders", []string{"product_revision", "reference_amount_fen", "bonus_credits_microcredits", "bonus_storage_bytes"}},
	} {
		for _, column := range target.columns {
			if !db.Migrator().HasColumn(target.table, column) {
				continue
			}
			if err := db.Exec("ALTER TABLE " + target.table + " DROP COLUMN " + column).Error; err != nil {
				t.Fatal(err)
			}
		}
	}
	for i := 0; i < 2; i++ {
		if err := db.Transaction(migrateWalletProductOffers); err != nil {
			t.Fatal(err)
		}
	}
	var products []model.TopupProduct
	if err := db.Order("id").Find(&products).Error; err != nil || len(products) != 2 {
		t.Fatalf("products=%+v err=%v", products, err)
	}
	for _, product := range products {
		if product.Revision != 1 || product.ReferenceAmountFen != 0 || product.BadgeText != "" || product.Featured || product.BonusCreditsMicrocredits != 0 || product.BonusStorageBytes != 0 {
			t.Fatalf("unexpected marketing defaults: %+v", product)
		}
	}
	if products[0].AmountFen != 9900 || products[0].CreditsMicrocredits != 100_000_000 || products[0].StockTotal != 5 || products[0].StockRemaining != 3 || products[1].StorageBytes != 10<<30 || products[1].StorageDurationDays != 31 || products[1].Currency != "USD" {
		t.Fatal(products)
	}
	var order model.PaymentOrder
	if err := db.First(&order, "id = ?", "old").Error; err != nil || order.AmountFen != 9900 || order.ChargeAmountFen != 1390 || order.ChargeCurrency != "USD" || order.CreditsMicrocredits != 100_000_000 || order.ProductRevision != 0 || order.ReferenceAmountFen != 0 || order.BonusCreditsMicrocredits != 0 {
		t.Fatalf("historical payment changed: %+v err=%v", order, err)
	}
	var oldPoints []string
	if err := db.Table("topup_products").Order("id").Pluck("selling_points", &oldPoints).Error; err != nil || !reflect.DeepEqual(oldPoints, []string{"[]", "[]"}) {
		t.Fatalf("migration 134 no longer preserves its original column contract: %v %v", oldPoints, err)
	}

	// Reuse the two offers to check the upgrade from catalogs without an exclusive featured slot.
	for _, sql := range []string{
		"ALTER TABLE topup_products DROP COLUMN usage_estimate",
		"ALTER TABLE payment_orders ADD COLUMN membership_ends_at DATETIME",
		"CREATE INDEX idx_payment_orders_membership_ends_at ON payment_orders(membership_ends_at)",
		"UPDATE topup_products SET featured = TRUE, kind = 'credits'",
	} {
		if err := db.Exec(sql).Error; err != nil {
			t.Fatal(err)
		}
	}
	if !db.Migrator().HasColumn("topup_products", "card_theme") {
		if err := db.Exec("ALTER TABLE topup_products ADD COLUMN card_theme TEXT").Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Transaction(migrateWalletPricingCards); err != nil {
		t.Fatal(err)
	}
	if db.Migrator().HasColumn("payment_orders", "membership_ends_at") || db.Migrator().HasColumn("topup_products", "card_theme") || !db.Migrator().HasColumn("topup_products", "usage_estimate") {
		t.Fatal("pricing card upgrade did not replace the old columns")
	}
	if err := db.Order("id").Find(&products).Error; err != nil || len(products) != 2 || !products[0].Featured || products[1].Featured || products[1].Revision != 2 {
		t.Fatalf("expected the enabled offer to remain featured: %+v %v", products, err)
	}
	if err := db.Exec("UPDATE topup_products SET featured = TRUE WHERE id = 'storage'").Error; err == nil {
		t.Fatal("duplicate featured offer accepted")
	}
	if err := db.Exec("UPDATE topup_products SET kind = 'storage', featured = TRUE WHERE id = 'storage'").Error; err != nil {
		t.Fatalf("different product kinds must allow independent featured offers: %v", err)
	}
}

func TestRetireWalletProductCopyPreservesProductsAndFinancialData(t *testing.T) {
	for _, dependentView := range []bool{false, true} {
		t.Run(fmt.Sprintf("dependent_view_%v", dependentView), func(t *testing.T) {
			db, err := Open(Config{Driver: "sqlite", DSN: "file:" + t.Name() + "?mode=memory&cache=shared"})
			if err != nil {
				t.Fatal(err)
			}
			sqlDB, _ := db.DB()
			t.Cleanup(func() { _ = sqlDB.Close() })
			if err := db.AutoMigrate(&customSchemaMigration{}, &model.TopupProduct{}, &model.PaymentOrder{}, &model.CreditAccount{}, &model.CreditLedgerEntry{}, &model.UserStorageGrant{}); err != nil {
				t.Fatal(err)
			}
			if err := migrateWalletProductOffers(db); err != nil {
				t.Fatal(err)
			}
			if err := db.Exec("ALTER TABLE topup_products ADD COLUMN description TEXT").Error; err != nil {
				t.Fatal(err)
			}
			for _, row := range []any{
				&model.TopupProduct{ID: "credits", Revision: 7, Name: "Credits", AmountFen: 9900, Currency: "CNY", CreditsMicrocredits: 120_000_000, BonusCreditsMicrocredits: 20_000_000, ReferenceAmountFen: 12000, BadgeText: "推荐", Featured: true, Enabled: true, SaleStrategy: model.TopupSaleStrategyInventory, StockTotal: 5, StockRemaining: 3, SortOrder: 8},
				&model.TopupProduct{ID: "storage", Revision: 4, Name: "Storage", Kind: model.TopupProductKindStorage, AmountFen: 500, Currency: "USD", StorageBytes: 12 << 30, BonusStorageBytes: 2 << 30, StorageDurationDays: 31},
				&model.PaymentOrder{ID: "order", UserID: "user", IdempotencyKey: "order", MerchantOrderNo: "order", ProductID: "credits", ProductRevision: 6, AmountFen: 9900, Currency: "CNY", ChargeAmountFen: 1390, ChargeCurrency: "USD", CreditsMicrocredits: 120_000_000, BonusCreditsMicrocredits: 20_000_000, Status: model.PaymentOrderCredited},
				&model.CreditAccount{UserID: "user", AvailableMicrocredits: 123456, ReservedMicrocredits: 60, ImageAvailableMicrocredits: 70, VideoAvailableMicrocredits: 80},
				&model.CreditLedgerEntry{ID: "ledger", UserID: "user", PaymentOrderID: "order", Type: model.CreditLedgerPaymentTopup, AmountMicrocredits: 120_000_000},
				&model.UserStorageGrant{ID: "grant", UserID: "user", Bytes: 12 << 30, DurationDays: 31},
				&customSchemaMigration{Version: 134, Name: "wallet_product_offers", Checksum: "sha256:wallet-product-offers-v134", AppliedAt: time.Unix(134, 0).UTC()},
			} {
				if err := db.Create(row).Error; err != nil {
					t.Fatal(err)
				}
			}
			if err := db.Exec("UPDATE topup_products SET description = ?, selling_points = ?", "旧介绍", `["旧卖点"]`).Error; err != nil {
				t.Fatal(err)
			}
			if dependentView {
				if err := db.Exec("CREATE VIEW copy_dependency AS SELECT selling_points FROM topup_products").Error; err != nil {
					t.Fatal(err)
				}
			}
			snapshot := func() map[string][]map[string]any {
				t.Helper()
				result := map[string][]map[string]any{}
				for _, table := range []string{"topup_products", "payment_orders", "credit_accounts", "credit_ledger_entries", "user_storage_grants"} {
					var rows []map[string]any
					if err := db.Table(table).Order("id").Find(&rows).Error; err != nil {
						t.Fatal(err)
					}
					if table == "topup_products" {
						for _, row := range rows {
							delete(row, "description")
							delete(row, "selling_points")
						}
					}
					result[table] = rows
				}
				return result
			}
			before := snapshot()
			err = db.Transaction(func(tx *gorm.DB) error { return migrateCustomSchema(tx, 134, 135) })
			if dependentView {
				if err == nil || !db.Migrator().HasColumn("topup_products", "description") || !db.Migrator().HasColumn("topup_products", "selling_points") {
					t.Fatalf("failed retirement did not restore schema: %v", err)
				}
				var text struct{ Description, SellingPoints string }
				if err := db.Table("topup_products").Select("description, selling_points").Take(&text).Error; err != nil || text.Description != "旧介绍" || text.SellingPoints != `["旧卖点"]` {
					t.Fatalf("failed retirement changed copy: %+v %v", text, err)
				}
			} else {
				if err != nil {
					t.Fatal(err)
				}
				if err := db.Transaction(func(tx *gorm.DB) error { return migrateCustomSchema(tx, 134, 135) }); err != nil {
					t.Fatal(err)
				}
				if db.Migrator().HasColumn("topup_products", "description") || db.Migrator().HasColumn("topup_products", "selling_points") {
					t.Fatal("retired product copy columns remain")
				}
			}
			if after := snapshot(); !reflect.DeepEqual(before, after) {
				t.Fatal("retirement changed product fields, orders or financial records")
			}
			var record customSchemaMigration
			if err := db.First(&record, "version = ?", 134).Error; err != nil || record.Name != "wallet_product_offers" || record.Checksum != "sha256:wallet-product-offers-v134" || !record.AppliedAt.Equal(time.Unix(134, 0).UTC()) {
				t.Fatalf("migration history changed: %+v %v", record, err)
			}
			var recorded int64
			if err := db.Model(&customSchemaMigration{}).Where("version = ?", 135).Count(&recorded).Error; err != nil || dependentView && recorded != 0 || !dependentView && recorded != 1 {
				t.Fatalf("retirement ledger mismatch: %d %v", recorded, err)
			}
		})
	}
}

func setupMembershipRetirementDB(t *testing.T, through int64) *gorm.DB {
	t.Helper()
	db, err := Open(Config{Driver: "sqlite", DSN: "file:" + t.Name() + "?mode=memory&cache=shared"})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	createUnrelatedUpgradeTables(t, db)
	if err := db.AutoMigrate(&customSchemaMigration{}, &model.TopupProduct{}, &model.PaymentOrder{}, &model.BillingOrder{}, &model.CreditAccount{}, &model.CreditLedgerEntry{}, &model.UserGroup{}, &model.User{}); err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{
		&model.TopupProduct{ID: "credits", Kind: model.TopupProductKindCredits, AmountFen: 123, CreditsMicrocredits: 456, Enabled: true},
		&model.TopupProduct{ID: "storage", Kind: model.TopupProductKindStorage, AmountFen: 789, StorageBytes: 1 << 30, Enabled: true},
		&model.PaymentOrder{ID: "ordinary", ProductID: "credits", ProductKind: model.TopupProductKindCredits, UserID: "user", IdempotencyKey: "ordinary", MerchantOrderNo: "ordinary", AmountFen: 123, CreditsMicrocredits: 456, Status: model.PaymentOrderCredited},
		&model.BillingOrder{ID: "bill", UserID: "user", IdempotencyKey: "bill", MembershipID: "team-member", ChannelModelID: "actual-model", AmountMicrocredits: 100, ReservedAmountMicrocredits: 100, ActualAmountMicrocredits: 75, RefundedAmountMicrocredits: 25, ImageActualMicrocredits: 40, Status: model.BillingStatusSettled},
		&model.CreditAccount{ID: "personal:user", Kind: model.CreditAccountPersonal, UserID: "user", AvailableMicrocredits: 500, ReservedMicrocredits: 70, ImageAvailableMicrocredits: 80, VideoAvailableMicrocredits: 90},
		&model.CreditLedgerEntry{ID: "ledger", UserID: "user", MembershipID: "team-member", Type: model.CreditLedgerAdminGrant, AmountMicrocredits: 500, AvailableAfterMicrocredits: 500},
		&model.UserGroup{ID: "group", Code: "group", Name: "Keep", BadgeStyle: "vip"},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	if through < 130 {
		return db
	}
	for _, table := range []string{"membership_plans", "membership_subscription_terms", "membership_credit_grants", "membership_credit_ledgers", "membership_credit_allocations"} {
		if err := db.Exec("CREATE TABLE " + table + " (id TEXT PRIMARY KEY)").Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, sql := range []string{
		"CREATE TABLE membership_offers (id TEXT PRIMARY KEY, product_id TEXT)",
		"INSERT INTO membership_plans (id) VALUES ('plan')",
		"INSERT INTO membership_offers (id, product_id) VALUES ('offer', 'member-product')",
		"ALTER TABLE payment_orders ADD COLUMN membership_offer_id TEXT",
		"ALTER TABLE payment_orders ADD COLUMN membership_snapshot_json TEXT",
		"ALTER TABLE billing_orders ADD COLUMN logical_model_id TEXT",
		"CREATE INDEX idx_billing_orders_logical_model_id ON billing_orders(logical_model_id)",
		"CREATE INDEX idx_payment_orders_membership_offer_id ON payment_orders(membership_offer_id)",
	} {
		if err := db.Exec(sql).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, column := range []string{"model_credit_reserved_microcredits", "model_credit_consumed_microcredits", "model_credit_refunded_microcredits", "expired_refund_microcredits", "wallet_refunded_microcredits", "membership_discount_basis_points"} {
		if err := db.Exec("ALTER TABLE billing_orders ADD COLUMN " + column + " BIGINT NOT NULL DEFAULT 0").Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Exec("UPDATE billing_orders SET wallet_refunded_microcredits = 25").Error; err != nil {
		t.Fatal(err)
	}
	if through >= 131 {
		for _, sql := range []string{
			"ALTER TABLE billing_orders ADD COLUMN membership_channel_model_id TEXT",
			"CREATE INDEX idx_billing_orders_membership_channel_model_id ON billing_orders(membership_channel_model_id)",
			"UPDATE billing_orders SET membership_channel_model_id = 'actual-model'",
		} {
			if err := db.Exec(sql).Error; err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := db.Create(&model.TopupProduct{ID: "member-product", Kind: model.TopupProductKind("membership"), Enabled: true, AmountFen: 999}).Error; err != nil {
		t.Fatal(err)
	}
	for _, item := range retiredCustomSchemaMigrations {
		if item.version < 130 || item.version > through {
			continue
		}
		if err := db.Create(&customSchemaMigration{Version: item.version, Name: item.name, Checksum: item.checksum, AppliedAt: time.Unix(item.version, 0).UTC()}).Error; err != nil {
			t.Fatal(err)
		}
	}
	return db
}

func TestRetireMembershipPreservesFinancialDataAndMigrationHistory(t *testing.T) {
	for _, version := range []int64{129, 130, 131, 132} {
		t.Run(fmt.Sprintf("from_%d", version), func(t *testing.T) {
			db := setupMembershipRetirementDB(t, version)
			var before []customSchemaMigration
			if err := db.Order("version").Find(&before).Error; err != nil {
				t.Fatal(err)
			}
			for iteration := 0; iteration < 2; iteration++ {
				if err := db.Transaction(func(tx *gorm.DB) error { return migrateCustomSchema(tx, 132, 0) }); err != nil {
					t.Fatal(err)
				}
			}
			for _, old := range before {
				var after customSchemaMigration
				if err := db.First(&after, "version = ?", old.Version).Error; err != nil || after.Name != old.Name || after.Checksum != old.Checksum || !after.AppliedAt.Equal(old.AppliedAt) {
					t.Fatalf("migration rewritten: before=%+v after=%+v err=%v", old, after, err)
				}
			}
			for _, table := range []string{"membership_plans", "membership_offers", "membership_subscription_terms", "membership_credit_grants", "membership_credit_ledgers", "membership_credit_allocations"} {
				if db.Migrator().HasTable(table) {
					t.Fatalf("retired table remains: %s", table)
				}
			}
			for _, column := range []string{"membership_channel_model_id", "logical_model_id", "model_credit_reserved_microcredits", "model_credit_consumed_microcredits", "model_credit_refunded_microcredits", "expired_refund_microcredits", "wallet_refunded_microcredits", "membership_discount_basis_points"} {
				if db.Migrator().HasColumn("billing_orders", column) {
					t.Fatalf("retired billing column remains: %s", column)
				}
			}
			for _, column := range []string{"membership_offer_id", "membership_snapshot_json"} {
				if db.Migrator().HasColumn("payment_orders", column) {
					t.Fatalf("retired payment column remains: %s", column)
				}
			}
			var account model.CreditAccount
			if err := db.First(&account, "user_id = ?", "user").Error; err != nil || account.AvailableMicrocredits != 500 || account.ReservedMicrocredits != 70 || account.ImageAvailableMicrocredits != 80 || account.VideoAvailableMicrocredits != 90 {
				t.Fatalf("wallet changed: %+v %v", account, err)
			}
			var bill model.BillingOrder
			if err := db.First(&bill, "id = ?", "bill").Error; err != nil || bill.AmountMicrocredits != 100 || bill.ActualAmountMicrocredits != 75 || bill.RefundedAmountMicrocredits != 25 || bill.ImageActualMicrocredits != 40 || bill.MembershipID != "team-member" {
				t.Fatalf("bill changed: %+v %v", bill, err)
			}
			var payment model.PaymentOrder
			if err := db.First(&payment, "id = ?", "ordinary").Error; err != nil || payment.AmountFen != 123 || payment.CreditsMicrocredits != 456 || payment.Status != model.PaymentOrderCredited {
				t.Fatalf("ordinary payment changed: %+v %v", payment, err)
			}
			var ledger model.CreditLedgerEntry
			if err := db.First(&ledger, "id = ?", "ledger").Error; err != nil || ledger.AmountMicrocredits != 500 || ledger.MembershipID != "team-member" {
				t.Fatalf("ledger changed: %+v %v", ledger, err)
			}
			var group model.UserGroup
			if err := db.First(&group, "id = ?", "group").Error; err != nil || group.BadgeStyle != "vip" {
				t.Fatalf("user group changed: %+v %v", group, err)
			}
			var products []model.TopupProduct
			if err := db.Order("id").Find(&products).Error; err != nil || len(products) != 2 || products[0].ID != "credits" || products[0].AmountFen != 123 || products[1].ID != "storage" || products[1].StorageBytes != 1<<30 {
				t.Fatalf("ordinary products changed: %+v %v", products, err)
			}
			var integrity string
			if err := db.Raw("PRAGMA integrity_check").Scan(&integrity).Error; err != nil || integrity != "ok" {
				t.Fatalf("integrity=%s err=%v", integrity, err)
			}
		})
	}
}

func TestRetireMembershipRejectsExistingEntitlementsAndPayments(t *testing.T) {
	for _, sql := range []string{
		"INSERT INTO membership_subscription_terms (id) VALUES ('used')",
		"INSERT INTO membership_credit_grants (id) VALUES ('used')",
		"INSERT INTO membership_credit_ledgers (id) VALUES ('used')",
		"INSERT INTO membership_credit_allocations (id) VALUES ('used')",
		"UPDATE payment_orders SET product_kind = 'membership'",
		"UPDATE payment_orders SET membership_offer_id = 'offer'",
		"UPDATE payment_orders SET membership_snapshot_json = '{}'",
		"UPDATE payment_orders SET product_id = 'member-product'",
		"UPDATE credit_ledger_entries SET type = 'membership_grant'",
		"UPDATE credit_ledger_entries SET type = 'membership_expire'",
		"UPDATE billing_orders SET model_credit_reserved_microcredits = 1",
		"UPDATE billing_orders SET model_credit_consumed_microcredits = 1",
		"UPDATE billing_orders SET model_credit_refunded_microcredits = 1",
		"UPDATE billing_orders SET expired_refund_microcredits = 1",
		"UPDATE billing_orders SET membership_discount_basis_points = 5000",
		"UPDATE membership_offers SET product_id = 'credits'",
	} {
		t.Run(sql, func(t *testing.T) {
			db := setupMembershipRetirementDB(t, 132)
			if err := db.Exec(sql).Error; err != nil {
				t.Fatal(err)
			}
			if err := db.Transaction(func(tx *gorm.DB) error { return migrateCustomSchema(tx, 132, 0) }); err == nil {
				t.Fatal("retirement accepted financial history")
			}
			if !db.Migrator().HasTable("membership_plans") || !db.Migrator().HasColumn("payment_orders", "membership_snapshot_json") || !db.Migrator().HasColumn("billing_orders", "membership_channel_model_id") {
				t.Fatal("failed retirement removed schema")
			}
			var count int64
			if err := db.Model(&model.TopupProduct{}).Where("id = ?", "member-product").Count(&count).Error; err != nil || count != 1 {
				t.Fatalf("failed retirement removed product: %d %v", count, err)
			}
			if err := db.Model(&customSchemaMigration{}).Where("version = ?", 133).Count(&count).Error; err != nil || count != 0 {
				t.Fatalf("failed retirement recorded success: %d %v", count, err)
			}
		})
	}
}

func TestRetireMembershipRollsBackAfterSchemaFailure(t *testing.T) {
	db := setupMembershipRetirementDB(t, 132)
	if err := db.Exec("CREATE VIEW existing_projection AS SELECT membership_offer_id FROM payment_orders").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Transaction(func(tx *gorm.DB) error { return migrateCustomSchema(tx, 132, 0) }); err == nil {
		t.Fatal("expected dependent view to reject column removal")
	}
	var count int64
	if err := db.Model(&model.TopupProduct{}).Where("id = ?", "member-product").Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("failed migration did not restore product: %d %v", count, err)
	}
	for _, table := range []string{"membership_plans", "membership_offers", "membership_subscription_terms", "membership_credit_grants", "membership_credit_ledgers", "membership_credit_allocations"} {
		if !db.Migrator().HasTable(table) {
			t.Fatalf("failed migration did not restore %s", table)
		}
	}
	if !db.Migrator().HasColumn("payment_orders", "membership_offer_id") || !db.Migrator().HasIndex("payment_orders", "idx_payment_orders_membership_offer_id") {
		t.Fatal("failed migration did not restore payment schema")
	}
	if err := db.Model(&customSchemaMigration{}).Where("version = ?", 133).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("failed migration recorded success: %d %v", count, err)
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
		"membership_plans", "membership_offers", "membership_subscription_terms", "membership_credit_grants", "membership_credit_ledgers", "membership_credit_allocations",
	} {
		if db.Migrator().HasTable(table) {
			t.Fatalf("new installation created retired table %s", table)
		}
	}
	var retiredCount int64
	for table, columns := range map[string][]string{
		"topup_products": {"description", "selling_points", "membership_group", "membership_days", "badge_color", "promotion_display"},
		"payment_orders": {"membership_group", "membership_days", "membership_starts_at", "membership_ends_at", "promotion_display"},
		"users":          {"membership_until"},
	} {
		for _, column := range columns {
			if db.Migrator().HasColumn(table, column) {
				t.Fatalf("new installation retained retired column %s.%s", table, column)
			}
		}
	}
	if !db.Migrator().HasColumn("topup_products", "usage_estimate") ||
		!db.Migrator().HasColumn("topup_products", "card_theme") ||
		!db.Migrator().HasColumn("topup_products", "urgency_text") ||
		!db.Migrator().HasColumn("topup_products", "show_unit_value") ||
		!db.Migrator().HasIndex("topup_products", "idx_topup_products_featured_kind") {
		t.Fatal("missing pricing card schema")
	}
	if err := db.Model(&yingceSchemaMigration{}).Where("version = ?", 5).Count(&retiredCount).Error; err != nil || retiredCount != 0 {
		t.Fatalf("new installation fabricated retired extension records: %d, %v", retiredCount, err)
	}
	if err := db.Model(&customSchemaMigration{}).Where("version BETWEEN ? AND ?", 105, 120).Count(&retiredCount).Error; err != nil || retiredCount != 0 {
		t.Fatalf("new installation fabricated retired migration records: %d, %v", retiredCount, err)
	}
	if err := db.Model(&customSchemaMigration{}).Where("version BETWEEN ? AND ?", 130, 132).Count(&retiredCount).Error; err != nil || retiredCount != 0 {
		t.Fatalf("new installation fabricated retired membership records: %d, %v", retiredCount, err)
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
	for _, item := range retiredYingceSchemaMigrations {
		record := yingceSchemaMigration{Version: item.version, Name: item.name, Checksum: item.checksum, AppliedAt: appliedAt}
		if err := db.Create(&record).Error; err != nil {
			t.Fatal(err)
		}
	}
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

func TestSkillEntitlementMigrationPreservesFreeSkills(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			db := canvasNodeMigrationDB(t, driver)
			if err := db.Exec("CREATE TABLE skills (id text PRIMARY KEY, name text)").Error; err != nil {
				t.Fatal(err)
			}
			if err := db.Exec("INSERT INTO skills (id, name) VALUES ('existing', '旧技能')").Error; err != nil {
				t.Fatal(err)
			}
			for _, migration := range customSchemaMigrations {
				if migration.name == "skill_entitlements" {
					for range 2 {
						if err := db.Transaction(migration.apply); err != nil {
							t.Fatal(err)
						}
					}
				}
			}
			var existing model.Skill
			if err := db.Select("name", "is_paid", "price_microcredits").First(&existing, "id = ?", "existing").Error; err != nil || existing.Name != "旧技能" || existing.IsPaid || existing.PriceMicrocredits != 0 {
				t.Fatalf("migration changed existing skill: %+v err=%v", existing, err)
			}
			unlock := model.SkillEntitlement{ID: "grant", SkillID: "existing", UserID: "member", Source: model.SkillEntitlementAdminGrant, GrantedByUserID: "admin"}
			if err := db.Create(&unlock).Error; err != nil {
				t.Fatal(err)
			}
			unlock.ID = "duplicate"
			if err := db.Create(&unlock).Error; err == nil {
				t.Fatal("duplicate entitlement accepted")
			}
		})
	}
}

func TestSkillGovernanceAndQualityUpgrade(t *testing.T) {
	db, err := gorm.Open(sqlite.Dialector{DriverName: "sqlite", DSN: ":memory:"}, &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	conn, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	conn.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = conn.Close() })
	if err := db.AutoMigrate(&customSchemaMigration{}, &model.Skill{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.Skill{ID: "existing", CurrentVersionID: "v1"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Transaction(func(tx *gorm.DB) error { return migrateCustomSchema(tx, 167, 168) }); err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{&model.SkillUpdateCandidate{}, &model.AdminNotification{}, &model.SkillScriptApproval{}, &model.SkillScriptRun{}} {
		var count int64
		if err := db.Model(row).Count(&count).Error; err != nil || count != 0 {
			t.Fatalf("expected empty %T after upgrade, rows=%d err=%v", row, count, err)
		}
	}
	if err := db.Create(&model.SkillScriptApproval{ID: "review", SkillID: "existing", VersionID: "v1", Status: model.SkillScriptApprovalRejected}).Error; err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := db.Transaction(func(tx *gorm.DB) error { return migrateCustomSchema(tx, 167, 169) }); err != nil {
			t.Fatal(err)
		}
	}
	var review model.SkillScriptApproval
	if err := db.Take(&review, "id = ?", "review").Error; err != nil || review.Status != model.SkillScriptApprovalRejected {
		t.Fatalf("review lost on repeated upgrade: %+v err=%v", review, err)
	}
	if !db.Migrator().HasTable(&model.QualityIssue{}) {
		t.Fatal("missing quality issues table")
	}
	var versions []int64
	if err := db.Model(&customSchemaMigration{}).Order("version").Pluck("version", &versions).Error; err != nil || !reflect.DeepEqual(versions, []int64{168, 169}) {
		t.Fatalf("unexpected ledger after repeated upgrade: %v err=%v", versions, err)
	}
}

func TestSkillDisplaySettingsMigrationPreservesExistingSkills(t *testing.T) {
	var apply func(*gorm.DB) error
	for _, migration := range customSchemaMigrations {
		if migration.version == 167 {
			apply = migration.apply
		}
	}
	if apply == nil {
		t.Fatal("missing skill display settings migration")
	}
	for _, driver := range []string{"sqlite", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			db := canvasNodeMigrationDB(t, driver)
			if err := db.Transaction(apply); err != nil || db.Migrator().HasTable(&model.Skill{}) {
				t.Fatalf("migration must skip absent skills table: %v", err)
			}
			if err := db.Exec("CREATE TABLE skills (id text PRIMARY KEY, author_name text, initial_added_count bigint, initial_like_count bigint, is_private boolean)").Error; err != nil {
				t.Fatal(err)
			}
			if err := db.Exec("INSERT INTO skills VALUES ('existing', '原作者', 8, 3, TRUE)").Error; err != nil {
				t.Fatal(err)
			}
			check := func(author string, purchases int64) {
				t.Helper()
				if err := db.Transaction(apply); err != nil {
					t.Fatal(err)
				}
				var count int64
				err := db.Table("skills").Where("id = ? AND author_name = ? AND initial_added_count = 8 AND initial_like_count = 3 AND is_private = TRUE", "existing", "原作者").
					Where("custom_author_name = ? AND initial_purchase_count = ?", author, purchases).Count(&count).Error
				if err != nil || count != 1 {
					t.Fatalf("skill display settings after migration: matches=%d err=%v", count, err)
				}
			}
			check("", 0)
			if err := db.Exec("UPDATE skills SET custom_author_name = ?, initial_purchase_count = ? WHERE id = ?", "自定义作者", 12, "existing").Error; err != nil {
				t.Fatal(err)
			}
			check("自定义作者", 12)
		})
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
	for _, field := range []string{"StylePreset", "Palette", "LabelText", "CTALabel", "CountdownMode", "CountdownAt"} {
		if !db.Migrator().HasColumn(&model.BannerAnnouncement{}, field) {
			t.Fatalf("custom migration 137 missing banner field %s", field)
		}
	}
	freshBanner := model.BannerAnnouncement{ID: "fresh-banner", Title: "新公告", Status: "active"}
	if err := db.Create(&freshBanner).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.First(&freshBanner, "id = ?", freshBanner.ID).Error; err != nil {
		t.Fatal(err)
	}
	if freshBanner.StylePreset != "graphite" || freshBanner.Palette != nil || freshBanner.CountdownMode != "none" || freshBanner.CountdownAt != nil {
		t.Fatalf("fresh banner defaults: %+v", freshBanner)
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
