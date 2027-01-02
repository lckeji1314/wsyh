package app

import (
	"encoding/json"
	"errors"
	"math"
	"strconv"
	"strings"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
)

type dramaVoiceLineQuote struct {
	OperationID        string `json:"operationId"`
	AmountMicrocredits int64  `json:"amountMicrocredits"`
}

type DramaVoiceBatchQuote struct {
	QuoteRevision     string                `json:"quoteRevision"`
	TotalMicrocredits int64                 `json:"totalMicrocredits"`
	Lines             []dramaVoiceLineQuote `json:"lines"`
}

func validateDramaVoiceInput(projectID, episodeID string, in DramaVoiceBatchInput) (string, error) {
	req := in.Task
	if err := validateCreationJSON(in); err != nil {
		return "", err
	}
	meta, _ := req.Input["metadata"].(map[string]any)
	seq, ok := strings.CutPrefix(in.LineID, in.ShotID+":")
	n, err := strconv.Atoi(seq)
	if !ok || err != nil || n < 0 || n > 9999 || strconv.Itoa(n) != seq || in.ShotID == "" ||
		in.StartMs == nil || *in.StartMs < 0 || *in.StartMs > 24*60*60*1000 ||
		strings.TrimSpace(in.Text) == "" || len(in.Text) > 32768 || len(in.Signature) > 65536 ||
		strings.TrimSpace(in.Model) == "" || len(in.Model) > 512 ||
		req.ProjectID != projectID || req.Type != "canvas_audio" || req.Operation != "audio" || req.Model != in.Model ||
		req.IdempotencyKey != in.OperationID || req.Provider != "" || req.Input["mode"] != "audio" ||
		req.Input["prompt"] != req.Prompt || !strings.Contains(req.Prompt, in.Text) ||
		meta["source"] != "drama-voice" || meta["clientOperationId"] != in.OperationID ||
		meta["episodeId"] != episodeID || meta["shotId"] != in.ShotID || meta["lineId"] != in.LineID {
		return "", BadAuthRequest("本句配音与镜头、模型或任务参数不匹配")
	}
	var signature []any
	if json.Unmarshal([]byte(in.Signature), &signature) != nil || len(signature) != 7 ||
		signature[0] != req.Prompt || signature[1] != in.Model {
		return "", BadAuthRequest("本句配音签名无效")
	}
	config, ok := req.Input["config"].(map[string]any)
	if !ok || req.Input["execution"] != nil || req.Input["replay"] != nil || req.Input["cloudAgent"] != nil ||
		taskInputUsesCustomChannel(req.Input) || taskInputUsesWorkflowProvider(req.Input) ||
		(!taskInputUsesSystemChannel(req.Input) && strings.TrimSpace(req.LogicalModelID) == "") {
		return "", BadAuthRequest("后台配音仅支持系统音频模型")
	}
	for key := range config {
		switch key {
		case "channelId", "model", "interfaceType", "apiFormat", "count", "audioMode", "audioVoice", "voiceProfileId", "audioSpeed", "audioFormat", "audioInstructions", "audioParameters", "audioLanguage", "audioDialect", "priceTierId":
		default:
			return "", BadAuthRequest("后台配音不能携带渠道地址、密钥或其他工序参数")
		}
	}
	if count := config["count"]; count != nil && count != "1" && count != float64(1) {
		return "", BadAuthRequest("后台配音每句只允许提交一个音频")
	}
	for key := range req.Input {
		switch key {
		case "mode", "prompt", "config", "metadata", "capabilityOptions", "referenceAudios", "referenceImages", "referenceVideos", "textHistory":
		default:
			return "", BadAuthRequest("配音任务包含不支持的其他工序")
		}
	}
	for _, key := range []string{"referenceImages", "referenceVideos", "textHistory"} {
		if data := req.Input[key]; data != nil {
			if items, ok := data.([]any); !ok || len(items) != 0 {
				return "", BadAuthRequest("后台配音只允许参考已保存的声音")
			}
		}
	}
	var sample string
	if data := req.Input["referenceAudios"]; data != nil {
		items, ok := data.([]any)
		if !ok || len(items) > 1 {
			return "", BadAuthRequest("每句配音最多引用一段声音")
		}
		if len(items) == 1 {
			ref, _ := items[0].(map[string]any)
			sample = canvasResourceID(stringValue(ref["storageKey"]))
			if sample == "" || ref["storageKey"] != "resource:"+sample || ref["url"] != nil && ref["url"] != "" {
				return "", BadAuthRequest("请使用已保存的角色声音")
			}
		}
	}
	if signature[6] != nil && signature[6] != sample || sample != "" && signature[6] == nil {
		return "", BadAuthRequest("配音签名中的声音样本已变化")
	}
	return sample, nil
}

