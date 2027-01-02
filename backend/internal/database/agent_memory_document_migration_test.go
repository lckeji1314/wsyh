package database

import (
	"path/filepath"
	"testing"

	"yingce/backend/internal/model"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
)

func TestAgentProductionMigrationPreservesHistory(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			db := canvasNodeMigrationDB(t, driver)
			if err := db.AutoMigrate(&customSchemaMigration{}, &model.CloudAgentExecution{}); err != nil {
				t.Fatal(err)
			}
			old := model.CloudAgentExecution{ID: "existing", UserID: "owner", Revision: 9, StateJSON: "unchanged", MemoryScope: "original"}
			if err := db.Create(&old).Error; err != nil {
				t.Fatal(err)
			}
			for i := 0; i < 2; i++ {
				if err := db.Transaction(func(tx *gorm.DB) error { return migrateCustomSchema(tx, 164, 165) }); err != nil {
					t.Fatal(err)
				}
				for _, row := range []any{&model.AgentProduction{}, &model.AgentProductionBinding{}} {
					var rows int64
					if err := db.Model(row).Count(&rows).Error; err != nil || rows != 0 {
						t.Fatalf("expected empty production table %T, rows=%d err=%v", row, rows, err)
					}
				}
			}
			var run model.CloudAgentExecution
			if err := db.Where("id = ?", old.ID).Take(&run).Error; err != nil || run.MemoryScope != old.MemoryScope || run.Revision != old.Revision || run.StateJSON != old.StateJSON {
				t.Fatalf("legacy execution changed: %v", err)
			}
			var count int64
			if err := db.Model(&customSchemaMigration{}).Where("version = ?", 165).Count(&count).Error; err != nil || count != 1 {
				t.Fatalf("ledger count=%d err=%v", count, err)
			}
			for _, name := range []string{"idx_agent_production_owner", "ux_agent_production_root", "idx_agent_production_conversation"} {
				if !db.Migrator().HasIndex(&model.AgentProduction{}, name) {
					t.Fatalf("missing production index %s", name)
				}
			}
			for _, name := range []string{"ux_agent_binding_operation", "idx_agent_binding_page", "idx_agent_binding_run", "idx_agent_binding_step", "idx_agent_binding_object", "idx_agent_binding_job"} {
				if !db.Migrator().HasIndex(&model.AgentProductionBinding{}, name) {
					t.Fatalf("missing binding index %s", name)
				}
			}
		})
	}
}

func TestCloudAgentRunnerMigrationPreservesCheckpoints(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			db := canvasNodeMigrationDB(t, driver)
			if err := db.AutoMigrate(&customSchemaMigration{}); err != nil {
				t.Fatal(err)
			}
			if err := db.Exec("CREATE TABLE cloud_agent_executions (id VARCHAR(80) PRIMARY KEY, revision BIGINT, state_json TEXT, memory_scope TEXT)").Error; err != nil {
				t.Fatal(err)
			}
			if err := db.Exec("INSERT INTO cloud_agent_executions (id, revision, state_json, memory_scope) VALUES (?, ?, ?, ?)", "legacy", 9, "unchanged", "branch-a").Error; err != nil {
				t.Fatal(err)
			}
			for i := 0; i < 2; i++ {
				if err := db.Transaction(func(tx *gorm.DB) error { return migrateCustomSchema(tx, 163, 164) }); err != nil {
					t.Fatal(err)
				}
				var old model.CloudAgentExecution
				err := db.Where("id = ? AND runner_token = '' AND runner_expires_at = 0", "legacy").Take(&old).Error
				if err != nil || old.Revision != 9 || old.MemoryScope != "branch-a" || old.StateJSON != "unchanged" {
					t.Fatalf("legacy checkpoint changed: %+v err=%v", old, err)
				}
			}
			var count int64
			if err := db.Model(&customSchemaMigration{}).Where("version = ?", 164).Count(&count).Error; err != nil || count != 1 {
				t.Fatalf("runner ledger entries=%d err=%v", count, err)
			}
		})
	}
}

