package app

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"gorm.io/driver/postgres"
	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
	"yingce/backend/internal/database"
	"yingce/backend/internal/model"
)

// knowledgeTestService runs the production schema migrations on an isolated
// sqlite file before seeding the usual creation fixtures.
func knowledgeTestService(t *testing.T) (*Service, *gorm.DB) {
	t.Helper()
	options := &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)}
	var db *gorm.DB
	var err error
	if dsn := os.Getenv("CANVAS_TEST_POSTGRES_DSN"); dsn != "" {
		// Isolated schema on a throwaway test database; dropped afterwards.
		admin, openErr := gorm.Open(postgres.Open(dsn), options)
		if openErr != nil {
			t.Fatal(openErr)
		}
		schema := "kb_test_" + strings.ReplaceAll(newID(), "-", "")[:16]
		if err := admin.Exec("CREATE SCHEMA " + schema).Error; err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = admin.Exec("DROP SCHEMA " + schema + " CASCADE").Error
			if sqlDB, err := admin.DB(); err == nil {
				_ = sqlDB.Close()
			}
		})
		separator := "?"
		if strings.Contains(dsn, "?") {
			separator = "&"
		}
		db, err = gorm.Open(postgres.Open(dsn+separator+"search_path="+schema), options)
	} else {
		db, err = gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "knowledge.db")+"?_journal_mode=WAL&_busy_timeout=5000"), options)
	}
	if err != nil {
		t.Fatal(err)
	}
	if err := database.MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	if err := database.RequireSchemaVersion(db); err != nil {
		t.Fatal(err)
	}
	svc, db, _, _ := creationTestServiceOnDatabase(t, db)
	if err := db.Create(&model.User{ID: "admin", Username: "admin", Role: model.UserRoleAdmin, Status: model.UserStatusActive}).Error; err != nil {
		t.Fatal(err)
	}
	return svc, db
}

func builtinRowCounts(t *testing.T, db *gorm.DB) (int64, map[string]int64) {
	t.Helper()
	var total int64
	if err := db.Model(&model.EcommerceKnowledgeEntry{}).Where("source_id LIKE ?", "meiye-kb%").Count(&total).Error; err != nil {
		t.Fatal(err)
	}
	var rows []struct {
		KnowledgeDomain string
		Count           int64
	}
	if err := db.Model(&model.EcommerceKnowledgeEntry{}).Select("knowledge_domain, count(*) AS count").Where("source_id LIKE ?", "meiye-kb%").Group("knowledge_domain").Scan(&rows).Error; err != nil {
		t.Fatal(err)
	}
	byDomain := map[string]int64{}
	for _, row := range rows {
		byDomain[row.KnowledgeDomain] = row.Count
	}
	return total, byDomain
}

func shippedWith(t *testing.T, change func(entries []model.EcommerceKnowledgeEntry) []model.EcommerceKnowledgeEntry) []model.EcommerceKnowledgeEntry {
	t.Helper()
	entries := change(ecommerceBuiltinKnowledgeEntries())
	for i := range entries {
		entries[i].DedupHash = ecommerceKnowledgeContentHash(entries[i])
	}
	return entries
}

func indexOfEntry(t *testing.T, entries []model.EcommerceKnowledgeEntry, id string) int {
	t.Helper()
	for i, entry := range entries {
		if entry.ID == id {
			return i
		}
	}
	t.Fatalf("shipped entry %s missing", id)
	return -1
}

func bumpEntry(entry *model.EcommerceKnowledgeEntry, version, guidance string) {
	content, _ := json.Marshal(map[string]string{"guidance": guidance, "domain": entry.KnowledgeDomain})
	entry.ContentJSON, entry.Version = string(content), version
}

