package app

import (
	"encoding/json"
	"errors"
	"strings"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// Payment and retries for video inspections must pass the business receipt.
// Leave ordinary script planning untouched, including legacy script drafts.
func (s *Service) guardEcommerceVideoQualityTask(userID string, req CreateTaskRequest, input map[string]any) error {
	meta, _ := input["metadata"].(map[string]any)
	_, marked := meta["ecommerceVideoReview"]
	if !marked && !req.ecommerceVideoQuality && !(meta["source"] == "ecommerce-agent" && strings.HasPrefix(stringValue(meta["nodeId"]), "video-review-")) {
		return nil
	}
	if !req.ecommerceVideoQuality || req.creationPrepare == nil || req.admission != nil || userID == "" || req.ProjectID == "" ||
		meta["ecommerceProjectId"] != req.ProjectID || meta["source"] != "ecommerce-agent" || meta["stage"] != "video-script" ||
		len(stringValue(meta["ecommerceVideoReview"])) != 64 || req.Type != "canvas_text" || req.Operation != "text" || input["mode"] != "text" ||
		input["agentRequests"] != nil || taskInputUsesWorkflowProvider(input) || isTextReplayTaskRequest(input) {
		return BadAuthRequest("请从商品视频检查入口确认本次费用")
	}
	return nil
}

func isEcommerceVideoQualityTask(task *model.Task) bool {
	if task == nil || task.Type != "canvas_text" {
		return false
	}
	var input struct {
		Metadata struct{ Source, Stage, EcommerceVideoReview string }
	}
	return json.Unmarshal([]byte(task.InputJSON), &input) == nil && input.Metadata.Source == "ecommerce-agent" && input.Metadata.Stage == "video-script" && input.Metadata.EcommerceVideoReview != ""
}

// An unconfirmed upstream submission or unreturned reservation must never be
// transformed into a new paid job by reloading the page or changing devices.
func canRequoteVideoQuality(repo *repository.Repository, row *model.EcommerceVideoQualityReview) (bool, error) {
	task, err := videoQualityTask(repo, row)
	if err != nil {
		return false, err
	}
	safe, err := mcpWorkRetryable(repo, task)
	if err != nil || !safe || task.TextDraft != "" || task.ResultJSON != "" || task.MediaRecoveryJSON != "" || isContentModerationFailure(task.Error) {
		return false, err
	}
	if task.ProviderCancelStatus == model.ProviderCancelStatusConfirmed {
		return true, nil
	}
	if task.StartedAt == nil {
		return task.ProviderRequestID == "" && task.MediaStage == "", nil
	}
	if task.BillingOrderID != "" {
		order, err := repo.BillingOrder(task.BillingOrderID)
		if err != nil {
			return false, err
		}
		if err := authorizeRetryBillingRelease(repo, task, order); err != nil {
			if errors.Is(err, repository.ErrTaskBillingReview) {
				return false, nil
			}
			return false, err
		}
		return true, nil
	}
	d := taskExecutionDiagnostic(task)
	return d != nil && !d.TaskSubmitted && d.SubmissionOutcome == "not_submitted" && task.ProviderRequestID == "", nil
}

func (s *Service) prepareVideoQuality(v *videoQualityInspection) (*ecommerceQualityProposal, error) {
	task, order, signature, err := s.prepareCreationTask(v.key.UserID, v.task)
	if err != nil {
		return nil, err
	}
	if !isEcommerceVideoQualityTask(task) || task.UserID != v.key.UserID || task.ProjectID != v.key.ProjectID || task.Status != model.TaskStatusQueued {
		return nil, creationConflict("成片检查的任务归属已变化")
	}
	var input struct {
		Config          struct{ ChannelID, Model string }
		ReferenceVideos []ecommerceQualityMedia
		ReferenceImages []ecommerceQualityMedia
	}
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		return nil, err
	}
	images, _ := v.task.Input["referenceImages"].([]any)
	if len(input.ReferenceVideos) != 1 || input.ReferenceVideos[0].id() != v.key.ResourceID || len(input.ReferenceImages) != len(images) {
		return nil, creationConflict("实际提交的成片或图片数量已变化")
	}
	for i, image := range input.ReferenceImages {
		ref, _ := images[i].(map[string]any)
		if "resource:"+image.id() != ref["storageKey"] {
			return nil, creationConflict("商品图版本或顺序已变化")
		}
	}
	cm, err := s.repo.ChannelModelByKey(input.Config.ChannelID, input.Config.Model)
	if err != nil {
		return nil, err
	}
	profile, err := normalizedChannelModelCapability(cm, s.protocolRegistry())
	if err != nil {
		return nil, err
	}
	if profile == nil || profile.Text == nil || profile.Text.References.MaxVideos < 1 || profile.Text.References.MaxImages < len(images) {
		return qualityNotSupported("当前渠道无法同时核对成片与必要商品图，请人工确认")
	}
	if order == nil {
		required, err := s.FeatureEnabled(FeatureCredits)
		if err != nil {
			return nil, err
		}
		if required {
			return nil, BadAuthRequest("无法取得成片检查费用，请重新核价")
		}
	} else if order.UserID != task.UserID || order.TaskID != task.ID || order.Capability != "text" || order.AmountMicrocredits < 0 || order.AmountMicrocredits > maxCreditBalanceMicrocredits ||
		(order.BillingMode != "fixed_request" && order.BillingMode != "token") {
		return nil, BadAuthRequest("当前模型不支持限额成片检查")
	}
	quote := creationQuoteFor(task, order, signature, time.Time{})
	hash := creationHash([]any{v.key.Fingerprint, quote.QuoteHash, task.Model, task.LogicalModelRevisionID, task.RouteID, task.InputJSON})
	return &ecommerceQualityProposal{task: task, order: order, signature: signature, hash: hash}, nil
}

