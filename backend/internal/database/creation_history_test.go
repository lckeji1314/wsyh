package database

import (
	"errors"
	"fmt"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"yingce/backend/internal/model"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
)

func TestCreationHistoryMigration(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "migration.db")), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, _ := db.DB()
	defer sqlDB.Close()
	if err = db.AutoMigrate(&schemaMigration{}); err != nil {
		t.Fatal(err)
	}
	var creationMigration migration
	for _, step := range schemaMigrations {
		if step.version == 101 && step.name == "creation_conversation_history" {
			creationMigration = step
		}
	}
	if creationMigration.apply == nil {
		t.Fatal("missing migration 101")
	}
	for i := 0; i < 2; i++ {
		if err := creationMigration.apply(db); err != nil {
			t.Fatal(err)
		}
	}
	for _, row := range []any{&model.CreationConversation{}, &model.CreationConversationMessage{}, &model.CreationConversationResource{}} {
		if !db.Migrator().HasTable(row) {
			t.Fatal("missing creation history table")
		}
	}
}

func splitLedgerDatabase(t *testing.T) *gorm.DB {
	t.Helper()
	db, err := Open(Config{Driver: "sqlite", DSN: filepath.Join(t.TempDir(), "local-history.db")})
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
	if err := db.Create(&model.SystemSetting{Key: "site", ValueJSON: `{"name":"Keep my site"}`, UpdatedBy: "owner"}).Error; err != nil {
		t.Fatal(err)
	}
	return db
}

func ledgerRows(t *testing.T, db *gorm.DB, table string) []schemaMigration {
	t.Helper()
	var rows []schemaMigration
	if err := db.Table(table).Order("version").Find(&rows).Error; err != nil {
		t.Fatal(err)
	}
	return rows
}

const legacyMixedCustomVersion int64 = 122

