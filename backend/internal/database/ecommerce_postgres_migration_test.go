package database

import (
	"fmt"
	"os"
	"reflect"
	"testing"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
)

// One isolated schema exercises the normal fresh install, the pre-production
// v7 boundary and a populated v8 upgrade. Reopen each time to avoid reusing a
// PostgreSQL prepared SELECT * plan after its result type has changed.
func TestEcommercePostgresProductionMigrations(t *testing.T) {
	dsn := os.Getenv("CANVAS_TEST_POSTGRES_DSN")
	if dsn == "" {
		t.Skip("set CANVAS_TEST_POSTGRES_DSN to an isolated PostgreSQL test URL")
	}
	open := func(url string) *gorm.DB {
		t.Helper()
		db, err := Open(Config{Driver: "postgres", DSN: url})
		if err != nil {
			t.Fatal("cannot open isolated PostgreSQL test connection")
		}
		conn, err := db.DB()
		if err != nil {
			t.Fatal(err)
		}
		conn.SetMaxOpenConns(2)
		t.Cleanup(func() { _ = conn.Close() })
		return db
	}
	owner := open(dsn)
	schema := fmt.Sprintf("ecommerce_migrate_%d_%d", os.Getpid(), time.Now().UnixNano())
	if err := owner.Exec("CREATE SCHEMA " + schema).Error; err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := owner.Exec("DROP SCHEMA " + schema + " CASCADE").Error; err != nil {
			t.Error(err)
		}
	})
	scoped, err := postgresDSNWithSearchPath(dsn, schema)
	if err != nil {
		t.Fatal("test DSN is not a PostgreSQL URL")
	}
	connect := func() *gorm.DB {
		t.Helper()
		db := open(scoped)
		var active string
		if err := db.Raw("SELECT current_schema()").Scan(&active).Error; err != nil || active != schema {
			t.Fatalf("unexpected test schema %q: %v", active, err)
		}
		return db
	}
	db := connect()
	v8 := []string{"ecommerce_quality_reviews", "ecommerce_deliverables", "ecommerce_batches", "ecommerce_batch_items", "ecommerce_batch_resources", "ecommerce_planning_admissions"}
	v9 := []string{"ecommerce_video_quality_reviews", "ecommerce_queues", "ecommerce_queue_items", "ecommerce_planning_targets", "ecommerce_quality_decisions", "ecommerce_delivery_selections"}
	check := func(stage string) {
		t.Helper()
		if err := RequireSchemaVersion(db); err != nil {
			t.Fatalf("%s: %v", stage, err)
		}
		for _, table := range append(v8, v9...) {
			var found int64
			if err := db.Raw("SELECT count(*) FROM information_schema.table_constraints WHERE table_schema = current_schema() AND table_name = ? AND constraint_type = 'PRIMARY KEY'", table).Scan(&found).Error; err != nil || found != 1 {
				t.Fatalf("%s: missing table or primary key %s: %v", stage, table, err)
			}
		}
		for _, field := range []struct{ table, column string }{
			{"ecommerce_deliverables", "selection_id"}, {"ecommerce_deliverables", "operation_id"}, {"ecommerce_quality_reviews", "decision_revision"}, {"ecommerce_quality_reviews", "selection_revision"},
		} {
			if !db.Migrator().HasColumn(field.table, field.column) {
				t.Fatalf("%s: missing %s.%s", stage, field.table, field.column)
			}
		}
		assertEcommercePostgresIndexes(t, db)
		var items []yingceSchemaMigration
		if err := db.Where("version IN ?", []int64{8, 9}).Order("version").Find(&items).Error; err != nil || len(items) != 2 || items[0].Name != "ecommerce_production" || items[0].Checksum != "sha256:yingce-ecommerce-production-v1" || items[1].Name != "ecommerce_reliability" {
			t.Fatalf("%s: unexpected ecommerce ledger: %+v, %v", stage, items, err)
		}
		t.Logf("%s: verified primary keys on %d production tables, migration identity and index definitions", stage, len(v8)+len(v9))
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatalf("new PostgreSQL installation: %v", err)
	}
	check("fresh")
	project := model.EcommerceProject{ID: "v7-shop", UserID: "customer", Name: "历史商品", Status: "completed", DraftJSON: "{}", PlanJSON: "{}", ActiveRoundID: "round", Revision: 23}
	if err := db.Create(&project).Error; err != nil {
		t.Fatal(err)
	}
	// migrateSchemaV1 creates the current model list. Remove only the newly
	// created ecommerce slice in this private schema to restore older layouts.
	restoreBoundary := func(version int64, tables []string) {
		t.Helper()
		for _, table := range tables {
			if err := db.Exec("DROP TABLE " + schema + "." + table).Error; err != nil {
				t.Fatal(err)
			}
		}
		if err := db.Exec("DELETE FROM yingce_schema_migrations WHERE version > ?", version).Error; err != nil {
			t.Fatal(err)
		}
		if err := RequireSchemaVersion(db); err == nil {
			t.Fatalf("v%d wrongly reported ready", version)
		}
	}
	restoreBoundary(7, append(v9, v8...))
	db = connect()
	if err := MigrateSchema(db); err != nil {
		t.Fatalf("upgrade v7: %v", err)
	}
	check("v7 upgrade")
	var oldProject model.EcommerceProject
	if err := db.Take(&oldProject, "id = ?", project.ID).Error; err != nil || oldProject.Name != project.Name || oldProject.Revision != project.Revision || oldProject.ActiveRoundID != project.ActiveRoundID {
		t.Fatalf("v7 project changed: %+v, %v", oldProject, err)
	}

	for _, row := range []any{
		&model.EcommerceQualityReview{ID: "review", UserID: project.UserID, ProjectID: project.ID, RoundID: "round", ImageID: "slot", Attempt: 1, Fingerprint: "evidence", Decision: "approved", TaskID: "quality-task"},
		&model.EcommerceDeliverable{ID: "composition", UserID: project.UserID, ProjectID: project.ID, TaskID: "photo", ResourceID: "composed", SourceResourceID: "original", AssetID: "asset", Version: 3, LayoutJSON: "{}", Adopted: true},
		&model.EcommerceBatch{ID: "batch", UserID: project.UserID, IdempotencyKey: "key", InputHash: "digest", Status: "paused", Version: 7, AmountMicrocredits: 500, UsedMicrocredits: 100},
		&model.EcommerceBatchItem{ID: "item", BatchID: "batch", ProjectID: project.ID, UserID: project.UserID, TaskID: "photo", Status: "succeeded", ImageID: "slot", Language: "zh-CN", SkuID: "blue", ResourceID: "original"},
		&model.EcommerceBatchResource{BatchID: "batch", ProjectID: project.ID, UserID: project.UserID, ResourceID: "original"},
		&model.EcommercePlanningAdmission{UserID: project.UserID, KeyHash: "request", ProjectID: project.ID, ProjectRevision: 7, TaskID: "plan-task", RequestHash: "plan"},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatalf("seed %T: %v", row, err)
		}
	}
	restoreBoundary(8, v9)
	if err := db.Exec("ALTER TABLE " + schema + ".ecommerce_deliverables DROP COLUMN operation_id, DROP COLUMN selection_id").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Exec("ALTER TABLE " + schema + ".ecommerce_quality_reviews DROP COLUMN decision_revision, DROP COLUMN selection_revision").Error; err != nil {
		t.Fatal(err)
	}
	var before, after []yingceSchemaMigration
	if err := db.Order("version").Find(&before).Error; err != nil {
		t.Fatal(err)
	}
	db = connect()
	for step := range 2 {
		if err := MigrateSchema(db); err != nil {
			t.Fatalf("v8 upgrade pass %d: %v", step, err)
		}
		check(fmt.Sprintf("v8 upgrade pass %d", step+1))
	}
	if err := db.Where("version <= ?", 8).Order("version").Find(&after).Error; err != nil || !reflect.DeepEqual(before, after) {
		t.Fatalf("prior migration records changed: %v", err)
	}
	predicates := []string{
		"id='review' AND task_id='quality-task' AND decision='approved' AND decision_revision IS NOT NULL AND selection_revision IS NOT NULL",
		"id='composition' AND adopted AND task_id='photo' AND version=3 AND resource_id='composed' AND selection_id IS NOT NULL AND operation_id IS NOT NULL",
		"id='batch' AND status='paused' AND version=7 AND used_microcredits=100",
		"id='item' AND batch_id='batch' AND task_id='photo' AND sku_id='blue' AND language='zh-CN' AND status='succeeded'",
		"batch_id='batch' AND project_id='v7-shop' AND resource_id='original'",
		"key_hash='request' AND task_id='plan-task' AND project_revision=7",
	}
	for i, table := range v8 {
		var rows int64
		if err := db.Table(table).Where("user_id = ? AND "+predicates[i], project.UserID).Count(&rows).Error; err != nil || rows != 1 {
			t.Fatalf("prior %s row missing or changed: %v", table, err)
		}
	}
}

