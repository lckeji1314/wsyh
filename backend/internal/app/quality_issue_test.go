package app

import (
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	_ "modernc.org/sqlite"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func qualityIssueFixture(t *testing.T) (*Service, *model.User, qualitySignal) {
	t.Helper()
	db, err := gorm.Open(sqlite.Dialector{DriverName: "sqlite", DSN: ":memory:"}, &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { sqlDB.Close() })
	if err := db.AutoMigrate(&model.QualityIssue{}, &model.AdminNotification{}, &model.SystemSetting{}, &model.AdminAuditEvent{}); err != nil {
		t.Fatal(err)
	}
	return &Service{repo: repository.New(db)}, &model.User{ID: "admin", Role: model.UserRoleAdmin}, qualitySignal{
		Source: "drama", UserID: "writer", ProjectID: "drama-a", RefType: "drama_segment", RefID: "segment-a",
		Code: "white", Severity: "warning", Summary: "剧情段出现白帧。", EvidenceRefID: "report-a",
		EventID: "internal-event-a", ObservedAt: time.Now().UTC().Add(-time.Minute),
	}
}

func TestAdminQualityIssueObservationAndVerification(t *testing.T) {
	s, actor, event := qualityIssueFixture(t)
	ctx := t.Context()
	var send sync.WaitGroup
	for range 6 {
		send.Go(func() { s.observeQuality(ctx, event) })
	}
	send.Wait()
	list, err := s.AdminQualityIssues(ctx, actor, AdminQualityIssueQuery{Status: "open", Source: "drama", Severity: "warning", ProjectID: event.ProjectID, Code: "white"})
	if err != nil || list.Total != 1 || len(list.Items) != 1 || list.Items[0].Occurrences != 1 {
		t.Fatalf("duplicate signal: %+v, %v", list, err)
	}
	row := list.Items[0]
	requireStatus := func(status string, count int64) *model.QualityIssue {
		t.Helper()
		got, err := s.AdminQualityIssue(ctx, actor, row.ID)
		if err != nil || got.Status != status || got.Occurrences != count {
			t.Fatalf("expected %s after %d detections, got %+v %v", status, count, got, err)
		}
		return got
	}
	requireNotices := func(count int64) {
		t.Helper()
		notices, err := s.AdminNotifications(actor, AdminNotificationListRequest{Kind: "quality_issue"})
		if err != nil || notices.Total != count || len(notices.Items) == 0 || notices.Items[0].TargetID != row.ID ||
			notices.Items[0].Link != "/admin/quality-issues?issueId="+row.ID {
			t.Fatalf("unexpected notifications: %+v %v", notices, err)
		}
	}
	requireNotices(1)
	ack, err := s.AdminChangeQualityIssue(ctx, actor, row.ID, "ack", AdminQualityIssueAction{Revision: row.Revision})
	if err != nil || ack.Status != "acknowledged" || ack.AcknowledgedBy != actor.ID {
		t.Fatalf("ack: %+v, %v", ack, err)
	}
	notices, err := s.AdminNotifications(actor, AdminNotificationListRequest{Kind: "quality_issue"})
	if err != nil || notices.UnreadCount != 0 {
		t.Fatalf("notification still unread after acknowledgment: %+v %v", notices, err)
	}
	next := event
	next.EventID, next.EvidenceRefID = "internal-event-b", "report-b"
	next.ObservedAt = event.ObservedAt.Add(time.Second)
	s.observeQuality(ctx, next)
	current := requireStatus("acknowledged", 2)
	if current.EvidenceRefJSON == nil || current.EvidenceRefJSON.ID != "report-b" {
		t.Fatalf("evidence not refreshed: %+v", current)
	}
	requireNotices(1)
	fix, err := s.AdminChangeQualityIssue(ctx, actor, row.ID, "fix", AdminQualityIssueAction{
		Revision: current.Revision, FixAction: "prompt_template", FixNote: "修正转场描述", FixRefID: "template-v2",
	})
	if err != nil || fix.Status != "fixing" || fix.FixedBy != actor.ID {
		t.Fatalf("fix: %+v, %v", fix, err)
	}
	pass := event
	pass.Clean, pass.Code, pass.EventID = true, "", "passed-1"
	pass.ObservedAt = time.Now().UTC().Add(-time.Second)
	s.observeQuality(ctx, pass)
	requireStatus("fixing", 2)
	verify, err := s.AdminChangeQualityIssue(ctx, actor, row.ID, "verify", AdminQualityIssueAction{Revision: fix.Revision})
	if err != nil || verify.Status != "verifying" || verify.VerifyingAt == nil {
		t.Fatalf("verify: %+v, %v", verify, err)
	}
	s.observeQuality(ctx, pass)
	requireStatus("verifying", 2)
	pass.EventID, pass.ObservedAt = "passed-2", verify.VerifyingAt.Add(time.Second)
	for _, mutate := range []func(*qualitySignal){
		func(e *qualitySignal) { e.UserID = "other" },
		func(e *qualitySignal) { e.Source = "task" },
		func(e *qualitySignal) { e.ProjectID = "drama-b" },
		func(e *qualitySignal) { e.RefType = "drama_shot" },
		func(e *qualitySignal) { e.RefID = "segment-b" },
		func(e *qualitySignal) { e.Code = "unavailable" },
		func(e *qualitySignal) { e.EventID = next.EventID },
	} {
		wrong := pass
		mutate(&wrong)
		s.observeQuality(ctx, wrong)
		requireStatus("verifying", 2)
	}
	s.observeQuality(ctx, pass)
	resolved := requireStatus("resolved", 2)
	if resolved.ResolvedAt == nil || resolved.FixRefID != "template-v2" || resolved.EvidenceRefJSON == nil {
		t.Fatalf("missing resolution detail: %+v", resolved)
	}
	s.observeQuality(ctx, event)
	requireStatus("resolved", 2)
	next.EventID, next.ObservedAt = "internal-event-c", pass.ObservedAt.Add(time.Second)
	s.observeQuality(ctx, next)
	s.observeQuality(ctx, next)
	reopened := requireStatus("open", 3)
	if reopened.VerifyingAt != nil || reopened.FixedAt != nil || reopened.ResolvedAt != nil || reopened.FixRefID != "" {
		t.Fatalf("old approval carried over: %+v", reopened)
	}
	requireNotices(2)
	if _, err := s.AdminChangeQualityIssue(ctx, actor, row.ID, "dismiss", AdminQualityIssueAction{Revision: reopened.Revision, FixNote: "已确认是有意转场"}); err != nil {
		t.Fatal(err)
	}
	summary, err := s.AdminQualityIssueSummary(ctx, actor, AdminQualityIssueQuery{Source: "drama"})
	if err != nil || summary["total"] != 1 || summary["dismissed"] != 1 || summary["open"] != 0 {
		t.Fatalf("unexpected summary: %+v, %v", summary, err)
	}
}

func TestAdminQualityIssueAuthorizationAndState(t *testing.T) {
	s, actor, event := qualityIssueFixture(t)
	ctx := t.Context()
	other := &model.User{ID: "writer", Role: model.UserRoleUser}
	tampered := event
	tampered.Summary = "https://example.test/private"
	s.observeQuality(ctx, tampered)
	s.observeQuality(ctx, event)
	list, err := s.AdminQualityIssues(ctx, actor, AdminQualityIssueQuery{})
	if err != nil || len(list.Items) != 1 || list.Items[0].SafeSummary != event.Summary {
		t.Fatalf("first event: %+v %v", list, err)
	}
	first := list.Items[0]
	encoded, err := json.Marshal(first)
	if err != nil || strings.Contains(string(encoded), "internal-event") || strings.Contains(string(encoded), first.LastEventHash) || strings.Contains(string(encoded), first.Fingerprint) {
		t.Fatalf("internal data in response: %s %v", encoded, err)
	}
	requireError := func(err error, status int) {
		t.Helper()
		var appErr *AppError
		if !errors.As(err, &appErr) || appErr.Status != status {
			t.Fatalf("expected %d, got %v", status, err)
		}
	}
	_, err = s.AdminQualityIssues(ctx, other, AdminQualityIssueQuery{})
	requireError(err, 403)
	_, err = s.AdminQualityIssueSummary(ctx, other, AdminQualityIssueQuery{})
	requireError(err, 403)
	_, err = s.AdminQualityIssue(ctx, other, first.ID)
	requireError(err, 403)
	_, err = s.AdminChangeQualityIssue(ctx, other, first.ID, "ack", AdminQualityIssueAction{Revision: 1})
	requireError(err, 403)
	_, err = s.AdminChangeQualityIssue(ctx, actor, first.ID, "verify", AdminQualityIssueAction{Revision: 1})
	requireError(err, 409)
	_, err = s.AdminChangeQualityIssue(ctx, actor, first.ID, "fix", AdminQualityIssueAction{Revision: 1, FixAction: "manual", FixNote: "https://example.test/private"})
	requireError(err, 400)
	_, err = s.AdminChangeQualityIssue(ctx, actor, first.ID, "fix", AdminQualityIssueAction{Revision: 1, FixAction: "generate", FixNote: "额外生成"})
	requireError(err, 400)
	fix, err := s.AdminChangeQualityIssue(ctx, actor, first.ID, "fix", AdminQualityIssueAction{Revision: 1, FixAction: "manual", FixNote: "已重新检查"})
	if err != nil {
		t.Fatal(err)
	}
	_, err = s.AdminChangeQualityIssue(ctx, actor, first.ID, "dismiss", AdminQualityIssueAction{Revision: 1, FixNote: "过期决定"})
	requireError(err, 409)
	verified, err := s.AdminChangeQualityIssue(ctx, actor, first.ID, "verify", AdminQualityIssueAction{Revision: fix.Revision})
	if err != nil || verified.VerifyingAt == nil {
		t.Fatal(err)
	}
	event.EventID, event.ObservedAt = "fresh-failure", verified.VerifyingAt.Add(time.Second)
	s.observeQuality(ctx, event)
	row, err := s.AdminQualityIssue(ctx, actor, first.ID)
	if err != nil || row.Status != "open" || row.Occurrences != 2 {
		t.Fatalf("failed verification: %+v %v", row, err)
	}
}
