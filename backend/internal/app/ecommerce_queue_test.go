package app

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/platform"
	"yingce/backend/internal/repository"
)

// No worker or external model is started. Tick the real dispatcher explicitly
// and replace only the provider's terminal response.
func queueQualityFixture(t *testing.T) (*Service, *gorm.DB, EcommerceQueueRequest) {
	t.Helper()
	s, db, project, target := qualityServiceFixture(t)
	target.Mode = "standard"
	quote, err := s.QuoteEcommerceQuality("user", project.ID, target)
	if err != nil || quote.Status != "quoted" || quote.QuoteKey == "" || quote.AmountMicrocredits == nil || *quote.AmountMicrocredits <= 0 {
		t.Fatalf("quality quote: %+v %v", quote, err)
	}
	target.QuoteKey = quote.QuoteKey
	return s, db, EcommerceQueueRequest{
		Name: "商品复核", Kind: "quality", IdempotencyKey: "from-first-window",
		MaxChargeMicrocredits: quote.AmountMicrocredits,
		Items:                 []EcommerceQueueInput{{Quality: &EcommerceQueueQualityInput{ProjectID: project.ID, EcommerceQualityRequest: target}}},
	}
}

func mustCreateReviewQueue(t *testing.T, s *Service, req EcommerceQueueRequest) *model.EcommerceQueue {
	t.Helper()
	q, err := s.CreateEcommerceQueue("user", req)
	if err != nil || q.ID == "" || len(q.Items) != 1 || q.Items[0].ReviewID == "" {
		t.Fatalf("create or replay: %+v %v", q, err)
	}
	return q
}

// Every tick must work from a fresh DB read, including after the prior
// browser and the process that owned the old lease are gone.
func advanceReviewQueue(t *testing.T, s *Service, db *gorm.DB, id string) *model.EcommerceQueue {
	t.Helper()
	if err := db.Model(&model.EcommerceQueue{}).Where("id = ?", id).UpdateColumn("next_run_at", time.Now().UTC().Add(-time.Minute)).Error; err != nil {
		t.Fatal(err)
	}
	row, err := s.EcommerceQueue("user", id)
	if err != nil {
		t.Fatal(err)
	}
	if err = s.tickEcommerceQueue(context.Background(), row); err != nil {
		t.Fatal(err)
	}
	fresh, err := s.EcommerceQueue("user", id)
	if err != nil || len(fresh.Items) != 1 {
		t.Fatalf("read queue after tick: %v", err)
	}
	return fresh
}

func assertReviewCharges(t *testing.T, db *gorm.DB, want int64) {
	t.Helper()
	var tasks, orders, receipts int64
	if err := db.Model(&model.Task{}).Where("user_id = ? AND type = ?", "user", "canvas_text").Count(&tasks).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.BillingOrder{}).Where("user_id = ?", "user").Count(&orders).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.EcommerceQualityReview{}).Where("user_id = ? AND task_id <> ''", "user").Count(&receipts).Error; err != nil {
		t.Fatal(err)
	}
	if tasks != want || orders != want || receipts != want {
		t.Fatalf("expected %d admissions, got %d tasks / %d orders / %d linked reviews", want, tasks, orders, receipts)
	}
}

