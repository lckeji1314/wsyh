package app

import (
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"yingce/backend/internal/model"
)

// Independent requests use the saved work and the material library paths.
// Neither client shares a local receipt, cache, service or process-local lock.
func TestEcommercePostgresVideoQualityOneReceipt(t *testing.T) {
	a, b, db, _ := ecommercePostgresServices(t)
	project, req := seedEcommerceVideoQuality(t, a, db)
	raw, err := json.Marshal(req)
	if err != nil {
		t.Fatal(err)
	}
	requests := [2]EcommerceVideoQualityRequest{req, {}}
	if err = json.Unmarshal(raw, &requests[1]); err != nil {
		t.Fatal(err)
	}
	requests[1].TaskID = "q-film-task"
	var quotes [2]*EcommerceVideoQualityView
	raceEcommercePostgres(t, a, b, func(s *Service, i int) (string, error) {
		view, err := s.QuoteEcommerceVideoQuality(project.UserID, project.ID, requests[i])
		if err != nil {
			return "", err
		}
		if view == nil || view.Status != "quoted" || view.ReviewID == "" || view.AmountMicrocredits == nil || *view.AmountMicrocredits <= 0 {
			return "", fmt.Errorf("missing quote on device %d", i)
		}
		quotes[i] = view
		return view.QuoteKey, nil
	})
	if quotes[0].ReviewID != quotes[1].ReviewID || *quotes[0].AmountMicrocredits != *quotes[1].AmountMicrocredits {
		t.Fatal("same clip produced two quote identities")
	}
	taskID := raceEcommercePostgres(t, a, b, func(s *Service, i int) (string, error) {
		r := requests[i]
		r.QuoteKey, r.MaxChargeMicrocredits = quotes[i].QuoteKey, quotes[i].AmountMicrocredits
		view, err := s.SubmitEcommerceVideoQuality(project.UserID, project.ID, r)
		if err != nil {
			return "", err
		}
		if view == nil || view.Status != "queued" || view.ReviewID != quotes[i].ReviewID {
			return "", fmt.Errorf("wrong task receipt on device %d", i)
		}
		return view.TaskID, nil
	})
	var records []model.EcommerceVideoQualityReview
	if err := db.Where("user_id = ? AND project_id = ?", project.UserID, project.ID).Find(&records).Error; err != nil || len(records) != 1 || records[0].TaskID != taskID {
		t.Fatalf("got %d video inspections: %v", len(records), err)
	}
	assertEcommercePostgresCharge(t, db, taskID, *quotes[0].AmountMicrocredits)
	// Count local stand-in dispatches at the worker boundary. Neither task is
	// sent to a provider, including when a second instance sees a stale quote.
	started, err := a.repo.ClaimNextTask("video-review-worker", time.Minute)
	if err != nil || started == nil || started.ID != taskID || started.Attempts != 1 {
		t.Fatalf("expected one review dispatch: %v", err)
	}
	replay := requests[1]
	replay.QuoteKey, replay.MaxChargeMicrocredits = quotes[1].QuoteKey, quotes[1].AmountMicrocredits
	result, err := b.SubmitEcommerceVideoQuality(project.UserID, project.ID, replay)
	if err != nil || result == nil || result.TaskID != taskID {
		t.Fatalf("lost in-flight receipt: %v", err)
	}
	if extra, err := b.repo.ClaimNextTask("other-video-worker", time.Minute); err != nil || extra != nil {
		t.Fatalf("unexpected duplicate dispatch: %v", err)
	}
	assertEcommercePostgresCharge(t, db, taskID, *quotes[0].AmountMicrocredits)
}
