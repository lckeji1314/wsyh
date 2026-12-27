package database

import (
	"encoding/json"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"yingce/backend/internal/model"

	"gorm.io/gorm"
)

func agentMCPMigrationFixture(t *testing.T) (*gorm.DB, migration, []schemaMigration) {
	t.Helper()
	var target migration
	for _, item := range schemaMigrations {
		if item.version == 100 {
			target = item
			break
		}
	}
	if CurrentSchemaVersion < 100 || target.name != "agent_mcp_connections" || target.checksum != "sha256:agent-mcp-connections-v100" || target.apply == nil {
		t.Fatalf("missing or changed MCP migration: version=%d migration=%+v", CurrentSchemaVersion, target)
	}
	db, err := Open(Config{Driver: "sqlite", DSN: filepath.Join(t.TempDir(), "mcp-migration.db")})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = sqlDB.Close() })
	createUnrelatedUpgradeTables(t, db)
	createPreMembershipTables(t, db)
	if err := db.AutoMigrate(&schemaMigration{}); err != nil {
		t.Fatal(err)
	}
	// Later migrations rely on the curation schema recorded in the v99 ledger.
	if err := db.Transaction(migrateSkillCuration); err != nil {
		t.Fatal(err)
	}
	if err := db.Transaction(migrateSkillCurationRoots); err != nil {
		t.Fatal(err)
	}
	// Record the published v99 ledger without rerunning unrelated historical
	// business conversions. No MCP table exists before this upgrade.
	stamp := time.Date(2026, 11, 10, 12, 30, 45, 123456000, time.UTC)
	for _, item := range schemaMigrations {
		if item.version >= target.version {
			continue
		}
		if err := db.Create(&schemaMigration{Version: item.version, Name: item.name, Checksum: item.checksum, AppliedAt: stamp}).Error; err != nil {
			t.Fatal(err)
		}
	}
	var ledger []schemaMigration
	if err := db.Order("version").Find(&ledger).Error; err != nil {
		t.Fatal(err)
	}
	status, err := ReadSchemaStatus(db)
	if err != nil || status.Current != 99 || status.Ready {
		t.Fatalf("expected v99 fixture, got %+v err=%v", status, err)
	}
	for _, entity := range []any{&model.MCPServerTemplate{}, &model.MCPConnection{}, &model.MCPToolExecution{}} {
		if db.Migrator().HasTable(entity) {
			t.Fatalf("v99 fixture already contains %T", entity)
		}
	}
	return db, target, ledger
}