func TestEnsureBuiltinEcommerceKnowledgeImportVersioningAndRollback(t *testing.T) {
	svc, db := knowledgeTestService(t)
	shipped := ecommerceBuiltinKnowledgeEntries()

	// 1. First import writes every shipped entry and one source per domain.
	first, err := svc.EnsureBuiltinEcommerceKnowledge()
	if err != nil {
		t.Fatal(err)
	}
	total, byDomain := builtinRowCounts(t, db)
	t.Logf("first import: shipped=%d inserted=%d sources=%d rows=%d byDomain=%v", first.Shipped, len(first.Inserted), len(first.SourcesCreated), total, byDomain)
	if first.Shipped != len(shipped) || len(first.Inserted) != len(shipped) || total != int64(len(shipped)) || len(first.SourcesCreated) != len(ecommerceBuiltinSourceSpecs) {
		t.Fatalf("first import incomplete: report=%+v rows=%d", first, total)
	}
	for _, domain := range []string{"KB01", "KB02", "KB03", "KB04", "KB05", "KB06", "KB07", "KB08", "KB09", "KB10"} {
		if byDomain[domain] < 10 {
			t.Fatalf("%s has %d rows", domain, byDomain[domain])
		}
	}
	var ready int64
	db.Model(&model.EcommerceKnowledgeSource{}).Where("id LIKE ? AND status = ?", "meiye-kb%", "ready").Count(&ready)
	if ready != int64(len(ecommerceBuiltinSourceSpecs)) {
		t.Fatalf("ready builtin sources = %d", ready)
	}

	// 2. A repeated run is a no-op.
	second, err := svc.EnsureBuiltinEcommerceKnowledge()
	if err != nil {
		t.Fatal(err)
	}
	if again, _ := builtinRowCounts(t, db); again != total || len(second.Inserted) != 0 || len(second.Updated) != 0 || second.Unchanged != len(shipped) {
		t.Fatalf("repeat import changed data: rows=%d report=%+v", again, second)
	}

	// 3. Administrator actions: reject one entry, edit another, disable a source.
	admin, _ := svc.repo.User("admin")
	rejected, edited, pristine := "kb06-white-background-technique", "kb05-headline-writing", "kb03-color-theory"
	for _, id := range []string{rejected, edited, pristine} {
		indexOfEntry(t, shipped, id)
	}
	if err := svc.ReviewEcommerceKnowledgeEntry(admin, rejected, "rejected"); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.EcommerceKnowledgeEntry{}).Where("id = ?", edited).Update("content_json", `{"guidance":"管理员改写的标题方法"}`).Error; err != nil {
		t.Fatal(err)
	}
	if err := svc.SetEcommerceKnowledgeSourceEnabled(admin, "meiye-kb09", false); err != nil {
		t.Fatal(err)
	}

	// 4. A newer shipped version upgrades pristine rows only.
	upgrade := shippedWith(t, func(entries []model.EcommerceKnowledgeEntry) []model.EcommerceKnowledgeEntry {
		for _, id := range []string{rejected, edited, pristine} {
			i := indexOfEntry(t, entries, id)
			bumpEntry(&entries[i], strings.Replace(entries[i].Version, "-v1-", "-v2-", 1), "升级后的方法 "+id)
		}
		added := entries[indexOfEntry(t, entries, pristine)]
		added.ID, added.Title = "kb03-upgrade-added-entry", "升级新增的视觉方法"
		return append(entries, added)
	})
	report, err := svc.ensureBuiltinEcommerceKnowledge(upgrade)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("upgrade report: inserted=%v updated=%v preservedLocal=%v unchanged=%d", report.Inserted, report.Updated, report.PreservedLocal, report.Unchanged)
	if strings.Join(report.Inserted, ",") != "kb03-upgrade-added-entry" || strings.Join(report.PreservedLocal, ",") != edited || len(report.Updated) != 2 {
		t.Fatalf("unexpected upgrade report: %+v", report)
	}
	load := func(id string) model.EcommerceKnowledgeEntry {
		entry, err := svc.repo.EcommerceKnowledgeEntryByID(id)
		if err != nil {
			t.Fatal(err)
		}
		return *entry
	}
	if got := load(pristine); !strings.Contains(got.ContentJSON, "升级后的方法") || !strings.Contains(got.Version, "-v2-") || got.ReviewStatus != "approved" {
		t.Fatalf("pristine entry not upgraded: %+v", got)
	}
	if got := load(rejected); !strings.Contains(got.ContentJSON, "升级后的方法") || got.ReviewStatus != "rejected" {
		t.Fatalf("rejected entry lost its review status: %+v", got)
	}
	if got := load(edited); got.ContentJSON != `{"guidance":"管理员改写的标题方法"}` || strings.Contains(got.Version, "-v2-") {
		t.Fatalf("administrator edit was overwritten: %+v", got)
	}
	if source, _ := svc.repo.EcommerceKnowledgeSource("meiye-kb09"); source.Status != "disabled" {
		t.Fatalf("bootstrap re-enabled a disabled source: %s", source.Status)
	}

	// 5. An older binary does not downgrade upgraded rows.
	if _, err := svc.EnsureBuiltinEcommerceKnowledge(); err != nil {
		t.Fatal(err)
	}
	if got := load(pristine); !strings.Contains(got.Version, "-v2-") {
		t.Fatalf("older shipped version downgraded the row: %s", got.Version)
	}

	// 6. A failure in the middle rolls back every change of that run.
	before, _ := builtinRowCounts(t, db)
	failing := shippedWith(t, func(entries []model.EcommerceKnowledgeEntry) []model.EcommerceKnowledgeEntry {
		i := indexOfEntry(t, entries, pristine)
		bumpEntry(&entries[i], strings.Replace(entries[i].Version, "-v1-", "-v3-", 1), "不应提交的第三版")
		fresh := entries[i]
		fresh.ID, fresh.Title = "kb03-rollback-probe", "回滚探针"
		return append(entries, fresh)
	})
	collider := failing[len(failing)-1]
	collider.ID = "kb03-rollback-collider"
	collider.DedupHash = load("kb02-usp-framework").DedupHash // violates the unique hash index
	failing = append(failing, collider)
	if _, err := svc.ensureBuiltinEcommerceKnowledge(failing); err == nil {
		t.Fatal("unique violation was not reported")
	} else {
		t.Logf("expected failure: %v", err)
	}
	after, _ := builtinRowCounts(t, db)
	if after != before {
		t.Fatalf("failed run changed row count %d -> %d", before, after)
	}
	if _, err := svc.repo.EcommerceKnowledgeEntryByID("kb03-rollback-probe"); err == nil {
		t.Fatal("insert before the failure was committed")
	}
	if got := load(pristine); strings.Contains(got.ContentJSON, "第三版") || !strings.Contains(got.Version, "-v2-") {
		t.Fatalf("update before the failure was committed: %+v", got)
	}
}

