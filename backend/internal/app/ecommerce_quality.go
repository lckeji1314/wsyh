package app

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type EcommerceQualityRequest struct {
	SourceResourceID         string `json:"sourceResourceId,omitempty"`
	SelectionRevision        *int64 `json:"selectionRevision,omitempty"`
	ExpectedDecisionRevision *int64 `json:"expectedDecisionRevision,omitempty"`
	queueAdmission           func(*repository.Repository, string) error
	RoundID                  string `json:"roundId,omitempty"`
	ImageID                  string `json:"imageId"`
	TaskID                   string `json:"taskId"`
	OutputIndex              int    `json:"outputIndex,omitempty"`
	DeliverableID            string `json:"deliverableId,omitempty"`
	Mode                     string `json:"mode,omitempty"`
	QuoteKey                 string `json:"quoteKey,omitempty"`
	ReviewID                 string `json:"reviewId,omitempty"`
	Decision                 string `json:"decision,omitempty"`
	Note                     string `json:"note,omitempty"`
	// Agent admission never bypasses the existing per-user request limit.
	agentAdmission func(*repository.Repository, *model.Task, *model.BillingOrder) error
	agentCheck     bool
}
type EcommerceQualityInput struct {
	ResourceID string `json:"resourceId"`
	Role       string `json:"role"`
	Label      string `json:"label"`
}
type EcommerceQualityView struct {
	DecisionRevision   int64                   `json:"decisionRevision"`
	ReviewID           string                  `json:"reviewId,omitempty"`
	TaskID             string                  `json:"taskId,omitempty"`
	Status             string                  `json:"status"`
	Message            string                  `json:"message,omitempty"`
	QuoteKey           string                  `json:"quoteKey,omitempty"`
	ExpiresAt          *time.Time              `json:"expiresAt,omitempty"`
	AmountMicrocredits *int64                  `json:"amountMicrocredits,omitempty"`
	Estimated          bool                    `json:"estimated"`
	ActualMicrocredits *int64                  `json:"actualMicrocredits,omitempty"`
	ElapsedMs          int64                   `json:"elapsedMs,omitempty"`
	Model              string                  `json:"model,omitempty"`
	Inputs             []EcommerceQualityInput `json:"inputs"`
	Report             *EcommerceQualityReport `json:"report,omitempty"`
	Decision           string                  `json:"decision,omitempty"`
	Note               string                  `json:"note,omitempty"`
	// Private projection for Agent receipts. The shop's public fields stay
	// unchanged; its quoted amount may exceed the final token settlement.
	settledMicrocredits *int64
}

type ecommerceInspection struct {
	source *ecommerceQualitySource
	key    model.EcommerceQualityReview
	row    *model.EcommerceQualityReview
	media  map[string]model.Resource
}