func legacyMixedLedger(t *testing.T, oldChecksums, withOfficial, withRetired bool) (*gorm.DB, []schemaMigration, []schemaMigration) {
	t.Helper()
	db := splitLedgerDatabase(t)
	if withRetired {
		for _, item := range retiredCustomSchemaMigrations {
			if err := db.Create(&customSchemaMigration{Version: item.version, Name: item.name, Checksum: item.checksum, AppliedAt: time.Date(2026, 11, 15, 0, 0, 0, 0, time.UTC)}).Error; err != nil {
				t.Fatal(err)
			}
		}
	}
	var official []schemaMigration
	for _, row := range ledgerRows(t, db, "schema_migrations") {
		if row.Version <= 108 {
			official = append(official, row)
		}
	}
	var custom []schemaMigration
	for _, row := range ledgerRows(t, db, "custom_schema_migrations") {
		if row.Version <= legacyMixedCustomVersion {
			custom = append(custom, row)
		}
	}
	if err := db.Where("version >= ?", 101).Delete(&schemaMigration{}).Error; err != nil {
		t.Fatal(err)
	}
	old := map[int64]string{
		101: "sha256:creation-conversation-history-v123",
		102: "sha256:wechat-oauth-v124",
		103: "sha256:mcp-tenant-boundaries-v125",
		104: "sha256:agent-storage-limits-v126",
		105: "sha256:image-usage-billing-v127",
	}
	if withOfficial {
		for _, row := range official {
			if row.Version < 101 {
				continue
			}
			if checksum, ok := old[row.Version]; oldChecksums && ok {
				row.Checksum = checksum
			}
			row.Version += 22
			if err := db.Create(&row).Error; err != nil {
				t.Fatal(err)
			}
		}
	}
	for _, row := range custom {
		if err := db.Create(&row).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Migrator().DropTable(&customSchemaMigration{}); err != nil {
		t.Fatal(err)
	}
	return db, official, custom
}

func preventMigrationReplay(t *testing.T, officialThrough int64, custom bool) {
	t.Helper()
	oldOfficial, oldCustom := schemaMigrations, customSchemaMigrations
	t.Cleanup(func() { schemaMigrations, customSchemaMigrations = oldOfficial, oldCustom })
	schemaMigrations = append([]migration(nil), oldOfficial...)
	customSchemaMigrations = append([]migration(nil), oldCustom...)
	for _, plan := range []struct {
		items   []migration
		block   bool
		through int64
	}{{schemaMigrations, officialThrough > 0, officialThrough}, {customSchemaMigrations, custom, legacyMixedCustomVersion}} {
		if !plan.block {
			continue
		}
		for i := range plan.items {
			if plan.items[i].version > plan.through {
				continue
			}
			name := plan.items[i].name
			plan.items[i].apply = func(*gorm.DB) error { return fmt.Errorf("replayed completed migration %s", name) }
		}
	}
}

func assertSplitLedgerReady(t *testing.T, db *gorm.DB) {
	t.Helper()
	if err := RequireSchemaVersion(db); err != nil {
		t.Fatal(err)
	}
	status, err := ReadSchemaStatus(db)
	if err != nil || !status.Ready || status.Current != CurrentSchemaVersion || status.Expected != CurrentSchemaVersion || status.CustomCurrent != CurrentCustomSchemaVersion || status.CustomExpected != CurrentCustomSchemaVersion || status.LedgerFormat != 2 {
		t.Fatalf("unexpected split status: %+v, %v", status, err)
	}
	var setting model.SystemSetting
	if err := db.First(&setting, "key = ?", "site").Error; err != nil || setting.ValueJSON != `{"name":"Keep my site"}` || setting.UpdatedBy != "owner" {
		t.Fatalf("site settings changed: %+v, %v", setting, err)
	}
}

func TestSplitMigrationLedgerPreservesCompletedMigrations(t *testing.T) {
	for _, oldChecksums := range []bool{false, true} {
		for _, retired := range []bool{false, true} {
			t.Run(fmt.Sprintf("old_checksums_%v_retired_%v", oldChecksums, retired), func(t *testing.T) {
				db, official, custom := legacyMixedLedger(t, oldChecksums, true, retired)
				preventMigrationReplay(t, 108, true)
				applications := make(map[int64]int)
				for i, step := range customSchemaMigrations {
					if step.version <= legacyMixedCustomVersion {
						continue
					}
					version, apply := step.version, step.apply
					customSchemaMigrations[i].apply = func(db *gorm.DB) error {
						applications[version]++
						return apply(db)
					}
				}
				for attempt := 0; attempt < 2; attempt++ {
					if err := MigrateSchema(db); err != nil {
						t.Fatal(err)
					}
					assertSplitLedgerReady(t, db)
					if actual := ledgerRows(t, db, "schema_migrations"); len(actual) < len(official) || !reflect.DeepEqual(actual[:len(official)], official) {
						t.Fatal("official migration identities or timestamps changed")
					}
					if actual := ledgerRows(t, db, "custom_schema_migrations"); len(actual) < len(custom) || !reflect.DeepEqual(actual[:len(custom)], custom) {
						t.Fatal("custom history was rewritten or lost")
					}
					for _, step := range customSchemaMigrations {
						if step.version > legacyMixedCustomVersion && applications[step.version] != 1 {
							t.Fatalf("new custom migration %d ran %d times", step.version, applications[step.version])
						}
					}
				}
			})
		}
	}
}

func TestSplitMigrationLedgerUpgradesLocal122AndOfficialCurrent(t *testing.T) {
	t.Run("local122", func(t *testing.T) {
		db, _, custom := legacyMixedLedger(t, false, false, true)
		preventMigrationReplay(t, 0, true)
		if err := MigrateSchema(db); err != nil {
			t.Fatal(err)
		}
		assertSplitLedgerReady(t, db)
		if actual := ledgerRows(t, db, "custom_schema_migrations"); len(actual) < len(custom) || !reflect.DeepEqual(actual[:len(custom)], custom) {
			t.Fatal("local-only upgrade changed custom migration history")
		}
	})
	t.Run("officialCurrent", func(t *testing.T) {
		db := splitLedgerDatabase(t)
		official := ledgerRows(t, db, "schema_migrations")
		for _, table := range []string{"custom_schema_migrations", "user_inspirations", "user_ecommerce_skills", "ecommerce_video_runs"} {
			if err := db.Migrator().DropTable(table); err != nil {
				t.Fatal(err)
			}
		}
		preventMigrationReplay(t, CurrentSchemaVersion, false)
		if err := MigrateSchema(db); err != nil {
			t.Fatal(err)
		}
		assertSplitLedgerReady(t, db)
		if actual := ledgerRows(t, db, "schema_migrations"); !reflect.DeepEqual(actual, official) {
			t.Fatal("official installation history changed")
		}
	})
}

func TestSplitMigrationLedgerRejectsInvalidHistoryAtomically(t *testing.T) {
	for _, scenario := range []string{"checksum", "name", "missing_source", "target_conflict", "missing_structure", "write_failure"} {
		t.Run(scenario, func(t *testing.T) {
			db, _, custom := legacyMixedLedger(t, true, true, true)
			switch scenario {
			case "checksum", "name":
				if err := db.Model(&schemaMigration{}).Where("version = ?", 124).Update(scenario, "unexpected").Error; err != nil {
					t.Fatal(err)
				}
			case "missing_source":
				if err := db.Delete(&schemaMigration{}, "version = ?", 124).Error; err != nil {
					t.Fatal(err)
				}
			case "target_conflict":
				if err := db.AutoMigrate(&customSchemaMigration{}); err != nil {
					t.Fatal(err)
				}
				row := customSchemaMigration(custom[0])
				if err := db.Create(&row).Error; err != nil {
					t.Fatal(err)
				}
			case "missing_structure":
				if err := db.Migrator().DropTable(&model.CreationConversationResource{}); err != nil {
					t.Fatal(err)
				}
			case "write_failure":
				if err := db.Exec(`CREATE TRIGGER fail_ledger_conversion BEFORE INSERT ON schema_migrations WHEN NEW.version = 101 BEGIN SELECT RAISE(ABORT, 'conversion write rejected'); END`).Error; err != nil {
					t.Fatal(err)
				}
			}
			before := ledgerRows(t, db, "schema_migrations")
			hadCustom := db.Migrator().HasTable(&customSchemaMigration{})
			var customBefore []schemaMigration
			if hadCustom {
				customBefore = ledgerRows(t, db, "custom_schema_migrations")
			}
			if err := MigrateSchema(db); err == nil {
				t.Fatal("invalid migration history accepted")
			}
			if actual := ledgerRows(t, db, "schema_migrations"); !reflect.DeepEqual(actual, before) {
				t.Fatal("failed conversion changed source history")
			}
			if db.Migrator().HasTable(&customSchemaMigration{}) != hadCustom {
				t.Fatal("failed conversion left a new ledger behind")
			}
			if hadCustom && !reflect.DeepEqual(ledgerRows(t, db, "custom_schema_migrations"), customBefore) {
				t.Fatal("failed conversion changed target history")
			}
		})
	}
}

func TestSplitMigrationLedgerRejectsUnknownRecords(t *testing.T) {
	for _, table := range []string{"schema_migrations", "custom_schema_migrations"} {
		t.Run(table, func(t *testing.T) {
			db := splitLedgerDatabase(t)
			row := schemaMigration{Version: 999, Name: "unknown", Checksum: "sha256:unknown", AppliedAt: time.Now().UTC()}
			if err := db.Table(table).Create(&row).Error; err != nil {
				t.Fatal(err)
			}
			if err := MigrateSchema(db); err == nil {
				t.Fatal("unknown migration accepted during upgrade")
			}
			if err := RequireSchemaVersion(db); err == nil {
				t.Fatal("unknown migration accepted by readiness")
			}
		})
	}
}

func TestSplitMigrationLedgerFutureUpdatesUseIndependentVersions(t *testing.T) {
	db, _, _ := legacyMixedLedger(t, true, true, true)
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	oldOfficial, oldCustom := schemaMigrations, customSchemaMigrations
	t.Cleanup(func() { schemaMigrations, customSchemaMigrations = oldOfficial, oldCustom })
	reachedCustom := false
	stop := errors.New("future ledger probes completed")
	nextOfficial := CurrentSchemaVersion + 1
	schemaMigrations = append(append([]migration(nil), oldOfficial...), migration{
		version: nextOfficial, name: "next_official", checksum: "sha256:next-official",
		apply: func(tx *gorm.DB) error {
			var retired customSchemaMigration
			if err := tx.First(&retired, "version = ?", 109).Error; err != nil || retired.Name != "novel_planning" {
				return fmt.Errorf("custom version 109 was lost: %v", err)
			}
			return tx.Exec("CREATE TABLE next_official_probe (id INTEGER PRIMARY KEY)").Error
		},
	})
	customSchemaMigrations = append(append([]migration(nil), oldCustom...), migration{
		version: CurrentCustomSchemaVersion + 1, name: "next_custom", checksum: "sha256:next-custom",
		apply: func(tx *gorm.DB) error {
			var official schemaMigration
			if err := tx.First(&official, "version = ?", nextOfficial).Error; err != nil || official.Name != "next_official" || !tx.Migrator().HasTable("next_official_probe") {
				return fmt.Errorf("official version %d did not run independently: %v", nextOfficial, err)
			}
			reachedCustom = true
			return stop
		},
	})
	// Stop before this release's readiness check: it must still reject a future schema.
	if err := MigrateSchema(db); !errors.Is(err, stop) || !reachedCustom {
		t.Fatalf("independent update paths did not both run: reached=%v err=%v", reachedCustom, err)
	}
	if db.Migrator().HasTable("next_official_probe") {
		t.Fatal("future probe transaction was not rolled back")
	}
}

func TestSplitMigrationLedgerRecognizesCanonicalFutureIdentity(t *testing.T) {
	for _, withCustomHistory := range []bool{false, true} {
		t.Run(fmt.Sprintf("custom_history_%v", withCustomHistory), func(t *testing.T) {
			db := splitLedgerDatabase(t)
			// Freeze the collision at the historical 108 -> 109 boundary so newer
			// official releases cannot remove the retired identity under test.
			const collisionVersion int64 = 109
			var sameIdentity migration
			for _, item := range retiredCustomSchemaMigrations {
				if item.version == collisionVersion {
					sameIdentity = item
					break
				}
			}
			if sameIdentity.name == "" {
				t.Fatal("matching retired custom migration missing")
			}
			if err := db.Where("version >= ?", collisionVersion).Delete(&schemaMigration{}).Error; err != nil {
				t.Fatal(err)
			}
			row := schemaMigration{Version: sameIdentity.version, Name: sameIdentity.name, Checksum: sameIdentity.checksum, AppliedAt: time.Date(2026, 11, 15, 0, 0, 0, 0, time.UTC)}
			if withCustomHistory {
				custom := customSchemaMigration(row)
				if err := db.Create(&custom).Error; err != nil {
					t.Fatal(err)
				}
			} else if err := db.Where("version > ?", 0).Delete(&customSchemaMigration{}).Error; err != nil {
				t.Fatal(err)
			}
			if err := db.Create(&row).Error; err != nil {
				t.Fatal(err)
			}
			original := schemaMigrations
			t.Cleanup(func() { schemaMigrations = original })
			schemaMigrations = nil
			for _, item := range original {
				if item.version < collisionVersion {
					schemaMigrations = append(schemaMigrations, item)
				}
			}
			schemaMigrations = append(schemaMigrations, sameIdentity)
			officialBefore := ledgerRows(t, db, "schema_migrations")
			customBefore := ledgerRows(t, db, "custom_schema_migrations")
			for attempt := 0; attempt < 2; attempt++ {
				if err := db.Transaction(normalizeCustomMigrationLedger); err != nil {
					t.Fatalf("canonical future migration mistaken for legacy custom history: %v", err)
				}
				if !reflect.DeepEqual(ledgerRows(t, db, "schema_migrations"), officialBefore) || !reflect.DeepEqual(ledgerRows(t, db, "custom_schema_migrations"), customBefore) {
					t.Fatal("canonical and custom migration identities were moved or rewritten")
				}
			}
		})
	}
}