func TestBuiltinKnowledgeFallbackOnlyForMissingSources(t *testing.T) {
	all := ecommerceBuiltinKnowledgeEntries()
	if got := len(ecommerceBuiltinKnowledgeFallback(nil)); got != len(all) {
		t.Fatalf("fresh database fallback = %d, want %d", got, len(all))
	}
	fallback := ecommerceBuiltinKnowledgeFallback([]model.EcommerceKnowledgeSource{{ID: "meiye-kb06", Status: "disabled"}})
	for _, entry := range fallback {
		if entry.SourceID == "meiye-kb06" {
			t.Fatal("a bootstrapped (even disabled) source must not fall back to shipped entries")
		}
	}
}

func TestBuiltinKnowledgeMetadataUpgradePreservesLocalEdits(t *testing.T) {
	svc, db := knowledgeTestService(t)
	shipped := ecommerceBuiltinKnowledgeEntries()
	metadataID, contentID, editedID := "kb03-color-theory", "kb15-ecom-selling-point-infographic", "kb05-headline-writing"
	if _, err := svc.ensureBuiltinEcommerceKnowledge(shipped); err != nil {
		t.Fatal(err)
	}
	if err := svc.repo.ReviewEcommerceKnowledgeEntry(metadataID, "rejected"); err != nil {
		t.Fatal(err)
	}
	if err := svc.repo.SetEcommerceKnowledgeSourceStatus("meiye-kb03", "disabled"); err != nil {
		t.Fatal(err)
	}
	const editedURL = "https://example.com/local-editorial-source"
	if err := db.Model(&model.EcommerceKnowledgeEntry{}).Where("id = ?", editedID).Update("source_url", editedURL).Error; err != nil {
		t.Fatal(err)
	}
	upgrade := shippedWith(t, func(entries []model.EcommerceKnowledgeEntry) []model.EcommerceKnowledgeEntry {
		for _, id := range []string{metadataID, contentID} {
			entry := &entries[indexOfEntry(t, entries, id)]
			entry.Version = strings.Split(entry.Version, "-v")[0] + "-v3-20261202"
			entry.SourceURL += "?revision=3"
			entry.License += " / corrected attribution"
			if id != metadataID {
				bumpEntry(entry, entry.Version, "upgraded content "+id)
				entry.SourceCommit = strings.Repeat("a", 40)
			}
		}
		return entries
	})
	report, err := svc.ensureBuiltinEcommerceKnowledge(upgrade)
	if err != nil {
		t.Fatal(err)
	}
	if len(report.Updated) != 2 || strings.Join(report.PreservedLocal, ",") != editedID {
		t.Errorf("metadata upgrade did not distinguish local edits: %+v", report)
	}
	for _, id := range []string{metadataID, contentID} {
		got, err := svc.repo.EcommerceKnowledgeEntryByID(id)
		if err != nil {
			t.Fatal(err)
		}
		want := upgrade[indexOfEntry(t, upgrade, id)]
		if got.ContentJSON != want.ContentJSON || got.DedupHash != want.DedupHash || got.SourceURL != want.SourceURL || got.SourceCommit != want.SourceCommit || got.License != want.License || got.Version != want.Version {
			t.Errorf("upgrade lost content or provenance for %s: %+v", id, got)
		}
		if id == metadataID && got.ReviewStatus != "rejected" {
			t.Error("metadata upgrade changed the review decision")
		}
	}
	edited, err := svc.repo.EcommerceKnowledgeEntryByID(editedID)
	if err != nil {
		t.Fatal(err)
	}
	if edited.SourceURL != editedURL || edited.ContentJSON != shipped[indexOfEntry(t, shipped, editedID)].ContentJSON {
		t.Errorf("local source metadata was overwritten: %+v", edited)
	}
	if source, err := svc.repo.EcommerceKnowledgeSource("meiye-kb03"); err != nil || source.Status != "disabled" {
		t.Fatalf("disabled source changed: %+v %v", source, err)
	}
	if _, err := svc.ensureBuiltinEcommerceKnowledge(shipped); err != nil {
		t.Fatal(err)
	}
	if got, _ := svc.repo.EcommerceKnowledgeEntryByID(metadataID); got.Version != upgrade[indexOfEntry(t, upgrade, metadataID)].Version {
		t.Fatalf("older binary downgraded metadata: %+v", got)
	}
	again, err := svc.ensureBuiltinEcommerceKnowledge(upgrade)
	if err != nil || len(again.Updated) != 0 {
		t.Fatalf("repeat metadata upgrade changed rows: %+v %v", again, err)
	}
}

