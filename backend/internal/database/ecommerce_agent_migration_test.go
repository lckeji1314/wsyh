package database

import (
	"encoding/json"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	_ "modernc.org/sqlite"
	"yingce/backend/internal/model"
)

func TestEcommerceAgentSchemaMigration79(t *testing.T) {
	db, err := gorm.Open(sqlite.Dialector{DriverName: "sqlite", DSN: filepath.Join(t.TempDir(), "schema.db")}, &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { sqlDB, _ := db.DB(); _ = sqlDB.Close() }()
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	for _, table := range []any{&model.EcommerceAgentAnalysis{}, &model.EcommerceAgentRun{}, &model.EcommerceAgentPage{}, &model.EcommerceAgentCanvasVersion{}} {
		if !db.Migrator().HasTable(table) {
			t.Fatalf("missing agent table %T", table)
		}
	}
	if !db.Migrator().HasColumn(&model.EcommerceKnowledgeEntry{}, "KnowledgeDomain") {
		t.Fatal("missing ecommerce knowledge domain column after schema migration")
	}
	if !db.Migrator().HasIndex(&model.EcommerceKnowledgeEntry{}, "idx_ecommerce_knowledge_domain") {
		t.Fatal("missing ecommerce knowledge domain index after schema migration")
	}
	if err := RequireSchemaVersion(db); err != nil {
		t.Fatal(err)
	}
}

func TestEcommerceAgentSchemaUpgradeFrom78PreservesMigrationHistory(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: filepath.Join(t.TempDir(), "upgrade.db")})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	defer sqlDB.Close()
	if err := db.AutoMigrate(&schemaMigration{}); err != nil {
		t.Fatal(err)
	}
	for _, item := range schemaMigrations {
		if item.version > 78 {
			break
		}
		if err := item.apply(db); err != nil {
			t.Fatal(err)
		}
		if err := db.Create(&schemaMigration{Version: item.version, Name: item.name, Checksum: item.checksum, AppliedAt: time.Now()}).Error; err != nil {
			t.Fatal(err)
		}
	}
	ecommerceModels := []any{
		&model.EcommerceProject{}, &model.EcommerceKnowledgeSource{},
		&model.EcommerceKnowledgeEntry{}, &model.EcommerceCreativeRecommendation{},
		&model.EcommerceAgentAnalysis{}, &model.EcommerceAgentRun{},
		&model.EcommerceAgentPage{}, &model.EcommerceAgentCanvasVersion{},
	}
	// The baseline uses current models; remove new tables to restore the v78 schema.
	if err := db.Migrator().DropTable(ecommerceModels...); err != nil {
		t.Fatal(err)
	}
	var before []schemaMigration
	if err := db.Order("version").Find(&before).Error; err != nil {
		t.Fatal(err)
	}
	var legacy schemaMigration
	if err := db.First(&legacy, "version = ?", 78).Error; err != nil {
		t.Fatal(err)
	}
	if legacy.Name != "drama_cast_voice_looks" || legacy.Checksum != "sha256:drama-cast-voice-looks-v78-20261101" {
		t.Fatalf("v78 migration identity changed: %+v", legacy)
	}
	cast := model.DramaCast{ID: "existing-look", ProjectID: "existing-drama", Kind: "character", ParentID: "existing-character", LookName: "formal", LookFromChapter: 2, LookToChapter: 5, VoiceProfileID: "existing-voice", VoiceSampleResourceID: "existing-audio"}
	if err := db.Create(&cast).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.First(&cast, "id = ?", cast.ID).Error; err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := MigrateSchema(db); err != nil {
			t.Fatal(err)
		}
	}
	var after []schemaMigration
	if err := db.Where("version <= ?", 78).Order("version").Find(&after).Error; err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(before, after) {
		t.Fatal("existing migration ledger changed")
	}
	for _, table := range ecommerceModels {
		if !db.Migrator().HasTable(table) {
			t.Fatalf("missing ecommerce table %T after upgrading from v78", table)
		}
	}
	if !db.Migrator().HasColumn(&model.EcommerceKnowledgeEntry{}, "KnowledgeDomain") || !db.Migrator().HasIndex(&model.EcommerceKnowledgeEntry{}, "idx_ecommerce_knowledge_domain") {
		t.Fatal("missing ecommerce knowledge domain column or index")
	}
	var added schemaMigration
	if err := db.First(&added, "version = ?", 79).Error; err != nil {
		t.Fatal(err)
	}
	if added.Name != "ecommerce_agent_and_knowledge" || added.Checksum != "sha256:ecommerce-agent-and-knowledge-v79-20261101" {
		t.Fatalf("unexpected v79 migration identity: %+v", added)
	}
	var stored model.DramaCast
	if err := db.First(&stored, "id = ?", cast.ID).Error; err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(cast, stored) {
		t.Fatal("existing drama voice or look data changed")
	}
	if err := RequireSchemaVersion(db); err != nil {
		t.Fatal(err)
	}
}