func TestAgentMCPMigration100Upgrades99WithUnconfiguredCatalog(t *testing.T) {
	db, target, before := agentMCPMigrationFixture(t)
	if err := MigrateSchema(db); err != nil {
		t.Fatalf("upgrade v99 to v100: %v", err)
	}
	if err := RequireSchemaVersion(db); err != nil {
		t.Fatal(err)
	}
	for _, entity := range []any{&model.MCPServerTemplate{}, &model.MCPConnection{}, &model.MCPToolExecution{}} {
		if !db.Migrator().HasTable(entity) {
			t.Fatalf("missing migrated table for %T", entity)
		}
		registered := 0
		for _, item := range Models() {
			if reflect.TypeOf(item) == reflect.TypeOf(entity) {
				registered++
			}
		}
		if registered != 1 {
			t.Fatalf("Models registrations for %T = %d", entity, registered)
		}
	}
	for _, entity := range []any{&model.MCPConnection{}, &model.MCPToolExecution{}} {
		var count int64
		if err := db.Model(entity).Count(&count).Error; err != nil || count != 0 {
			t.Fatalf("migration must not create installed credentials or executions: %T count=%d err=%v", entity, count, err)
		}
	}
	var templates []model.MCPServerTemplate
	if err := db.Where("id IN ?", []string{"builtin-feishu", "builtin-github"}).Order("id").Find(&templates).Error; err != nil {
		t.Fatal(err)
	}
	if len(templates) != 2 || templates[0].ID != "builtin-feishu" || templates[1].ID != "builtin-github" {
		t.Fatalf("unexpected built-in templates: %+v", templates)
	}
	for _, row := range templates {
		var definition struct {
			Name       string            `json:"name"`
			Transport  string            `json:"transport"`
			ServerURL  string            `json:"serverUrl"`
			Headers    map[string]string `json:"headers"`
			Parameters []struct {
				Name         string `json:"name"`
				Type         string `json:"type"`
				DefaultValue string `json:"defaultValue"`
			} `json:"parameters"`
		}
		if err := json.Unmarshal([]byte(row.Definition), &definition); err != nil {
			t.Fatal(err)
		}
		if !row.Published || definition.Name == "" || definition.Transport != "streamable_http" || len(definition.Parameters) != 1 {
			t.Fatalf("invalid catalog definition: id=%s definition=%+v", row.ID, definition)
		}
		parameter := definition.Parameters[0]
		if parameter.Name != "token" || parameter.Type != "secret" || parameter.DefaultValue != "" || !reflect.DeepEqual(definition.Headers, map[string]string{"Authorization": "Bearer {{token}}"}) {
			t.Fatalf("catalog must contain a secret parameter declaration without installed credentials: id=%s", row.ID)
		}
		if row.ID == "builtin-feishu" && definition.ServerURL != "" {
			t.Fatal("Feishu catalog must require the user's remote service address")
		}
		var fields map[string]json.RawMessage
		if err := json.Unmarshal([]byte(row.Definition), &fields); err != nil {
			t.Fatal(err)
		}
		for key := range fields {
			switch key {
			case "name", "description", "homepage", "transport", "serverUrl", "headers", "parameters", "published":
			default:
				t.Fatalf("catalog includes non-template field %q", key)
			}
		}
	}
	var oldAfter []schemaMigration
	if err := db.Where("version < ?", target.version).Order("version").Find(&oldAfter).Error; err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(before, oldAfter) {
		t.Fatal("MCP migration rewrote historical ledger names, checksums, or timestamps")
	}
	var applied schemaMigration
	if err := db.First(&applied, "version = ?", target.version).Error; err != nil {
		t.Fatal(err)
	}
	if applied.Name != target.name || applied.Checksum != target.checksum || applied.AppliedAt.IsZero() {
		t.Fatalf("invalid v100 ledger entry: %+v", applied)
	}
}

