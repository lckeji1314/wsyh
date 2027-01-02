package repository

import (
	"testing"
	"time"

	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

func TestPublicSkillCategoryCounts(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:"+kernel.NewID()+"?mode=memory&cache=shared"), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	defer sqlDB.Close()
	if err := db.AutoMigrate(&model.Skill{}); err != nil {
		t.Fatal(err)
	}

	skills := []model.Skill{
		{ID: "drama-1", Status: 1, Tag: "drama"},
		{ID: "drama-2", Status: 1, Tag: "drama"},
		{ID: "private-drama", Status: 1, IsPrivate: true, Tag: "drama"},
		{ID: "disabled-ecommerce", Status: 0, Tag: "ecommerce"},
		{ID: "ecommerce-1", Status: 1, Tag: "ecommerce"},
	}
	if err := db.Create(&skills).Error; err != nil {
		t.Fatal(err)
	}

	counts, err := New(db).PublicSkillCategoryCounts()
	if err != nil {
		t.Fatal(err)
	}
	if counts["drama"] != 2 || counts["ecommerce"] != 1 {
		t.Fatalf("public skill category counts = %#v, want drama=2 and ecommerce=1", counts)
	}
}

func newGovernanceTestRepository(t *testing.T, tables ...any) *Repository {
	t.Helper()
	db, err := gorm.Open(sqlite.Open("file:"+kernel.NewID()+"?mode=memory&cache=shared"), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := db.AutoMigrate(tables...); err != nil {
		t.Fatal(err)
	}
	return New(db)
}

func TestSkillUpdateCandidateEcommerceUsesReviewedBaseline(t *testing.T) {
	for _, source := range []string{model.SkillUpdateSourceEcommerceInstalled, model.SkillUpdateSourceEcommerceCurated} {
		t.Run(source, func(t *testing.T) {
			r := newGovernanceTestRepository(t, &model.SkillUpdateCandidate{}, &model.SystemSetting{}, &model.AdminNotification{})
			const key = "ecommerce.method"
			const initial, revised = `{"revision":"one"}`, `{"revision":"two"}`
			if saved, err := r.CompareAndSwapEcommerceSkill(key, "", initial); err != nil || !saved {
				t.Fatalf("initialize: %v %v", saved, err)
			}
			stage := func(version, hash, value string, want bool) string {
				t.Helper()
				candidate := model.SkillUpdateCandidate{
					ID: kernel.NewID(), Source: source, SkillID: "method", CurrentVersionID: version, CurrentContentHash: "live",
					CandidateContentHash: hash, Status: model.SkillUpdateCandidatePending,
				}
				_, created, err := r.UpsertEcommerceSkillUpdateCandidate(&candidate, key, value)
				if err != nil || created != want {
					t.Fatalf("stage %s %s: created=%v want=%v err=%v", version, hash, created, want, err)
				}
				return candidate.ID
			}
			id := stage("one", "same", initial, true)
			if ok, err := r.MarkSkillUpdateCandidateRejected(id, "admin", "", time.Now()); err != nil || !ok {
				t.Fatalf("reject candidate: %v %v", ok, err)
			}
			stage("one", "same", initial, false)
			stage("one", "different", initial, true)
			if saved, err := r.CompareAndSwapEcommerceSkill(key, initial, revised); err != nil || !saved {
				t.Fatalf("replace baseline: %v %v", saved, err)
			}
			stage("one", "stale", initial, false)
			fresh := stage("two", "same", revised, true)
			pending, err := r.PendingSkillUpdateCandidates("method", source)
			if err != nil || len(pending) != 1 || pending[0].ID != fresh {
				t.Fatalf("wrong pending version: %v %v", pending, err)
			}
		})
	}
}

func TestSkillBusinessScriptClaimIsSingleUse(t *testing.T) {
	r := newGovernanceTestRepository(t, &model.SkillScriptRun{})
	row := model.SkillScriptRun{ID: kernel.NewID(), UserID: "user", RunID: "task", ApprovalID: "business-check-1", Status: model.SkillScriptRunClaimed}
	if ok, err := r.ClaimBusinessScriptRun(&row); err != nil || !ok {
		t.Fatalf("first claim: %v %v", ok, err)
	}
	row.Status = model.SkillScriptRunCompleted
	if err := r.UpsertSkillScriptRun(&row); err != nil {
		t.Fatal(err)
	}
	replay := row
	replay.ID, replay.Status = kernel.NewID(), model.SkillScriptRunClaimed
	if ok, err := r.ClaimBusinessScriptRun(&replay); err != nil || ok {
		t.Fatalf("duplicate claim: %v %v", ok, err)
	}
	saved, err := r.SkillScriptRunByApproval(row.ApprovalID)
	if err != nil || saved.Status != model.SkillScriptRunCompleted || saved.ID != row.ID {
		t.Fatalf("duplicate claim overwrote completed result: %+v %v", saved, err)
	}
}