// 在确认前及实际派发前复用公共任务的模型解析、权限与计价流程。prepare 只准备，不入队、不预留。
func (s *Service) prepareDramaVoiceLine(userID, lineID string, req CreateTaskRequest) (*model.Task, *model.BillingOrder, string, error) {
	if err := s.RequireFeature(FeatureShortDrama); err != nil {
		return nil, nil, "", err
	}
	req.creationPrepare = &creationTaskPreparation{voiceBatch: true}
	task, err := s.CreateTask(userID, req)
	if err != nil {
		return nil, nil, "", err
	}
	order := req.creationPrepare.Order
	if task.ID != lineID || task.ProjectID != req.ProjectID || task.UserID != userID || task.Type != "canvas_audio" ||
		task.Status != model.TaskStatusQueued || task.BillingOrderID != "" {
		return nil, nil, "", NewAppError(409, "本句已提交，请取回原任务")
	}
	if order == nil || order.ID == "" || order.UserID != userID || order.TaskID != task.ID ||
		order.Status != model.BillingStatusReserved || order.Capability != "audio" ||
		order.AmountMicrocredits < 0 || order.ReservedAmountMicrocredits != order.AmountMicrocredits {
		return nil, nil, "", BadAuthRequest("本句缺少可锁定的系统报价，请检查音频计费设置")
	}
	hash, err := dramaVoicePriceHash(s.repo, task, order)
	return task, order, hash, err
}

// 调度和报价共用价格快照。派发事务中再读取并锁定价格档，防止审批后换价。
func dramaVoicePriceHash(repo *repository.Repository, task *model.Task, order *model.BillingOrder) (string, error) {
	var input map[string]any
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		return "", err
	}
	config, _ := input["config"].(map[string]any)
	price, err := repo.CreationPriceSignature(task, stringValue(config["channelId"]), stringValue(config["model"]))
	if err != nil {
		return "", err
	}
	return creationHash([]any{price, task.SubmissionHash, task.LogicalModelID, task.LogicalModelRevisionID, task.Model,
		order.BillingMode, order.PriceVersion, order.PriceTierID, order.PriceTierVersion, order.UnitPriceMicrocredits,
		order.MultiplierBasisPoints, order.AmountMicrocredits}), nil
}

// 录音是否需要重做仍由逐句来源签名决定。只阻止对时序不明确的镜头新购配音。
func checkVoiceTimeline(repo *repository.Repository, ep model.DramaEpisode, lines []model.DramaVoiceBatchLine) error {
	markers, err := activeDramaMarkers(repo, ep.ProjectID, ep.ID)
	if err != nil || len(markers) < 2 {
		return err
	}
	clock := production.BuildStoryTimeline(ep, markers)
	shots, err := repo.DramaShots(ep.ID)
	if err != nil {
		return err
	}
	wanted := make(map[string]bool, len(lines))
	for _, l := range lines {
		wanted[l.ShotID] = true
	}
	for _, shot := range shots {
		if !wanted[shot.ID] {
			continue
		}
		if issue := clock.Resolve(shot.Position + 1).ConflictIssue(); issue != nil {
			return &AppError{Status: 409, Code: 409, Reason: "drama_timeline_conflict", Message: issue.Message + "。请先核对标注，或移除此镜的台词。"}
		}
	}
	return nil
}