func TestAgentMCPMarketMigrationsPreserveAdminDataOnUpgradeAndRepeat(t *testing.T) {
	db, target, _ := agentMCPMigrationFixture(t)
	if err := db.Transaction(target.apply); err != nil {
		t.Fatal(err)
	}
	stamp := time.Date(2026, 11, 11, 5, 6, 7, 123456000, time.UTC)
	if err := db.Create(&schemaMigration{Version: target.version, Name: target.name, Checksum: target.checksum, AppliedAt: stamp}).Error; err != nil {
		t.Fatal(err)
	}
	customDefinition := `{"name":"管理员自定义服务","description":"保留管理员选择","transport":"sse","serverUrl":"https://mcp.example.invalid/events","headers":{},"parameters":[],"published":false}`
	if err := db.Model(&model.MCPServerTemplate{}).Where("id = ?", "builtin-github").Updates(map[string]any{
		"definition": customDefinition, "published": false, "updated_at": stamp,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.MCPServerTemplate{ID: "admin-custom", Definition: customDefinition, Published: false, CreatedAt: stamp, UpdatedAt: stamp}).Error; err != nil {
		t.Fatal(err)
	}
	var oldTemplates []model.MCPServerTemplate
	if err := db.Find(&oldTemplates).Error; err != nil || len(oldTemplates) != 3 {
		t.Fatalf("expected the two v100 templates and the admin addition: count=%d err=%v", len(oldTemplates), err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	for _, before := range oldTemplates {
		var after model.MCPServerTemplate
		if err := db.First(&after, "id = ?", before.ID).Error; err != nil || !reflect.DeepEqual(before, after) {
			t.Fatalf("upgrade changed existing template %q: err=%v", before.ID, err)
		}
	}
	if result := db.Model(&model.MCPServerTemplate{}).Where("id = ?", "builtin-exa").Updates(map[string]any{
		"definition": customDefinition, "published": false, "updated_at": stamp,
	}); result.Error != nil || result.RowsAffected != 1 {
		t.Fatalf("could not unpublish the newly seeded Exa template: rows=%d err=%v", result.RowsAffected, result.Error)
	}
	connection := model.MCPConnection{
		ID: "installed", UserID: "fixture-user", Scope: "user", TemplateID: "admin-custom", Name: "已安装连接",
		Transport: "sse", ServerURL: "https://mcp.example.invalid/events", ParametersCiphertext: "synthetic-ciphertext-for-migration-test",
		Enabled: true, ToolsJSON: `[{"name":"lookup","inputSchema":{"type":"object"}}]`, AllowedToolsJSON: `["lookup"]`,
		Revision: 7, LastTestAt: &stamp, CreatedAt: stamp, UpdatedAt: stamp,
	}
	if err := db.Create(&connection).Error; err != nil {
		t.Fatal(err)
	}
	execution := model.MCPToolExecution{
		ID: "completed-receipt", UserID: connection.UserID, RunID: "fixture-run", ConnectionID: connection.ID,
		Fingerprint: "fixture-fingerprint", Status: "completed", ResultJSON: `{"isError":false,"message":"done"}`,
		CreatedAt: stamp, UpdatedAt: stamp,
	}
	if err := db.Create(&execution).Error; err != nil {
		t.Fatal(err)
	}
	var templatesBefore []model.MCPServerTemplate
	var ledgerBefore []schemaMigration
	if err := db.Order("id").Find(&templatesBefore).Error; err != nil {
		t.Fatal(err)
	}
	if len(templatesBefore) != len(oldTemplates)+4 {
		t.Fatalf("upgrade did not add exactly four market templates: got %d", len(templatesBefore))
	}
	if err := db.Order("version").Find(&ledgerBefore).Error; err != nil {
		t.Fatal(err)
	}
	// Reload timestamps as the database stores them before comparing exact rows.
	if err := db.First(&connection, "id = ?", connection.ID).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.First(&execution, "id = ?", execution.ID).Error; err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := db.Transaction(target.apply); err != nil {
			t.Fatalf("repeat MCP DDL/seeding: %v", err)
		}
		if err := db.Transaction(seedCreativeMCPMarketTemplates); err != nil {
			t.Fatalf("repeat creative MCP market seeding: %v", err)
		}
		if err := MigrateSchema(db); err != nil {
			t.Fatalf("repeat schema migration: %v", err)
		}
	}
	var templatesAfter []model.MCPServerTemplate
	var ledgerAfter []schemaMigration
	var connectionsAfter []model.MCPConnection
	var executionsAfter []model.MCPToolExecution
	for _, destination := range []any{&templatesAfter, &ledgerAfter, &connectionsAfter, &executionsAfter} {
		order := "id"
		if _, ledger := destination.(*[]schemaMigration); ledger {
			order = "version"
		}
		if err := db.Order(order).Find(destination).Error; err != nil {
			t.Fatal(err)
		}
	}
	if !reflect.DeepEqual(templatesBefore, templatesAfter) {
		t.Fatal("repeat migration replaced administrator template edits, publication state, or timestamps")
	}
	if !reflect.DeepEqual(ledgerBefore, ledgerAfter) {
		t.Fatal("repeat migration changed the schema ledger")
	}
	if !reflect.DeepEqual(connectionsAfter, []model.MCPConnection{connection}) {
		t.Fatal("repeat migration changed installed credentials, grants, revision, or test timestamp")
	}
	if !reflect.DeepEqual(executionsAfter, []model.MCPToolExecution{execution}) {
		t.Fatal("repeat migration changed durable execution receipts")
	}
}

func TestMCPWorkActionMigration157(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: filepath.Join(t.TempDir(), "mcp-work.db")})
	if err != nil {
		t.Fatal(err)
	}
	conn, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	if err := db.AutoMigrate(&customSchemaMigration{}, &model.MCPOperation{}); err != nil {
		t.Fatal(err)
	}
	legacy := model.MCPOperation{
		ID: "canvas", UserID: "owner", TokenID: "source", ToolName: "generate_media",
		IdempotencyKey: "retry", Status: model.MCPOperationCompleted, ResultJSON: `{"task":"original"}`,
	}
	if err := db.Create(&legacy).Error; err != nil {
		t.Fatal(err)
	}
	upgrade := func() {
		t.Helper()
		if err := db.Transaction(func(tx *gorm.DB) error { return migrateCustomSchema(tx, 156, 157) }); err != nil {
			t.Fatal(err)
		}
	}
	upgrade()
	var record customSchemaMigration
	if err := db.First(&record, "version = ?", 157).Error; err != nil || record.Name != "mcp_work_actions" || record.Checksum != "sha256:mcp-work-actions-v157" {
		t.Fatalf("unexpected custom migration record: %+v, %v", record, err)
	}
	work := model.MCPWorkAction{
		ID: "first", UserID: legacy.UserID, SourceType: "token", SourceID: legacy.TokenID, SourceRevision: 4,
		ToolName: "prepare", IdempotencyKey: legacy.IdempotencyKey, Status: "pending",
		ArgumentsJSON: `{"prompt":"draft"}`, AmountMicrocredits: 350, CapMicrocredits: 400,
		ExpiresAt: time.Now().UTC().Add(time.Hour).Truncate(time.Second),
	}
	if err := db.Create(&work).Error; err != nil {
		t.Fatal(err)
	}
	upgrade()
	duplicate := work
	duplicate.ID, duplicate.ToolName = "duplicate", "other_tool"
	if err := db.Create(&duplicate).Error; err == nil {
		t.Fatal("a different tool reused the same key for one owner and source")
	}
	for _, item := range []struct{ id, owner, kind, source string }{
		{"different-owner", "other", "token", "source"},
		{"different-kind", "owner", "agent", "source"},
		{"different-source", "owner", "token", "other"},
	} {
		row := work
		row.ID, row.UserID, row.SourceType, row.SourceID = item.id, item.owner, item.kind, item.source
		if err := db.Create(&row).Error; err != nil {
			t.Fatalf("%s should have an independent idempotency key: %v", row.ID, err)
		}
	}
	var saved model.MCPWorkAction
	if err := db.First(&saved, "id = ?", work.ID).Error; err != nil || saved.ArgumentsJSON != work.ArgumentsJSON || saved.SourceRevision != work.SourceRevision ||
		saved.AmountMicrocredits != work.AmountMicrocredits || saved.CapMicrocredits != work.CapMicrocredits || !saved.ExpiresAt.Equal(work.ExpiresAt) {
		t.Fatalf("work action changed on repeated migration: %v", err)
	}
	var original model.MCPOperation
	if err := db.First(&original, "id = ?", legacy.ID).Error; err != nil || original.ResultJSON != legacy.ResultJSON || original.Status != legacy.Status {
		t.Fatalf("existing canvas receipt changed: %v", err)
	}
}