func TestEcommerceTextAttemptMigration93PreservesOrders(t *testing.T) {
	db, err := gorm.Open(sqlite.Dialector{DriverName: "sqlite", DSN: filepath.Join(t.TempDir(), "attempts.db")}, &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { sqlDB, _ := db.DB(); _ = sqlDB.Close() }()
	if err := db.AutoMigrate(&model.BillingOrder{}, &model.RouteAttempt{}); err != nil {
		t.Fatal(err)
	}
	order := model.BillingOrder{ID: "legacy-order", UserID: "owner", Model: "original-model", AmountMicrocredits: 21000, BillingCostSnapshot: model.BillingCostSnapshot{CostPricing: model.CreditCostPricing{Configured: true, UnitPriceMicrocredits: 5000}, CostBillingMode: "fixed_request", CostQuantity: 1}}
	attempt := model.RouteAttempt{ID: "legacy-attempt", TaskID: "task", RouteRun: 1, AttemptNumber: 1, ChannelID: "original-channel", Status: "succeeded"}
	if err := db.Create(&order).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&attempt).Error; err != nil {
		t.Fatal(err)
	}
	for _, column := range []struct {
		entity any
		field  string
	}{
		{&model.BillingOrder{}, "CostAttemptsJSON"},
		{&model.RouteAttempt{}, "BatchKey"},
		{&model.RouteAttempt{}, "ExecutionJSON"},
	} {
		if err := db.Migrator().DropColumn(column.entity, column.field); err != nil {
			t.Fatal(err)
		}
	}
	var upgrade *migration
	for index := range schemaMigrations {
		if schemaMigrations[index].version == 93 {
			upgrade = &schemaMigrations[index]
			break
		}
	}
	if upgrade == nil || upgrade.name != "ecommerce_text_attempts" || upgrade.checksum != "sha256:ecommerce-text-attempts-v93" {
		t.Fatalf("missing or changed migration 93: %+v", upgrade)
	}
	for range 2 {
		if err := upgrade.apply(db); err != nil {
			t.Fatal(err)
		}
	}
	for _, column := range []struct {
		entity any
		field  string
	}{
		{&model.BillingOrder{}, "CostAttemptsJSON"},
		{&model.RouteAttempt{}, "BatchKey"},
		{&model.RouteAttempt{}, "ExecutionJSON"},
	} {
		if !db.Migrator().HasColumn(column.entity, column.field) {
			t.Fatalf("missing %T.%s", column.entity, column.field)
		}
	}
	var stored model.BillingOrder
	if err := db.First(&stored, "id = ?", order.ID).Error; err != nil {
		t.Fatal(err)
	}
	if stored.CostAttemptsJSON != "" || stored.Model != order.Model || stored.AmountMicrocredits != order.AmountMicrocredits || stored.CostPricing != order.CostPricing || stored.CostBillingMode != order.CostBillingMode || stored.CostQuantity != order.CostQuantity {
		t.Fatalf("migration changed the existing price or cost snapshot: %+v", stored)
	}
	var storedAttempt model.RouteAttempt
	if err := db.First(&storedAttempt, "id = ?", attempt.ID).Error; err != nil {
		t.Fatal(err)
	}
	if storedAttempt.BatchKey != "" || storedAttempt.ExecutionJSON != "" || storedAttempt.ChannelID != attempt.ChannelID || storedAttempt.Status != attempt.Status {
		t.Fatalf("migration changed the existing execution: %+v", storedAttempt)
	}
}

func TestEcommerceTextAttemptSnapshotsStayPrivate(t *testing.T) {
	for _, value := range []any{
		model.BillingOrder{BillingCostSnapshot: model.BillingCostSnapshot{CostAttemptsJSON: `[{"supplier":"private-cost"}]`}},
		model.RouteAttempt{BatchKey: "pages-1-3", ExecutionJSON: `{"supplier":"private-execution"}`},
	} {
		raw, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(raw), "private-") || strings.Contains(string(raw), "costAttemptsJSON") || strings.Contains(string(raw), "executionJSON") {
			t.Fatalf("internal supplier receipt leaked through %T: %s", value, raw)
		}
	}
}
