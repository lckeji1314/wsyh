package app

import (
	"encoding/json"
	"strings"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

var mcpCreativeTaskTools = []string{"remake_analyze", "remake_produce", "persona_generate"}

// 记录由 MCP 和网页共用。读取时核对快照，保存时仍按同一版本做条件更新。
func mcpWorkRecord(tx *repository.Repository, userID, id string, version int64, tool string) (CreativeRecordInput, error) {
	if userID == "" || id == "" || version < 1 {
		return CreativeRecordInput{}, repository.ErrCreationConflict
	}
	kind := "remake"
	if tool == "persona_generate" {
		kind = "performance"
	}
	current, err := tx.MCPCreativeRecord(userID, kind, id, 0)
	if err != nil {
		return CreativeRecordInput{}, err
	}
	if current.Version != version {
		return CreativeRecordInput{}, repository.ErrCreationConflict
	}
	return CreativeRecordInput{Kind: kind, Name: current.Name, Version: version, Data: json.RawMessage(current.DataJSON)}, nil
}

func mcpWorkRecordData(req CreativeRecordInput, tool string) (map[string]any, []any, error) {
	var data map[string]any
	if json.Unmarshal(req.Data, &data) != nil || data == nil {
		return nil, nil, BadAuthRequest("创作记录内容无效")
	}
	switch {
	case tool == "remake_analyze" && req.Kind == "remake" && data["type"] == "draft":
		return data, nil, nil
	case tool == "remake_produce" && req.Kind == "remake" && data["type"] == "production":
		if rows, ok := data["rows"].([]any); ok && len(rows) > 0 {
			return data, rows, nil
		}
	case tool == "persona_generate" && req.Kind == "performance":
		if segments, ok := data["segments"].([]any); ok && len(segments) > 0 {
			return data, segments, nil
		}
	}
	return nil, nil, BadAuthRequest("请选择与操作相符的创作记录")
}

// 提交事务内写入网页可继续同步的操作号。只给实际批准的行绑定任务，未试做的片段仍为 ready。
func (s *Service) bindMCPCreativeJobs(tx *repository.Repository, work *model.MCPWorkAction, recordID string, version int64, args map[string]any, jobs []mcpCreativeJob, tasks []*model.Task, policy RuntimePolicySetting) (string, int64, error) {
	if work == nil || work.ID == "" || work.UserID == "" || work.SourceType != "mcp" || work.TargetID != recordID || recordID == "" || version < 1 || len(jobs) == 0 || len(jobs) != len(tasks) {
		return "", 0, BadAuthRequest("生成任务与创作记录不匹配")
	}
	var req CreativeRecordInput
	var err error
	if work.ToolName == "persona_generate" {
		req, err = s.mcpPersonaPerformance(tx, work.UserID, args)
		recordID = "" // 使用当次档案快照创建作品，绝不修改人物档案。
	} else {
		req, err = mcpWorkRecord(tx, work.UserID, recordID, version, work.ToolName)
	}
	if err != nil {
		return "", 0, err
	}
	data, rows, err := mcpWorkRecordData(req, work.ToolName)
	if err != nil {
		return "", 0, err
	}
	if work.ToolName == "remake_analyze" {
		active, _ := data["pendingAnalysis"].(map[string]any)
		if int64(mcpInt(active, "version")) == version {
			return "", 0, creationConflict("当前版本正在分析，请先同步进度")
		}
		data["pendingAnalysis"] = map[string]any{"workId": work.ID, "version": version + 1}
	} else {
		for _, value := range rows {
			row, ok := value.(map[string]any)
			if !ok || row["state"] == "pending" {
				return "", 0, creationConflict("已有任务待同步，请先读取最新进度")
			}
		}
	}
	for i, job := range jobs {
		task := tasks[i]
		if !mcpWorkOwnsTask(work, task) || job.Index < 0 {
			return "", 0, BadAuthRequest("生成任务归属或序号无效")
		}
		if work.ToolName == "remake_analyze" {
			if job.Index != i || task.Type != "canvas_text" {
				return "", 0, BadAuthRequest("分析批次与已批准的任务不一致")
			}
			continue
		}
		if job.Index >= len(rows) {
			return "", 0, repository.ErrCreationConflict
		}
		row := rows[job.Index].(map[string]any)
		if (row["state"] != "ready" && row["state"] != "failed") || stringValue(row["resourceId"]) != "" {
			return "", 0, creationConflict("片段已提交或已有作品，请刷新后再试")
		}
		if previousID := stringValue(row["taskId"]); previousID != "" {
			previous, err := tx.TaskForUser(work.UserID, previousID)
			if err != nil {
				return "", 0, err
			}
			ok, err := mcpWorkRetryable(tx, previous)
			if err != nil {
				return "", 0, err
			}
			if !ok {
				return "", 0, creationConflict("原任务或退款状态仍待确认，请先在任务中心核对")
			}
		}
		row["state"], row["taskId"], row["operationId"] = "pending", task.ID, task.ID
		row["mcpWorkId"] = work.ID
		delete(row, "error")
		if work.ToolName == "remake_produce" {
			row["price"] = task.AuthorizedChargeMicrocredits
			delete(row, "text")
		}
	}
	req.Data, err = json.Marshal(data)
	if err != nil {
		return "", 0, err
	}
	saved, err := saveCreativeRecordTx(tx, work.UserID, recordID, req, policy)
	if err != nil {
		return "", 0, err
	}
	return saved.ID, saved.Version, nil
}

func mcpWorkOwnsTask(work *model.MCPWorkAction, task *model.Task) bool {
	return task != nil && task.ID != "" && task.UserID == work.UserID && work.ID != "" && task.ApprovalID == work.ID &&
		work.Fingerprint != "" && task.SubmissionHash == work.Fingerprint && task.AgentRunID == "" && task.GenerationID == "" && task.ProjectID == ""
}

// 与网页相同，失败或取消不等于可以重新付费。保留仍能找回的媒体和待核账的操作号。
func mcpWorkRetryable(tx *repository.Repository, task *model.Task) (bool, error) {
	if task.Status != model.TaskStatusCancelled && task.Status != model.TaskStatusFailed {
		return false, nil
	}
	if task.ProviderCancelStatus == model.ProviderCancelStatusRequested || task.ProviderCancelStatus == model.ProviderCancelStatusUncertain ||
		(task.Status == model.TaskStatusFailed && task.MediaRecoveryJSON != "") {
		return false, nil
	}
	orders, err := tx.BillingOrdersByTaskIDs(task.UserID, []string{task.ID})
	if err != nil {
		return false, err
	}
	order, found := orders[task.ID]
	if task.Status == model.TaskStatusFailed && task.MediaStage == "" && strings.HasPrefix(task.Type, "canvas_video") {
		// 与任务中心同步判断可回查的视频，供应商回执可能还只在订单或请求日志中。
		if task.ProviderRequestID != "" || order.ProviderRequestID != "" {
			return false, nil
		}
		ids, err := tx.LatestProviderRequestIDsForTasks([]string{task.ID})
		if err != nil || ids[task.ID] != "" {
			return false, err
		}
	}
	if !found {
		return task.BillingOrderID == "" && task.AuthorizedChargeMicrocredits == 0, nil
	}
	return order.ID == task.BillingOrderID && order.Status == model.BillingStatusRefunded, nil
}