// Check PostgreSQL's catalog, not just index names or the Go model tags.
// Column order matters for scheduler scans and for the occupied slot keys.
func assertEcommercePostgresIndexes(t *testing.T, db *gorm.DB) {
	t.Helper()
	type index struct {
		TableName, ColumnNames string
		IsUnique               bool
	}
	for _, expected := range []index{
		{"ecommerce_quality_reviews", "fingerprint,attempt", true},
		{"ecommerce_deliverables", "task_id,version", true},
		{"ecommerce_batches", "user_id,idempotency_key", true},
		{"ecommerce_batches", "status,next_run_at", false},
		{"ecommerce_batch_items", "batch_id,project_id,image_id", true},
		{"ecommerce_batch_resources", "user_id,resource_id", false},
		{"ecommerce_planning_admissions", "user_id,project_id,project_revision", true},
		{"ecommerce_planning_admissions", "task_id", true},
		{"ecommerce_video_quality_reviews", "user_id,project_id,fingerprint,attempt", true},
		{"ecommerce_queues", "user_id,key_hash", true},
		{"ecommerce_queues", "status,next_run_at", false},
		{"ecommerce_queue_items", "queue_id,ordinal", true},
		{"ecommerce_queue_items", "user_id,active_key", true},
		{"ecommerce_planning_targets", "user_id,input_hash,attempt", true},
		{"ecommerce_delivery_selections", "user_id,project_id,round_id,image_id,task_id,output_index,source_resource_id,route_run", true},
		{"ecommerce_quality_decisions", "user_id,project_id", false},
	} {
		var count int64
		err := db.Raw(`SELECT COUNT(*) FROM pg_index i
            JOIN pg_class t ON t.oid=i.indrelid
            JOIN pg_namespace n ON n.oid=t.relnamespace
            WHERE n.nspname=current_schema() AND t.relname=? AND i.indisunique=?
            AND i.indisvalid AND i.indisready AND i.indpred IS NULL
            AND (SELECT string_agg(a.attname::text, ',' ORDER BY k.pos)
                FROM unnest(i.indkey) WITH ORDINALITY AS k(num,pos)
                JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=k.num
                WHERE k.pos<=i.indnkeyatts) = ?`, expected.TableName, expected.IsUnique, expected.ColumnNames).Scan(&count).Error
		if err != nil || count != 1 {
			t.Fatalf("expected one valid index %+v, got %d: %v", expected, count, err)
		}
	}
}