// Keep the immutable evidence separate from delivery sorting, quote validity,
// project autosaves and unrelated edits. A changed role, view, SKU, reference,
// target ratio, copy, task or final composition always renews the check.
func (s *Service) ecommerceInspection(userID, projectID string, req EcommerceQualityRequest) (*ecommerceInspection, error) {
	if req.Mode == "" {
		req.Mode = "standard"
	}
	if req.Mode != "standard" && req.Mode != "deep" {
		return nil, BadAuthRequest("请选择标准检查或深度检查")
	}
	src, err := s.ecommerceQualitySnapshot(userID, projectID, req)
	if err != nil {
		return nil, err
	}
	ids := make([]string, 0, len(src.Inputs))
	for _, input := range src.Inputs {
		ids = append(ids, input.ResourceID)
	}
	resources, err := s.repo.ResourcesForUserIDs(userID, ids)
	if err != nil {
		return nil, err
	}
	media := make(map[string]model.Resource, len(resources))
	for _, resource := range resources {
		media[resource.ID] = resource
	}
	versions := make([]any, 0, len(ids))
	for _, id := range ids {
		res, ok := media[id]
		if !ok || res.Kind != "image" || res.Status != model.ResourceStatusReady {
			return nil, BadAuthRequest("检查所需的图片不存在、不可用或不属于当前账号")
		}
		versions = append(versions, []any{res.ID, res.ObjectID, res.ContentSHA256, res.ETag, res.Size, res.MimeType, res.Width, res.Height})
	}
	// A manual retry can retain the task ID, and an administrator can switch the
	// recognition model without editing this product. Neither should inherit a verdict.
	setting, err := s.EcommerceAgentSetting()
	if err != nil {
		return nil, err
	}
	ref := setting.visionRef()
	var revision string
	if ref.LogicalModelID != "" {
		logical, lookupErr := s.repo.LogicalModel(ref.LogicalModelID)
		if lookupErr != nil {
			return nil, lookupErr
		}
		revision = logical.ActiveRevisionID
	}
	digest := creationHash([]any{"ecommerce-identity-v1", src.RouteRun, ref, revision, setting.VisionThinkingLevel, userID, projectID, req.ImageID, req.TaskID, req.OutputIndex, req.DeliverableID, req.Mode, src.SkuID, src.Ratio, src.Facts, src.Inputs, versions, src.Reason})
	key := model.EcommerceQualityReview{SelectionRevision: src.SelectionRevision, UserID: userID, ProjectID: projectID, SourceTaskID: req.TaskID, ImageID: req.ImageID, OutputIndex: req.OutputIndex, DeliverableID: req.DeliverableID, RoundID: src.RoundID, WasActive: src.RoundVersion == 0, Mode: req.Mode, EvidenceHash: digest, Fingerprint: creationHash([]string{digest, src.RoundID})}
	row, err := s.repo.EcommerceQualityLookup(&key, src.RoundOrdinal, src.ArchivedAt)
	if err != nil {
		return nil, err
	}
	return &ecommerceInspection{source: src, key: key, row: row, media: media}, nil
}

func (s *Service) mutateEcommerceQuality(check *ecommerceInspection, fn func(*repository.Repository, *model.EcommerceQualityReview) error) error {
	err := s.repo.WithEcommerceQualitySource(&check.key, check.source.Revision, check.source.RoundVersion, func(tx *repository.Repository) error {
		key := &check.key
		task, err := tx.TaskForUser(key.UserID, key.SourceTaskID)
		if err != nil || task.ProjectID != key.ProjectID || task.Type != "canvas_image" || task.Status != model.TaskStatusSucceeded || task.RouteRun != check.source.RouteRun {
			return repository.ErrEcommerceRoundConflict
		}
		if err := s.verifyEcommerceQualityDelivery(tx, key.UserID, key.ProjectID, key.RoundID, key.ImageID, task, key.OutputIndex, check.source.SourceResourceID, key.DeliverableID, &key.SelectionRevision); err != nil {
			return err
		}
		current, err := tx.EcommerceQualityLookup(&check.key, check.source.RoundOrdinal, check.source.ArchivedAt)
		if err != nil {
			return err
		}
		return fn(tx, current)
	})
	if errors.Is(err, repository.ErrEcommerceRoundConflict) {
		return creationConflict("商品或检查记录已变化，请刷新后重试")
	}
	return creationError(err)
}

func (s *Service) EcommerceQualityStatus(userID, projectID string, req EcommerceQualityRequest) (*EcommerceQualityView, error) {
	check, err := s.ecommerceInspection(userID, projectID, req)
	if err != nil {
		return nil, err
	}
	return s.ecommerceQualityView(check)
}