func (s *Service) planDramaVoiceBatch(userID, projectID string, req DramaVoiceBatchRequest) (DramaVoiceBatchQuote, []model.DramaVoiceBatchLine, error) {
	var result DramaVoiceBatchQuote
	batchID, err := voiceTaskID("drama-voice-batch", userID, projectID, req.OperationID)
	if err != nil {
		return result, nil, err
	}
	if req.EpisodeID == "" || req.ExpectedRevision == nil || len(req.Lines) == 0 || len(req.Lines) > 100 {
		return result, nil, BadAuthRequest("请选择当前剧集的 1 至 100 句台词")
	}
	ep, err := s.repo.DramaEpisode(projectID, req.EpisodeID)
	if err != nil {
		return result, nil, dramaLookupError(err)
	}
	if ep.Revision != *req.ExpectedRevision || ep.RewriteReviewRequired {
		return result, nil, NewAppError(409, "本集已更新或正在改写，请重新报价")
	}
	sources, err := dramaVoiceSources(s.repo, projectID, ep.ID)
	if err != nil {
		return result, nil, err
	}
	requestHash := creationHash(req)
	req.QuoteRevision, req.MaxMicrocredits = "", nil
	parts := []any{"voice-batch-v1", userID, projectID, creationHash(req)}
	lines := make([]model.DramaVoiceBatchLine, 0, len(req.Lines))
	seenIDs, seenLines := map[string]bool{}, map[string]bool{}
	now := time.Now()
	for i, input := range req.Lines {
		id, err := dramaVoiceTaskID(userID, projectID, input.OperationID)
		if err != nil {
			return result, nil, err
		}
		if seenIDs[id] || seenLines[input.LineID] || sources[input.LineID] == "" {
			return result, nil, BadAuthRequest("存在重复台词、重复操作号或不属于本集的镜头")
		}
		seenIDs[id], seenLines[input.LineID] = true, true
		sample, err := validateDramaVoiceInput(projectID, ep.ID, input)
		if err != nil {
			return result, nil, err
		}
		if sample != "" {
			res, err := s.repo.ResourceForUser(userID, sample)
			if err != nil || res.Kind != "audio" || res.Status != model.ResourceStatusReady {
				return result, nil, BadAuthRequest("本句声音样本不可用")
			}
		}
		raw, err := json.Marshal(input.Task)
		if err != nil {
			return result, nil, err
		}
		var taskReq CreateTaskRequest
		if err := json.Unmarshal(raw, &taskReq); err != nil {
			return result, nil, err
		}
		_, order, quoteHash, err := s.prepareDramaVoiceLine(userID, id, taskReq)
		if err != nil {
			return result, nil, err
		}
		if order.AmountMicrocredits > math.MaxInt64-result.TotalMicrocredits {
			return result, nil, BadAuthRequest("配音批次报价超出范围")
		}
		result.TotalMicrocredits += order.AmountMicrocredits
		result.Lines = append(result.Lines, dramaVoiceLineQuote{OperationID: input.OperationID, AmountMicrocredits: order.AmountMicrocredits})
		parts = append(parts, quoteHash, sources[input.LineID])
		lines = append(lines, model.DramaVoiceBatchLine{
			ID: id, BatchID: batchID, UserID: userID, ProjectID: projectID, EpisodeID: ep.ID,
			LineID: input.LineID, OperationID: input.OperationID, ShotID: input.ShotID, Position: i,
			Signature: input.Signature, Text: input.Text, StartMs: *input.StartMs, Model: input.Model,
			AmountMicrocredits: order.AmountMicrocredits, RequestJSON: string(raw), SampleResourceID: sample,
			RequestHash: requestHash, SourceHash: sources[input.LineID], QuoteHash: quoteHash,
			Status: "pending", CreatedAt: now, UpdatedAt: now,
		})
	}
	if err := checkVoiceTimeline(s.repo, *ep, lines); err != nil {
		return result, nil, err
	}
	result.QuoteRevision = creationHash(parts)
	return result, lines, nil
}

func (s *Service) EstimateDramaVoiceBatch(userID, projectID string, req DramaVoiceBatchRequest) (DramaVoiceBatchQuote, error) {
	if _, _, err := s.dramaForUser(userID, projectID); err != nil {
		return DramaVoiceBatchQuote{}, err
	}
	quote, _, err := s.planDramaVoiceBatch(userID, projectID, req)
	return quote, err
}