func TestBuiltinKnowledgeRepairsKnownSourceCommitOmission(t *testing.T) {
	svc, db := knowledgeTestService(t)
	shipped := ecommerceBuiltinKnowledgeEntries()
	const photosCommit = "f4566fdc812584425728862ad8e08c90883d81ee"
	const shotsCommit = "063c508b0b7f4db5cda89f10bdf20df25026dfc5"
	cases := []struct {
		id     string
		change func(*model.EcommerceKnowledgeEntry)
		repair bool
	}{
		{"kb15-ecom-selling-point-infographic", func(entry *model.EcommerceKnowledgeEntry) { entry.SourceCommit = photosCommit }, true},
		{"kb16-ecom-selling-point-infographic", func(entry *model.EcommerceKnowledgeEntry) { entry.SourceCommit = photosCommit }, true},
		{"kb17-ecom-selling-point-infographic", func(entry *model.EcommerceKnowledgeEntry) { entry.SourceCommit = photosCommit }, true},
		{"kb15-ecom-taobao-detail-long-image", func(entry *model.EcommerceKnowledgeEntry) {
			entry.SourceCommit, entry.SourceURL = photosCommit, "https://example.com/custom-source"
		}, false},
		{"kb16-ecom-taobao-detail-long-image", func(entry *model.EcommerceKnowledgeEntry) { entry.SourceCommit = "administrator-revision" }, false},
		{"kb17-ecom-taobao-detail-long-image", func(entry *model.EcommerceKnowledgeEntry) {
			entry.SourceCommit, entry.ContentJSON = photosCommit, `{"guidance":"local content"}`
		}, false},
		{"kb15-ecom-product-shots-ad-creative", func(entry *model.EcommerceKnowledgeEntry) {
			entry.SourceCommit, entry.Version = shotsCommit, "kb15-v9-20261202"
		}, false},
		{"kb16-ecom-product-shots-ad-creative", func(entry *model.EcommerceKnowledgeEntry) {
			entry.ContentJSON = strings.ReplaceAll(entry.ContentJSON, entry.SourceCommit, shotsCommit)
			entry.SourceCommit = shotsCommit
			entry.SourceURL = "https://github.com/motiful/product-shots/blob/" + shotsCommit + "/skills/product-shots-ad-creative/SKILL.md"
			entry.Version = "kb16-v1-20261101"
			entry.DedupHash = ecommerceKnowledgeContentHash(*entry)
		}, true},
		{"kb17-ecom-product-shots-ad-creative", func(entry *model.EcommerceKnowledgeEntry) { entry.SourceCommit = "" }, true},
	}
	originals := map[string]model.EcommerceKnowledgeEntry{}
	for _, tc := range cases {
		entry := shipped[indexOfEntry(t, shipped, tc.id)]
		tc.change(&entry)
		entry.ReviewStatus = "rejected"
		if err := db.Create(&entry).Error; err != nil {
			t.Fatal(err)
		}
		originals[tc.id] = entry
	}
	// The source row may already claim the shipped version; it is not proof
	// that an individual entry's provenance was actually written.
	if err := svc.repo.CreateEcommerceKnowledgeSource(&model.EcommerceKnowledgeSource{ID: "meiye-kb15", Name: "existing", Version: "kb15-v2-20261125", Status: "disabled"}); err != nil {
		t.Fatal(err)
	}
	report, err := svc.ensureBuiltinEcommerceKnowledge(shipped)
	if err != nil {
		t.Fatal(err)
	}
	if len(report.Updated) != 5 {
		t.Errorf("known omissions were not repaired: %+v", report)
	}
	for _, tc := range cases {
		got, err := svc.repo.EcommerceKnowledgeEntryByID(tc.id)
		if err != nil {
			t.Fatal(err)
		}
		want := originals[tc.id]
		if tc.repair {
			want = shipped[indexOfEntry(t, shipped, tc.id)]
		}
		if got.SourceURL != want.SourceURL || got.SourceCommit != want.SourceCommit || got.License != want.License || got.Version != want.Version || got.ContentJSON != want.ContentJSON || got.DedupHash != want.DedupHash || got.ReviewStatus != "rejected" {
			t.Errorf("wrong repair or lost local content for %s: %+v", tc.id, got)
		}
	}
	if source, err := svc.repo.EcommerceKnowledgeSource("meiye-kb15"); err != nil || source.Status != "disabled" {
		t.Fatalf("repair enabled a disabled source: %+v %v", source, err)
	}
	again, err := svc.ensureBuiltinEcommerceKnowledge(shipped)
	if err != nil || len(again.Updated) != 0 {
		t.Fatalf("repair was not idempotent: %+v %v", again, err)
	}
}

