package app

import (
	"context"
	"net/http"
	"testing"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
	_ "modernc.org/sqlite"

	"yingce/backend/internal/model"
	"yingce/backend/internal/skills"
)

func skillGovernanceFixture(t *testing.T) (*Service, *model.User) {
	t.Helper()
	db, err := gorm.Open(sqlite.Dialector{DriverName: "sqlite", DSN: "file:" + newID() + "?mode=memory&cache=shared"}, &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal(err)
	}
	s, _, _, _ := creationTestServiceOnDatabase(t, db)
	skillAdministratorFixture(t, db, "reviewer", "yingce-system")
	s.skills = s.skillDomain()
	s.skills.SetAdminNotifier(func(ctx context.Context, notice skills.AdminNotice) {
		s.notifyAdmin(ctx, adminNotice(notice))
	})
	admin, err := s.repo.User("reviewer")
	if err != nil {
		t.Fatal(err)
	}
	return s, admin
}

const reviewWorkflowID = "yingce-short-drama-workflow"

func saveWorkflowDraft(t *testing.T, s *Service, baseID, text string) *SkillItem {
	t.Helper()
	edited, err := s.EditSkillPackageFiles("yingce-system", reviewWorkflowID, SkillPackageEditRequest{
		BaseVersionID: baseID,
		Operations:    []SkillPackageFileOperation{{Op: "write", Path: "SKILL.md", Content: &text}},
	})
	if err != nil || !edited.Changed {
		t.Fatalf("save workflow draft: %v", err)
	}
	return edited.Skill
}

func stagedWorkflowUpdate(t *testing.T) (*Service, *model.User, AdminSkillUpdateItem, *SkillItem) {
	t.Helper()
	s, admin := skillGovernanceFixture(t)
	if err := s.EnsureBuiltinSkills(); err != nil {
		t.Fatal(err)
	}
	seed, err := s.SkillDetail(admin.ID, reviewWorkflowID)
	if err != nil {
		t.Fatal(err)
	}
	before := saveWorkflowDraft(t, s, seed.VersionID, "# 旧版流程\n只制作分镜。")
	for range 2 {
		if err := s.EnsureBuiltinSkills(); err != nil {
			t.Fatal(err)
		}
	}
	list, err := s.AdminSkillUpdateCandidates(admin, AdminSkillUpdateListRequest{SkillID: reviewWorkflowID, Status: model.SkillUpdateCandidatePending})
	if err != nil || len(list.Items) != 1 || list.Items[0].CurrentVersionID != before.VersionID || list.Items[0].CandidateContentHash != seed.ContentHash {
		t.Fatalf("expected a single candidate for the frozen baseline: %+v, %v", list, err)
	}
	notices, err := s.AdminNotifications(admin, AdminNotificationListRequest{Kind: "skill_update"})
	if err != nil || notices.UnreadCount != 1 || len(notices.Items) != 1 || notices.Items[0].TargetID != list.Items[0].ID {
		t.Fatalf("expected one review notification: %+v, %v", notices, err)
	}
	return s, admin, list.Items[0], before
}

func TestSkillUpdateReviewApprovalAndRollback(t *testing.T) {
	s, admin, candidate, before := stagedWorkflowUpdate(t)
	user := &model.User{ID: "user", Role: model.UserRoleUser}
	decision := AdminSkillUpdateReviewRequest{Note: "已复核"}
	_, err := s.AdminSkillUpdateCandidates(user, AdminSkillUpdateListRequest{})
	assertSkillRuntimeStatus(t, err, http.StatusForbidden)
	_, err = s.AdminApproveSkillUpdate(user, candidate.ID, decision)
	assertSkillRuntimeStatus(t, err, http.StatusForbidden)
	_, err = s.AdminRejectSkillUpdate(user, candidate.ID, decision)
	assertSkillRuntimeStatus(t, err, http.StatusForbidden)
	if online, err := s.SkillDetail(user.ID, reviewWorkflowID); err != nil || online.Instruction != before.Instruction {
		t.Fatalf("unreviewed update changed the published workflow: %v", err)
	}

	applied, err := s.AdminApproveSkillUpdate(admin, candidate.ID, decision)
	if err != nil || applied.Status != model.SkillUpdateCandidateApplied || applied.AppliedVersionID != candidate.CandidateVersionID || applied.ReviewedBy != admin.ID {
		t.Fatalf("approval: %+v, %v", applied, err)
	}
	if online, err := s.SkillDetail(admin.ID, reviewWorkflowID); err != nil || online.VersionID != applied.AppliedVersionID || online.ContentHash != candidate.CandidateContentHash {
		t.Fatalf("approved content is not live: %v", err)
	}
	_, err = s.AdminApproveSkillUpdate(admin, candidate.ID, decision)
	assertSkillRuntimeStatus(t, err, http.StatusConflict)
	if notices, err := s.AdminNotifications(admin, AdminNotificationListRequest{}); err != nil || notices.UnreadCount != 0 {
		t.Fatalf("reviewed update remains unread: %v", err)
	}

	request := AdminSkillRollbackRequest{CurrentVersionID: applied.AppliedVersionID, VersionID: before.VersionID}
	_, err = s.AdminRollbackSkillVersion(user, reviewWorkflowID, request)
	assertSkillRuntimeStatus(t, err, http.StatusForbidden)
	reverted, err := s.AdminRollbackSkillVersion(admin, reviewWorkflowID, request)
	if err != nil || reverted.VersionID == "" || reverted.VersionID == before.VersionID || reverted.VersionID == applied.AppliedVersionID {
		t.Fatalf("rollback must issue a fresh version: %+v, %v", reverted, err)
	}
	if online, err := s.SkillDetail(admin.ID, reviewWorkflowID); err != nil || online.VersionID != reverted.VersionID || online.ContentHash != before.ContentHash || online.Instruction != before.Instruction {
		t.Fatalf("rollback lost the original content: %v", err)
	}
	_, err = s.AdminRollbackSkillVersion(admin, reviewWorkflowID, request)
	assertSkillRuntimeStatus(t, err, http.StatusConflict)
}

func TestSkillUpdateReviewStaleBaselineAndRejection(t *testing.T) {
	s, admin, candidate, before := stagedWorkflowUpdate(t)
	newer := saveWorkflowDraft(t, s, before.VersionID, "# 并发修改\n保留镜头说明。")
	_, err := s.AdminApproveSkillUpdate(admin, candidate.ID, AdminSkillUpdateReviewRequest{})
	assertSkillRuntimeStatus(t, err, http.StatusConflict)
	rejected, err := s.AdminRejectSkillUpdate(admin, candidate.ID, AdminSkillUpdateReviewRequest{Note: "基线已变更"})
	if err != nil || rejected.Status != model.SkillUpdateCandidateRejected || rejected.AppliedVersionID != "" {
		t.Fatalf("stale claim was not released for rejection: %+v, %v", rejected, err)
	}
	_, err = s.AdminApproveSkillUpdate(admin, candidate.ID, AdminSkillUpdateReviewRequest{})
	assertSkillRuntimeStatus(t, err, http.StatusConflict)
	if online, err := s.SkillDetail(admin.ID, reviewWorkflowID); err != nil || online.VersionID != newer.VersionID || online.Instruction != newer.Instruction {
		t.Fatalf("stale approval overwrote the newer workflow: %v", err)
	}
}