func TestAgentProjectMemoryMigrationPreservesUnscopedRuns(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			db := canvasNodeMigrationDB(t, driver)
			if err := db.AutoMigrate(&customSchemaMigration{}); err != nil {
				t.Fatal(err)
			}
			if err := db.Exec("CREATE TABLE cloud_agent_executions (id VARCHAR(80) PRIMARY KEY, state_json TEXT)").Error; err != nil {
				t.Fatal(err)
			}
			if err := db.Exec("INSERT INTO cloud_agent_executions (id, state_json) VALUES (?, ?)", "legacy", "unchanged").Error; err != nil {
				t.Fatal(err)
			}
			for i := 0; i < 2; i++ {
				if err := db.Transaction(func(tx *gorm.DB) error { return migrateCustomSchema(tx, 162, 163) }); err != nil {
					t.Fatal(err)
				}
			}
			var old model.CloudAgentExecution
			err := db.Select("id, state_json, memory_scope").Where("id = ? AND memory_scope = ''", "legacy").Take(&old).Error
			if err != nil || old.StateJSON != "unchanged" {
				t.Fatalf("existing run was changed or assigned a scope: %+v err=%v", old, err)
			}
			for _, check := range []struct {
				model any
				index string
			}{
				{&model.CloudAgentExecution{}, "MemoryScope"},
				{&model.AgentProjectMemory{}, "ux_agent_memory_subject"},
				{&model.AgentProjectMemory{}, "idx_agent_memory_scope"},
				{&model.AgentProjectMemoryRevision{}, "ux_agent_memory_operation"},
				{&model.AgentProjectMemoryRevision{}, "ux_agent_memory_sequence"},
				{&model.AgentProjectMemoryRevision{}, "idx_agent_memory_source"},
			} {
				if !db.Migrator().HasIndex(check.model, check.index) {
					t.Fatalf("missing %T index %s", check.model, check.index)
				}
			}
		})
	}
}

// 早期构建执行 v76 时记忆表还没有 next_entry_seq / call_id，v76 记为完成后不会重跑；
// v77 必须补齐这两列，否则每次建 Agent 运行写记忆文件都会报 500。
func TestAgentMemoryDocumentColumnsMigrationRepairsEarlyV76Tables(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "migration.db")), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, _ := db.DB()
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	// 还原成早期 v76 的表结构：去掉后来加的两列，并假装 v77 还没执行。
	if err := db.Migrator().DropColumn(&model.AgentMemoryDocument{}, "NextEntrySeq"); err != nil {
		t.Fatal(err)
	}
	if err := db.Migrator().DropIndex(&model.AgentMemoryDocumentRevision{}, "CallID"); err != nil {
		t.Fatal(err)
	}
	if err := db.Migrator().DropColumn(&model.AgentMemoryDocumentRevision{}, "CallID"); err != nil {
		t.Fatal(err)
	}
	if err := db.Exec("INSERT INTO agent_memory_documents (user_id, entries_json, revision, hash, char_count, mode, capacity) VALUES ('early-user', '[]', 1, '', 0, 'auto', 5000)").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Exec("DELETE FROM schema_migrations WHERE version = 77").Error; err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	if !db.Migrator().HasColumn(&model.AgentMemoryDocument{}, "NextEntrySeq") || !db.Migrator().HasColumn(&model.AgentMemoryDocumentRevision{}, "CallID") {
		t.Fatal("v77 did not restore the memory document columns")
	}
	var doc model.AgentMemoryDocument
	if err := db.First(&doc, "user_id = ?", "early-user").Error; err != nil || doc.NextEntrySeq != 0 {
		t.Fatalf("existing document after repair: %+v %v", doc, err)
	}
	// 修复后可以按当前模型写入。
	if err := db.Create(&model.AgentMemoryDocument{UserID: "new-user", EntriesJSON: "[]", NextEntrySeq: 3, Revision: 1, Mode: "auto", Capacity: 5000}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.AgentMemoryDocumentRevision{ID: "rev-1", UserID: "new-user", CallID: "call-1", Status: "applied"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatal("migration is not repeatable", err)
	}
	status, err := ReadSchemaStatus(db)
	if err != nil || !status.Ready || status.Current != CurrentSchemaVersion {
		t.Fatalf("schema status: %#v %v", status, err)
	}
}