func (s *Service) CreateDramaVoiceBatch(userID, projectID string, req DramaVoiceBatchRequest) (DramaVoiceBatchView, error) {
	var empty DramaVoiceBatchView
	if _, _, err := s.dramaForUser(userID, projectID); err != nil {
		return empty, err
	}
	if req.QuoteRevision == "" || req.MaxMicrocredits == nil || *req.MaxMicrocredits < 0 {
		return empty, BadAuthRequest("请先核对逐句配音报价并确认积分上限")
	}
	id, err := voiceTaskID("drama-voice-batch", userID, projectID, req.OperationID)
	if err != nil {
		return empty, err
	}
	// 重复提交优先找原批次，避免因报价变化或部分任务已结算而创建新单。
	previous, err := s.repo.DramaVoiceBatchRows(userID, projectID, id)
	if err != nil {
		return empty, err
	}
	if len(previous) != 0 {
		if previous[0].RequestHash != creationHash(req) {
			return empty, NewAppError(409, "同一批次操作号不能更改输入或费用")
		}
		return s.DramaVoiceBatchList(userID, projectID, req.EpisodeID)
	}
	quote, lines, err := s.planDramaVoiceBatch(userID, projectID, req)
	if err != nil {
		return empty, err
	}
	if quote.QuoteRevision != req.QuoteRevision || quote.TotalMicrocredits != *req.MaxMicrocredits {
		return empty, NewAppError(409, "本次配音输入或价格已变化，请重新报价")
	}
	for i := range lines {
		lines[i].RequestJSON, err = s.encryptSettingSecret(lines[i].RequestJSON)
		if err != nil {
			return empty, err
		}
	}
	err = s.repo.Transaction(func(tx *repository.Repository) error {
		if req.director != nil {
			if err := req.director.check(tx); err != nil {
				return err
			}
			// Bind the approved production before publishing any pending line.
			// A failed quote, duplicate line or revision conflict rolls both back.
			if err := bindProductionJob(tx, req.director.action, id); err != nil {
				return err
			}
		}
		p, err := tx.DramaBillingProductionForUpdate(userID, projectID)
		if err != nil {
			return err
		}
		ep, err := tx.DramaEpisodeForApproval(projectID, req.EpisodeID)
		if err != nil {
			return dramaLookupError(err)
		}
		if ep.Revision != *req.ExpectedRevision || ep.RewriteReviewRequired {
			return NewAppError(409, "本集已更新，请重新报价")
		}
		existing, err := tx.DramaVoiceBatchRows(userID, projectID, id)
		if err != nil {
			return err
		}
		if len(existing) > 0 {
			if existing[0].RequestHash != lines[0].RequestHash {
				return NewAppError(409, "同一批次操作号不能更改输入或费用")
			}
			return nil
		}
		if p.BudgetMicrocredits > 0 {
			usage, err := tx.DramaApprovalUsage(userID, projectID, "", "")
			if err != nil {
				return err
			}
			if usage.ProjectMicrocredits < 0 || quote.TotalMicrocredits > p.BudgetMicrocredits-usage.ProjectMicrocredits {
				return BadAuthRequest("配音批次将超过本剧预算，请缩小范围")
			}
		}
		active, err := dramaVoiceSourceLines(tx, userID, projectID, ep.ID, false)
		if err != nil {
			return err
		}
		requested := make(map[string]model.DramaVoiceBatchLine, len(lines))
		for _, item := range lines {
			requested[item.LineID] = item
		}
		for _, item := range active {
			planned, ok := requested[item.LineID]
			if !ok {
				continue
			}
			if item.Status == "pending" || item.Status == "queued" || item.Status == "running" {
				return NewAppError(409, "本句已有进行中的配音，请先取回原任务")
			}
			if item.Stale || item.Signature != planned.Signature {
				continue
			}
			if item.Status == "succeeded" {
				return NewAppError(409, "本句已有相同参数的录音，请取回已有版本")
			}
			if item.Status == "failed" && item.TaskID != "" {
				task, err := tx.TaskForUser(userID, item.TaskID)
				if err != nil {
					return dramaLookupError(err)
				}
				d := taskExecutionDiagnostic(task)
				if task.Status != model.TaskStatusFailed || task.MediaRecoveryJSON != "" || audioOutputResourceID(task.ResultJSON) != "" ||
					(d != nil && (d.Code == string(agentModelFailureSubmission) || d.RetryClass == "recover_result")) {
					return NewAppError(409, "本句已有结果或上游受理情况待确认，请在任务中心核对原单")
				}
			}
		}
		if err := checkVoiceTimeline(tx, *ep, lines); err != nil {
			return err
		}
		return tx.SaveDramaVoiceBatch(lines)
	})
	if errors.Is(err, gorm.ErrDuplicatedKey) {
		return empty, NewAppError(409, "本句操作号已使用，请先取回原批次")
	}
	if err != nil {
		return empty, err
	}
	return s.DramaVoiceBatchList(userID, projectID, req.EpisodeID)
}