func TestBuiltinKnowledgeUpdateRejectsStaleSnapshot(t *testing.T) {
	svc, db := knowledgeTestService(t)
	entry := ecommerceBuiltinKnowledgeEntries()[0]
	entry.ReviewStatus = "rejected"
	if err := db.Create(&entry).Error; err != nil {
		t.Fatal(err)
	}
	for _, column := range []string{"title", "content_json", "source_url", "source_commit", "license", "version"} {
		t.Run(column, func(t *testing.T) {
			expected, err := svc.repo.EcommerceKnowledgeEntryByID(entry.ID)
			if err != nil {
				t.Fatal(err)
			}
			// Deliberately preserve updated_at and dedup_hash: the actual fields
			// must participate in the conditional write as well.
			if err := db.Model(&model.EcommerceKnowledgeEntry{}).Where("id = ?", entry.ID).UpdateColumn(column, "changed-after-read").Error; err != nil {
				t.Fatal(err)
			}
			ok, err := svc.repo.UpdateBuiltinEcommerceKnowledgeEntry(expected, &entry)
			if err != nil || ok {
				t.Fatalf("stale %s snapshot accepted: updated=%v err=%v", column, ok, err)
			}
		})
	}
	if err := db.Model(&model.EcommerceKnowledgeEntry{}).Where("id = ?", entry.ID).UpdateColumn("source_commit", nil).Error; err != nil {
		t.Fatal(err)
	}
	expected, err := svc.repo.EcommerceKnowledgeEntryByID(entry.ID)
	if err != nil {
		t.Fatal(err)
	}
	repaired := *expected
	repaired.SourceCommit = strings.Repeat("b", 40)
	if ok, err := svc.repo.UpdateBuiltinEcommerceKnowledgeEntry(expected, &repaired); err != nil || !ok {
		t.Fatalf("matching snapshot with nullable provenance rejected: %v %v", ok, err)
	}
	got, err := svc.repo.EcommerceKnowledgeEntryByID(entry.ID)
	if err != nil || got.SourceCommit != repaired.SourceCommit || got.ReviewStatus != "rejected" {
		t.Fatalf("conditional repair lost provenance or review state: %+v %v", got, err)
	}
}
