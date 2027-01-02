package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"testing"
	"time"

	"yingce/backend/internal/model"
)

// Independent API and worker processes must converge on a single charged task,
// even when both clients initially have neither a quote nor a local receipt.
func TestEcommercePostgresQualitySubmissionAndDecision(t *testing.T) {
	a, b, db, admin := ecommercePostgresServices(t)
	project, target := setupQualityProject(t, a, db, admin)
	user := project.UserID

	var quotes [2]*EcommerceQualityView
	key := raceEcommercePostgres(t, a, b, func(s *Service, i int) (string, error) {
		quote, err := s.QuoteEcommerceQuality(user, project.ID, target)
		if err != nil {
			return "", err
		}
		if quote == nil || quote.Status != "quoted" || quote.ReviewID == "" || quote.AmountMicrocredits == nil {
			return "", fmt.Errorf("device %d did not receive a complete quote", i)
		}
		quotes[i] = quote
		return quote.QuoteKey, nil
	})
	if quotes[0].ReviewID != quotes[1].ReviewID || *quotes[0].AmountMicrocredits != *quotes[1].AmountMicrocredits {
		t.Fatal("devices received different review identities or prices")
	}
	amount := *quotes[0].AmountMicrocredits
	request := target
	request.QuoteKey = key
	taskID := raceEcommercePostgres(t, a, b, func(s *Service, i int) (string, error) {
		view, err := s.SubmitEcommerceQuality(user, project.ID, request)
		if err != nil {
			return "", err
		}
		if view == nil || view.Status != "queued" || view.ReviewID != quotes[i].ReviewID {
			return "", fmt.Errorf("device %d received a different review on submit", i)
		}
		return view.TaskID, nil
	})
	var reviews []model.EcommerceQualityReview
	if err := db.Where("user_id = ? AND project_id = ?", user, project.ID).Find(&reviews).Error; err != nil || len(reviews) != 1 || reviews[0].TaskID != taskID || reviews[0].ID != quotes[0].ReviewID {
		t.Fatalf("expected one persisted inspection, got %d: %v", len(reviews), err)
	}
	assertEcommercePostgresCharge(t, db, taskID, amount)

	// Simulate the only worker to obtain a lease. The second worker must see
	// no dispatchable task. No remote model or long-running service is started.
	task, err := a.repo.ClaimNextTask("review-a", time.Minute)
	if err != nil || task == nil || task.ID != taskID || task.Attempts != 1 {
		t.Fatalf("could not claim the review exactly once: %v", err)
	}
	if duplicate, err := b.repo.ClaimNextTask("review-b", time.Minute); err != nil || duplicate != nil {
		t.Fatalf("unexpected second claim: duplicate=%v error=%v", duplicate != nil, err)
	}
	if err := a.repo.MarkBillingRunning(task.BillingOrderID); err != nil {
		t.Fatal(err)
	}
	_, report := qualityReportFixture(t)
	body, err := json.Marshal(map[string]string{"text": report})
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	task.Status, task.CompletedAt, task.ResultJSON = model.TaskStatusSucceeded, &now, string(body)
	if err := a.repo.SaveTaskCompletion(task, model.TaskStatusRunning, nil); err != nil {
		t.Fatal(err)
	}
	if err := a.repo.SettleBillingOrder(task.BillingOrderID, "offline-review"); err != nil {
		t.Fatal(err)
	}
	// Lost submit response on device B. Requesting it again must recover the
	// original review, its settled cost and the terminal verdict.
	replay, err := b.SubmitEcommerceQuality(user, project.ID, request)
	if err != nil || replay == nil || replay.TaskID != taskID || replay.Status != "succeeded" || replay.Decision != "pending" ||
		replay.ActualMicrocredits == nil || *replay.ActualMicrocredits != amount || replay.Report == nil || replay.Report.Verdict != "pass" {
		t.Fatalf("terminal inspection did not replay: %+v %v", replay, err)
	}
	var account model.CreditAccount
	if err := db.Where("user_id = ?", user).Take(&account).Error; err != nil || account.AvailableMicrocredits != 10000-amount || account.ReservedMicrocredits != 0 {
		t.Fatalf("replay changed the settled balance %d/%d: %v", account.AvailableMicrocredits, account.ReservedMicrocredits, err)
	}
	var paid []model.CreditLedgerEntry
	if err := db.Where("user_id = ? AND type = ?", user, model.CreditLedgerConsume).Find(&paid).Error; err != nil || len(paid) != 1 || paid[0].BillingOrderID != task.BillingOrderID || paid[0].AmountMicrocredits != -amount {
		t.Fatalf("expected one settled charge of %d, got %d entries: %v", amount, len(paid), err)
	}

	// Both pages saw the same revision. Exactly one opposite decision wins,
	// whether the obsolete request starts before or after that commit.
	devices := [2]*Service{a, b}
	decisions := [2]EcommerceQualityRequest{target, target}
	for i, s := range devices {
		view, err := s.EcommerceQualityStatus(user, project.ID, target)
		if err != nil || view == nil || view.ReviewID != replay.ReviewID || view.DecisionRevision != 0 {
			t.Fatalf("could not read initial decision on device %d: %v", i, err)
		}
		decisions[i].ReviewID, decisions[i].ExpectedDecisionRevision = view.ReviewID, &view.DecisionRevision
	}
	decisions[0].Decision, decisions[0].Note = "approved", "核对原图后采用"
	decisions[1].Decision, decisions[1].Note = "rejected", "标签需进一步核对"
	type outcome struct {
		device int
		view   *EcommerceQualityView
		err    error
	}
	start := make(chan struct{})
	results := make(chan outcome, len(devices))
	for i, s := range devices {
		go func() {
			<-start
			view, err := s.DecideEcommerceQuality(user, project.ID, decisions[i])
			results <- outcome{i, view, err}
		}()
	}
	close(start)
	winner, loser := <-results, <-results
	if winner.err != nil {
		winner, loser = loser, winner
	}
	accepted := decisions[winner.device]
	if winner.err != nil || winner.view == nil || winner.view.DecisionRevision != 1 || winner.view.Decision != accepted.Decision {
		t.Fatalf("expected one committed decision: %v / %v", winner.err, loser.err)
	}
	assertConflict := func(err error) {
		t.Helper()
		var conflict *AppError
		if !errors.As(err, &conflict) || conflict.Status != 409 {
			t.Fatalf("stale decision must return a conflict, got %v", err)
		}
	}
	assertConflict(loser.err)
	_, err = devices[loser.device].DecideEcommerceQuality(user, project.ID, decisions[loser.device])
	assertConflict(err)
	again, err := devices[loser.device].DecideEcommerceQuality(user, project.ID, accepted)
	if err != nil || again == nil || again.DecisionRevision != 1 || again.Note != accepted.Note {
		t.Fatalf("identical decision replay created another revision: %v", err)
	}
	var history []model.EcommerceQualityDecision
	if err := db.Where("review_id = ?", replay.ReviewID).Find(&history).Error; err != nil || len(history) != 1 ||
		history[0].Revision != 1 || history[0].Decision != accepted.Decision || history[0].Note != accepted.Note {
		t.Fatalf("decision history must have only the winning revision: %d entries, %v", len(history), err)
	}
	latest, err := a.EcommerceQualityStatus(user, project.ID, target)
	if err != nil || latest == nil || latest.DecisionRevision != 1 || latest.Decision != accepted.Decision ||
		latest.Note != accepted.Note || latest.Report == nil || latest.Report.Verdict != "pass" {
		t.Fatalf("stale page overwrote a decision or changed the report: %+v %v", latest, err)
	}
}