func (s *Service) ecommerceQualityView(check *ecommerceInspection) (*EcommerceQualityView, error) {
	row := check.row
	view := &EcommerceQualityView{Status: "idle", Inputs: check.source.Inputs}
	if row == nil {
		return view, nil
	}
	view.DecisionRevision = row.DecisionRevision
	view.ReviewID, view.TaskID, view.Model, view.Decision, view.Note = row.ID, row.TaskID, row.Model, row.Decision, row.Note
	if row.Unavailable != "" {
		view.Status, view.Message = "unavailable", row.Unavailable
		view.Report = &EcommerceQualityReport{Verdict: "unknown", Summary: row.Unavailable, Checks: []EcommerceQualityCheck{}}
		return view, nil
	}
	view.AmountMicrocredits, view.Estimated = &row.AmountMicrocredits, row.Estimated
	if row.TaskID == "" {
		if row.SelectionRevision == check.key.SelectionRevision && row.ExpiresAt != nil && row.ExpiresAt.After(time.Now()) && row.QuoteKey != "" {
			view.Status, view.QuoteKey, view.ExpiresAt = "quoted", row.QuoteKey, row.ExpiresAt
		} else {
			view.Message = "报价已过期，请重新获取报价"
		}
		return view, nil
	}
	task, err := s.ecommerceQualityTask(row)
	if err != nil {
		return nil, err
	}
	view.Status = string(task.Status)
	if task.CompletedAt != nil && task.StartedAt != nil {
		view.ElapsedMs = max(0, task.CompletedAt.Sub(*task.StartedAt).Milliseconds())
	}
	if task.BillingOrderID != "" {
		order, err := s.repo.BillingOrder(task.BillingOrderID)
		if err != nil {
			return nil, err
		}
		if order.UserID != row.UserID || order.TaskID != task.ID {
			return nil, BadAuthRequest("检查任务费用归属不一致")
		}
		switch order.Status {
		case model.BillingStatusSettled:
			view.ActualMicrocredits = &order.AmountMicrocredits
			view.settledMicrocredits = &order.ActualAmountMicrocredits
		case model.BillingStatusRefunded:
			view.ActualMicrocredits = new(int64)
		}
	} else if task.CompletedAt != nil {
		view.ActualMicrocredits = new(int64)
	}
	switch task.Status {
	case model.TaskStatusSucceeded:
		report := ecommerceTaskQualityReport(task, check.source.Inputs)
		view.Report = &report
	case model.TaskStatusFailed:
		view.Message = "检查失败，请核对费用和任务记录后再重新报价"
	case model.TaskStatusCancelled:
		view.Message = "检查已取消"
	}
	return view, nil
}

func ecommerceTaskQualityReport(task *model.Task, inputs []EcommerceQualityInput) EcommerceQualityReport {
	var result struct{ Text string }
	if json.Unmarshal([]byte(task.ResultJSON), &result) != nil {
		result.Text = ""
	}
	return parseEcommerceQualityReport(result.Text, inputs)
}

type ecommerceInspectionReceipt struct {
	ReviewID string                  `json:"reviewId"`
	SkuID    string                  `json:"skuId"`
	Inputs   []EcommerceQualityInput `json:"inputs"`
}

// 保存成功态时会裁掉任务私有输入，原始引用只在本次执行期间保留。
func (s *Service) observeEcommerceInspection(ctx context.Context, task *model.Task, raw string) {
	var input struct {
		EcommerceInspection ecommerceInspectionReceipt
		ReferenceImages     []ecommerceQualityMedia
	}
	if json.Unmarshal([]byte(raw), &input) != nil {
		return
	}
	check := input.EcommerceInspection
	if check.ReviewID == "" || len(check.Inputs) < 2 || len(check.Inputs) != len(input.ReferenceImages) {
		return
	}
	for i, ref := range input.ReferenceImages {
		if ref.id() == "" || ref.id() != check.Inputs[i].ResourceID {
			return
		}
	}
	row, err := s.repo.WithContext(ctx).EcommerceQueueReview(task.UserID, task.ProjectID, check.ReviewID)
	if err != nil || row.TaskID != task.ID || row.EvidenceHash == "" || row.EvidenceHash != task.SubmissionHash {
		return
	}
	// 检查深度可以改变，轮次、款式、图位、交付版本和比对依据必须一致。
	scope := creationHash([]any{row.RoundID, row.ImageID, check.SkuID, row.SourceTaskID, row.OutputIndex, row.DeliverableID, row.SelectionRevision, check.Inputs})
	signal := qualitySignal{
		Source: "ecommerce", UserID: row.UserID, ProjectID: row.ProjectID, RefType: "ecommerce_image", RefID: scope,
		EventID: task.ID, EvidenceRefID: task.ID, ObservedAt: *task.CompletedAt,
	}
	switch task.Status {
	case model.TaskStatusFailed:
		signal.Code, signal.Severity, signal.Summary = "inspection_failed", "error", "商品成图检查任务失败，请核对原任务及费用。"
	case model.TaskStatusSucceeded:
		switch ecommerceTaskQualityReport(task, check.Inputs).Verdict {
		case "mismatch":
			signal.Code, signal.Severity, signal.Summary = "mismatch", "error", "商品成图与实物依据存在明确差异，请核对检查记录。"
		case "risk":
			signal.Code, signal.Severity, signal.Summary = "risk", "warning", "商品成图存在一致性疑点，请人工复核。"
		case "pass":
			signal.Clean = true
		default:
			return
		}
	default:
		return
	}
	s.observeQuality(ctx, signal)
}