func TestMCPClientConsentMigration158(t *testing.T) {
	db, err := Open(Config{Driver: "sqlite", DSN: filepath.Join(t.TempDir(), "consent.db")})
	if err != nil {
		t.Fatal(err)
	}
	conn, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	if err := db.AutoMigrate(&customSchemaMigration{}, &model.MCPAccessToken{}, &model.MCPClientCredential{}, &model.MCPOperation{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Migrator().DropIndex(&model.MCPOperation{}, "idx_mcp_operations_credential_id"); err != nil {
		t.Fatal(err)
	}
	if err := db.Migrator().DropColumn(&model.MCPOperation{}, "CredentialID"); err != nil {
		t.Fatal(err)
	}
	if err := db.Migrator().DropColumn(&model.MCPAccessToken{}, "TrustMode"); err != nil {
		t.Fatal(err)
	}
	if db.Migrator().HasColumn(&model.MCPAccessToken{}, "TrustMode") {
		t.Fatal("pre-upgrade fixture unexpectedly has trust mode")
	}
	legacy := model.MCPAccessToken{ID: "existing", UserID: "owner", Name: "legacy", TokenHash: "legacy-hash",
		Revision: 7, ScopesJSON: `["read"]`, CanvasIDsJSON: `["canvas"]`, AllowedIPsJSON: `[]`,
		ExpiresAt: time.Now().UTC().Add(time.Hour).Truncate(time.Second)}
	if err := db.Omit("TrustMode").Create(&legacy).Error; err != nil {
		t.Fatal(err)
	}
	operation := model.MCPOperation{ID: "existing-receipt", UserID: legacy.UserID, TokenID: legacy.ID, ToolName: "generate_media", IdempotencyKey: "existing-key", Status: model.MCPOperationCompleted, ResultJSON: `{"ok":true}`}
	if err := db.Omit("CredentialID").Create(&operation).Error; err != nil {
		t.Fatal(err)
	}
	client := model.MCPClientCredential{ID: "old-client", TokenID: legacy.ID, UserID: legacy.UserID, Name: "agent", TokenHash: "client-hash"}
	if err := db.Create(&client).Error; err != nil {
		t.Fatal(err)
	}
	upgrade := func() {
		t.Helper()
		if err := db.Transaction(func(tx *gorm.DB) error { return migrateCustomSchema(tx, 157, 158) }); err != nil {
			t.Fatal(err)
		}
	}
	upgrade()
	var ledger customSchemaMigration
	if err := db.First(&ledger, "version = ?", 158).Error; err != nil || ledger.Name != "mcp_client_consents" || ledger.Checksum != "sha256:mcp-client-consents-v158" {
		t.Fatalf("unexpected 158 migration record: %+v, %v", ledger, err)
	}
	var n int64
	if err := db.Model(&model.MCPClientConsent{}).Count(&n).Error; err != nil || n != 0 {
		t.Fatalf("upgrade created consents: count=%d err=%v", n, err)
	}
	if !db.Migrator().HasIndex(&model.MCPClientConsent{}, "idx_mcp_consent_client") || !db.Migrator().HasIndex(&model.MCPClientConsent{}, "idx_mcp_consent_expiry") || !db.Migrator().HasIndex(&model.MCPClientConsent{}, "idx_mcp_consent_user_open") {
		t.Fatal("missing consent indexes")
	}
	trust := legacy
	trust.ID, trust.TokenHash, trust.TrustMode = "new", "new-hash", true
	if err := db.Create(&trust).Error; err != nil {
		t.Fatal(err)
	}
	upgrade()
	var saved model.MCPAccessToken
	if err := db.First(&saved, "id = ?", legacy.ID).Error; err != nil || saved.TrustMode || saved.ScopesJSON != legacy.ScopesJSON ||
		saved.CanvasIDsJSON != legacy.CanvasIDsJSON || saved.Revision != legacy.Revision || !saved.ExpiresAt.Equal(legacy.ExpiresAt) {
		t.Fatalf("upgrade changed original policy: %v", err)
	}
	var previous model.MCPClientCredential
	if err := db.First(&previous, "id = ?", client.ID).Error; err != nil || previous.TokenID != legacy.ID || previous.RevokedAt != nil {
		t.Fatalf("upgrade changed existing installation: %v", err)
	}
	var receipt model.MCPOperation
	if err := db.First(&receipt, "id = ?", operation.ID).Error; err != nil || receipt.CredentialID != "" || receipt.TokenID != legacy.ID ||
		receipt.ResultJSON != operation.ResultJSON || receipt.IdempotencyKey != operation.IdempotencyKey {
		t.Fatalf("upgrade changed original manual receipt: %v", err)
	}
	var optedIn model.MCPAccessToken
	if err := db.First(&optedIn, "id = ?", trust.ID).Error; err != nil || !optedIn.TrustMode {
		t.Fatalf("repeat upgrade reset new policy: %v", err)
	}
}
