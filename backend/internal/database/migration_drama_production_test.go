package database

import (
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/model"

	"gorm.io/gorm"
)

func TestDramaProductionControlMigration(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			db := dramaMigrationDB(t, driver)
			if err := db.AutoMigrate(&customSchemaMigration{}); err != nil {
				t.Fatal(err)
			}
			// 模拟已登记旧结构的用户库，故意不通过新模型建表。
			for _, stmt := range []string{
				"CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL)",
				"INSERT INTO tasks VALUES ('task', 'canvas')",
				"CREATE TABLE drama_productions (project_id TEXT PRIMARY KEY, stage TEXT NOT NULL, budget_microcredits BIGINT NOT NULL, sample_approved BOOLEAN NOT NULL)",
				"INSERT INTO drama_productions VALUES ('project', 'produce', 1500, TRUE)",
				"CREATE TABLE drama_episodes (id TEXT PRIMARY KEY, revision BIGINT NOT NULL)",
				"INSERT INTO drama_episodes VALUES ('episode', 5)",
				"CREATE TABLE drama_jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL, task_id TEXT NOT NULL)",
				"INSERT INTO drama_jobs VALUES ('job', 'running', 'task')",
			} {
				if err := db.Exec(stmt).Error; err != nil {
					t.Fatal(err)
				}
			}
			for range 2 {
				if err := db.Transaction(func(tx *gorm.DB) error { return migrateCustomSchema(tx, 161, 162) }); err != nil {
					t.Fatal(err)
				}
			}
			var row customSchemaMigration
			if err := db.First(&row, "version = ?", 162).Error; err != nil || row.Name != "drama_production_control" || row.Checksum != "sha256:drama-production-control-v162" {
				t.Fatalf("unexpected drama migration record: %+v, %v", row, err)
			}
			for _, table := range []string{
				"drama_story_facts", "drama_story_fact_versions", "drama_quality_reports",
				"drama_dependency_snapshots", "drama_preflight_reviews", "drama_render_states",
				"drama_voice_batch_lines", "drama_retakes",
			} {
				if !db.Migrator().HasTable(table) {
					t.Fatalf("missing production table %s", table)
				}
			}
			if !db.Migrator().HasIndex(&model.Task{}, "DramaBillingProjectID") {
				t.Fatal("missing billing attribution index")
			}
			for _, condition := range []struct{ table, where string }{
				{"tasks", "id = 'task' AND project_id = 'canvas' AND drama_billing_project_id IS NULL"},
				{"drama_productions", "project_id = 'project' AND stage = 'produce' AND budget_microcredits = 1500 AND schedule_token = '' AND schedule_until = 0 AND sample_approved = TRUE AND sample_episode_id = '' AND sample_episode_revision = 0 AND sample_resource_id = '' AND COALESCE(price_snapshot_json, '') = ''"},
				{"drama_episodes", "id = 'episode' AND revision = 5 AND review_snapshot = ''"},
				{"drama_jobs", "id = 'job' AND status = 'running' AND task_id = 'task' AND dispatch_rank = 0"},
			} {
				var count int64
				if err := db.Table(condition.table).Where(condition.where).Count(&count).Error; err != nil || count != 1 {
					t.Fatalf("legacy %s contents changed: count=%d, err=%v", condition.table, count, err)
				}
			}
		})
	}
}

func dramaMigrationDB(t *testing.T, driver string) *gorm.DB {
	t.Helper()
	dsn := "file:" + t.Name() + "?mode=memory&cache=shared"
	if driver == "postgres" {
		dsn = strings.TrimSpace(os.Getenv("CANVAS_TEST_POSTGRES_DSN"))
		if dsn == "" {
			t.Skip("set CANVAS_TEST_POSTGRES_DSN to an isolated test database")
		}
	}
	db, err := Open(Config{Driver: driver, DSN: dsn})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	if driver == "postgres" {
		// 所有 DDL 与测试记录都在同一事务的专用 schema 内，测试退出一并回滚。
		db = db.Begin()
		if db.Error != nil {
			t.Fatal(db.Error)
		}
		t.Cleanup(func() { _ = db.Rollback().Error })
		name := fmt.Sprintf("drama_migration_%d", time.Now().UnixNano())
		if err := db.Exec("CREATE SCHEMA " + name).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Exec("SET LOCAL search_path TO " + name).Error; err != nil {
			t.Fatal(err)
		}
	}
	return db
}