func (s *Service) ecommerceQualityTask(row *model.EcommerceQualityReview) (*model.Task, error) {
	task, err := s.repo.TaskForUser(row.UserID, row.TaskID)
	if err != nil {
		return nil, wrapEcommerceNotFound(err)
	}
	if task.ProjectID != row.ProjectID || !isEcommerceQualityTask(task) || task.SubmissionHash != row.EvidenceHash {
		return nil, BadAuthRequest("质检任务与作品版本不一致")
	}
	return task, nil
}

func (s *Service) DecideEcommerceQuality(userID, projectID string, req EcommerceQualityRequest) (*EcommerceQualityView, error) {
	req.Note = strings.TrimSpace(req.Note)
	if req.ExpectedDecisionRevision == nil || *req.ExpectedDecisionRevision < 0 || req.ReviewID == "" || (req.Decision != "approved" && req.Decision != "rejected" && req.Decision != "pending") || utf8.RuneCountInString(req.Note) > 500 {
		return nil, BadAuthRequest("请先读取最新检查记录和决定版本，确认人工结论，备注最多 500 字")
	}
	check, err := s.ecommerceInspection(userID, projectID, req)
	if err != nil {
		return nil, err
	}
	if check.row == nil || check.row.ID != req.ReviewID {
		return nil, creationConflict("检查依据已变化，请重新核对作品")
	}
	view, err := s.ecommerceQualityView(check)
	if err != nil {
		return nil, err
	}
	if view.Status != "succeeded" && view.Status != "unavailable" {
		return nil, BadAuthRequest("请先完成本次检查")
	}
	err = s.mutateEcommerceQuality(check, func(tx *repository.Repository, current *model.EcommerceQualityReview) error {
		if current == nil || current.ID != req.ReviewID || current.TaskID != check.row.TaskID {
			return repository.ErrEcommerceRoundConflict
		}
		expected := *req.ExpectedDecisionRevision
		// Only the immediately preceding identical operation can be a lost
		// receipt. A stale A → B → A write is still a conflict.
		if current.Decision == req.Decision && current.Note == req.Note &&
			(expected == current.DecisionRevision || (current.DecisionRevision > 0 && expected == current.DecisionRevision-1)) {
			check.row = current
			return nil
		}
		if current.DecisionRevision != expected {
			return creationConflict("其他设备已更新人工决定，请重新读取后核对")
		}
		next := *current
		now := time.Now().UTC()
		next.DecisionRevision++
		next.Decision, next.Note, next.DecidedAt = req.Decision, req.Note, &now
		if err := tx.SaveEcommerceQualityDecision(current, &next); err != nil {
			return err
		}
		check.row = &next
		return nil
	})
	if err != nil {
		return nil, err
	}
	view.Decision, view.Note, view.DecisionRevision = check.row.Decision, check.row.Note, check.row.DecisionRevision
	return view, nil
}