func TestEcommerceQueueQualityReplayAndLeaseRecovery(t *testing.T) {
	s, db, req := queueQualityFixture(t)
	discounted := *req.MaxChargeMicrocredits - 1
	stale := req
	stale.MaxChargeMicrocredits = &discounted
	if _, err := s.CreateEcommerceQueue("user", stale); err == nil {
		t.Fatal("accepted an insufficient ceiling")
	}
	q := mustCreateReviewQueue(t, s, req)
	if _, err := s.EcommerceQueue("other", q.ID); err == nil {
		t.Fatal("another account read the queue")
	}
	if _, err := s.CreateEcommerceQueue("user", stale); err == nil {
		t.Fatal("same key accepted a different ceiling")
	}
	other := req
	other.IdempotencyKey = "another-device"
	if second := mustCreateReviewQueue(t, s, other); second.ID != q.ID {
		t.Fatal("two approvals for identical evidence produced two queues")
	}
	body, err := json.Marshal(q)
	if err != nil || strings.Contains(string(body), req.Items[0].Quality.QuoteKey) || strings.Contains(string(body), encryptedSettingPrefix) {
		t.Fatal("status endpoint leaked the private submission")
	}
	assertReviewCharges(t, db, 0)

	// A fresh service can take over only after the original lease expires.
	now := time.Now().UTC()
	if leased, err := s.repo.LeaseEcommerceQueue(q, "first-instance", now); err != nil || !leased {
		t.Fatalf("lease: %v %v", leased, err)
	}
	peer := &Service{repo: repository.New(db), dataDir: s.dataDir, disablePiRuntime: true, coordinator: platform.NewCoordinatorWithRedis(nil, t.Name())}
	if lost, err := peer.repo.LeaseEcommerceQueue(q, "second-instance", now); err != nil || lost {
		t.Fatalf("stole an active lease: %v %v", lost, err)
	}
	if err = db.Model(&model.EcommerceQueue{}).Where("id = ?", q.ID).UpdateColumn("lease_until", now.Add(-time.Minute)).Error; err != nil {
		t.Fatal(err)
	}
	// Compete from independent service instances against the same expired lease.
	// Each starts with the same obsolete candidate; the winner must persist exactly one task.
	start, results := make(chan struct{}), make(chan error, 2)
	for _, instance := range []*Service{s, peer} {
		candidate := *q
		go func() {
			<-start
			results <- instance.tickEcommerceQueue(context.Background(), &candidate)
		}()
	}
	close(start)
	first, second := <-results, <-results
	if first != nil || second != nil {
		t.Fatalf("dispatch after interruption: %v / %v", first, second)
	}
	running, err := peer.EcommerceQueue("user", q.ID)
	if err != nil || len(running.Items) != 1 {
		t.Fatalf("failed to recover work: %v", err)
	}
	item := running.Items[0]
	if item.TaskID == "" || item.SourceTaskID != req.Items[0].Quality.TaskID || item.ReviewID != q.Items[0].ReviewID || running.UsedMicrocredits != *req.MaxChargeMicrocredits {
		t.Fatalf("missing original evidence or task binding: %+v", item)
	}
	replay := mustCreateReviewQueue(t, s, req)
	if replay.ID != q.ID || replay.Items[0].TaskID != item.TaskID {
		t.Fatal("lost submit receipt created another task")
	}
	task, err := s.repo.TaskForUser("user", item.TaskID)
	if err != nil || task.BillingOrderID == "" {
		t.Fatalf("missing order: %v", err)
	}
	_, report := qualityReportFixture(t)
	if err = db.Model(task).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": mustJSON(map[string]string{"text": report})}).Error; err != nil {
		t.Fatal(err)
	}
	if err = s.repo.SettleBillingOrder(task.BillingOrderID, "quality-receipt"); err != nil {
		t.Fatal(err)
	}
	done := advanceReviewQueue(t, s, db, q.ID)
	if done.Status != "completed" || done.Items[0].Status != "succeeded" || done.Items[0].TaskID != item.TaskID {
		t.Fatalf("restart lost the submitted task: %s %+v", done.Status, done.Items[0])
	}
	assertReviewCharges(t, db, 1)
}

func TestEcommerceQueuePauseFencesLateAdmission(t *testing.T) {
	s, db, req := queueQualityFixture(t)
	q := mustCreateReviewQueue(t, s, req)
	paused, err := s.ControlEcommerceQueue("user", q.ID, EcommerceQueueControlRequest{Action: "pause", Version: q.Version})
	if err != nil || paused.Status != "paused" {
		t.Fatalf("pause: %+v %v", paused, err)
	}
	if _, err = s.ControlEcommerceQueue("user", q.ID, EcommerceQueueControlRequest{Action: "resume", Version: q.Version}); err == nil {
		t.Fatal("stale window resumed a paused queue")
	}
	if _, err = s.ControlEcommerceQueue("other", q.ID, EcommerceQueueControlRequest{Action: "resume", Version: paused.Version}); err == nil {
		t.Fatal("another account resumed a paused queue")
	}

	// Emulate a worker that finished preparing a request after a different device paused.
	// The reservation, task and review must all roll back on the queue version conflict.
	target := *req.Items[0].Quality
	attempted := false
	target.queueAdmission = func(tx *repository.Repository, taskID string) error {
		attempted = true
		item := q.Items[0]
		item.TaskID = taskID
		return tx.SaveEcommerceQueue(q, []model.EcommerceQueueItem{item})
	}
	if _, err = s.SubmitEcommerceQuality("user", target.ProjectID, target.EcommerceQualityRequest); err == nil || !attempted {
		t.Fatalf("late admission did not hit version fence: %v", err)
	}
	assertReviewCharges(t, db, 0)
	if held, err := s.repo.EcommerceQueueProjectsInUse("user", []string{target.ProjectID}, false); err != nil || !held {
		t.Fatalf("paused queue lost project protection: %v", err)
	}
	cancelled, err := s.ControlEcommerceQueue("user", q.ID, EcommerceQueueControlRequest{Action: "cancel", Version: paused.Version})
	if err != nil {
		t.Fatal(err)
	}
	if cancelled.Status == "cancelling" {
		cancelled = advanceReviewQueue(t, s, db, q.ID)
	}
	if cancelled.Status != "cancelled" || cancelled.Items[0].TaskID != "" {
		t.Fatalf("cancelled queue still dispatchable: %s", cancelled.Status)
	}
	if held, err := s.repo.EcommerceQueueProjectsInUse("user", []string{target.ProjectID}, false); err != nil || held {
		t.Fatalf("cancelled queue retained project lock: %v", err)
	}
	assertReviewCharges(t, db, 0)
}

