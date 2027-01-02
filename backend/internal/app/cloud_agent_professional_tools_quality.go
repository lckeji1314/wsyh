package app

import (
	"encoding/json"
	"fmt"
	"time"

	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// This is only persisted inside the private approval checkpoint. Never give
// the quote key to a model or accept it as a tool argument.
type agentProfessionalQuote struct {
	Key                string `json:"key"`
	ReviewID           string `json:"reviewId"`
	Fingerprint        string `json:"fingerprint"`
	AmountMicrocredits int64  `json:"amountMicrocredits"`
	ExpiresAtUnix      int64  `json:"expiresAtUnix"`
}

func (b professionalBinding) qualityRequest(mode string) (EcommerceQualityRequest, error) {
	src := b.source
	if mode == "" {
		mode = "standard"
	}
	if src.Type != "ecommerce" || src.VariantID == "" || src.ResourceID == "" || src.TaskID == "" || src.OutputIndex == nil || src.SelectionRevision == nil || src.SourceResourceID == "" || (mode != "standard" && mode != "deep") {
		return EcommerceQualityRequest{}, BadAuthRequest("请先绑定当前商品的具体图位和输出版本")
	}
	return EcommerceQualityRequest{RoundID: src.RoundID, ImageID: src.VariantID, TaskID: src.TaskID, OutputIndex: *src.OutputIndex, SourceResourceID: src.SourceResourceID, DeliverableID: src.DeliverableID, SelectionRevision: src.SelectionRevision, Mode: mode, agentCheck: true}, nil
}

func addProfessionalQualityResult(out map[string]any, view *EcommerceQualityView) {
	out["qualityTaskId"], out["reviewId"], out["qualityStatus"] = view.TaskID, view.ReviewID, view.Status
	out["qualityActualMicrocredits"] = nil
	if view.settledMicrocredits != nil && *view.settledMicrocredits >= 0 {
		out["qualityActualMicrocredits"] = *view.settledMicrocredits
	} else if view.ActualMicrocredits != nil && *view.ActualMicrocredits == 0 {
		// Explicit refunds and completed free tasks have a known cost of zero.
		out["qualityActualMicrocredits"] = int64(0)
	}
	out["qualityVerified"] = false
	if view.Report != nil {
		out["qualityVerdict"] = view.Report.Verdict
		out["qualitySummary"] = professionalText(view.Report.Summary)
		out["qualityVerified"] = view.TaskID != "" && view.Status == string(model.TaskStatusSucceeded) && view.Report.Verdict == "pass"
		findings := make([]map[string]string, 0, len(view.Report.Checks))
		for _, c := range view.Report.Checks {
			if len(findings) == 12 {
				break
			}
			findings = append(findings, map[string]string{"code": c.Code, "verdict": c.Verdict, "description": professionalText(c.Description)})
		}
		out["checks"] = findings
	}
	if view.Decision != "" {
		out["humanDecision"] = view.Decision
	}
	if view.Message != "" {
		out["qualityMessage"] = professionalText(view.Message)
	}
}

func professionalQualityReceipt(b professionalBinding, index int, view *EcommerceQualityView) map[string]any {
	result := b.summary(index)
	addProfessionalQualityResult(result, view)
	result["status"] = view.Status
	// The delivery's source task is separate from the quality order. Queued
	// inspection is not proof of quality, and a manual decision is independent.
	result["verified"] = result["qualityVerified"]
	return result
}

// Direct preview/write have no access to the frozen source or the private
// authorization. Only the dedicated approval and outer transaction paths work.
func previewCloudAgentProfessionalQuality(_ *repository.Repository, _, _ string, _ cloudAgentCall) (cloudAgentApprovalPreview, error) {
	return cloudAgentApprovalPreview{}, Forbidden("商品质检须在当前会话核对商品和报价")
}
func cloudAgentProfessionalWriteAdapter(_ *repository.Repository, _, _ string, _ cloudAgentCall, _ RuntimePolicySetting, _ ...cloudAgentMutationRecorder) (any, error) {
	return nil, Forbidden("商品质检必须经过独立审批及原订单准入")
}

func (s *Service) requestProfessionalQualityApproval(run *model.CloudAgentExecution, state *cloudAgentRuntime, call cloudAgentCall) error {
	// Quote through the domain service outside the Agent write transaction.
	// Never turn an already accepted, failed, or uncertain task into a retry.
	finish := func(value any, err error) error {
		return s.runnerRepo(state).MutateCloudAgent(run.UserID, run.ID, run.Revision, func(current *model.CloudAgentExecution, tx *repository.Repository) error {
			s.observeAgentDelivery(tx, current, state, call, value, err)
			cloudAgentRecordToolResult(current, state, call, value, err)
			return cloudAgentSave(current, state)
		})
	}
	if call.Function.Name != agenttool.EcommerceQualityCheck || !cloudAgentToolAllowed(state.Request, call.Function.Name) || state.Approval != nil {
		return finish(nil, Forbidden("本轮没有新的商品质检授权"))
	}
	args, err := parseAgentProfessionalArgs(call)
	if err != nil {
		return finish(nil, err)
	}
	b, err := s.boundProfessionalSource(run.UserID, state.Request, *args.SourceIndex, call.Function.Name)
	if err != nil {
		return finish(nil, err)
	}
	request, err := b.qualityRequest(args.Mode)
	if err != nil {
		return finish(nil, err)
	}
	quote, err := s.QuoteEcommerceQuality(run.UserID, b.source.ID, request)
	if err != nil {
		return finish(nil, err)
	}
	if quote.TaskID != "" || quote.Status == "unavailable" {
		return finish(professionalQualityReceipt(b, *args.SourceIndex, quote), nil)
	}
	if quote.Status != "quoted" || quote.QuoteKey == "" || quote.ReviewID == "" || quote.ExpiresAt == nil ||
		!quote.ExpiresAt.After(time.Now()) || quote.AmountMicrocredits == nil || *quote.AmountMicrocredits < 0 {
		return finish(nil, creationConflict("商品质检报价未就绪，请重新核对"))
	}
	left, err := cloudAgentBudgetRemaining(s.repo, run.UserID, run.ID, state, "")
	if err != nil {
		return finish(nil, err)
	}
	if left < *quote.AmountMicrocredits {
		return finish(nil, BadAuthRequest("本轮剩余积分不足，商品检查未提交"))
	}
	src := b.source
	amount := *quote.AmountMicrocredits
	mode := "标准"
	if args.Mode == "deep" {
		mode = "深度"
	}
	target := fmt.Sprintf("商品 %s，款式 %s，图位 %s，第 %d 张", src.ID, firstNonEmpty(src.SubID, "无独立款式"), src.VariantID, *src.OutputIndex+1)
	if src.DeliverableID != "" {
		target += fmt.Sprintf("，排版成品 %s（版本 %d）", src.DeliverableID, src.DeliverableVersion)
	}
	summary := fmt.Sprintf("%s检查，费用上限 %.6f 积分，报价有效至 %s。将使用 %d 张已选图片。%s。", mode, float64(amount)/float64(CreditScale), quote.ExpiresAt.UTC().Format(time.RFC3339), len(quote.Inputs), target)
	preview := cloudAgentApprovalPreview{
		Kind: "ecommerce_quality", Title: "商品一致性检查", Description: summary,
		Items: []cloudAgentApprovalPreviewItem{{Operation: call.Function.Name, NodeTitle: target, NodeTypeLabel: "商品作品", Summary: summary, Details: []string{"检查结果不会自动替代人工复核或采用决定"}}},
	}
	proof := &agentProfessionalQuote{Key: quote.QuoteKey, ReviewID: quote.ReviewID, Fingerprint: creationHash([]any{src, request.Mode}), AmountMicrocredits: amount, ExpiresAtUnix: quote.ExpiresAt.Unix()}
	return s.runnerRepo(state).MutateCloudAgent(run.UserID, run.ID, run.Revision, func(current *model.CloudAgentExecution, _ *repository.Repository) error {
		id := fmt.Sprintf("%s-%d-%d", run.ID, state.Step, state.CallIndex)
		state.Approval = &cloudAgentApproval{ID: id, Call: call, CallHash: cloudAgentApprovalCallHash(call), Preview: preview, ModelName: quote.Model, ProfessionalQuality: proof}
		state.PiResumePrompt = ""
		current.Status = "waiting_approval"
		state.event(run.ID, "approval_requested", map[string]any{"approvalId": id, "callId": call.ID, "toolName": call.Function.Name, "arguments": json.RawMessage(call.Function.Arguments), "modelName": quote.Model, "preview": preview, "text": summary})
		return cloudAgentSave(current, state)
	})
}

func approvedProfessionalCheck(state *cloudAgentRuntime, call cloudAgentCall) bool {
	approval := state.Approval
	return approval != nil && approval.ProfessionalQuality != nil && approval.ID != "" && approval.Decision == "approve" &&
		state.Decisions[approval.ID] == "approve" && approval.Call.ID == call.ID && approval.Call.Function.Name == agenttool.EcommerceQualityCheck &&
		approval.CallHash == cloudAgentApprovalCallHash(call) && state.CallIndex >= 0 && state.CallIndex < len(state.Calls) &&
		state.Calls[state.CallIndex].ID == call.ID && cloudAgentApprovalCallHash(state.Calls[state.CallIndex]) == approval.CallHash
}

func (s *Service) submitProfessionalQuality(userID string, state *cloudAgentRuntime, call cloudAgentCall, args agentProfessionalArgs) (any, error) {
	if state.RuntimeRunID == "" || !approvedProfessionalCheck(state, call) {
		return nil, Forbidden("缺少当前商品质检审批")
	}
	b, err := s.boundProfessionalSource(userID, state.Request, *args.SourceIndex, call.Function.Name)
	if err != nil {
		return nil, err
	}
	request, err := b.qualityRequest(args.Mode)
	if err != nil {
		return nil, err
	}
	proof := state.Approval.ProfessionalQuality
	if proof.Key == "" || proof.Fingerprint != creationHash([]any{b.source, request.Mode}) {
		return nil, creationConflict("商品检查依据与审批不一致")
	}
	request.QuoteKey = proof.Key
	run, err := s.repo.CloudAgent(userID, state.RuntimeRunID)
	if err != nil {
		return nil, err
	}
	request.agentAdmission = func(tx *repository.Repository, task *model.Task, order *model.BillingOrder) error {
		if task.UserID != userID || task.ProjectID != b.source.ID || (order == nil && proof.AmountMicrocredits != 0) ||
			(order != nil && (order.TaskID != task.ID || order.AmountMicrocredits != proof.AmountMicrocredits)) {
			return creationConflict("商品检查费用或归属已变化")
		}
		tx = tx.WithCloudAgentRunnerContext(state.runnerCtx)
		if err := tx.CheckCloudAgentRunner(userID, run.ID); err != nil {
			return err
		}
		if err := cloudAgentCheckBudgetAdmission(tx, run, state, order); err != nil {
			return err
		}
		current, err := tx.CloudAgent(userID, run.ID)
		if err != nil {
			return err
		}
		saved, err := cloudAgentDecode(current)
		if err != nil {
			return err
		}
		if current.Status != "running" || current.CleanupPending || len(saved.PendingInterjections) > 0 ||
			!approvedProfessionalCheck(&saved, call) || saved.Approval.ID != state.Approval.ID || *saved.Approval.ProfessionalQuality != *proof {
			return creationConflict("本轮审批已变化，未提交商品检查")
		}
		task.AgentRunID, task.ApprovalID = run.ID, saved.Approval.ID
		// Only a newly created task receives this private binding. A receipt
		// reused from the shop, another run, or the queue keeps its owner.
		var input map[string]json.RawMessage
		if json.Unmarshal([]byte(task.InputJSON), &input) != nil || input == nil {
			return BadAuthRequest("商品检查任务缺少请求内容")
		}
		link, err := json.Marshal(professionalTaskBinding{Index: *args.SourceIndex, Mode: request.Mode, ReviewID: proof.ReviewID, SourceVersion: b.source.Version, Amount: proof.AmountMicrocredits})
		if err != nil {
			return err
		}
		input["professionalCheck"] = link
		raw, err := json.Marshal(input)
		if err != nil {
			return err
		}
		task.InputJSON = string(raw)
		return nil
	}
	view, err := s.SubmitEcommerceQuality(userID, b.source.ID, request)
	if err != nil {
		return nil, err
	}
	if view.ReviewID != proof.ReviewID || view.TaskID == "" {
		return nil, creationConflict("请核对原商品检查任务及订单")
	}
	return professionalQualityReceipt(b, *args.SourceIndex, view), nil
}

type professionalTaskBinding struct {
	Index         int    `json:"index"`
	Mode          string `json:"mode"`
	ReviewID      string `json:"reviewId"`
	SourceVersion string `json:"sourceVersion"`
	Amount        int64  `json:"amount"`
}

// A queued review can outlive both the approval UI and the original article.
// Dispatch may inspect the old evidence, never buy a new quote or replace it.
func (s *Service) checkProfessionalQualityDispatch(task *model.Task) error {
	stale := creationConflict("商品检查授权或作品版本已变化，请重新核对")
	var input struct {
		Link *professionalTaskBinding `json:"professionalCheck"`
	}
	if task == nil || task.AgentRunID == "" || task.ApprovalID == "" || !isEcommerceQualityTask(task) ||
		json.Unmarshal([]byte(task.InputJSON), &input) != nil || input.Link == nil {
		return stale
	}
	link := input.Link
	if link.Amount < 0 || link.Amount != task.AuthorizedChargeMicrocredits || link.ReviewID == "" || link.SourceVersion == "" {
		return stale
	}
	if err := s.RequireSkillAccess(task.UserID); err != nil {
		return err
	}
	run, err := s.repo.CloudAgent(task.UserID, task.AgentRunID)
	if err != nil {
		return err
	}
	if run.CleanupPending || run.Status != "completed" && cloudAgentRunTerminal(run.Status) {
		return stale
	}
	state, err := cloudAgentDecode(run)
	if err != nil {
		return err
	}
	if state.Decisions[task.ApprovalID] != "approve" || !cloudAgentToolAllowed(state.Request, agenttool.EcommerceQualityCheck) {
		return stale
	}
	b, err := s.boundProfessionalSource(task.UserID, state.Request, link.Index, agenttool.EcommerceQualityCheck)
	if err != nil {
		return err
	}
	if b.source.ID != task.ProjectID || b.source.Version != link.SourceVersion {
		return stale
	}
	request, err := b.qualityRequest(link.Mode)
	if err != nil {
		return err
	}
	view, err := s.EcommerceQualityStatus(task.UserID, task.ProjectID, request)
	if err != nil {
		return err
	}
	if view.ReviewID != link.ReviewID || view.TaskID != task.ID || view.AmountMicrocredits == nil || *view.AmountMicrocredits != link.Amount {
		return stale
	}
	remaining, err := s.cloudAgentDispatchBudget(run, &state, task.ID)
	if err != nil {
		return err
	}
	if remaining < link.Amount {
		return BadAuthRequest("剩余预算不足，商品检查未派发")
	}
	return nil
}

func (s *Service) professionalQualityUnsent(task *model.Task) (bool, error) {
	if task == nil || task.AgentRunID == "" || task.ApprovalID == "" || !isEcommerceQualityTask(task) ||
		(task.Status != model.TaskStatusQueued && task.Status != model.TaskStatusRunning) ||
		task.ProviderRequestID != "" || task.PollStage == "accepted" || task.PollStage == "poll" {
		return false, nil
	}
	attempts, err := s.repo.RouteAttempts(task.ID, task.RouteRun)
	if err != nil {
		return false, err
	}
	return !routeAttemptsIncludeSubmission(attempts) && !legacyConservativeSubmission(task, attempts), nil
}

func (s *Service) professionalQualityCleanup(run *model.CloudAgentExecution) (map[string]string, error) {
	rows, err := s.repo.CloudAgentBudgetRecords(run.UserID, []string{run.ID}, nil, false)
	if err != nil {
		return nil, err
	}
	ids := map[string]string{}
	for _, t := range rows.Tasks {
		if t.AgentRunID != run.ID || t.ApprovalID == "" || t.Type != "canvas_text" || t.Operation != "text" ||
			(t.Status != model.TaskStatusQueued && t.Status != model.TaskStatusRunning) {
			continue
		}
		task, err := s.repo.TaskForUser(run.UserID, t.ID)
		if err != nil {
			return nil, err
		}
		unsent, err := s.professionalQualityUnsent(task)
		if err != nil {
			return nil, err
		}
		if unsent && task.AgentRunID == run.ID && task.ApprovalID == t.ApprovalID {
			ids[t.ID] = task.ApprovalID
		}
	}
	return ids, nil
}