func (s *Service) QuoteEcommerceVideoQuality(userID, projectID string, req EcommerceVideoQualityRequest) (*EcommerceVideoQualityView, error) {
	v, err := s.videoQualitySnapshot(userID, projectID, req)
	if err != nil {
		return nil, err
	}
	if v.unavailable != "" {
		return s.videoQualityView(v)
	}
	previous := v.row
	if previous != nil && previous.TaskID != "" {
		retry, err := canRequoteVideoQuality(s.repo, previous)
		if err != nil {
			return nil, err
		}
		if !retry {
			return s.videoQualityView(v)
		}
	}
	proposal, err := s.prepareVideoQuality(v)
	if err != nil {
		if latest, e := v.load(s.repo); e == nil && latest != nil && latest.TaskID != "" {
			v.row = latest
			return s.videoQualityView(v)
		}
		return nil, err
	}
	if proposal.unavailable != "" {
		return &EcommerceVideoQualityView{Status: "unavailable", Message: proposal.unavailable}, nil
	}
	quote := creationQuoteFor(proposal.task, proposal.order, proposal.signature, time.Now().UTC().Add(10*time.Minute))
	next := v.key
	next.ID, next.Attempt, next.QuoteKey, next.QuoteHash = newID(), 1, newID(), proposal.hash
	next.ExpiresAt, next.AmountMicrocredits, next.BillingMode, next.Quantity = quote.ExpiresAt, quote.AmountMicrocredits, quote.BillingMode, quote.Quantity
	err = v.mutate(s.repo, func(tx *repository.Repository, row *model.EcommerceVideoQualityReview) error {
		if row != nil {
			v.row = row
			if row.TaskID == "" && row.QuoteHash == proposal.hash && row.ExpiresAt.After(time.Now()) {
				return nil
			}
			if previous == nil || previous.ID != row.ID || previous.TaskID != row.TaskID || previous.QuoteKey != row.QuoteKey {
				return nil
			}
			if row.TaskID == "" {
				next.ID, next.Attempt = row.ID, row.Attempt
				if err := tx.UpdateEcommerceVideoQualityReview(row, &next); err != nil {
					return err
				}
				v.row = &next
				return nil
			}
			safe, err := canRequoteVideoQuality(tx, row)
			if err != nil || !safe {
				return err
			}
			next.Attempt = row.Attempt + 1
		} else if previous != nil {
			return repository.ErrEcommerceRoundConflict
		}
		if err := tx.InsertEcommerceVideoQualityReview(&next); err != nil {
			return err
		}
		v.row = &next
		return nil
	})
	if err != nil {
		if latest, e := v.load(s.repo); e == nil && latest != nil && (latest.QuoteHash == proposal.hash || latest.TaskID != "") {
			v.row = latest
			return s.videoQualityView(v)
		}
		return nil, err
	}
	return s.videoQualityView(v)
}