func TestEcommerceQueueExpiryRequiresFreshApproval(t *testing.T) {
	s, db, req := queueQualityFixture(t)
	q := mustCreateReviewQueue(t, s, req)
	past := time.Now().UTC().Add(-time.Minute)
	if err := db.Model(&model.EcommerceQualityReview{}).Where("id = ?", q.Items[0].ReviewID).UpdateColumn("expires_at", past).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(q).UpdateColumn("expires_at", past).Error; err != nil {
		t.Fatal(err)
	}
	paused := advanceReviewQueue(t, s, db, q.ID)
	if paused.Status != "paused" || paused.Items[0].TaskID != "" {
		t.Fatalf("expired quote wasn't paused: %s", paused.Status)
	}
	quote, err := s.ControlEcommerceQueue("user", q.ID, EcommerceQueueControlRequest{Action: "requote", Version: paused.Version})
	if err != nil || quote.Status != "quoted" || !quote.ExpiresAt.After(time.Now()) {
		t.Fatalf("repricing: %+v %v", quote, err)
	}
	if _, err = s.ControlEcommerceQueue("user", q.ID, EcommerceQueueControlRequest{Action: "approve_remaining", Version: quote.Version}); err == nil {
		t.Fatal("missing ceiling accepted")
	}
	assertReviewCharges(t, db, 0)
	if _, err = s.ControlEcommerceQueue("user", q.ID, EcommerceQueueControlRequest{Action: "approve_remaining", Version: quote.Version, MaxChargeMicrocredits: &quote.MaxChargeMicrocredits}); err != nil {
		t.Fatal(err)
	}
	if resumed := advanceReviewQueue(t, s, db, q.ID); resumed.Items[0].TaskID == "" {
		t.Fatal("newly approved work did not resume")
	}
	assertReviewCharges(t, db, 1)
}

func TestEcommerceQueueRefundedFailureCreatesQuotedRetry(t *testing.T) {
	s, db, req := queueQualityFixture(t)
	q := mustCreateReviewQueue(t, s, req)
	running := advanceReviewQueue(t, s, db, q.ID)
	task, err := s.repo.TaskForUser("user", running.Items[0].TaskID)
	if err != nil {
		t.Fatal(err)
	}
	if err = db.Model(task).Update("status", model.TaskStatusFailed).Error; err != nil {
		t.Fatal(err)
	}
	if _, err = s.ControlEcommerceQueue("user", q.ID, EcommerceQueueControlRequest{Action: "retry_failed", Version: running.Version}); err == nil {
		t.Fatal("retry before reconciliation accepted")
	}
	if err = s.repo.RefundBillingOrder(task.BillingOrderID, "upstream submission never started"); err != nil {
		t.Fatal(err)
	}
	failed := advanceReviewQueue(t, s, db, q.ID)
	retry, err := s.ControlEcommerceQueue("user", q.ID, EcommerceQueueControlRequest{Action: "retry_failed", Version: failed.Version})
	if err != nil || retry.ID == q.ID || retry.Status != "quoted" || len(retry.Items) != 1 || retry.Items[0].ReviewID == failed.Items[0].ReviewID || retry.Items[0].TaskID != "" {
		t.Fatalf("retry must be a separate unapproved quote: %+v %v", retry, err)
	}
	prior, err := s.EcommerceQueue("user", q.ID)
	if err != nil || prior.Items[0].TaskID != task.ID {
		t.Fatalf("retry overwrote failed receipt: %v", err)
	}
	assertReviewCharges(t, db, 1)
}