func (s *Service) SubmitEcommerceVideoQuality(userID, projectID string, req EcommerceVideoQualityRequest) (*EcommerceVideoQualityView, error) {
	if req.QuoteKey == "" || req.MaxChargeMicrocredits == nil || *req.MaxChargeMicrocredits < 0 {
		return nil, BadAuthRequest("请先确认成片检查的报价和费用上限")
	}
	v, err := s.videoQualitySnapshot(userID, projectID, req)
	if err != nil {
		return nil, err
	}
	row := v.row
	if row == nil || row.QuoteKey != req.QuoteKey || row.AmountMicrocredits != *req.MaxChargeMicrocredits {
		return nil, creationConflict("成片、商品版本或报价已变化，请重新确认")
	}
	if row.TaskID != "" {
		return s.videoQualityView(v)
	}
	if !row.ExpiresAt.After(time.Now()) {
		return nil, creationConflict("成片检查报价已过期")
	}
	replay := func(failure error) (*EcommerceVideoQualityView, error) {
		if saved, e := v.load(s.repo); e == nil && saved != nil && saved.ID == row.ID && saved.QuoteKey == row.QuoteKey && saved.TaskID != "" {
			v.row = saved
			return s.videoQualityView(v)
		}
		return nil, failure
	}
	proposal, err := s.prepareVideoQuality(v)
	if err != nil {
		return replay(err)
	}
	if proposal.task == nil || proposal.hash != row.QuoteHash {
		return replay(creationConflict("成片检查模型或价格变化，请重新确认"))
	}
	task, order := proposal.task, proposal.order
	task.SubmissionHash = row.Fingerprint
	if order != nil {
		if order.AmountMicrocredits != row.AmountMicrocredits {
			return nil, creationConflict("检查费用已变化，请重新核价")
		}
		order.ChargeLimitSet, order.ChargeLimitMicrocredits = true, row.AmountMicrocredits
		task.BillingOrderID, task.AuthorizedChargeMicrocredits = order.ID, row.AmountMicrocredits
	}
	var input map[string]any
	if err = json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		return nil, err
	}
	if err = s.protectTaskSecrets(input); err != nil {
		return nil, err
	}
	encoded, err := json.Marshal(input)
	if err != nil {
		return nil, err
	}
	task.InputJSON = string(encoded)
	policy, err := s.RuntimePolicy()
	if err != nil {
		return nil, err
	}
	created := false
	s.storageMu.Lock()
	err = v.mutate(s.repo, func(tx *repository.Repository, current *model.EcommerceVideoQualityReview) error {
		if current == nil || current.ID != row.ID || current.QuoteKey != req.QuoteKey || current.QuoteHash != proposal.hash {
			return repository.ErrEcommerceRoundConflict
		}
		if current.TaskID != "" {
			v.row = current
			return nil
		}
		if !current.ExpiresAt.After(time.Now()) {
			return creationConflict("报价已过期，请重新确认")
		}
		if err := requireStoredFileCapacityWhileLocked(tx, userID, task.Type, policy); err != nil {
			return err
		}
		if err := checkCreationPriceSignature(tx, task, proposal.signature); err != nil {
			return err
		}
		next := *current
		next.TaskID = task.ID
		if err := tx.UpdateEcommerceVideoQualityReview(current, &next); err != nil {
			return err
		}
		if err := s.bindProductionTask(tx, task, order, "ecommerce", current.ID); err != nil {
			return err
		}
		if err := createTaskWithStorageQuotaRepository(tx, task, order, policy); err != nil {
			return err
		}
		v.row, created = &next, true
		return nil
	})
	if err == nil && created {
		s.recordTaskStorageDeltaLocked(userID, 1, int64(len(task.Prompt)+len(task.InputJSON)+len(task.Error)))
	}
	s.storageMu.Unlock()
	if err != nil {
		return replay(err)
	}
	if created {
		s.wakeTaskDispatcher()
		s.recordActivity(userID, "task", 1)
	}
	return s.videoQualityView(v)
}
