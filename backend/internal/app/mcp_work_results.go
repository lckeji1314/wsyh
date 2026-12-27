package app

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"

	"gorm.io/gorm"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func mcpResultTools() []MCPServerTool {
	id := map[string]any{"type": "string", "minLength": 1, "maxLength": 36, "description": "工作单回执中的 taskId"}
	return []MCPServerTool{
		{Name: "work_task_get", Description: "读取当前授权提交的复刻或数字人任务、费用及记录回写结果。长文本按 nextOffset 续读，媒体需另有素材权限。", ReadOnly: true, Scopes: []string{"generate"},
			InputSchema: mcpObject(map[string]any{"taskId": id, "offset": map[string]any{"type": "integer", "minimum": 0}}, "taskId")},
		{Name: "work_task_list", Description: "按提交时间倒序列出当前授权的复刻和数字人任务，每页 50 条。可用 workId 限定一批任务。", ReadOnly: true, Scopes: []string{"generate"},
			InputSchema: mcpObject(map[string]any{"workId": map[string]any{"type": "string", "minLength": 1, "maxLength": 64}, "page": map[string]any{"type": "integer", "minimum": 1, "maximum": 10000}})},
		{Name: "work_task_wait", Description: "等待一项复刻或数字人任务，默认 10 秒，最多 20 秒。超时返回当前进度，不取消任务。", ReadOnly: true, Scopes: []string{"generate"},
			InputSchema: mcpObject(map[string]any{"taskId": id, "timeoutSeconds": map[string]any{"type": "integer", "minimum": 1, "maximum": 20}}, "taskId")},
		{Name: "work_task_cancel", Description: "取消当前授权提交且仍可取消的复刻或数字人任务。按原 taskId 重试，费用以订单结算状态为准。", Scopes: []string{"generate"},
			InputSchema: mcpObject(map[string]any{"taskId": id}, "taskId")},
	}
}

// 回执中只更新任务进度与写回结果，保留入单时各项的模型、报价和选项。
type mcpWorkReceipt struct {
	fields   map[string]any
	items    map[string]map[string]any
	taskIDs  []string
	recordID string
	version  int64
}

func decodeMCPWorkReceipt(raw string) (*mcpWorkReceipt, error) {
	receipt := &mcpWorkReceipt{items: make(map[string]map[string]any)}
	if json.Unmarshal([]byte(raw), &receipt.fields) != nil || receipt.fields["taskSubmitted"] != true {
		return nil, BadAuthRequest("缺少生成任务回执")
	}
	receipt.recordID, _ = receipt.fields["recordId"].(string)
	receipt.version = int64(mcpInt(receipt.fields, "version"))
	taskIDs, _ := receipt.fields["taskIds"].([]any)
	items, _ := receipt.fields["items"].([]any)
	if receipt.recordID == "" || receipt.version < 1 || receipt.fields["version"] != float64(receipt.version) || len(taskIDs) == 0 || len(taskIDs) > mcpBatchLimit || len(items) != len(taskIDs) {
		return nil, BadAuthRequest("生成任务回执不完整")
	}
	seen := make(map[int]bool, len(items))
	for i, rawItem := range items {
		item, _ := rawItem.(map[string]any)
		id, _ := taskIDs[i].(string)
		index := mcpInt(item, "index")
		if id == "" || item["taskId"] != id || receipt.items[id] != nil || item["index"] != float64(index) || index < 0 || seen[index] {
			return nil, BadAuthRequest("生成任务回执序号或编号不一致")
		}
		seen[index] = true
		receipt.items[id] = item
		receipt.taskIDs = append(receipt.taskIDs, id)
	}
	return receipt, nil
}

func (receipt *mcpWorkReceipt) addWorkFields(view map[string]any, work *model.MCPWorkAction, taskID string) {
	view["workId"], view["workStatus"], view["toolName"] = work.ID, work.Status, work.ToolName
	view["recordId"], view["version"] = receipt.recordID, receipt.version
	view["index"], view["label"] = receipt.items[taskID]["index"], bridgeTaskText(stringValue(receipt.items[taskID]["label"]), 120)
	for _, key := range []string{"writebackStatus", "writebackReason", "writebackError"} {
		if value, ok := receipt.fields[key].(string); ok {
			view[key] = value
		}
	}
}

func (s *Service) mcpWorkTaskPage(ctx context.Context, p *MCPAccessPrincipal, args map[string]any) (any, error) {
	page := max(1, mcpInt(args, "page"))
	tools := []string{}
	for _, def := range s.mcpAdditionalTools(p.HasScope, false) {
		if slices.Contains(mcpCreativeTaskTools, def.Name) {
			tools = append(tools, def.Name)
		}
	}
	if len(tools) == 0 {
		return nil, Forbidden("当前授权未开放复刻或数字人生成")
	}
	rows, err := s.repo.WithContext(ctx).MCPWorkTaskPage(p.UserID, p.TokenID, p.CredentialID, p.Revision, stringValue(args["workId"]), tools, page)
	if err != nil {
		return nil, err
	}
	items := make([]map[string]any, 0, len(rows))
	receipts := map[string]*mcpWorkReceipt{}
	for _, row := range rows[:min(len(rows), 50)] {
		receipt, checked := receipts[row.ID]
		if !checked {
			if !s.canReadMCPWork(p, &row.MCPWorkAction) {
				continue
			}
			receipt, err = decodeMCPWorkReceipt(row.ResultJSON)
			if err != nil {
				return nil, err
			}
			receipts[row.ID] = receipt
		}
		if receipt.items[row.TaskID] == nil {
			continue
		}
		item := map[string]any{"taskId": row.TaskID, "type": row.TaskType, "status": row.TaskStatus, "stage": bridgeTaskText(row.TaskStage, 80),
			"progress": row.TaskProgress, "createdAt": row.TaskCreatedAt, "updatedAt": row.TaskUpdatedAt}
		receipt.addWorkFields(item, &row.MCPWorkAction, row.TaskID)
		items = append(items, item)
	}
	return map[string]any{"page": page, "items": items, "hasMore": len(rows) > 50}, nil
}

func (s *Service) mcpResultTool(ctx context.Context, p *MCPAccessPrincipal, name string, args map[string]any) (any, error) {
	if !p.HasScope("generate") || len(p.CanvasIDs) != 0 {
		return nil, Forbidden("当前授权不能操作账号创作任务")
	}
	if name == "work_task_list" {
		return s.mcpWorkTaskPage(ctx, p, args)
	}
	id := stringValue(args["taskId"])
	var deadline time.Time
	if name == "work_task_wait" {
		seconds := mcpInt(args, "timeoutSeconds")
		if seconds == 0 {
			seconds = 10
		}
		deadline = time.Now().Add(time.Duration(min(20, seconds)) * time.Second)
	}
	repo := s.repo.WithContext(ctx)
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		task, err := repo.TaskForUser(p.UserID, id)
		if err != nil {
			return nil, err
		}
		work, err := repo.MCPWorkAction(p.UserID, task.ApprovalID)
		if err != nil {
			return nil, err
		}
		if !slices.Contains(mcpCreativeTaskTools, work.ToolName) || !mcpWorkOwnsTask(work, task) || !s.canReadMCPWork(p, work) {
			return nil, NotFound("该授权下找不到创作任务")
		}
		receipt, err := decodeMCPWorkReceipt(work.ResultJSON)
		if err != nil || receipt.items[id] == nil {
			return nil, NotFound("该授权下找不到创作任务")
		}
		if name == "work_task_cancel" {
			if err := s.ValidateMCPAccessPrincipal(p); err != nil {
				return nil, err
			}
			if task.Status != model.TaskStatusQueued && task.Status != model.TaskStatusRunning && task.Status != model.TaskStatusCancelled {
				return nil, BadAuthRequest("任务已结束，无法取消")
			}
			cancelled, err := s.CancelTask(ctx, p.UserID, id)
			if err != nil {
				return nil, err
			}
			return map[string]any{"workId": work.ID, "taskId": id, "status": cancelled.Status, "cancellationRequested": true}, nil
		}
		if mcpWorkTaskPending(task.Status) && time.Now().Before(deadline) {
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(min(time.Until(deadline), 2*time.Second)):
				continue
			}
		}
		// 长轮询期间权限、客户端凭据或 IP 范围可能已经失效。
		if err := s.ValidateMCPAccessPrincipal(p); err != nil {
			return nil, err
		}
		if !mcpWorkTaskPending(task.Status) && work.Status == "submitted" {
			if err := s.settleMCPCreativeWork(ctx, p.UserID, work.ID); err != nil {
				return nil, err
			}
			work, err = repo.MCPWorkAction(p.UserID, work.ID)
			if err != nil {
				return nil, err
			}
			receipt, err = decodeMCPWorkReceipt(work.ResultJSON)
			if err != nil || receipt.items[id] == nil || !s.canReadMCPWork(p, work) {
				return nil, NotFound("该授权下找不到创作任务")
			}
		}
		view := cloudAgentTaskDiagnostic(repo, task)
		receipt.addWorkFields(view, work, id)
		view["status"], view["progress"], view["stage"] = task.Status, task.Progress, bridgeTaskText(task.Stage, 80)
		if task.Status == model.TaskStatusSucceeded {
			if err := mcpWorkTaskOutput(repo, p, task, mcpInt(args, "offset"), view); err != nil {
				return nil, err
			}
		}
		return view, nil
	}
}

func mcpWorkTaskOutput(repo *repository.Repository, p *MCPAccessPrincipal, task *model.Task, offset int, view map[string]any) error {
	if task.Type == "canvas_text" {
		const size = 4000
		// 先统一隐藏凭据和上游链接，再按字符切片，避免跨页截断隐藏规则。
		text := []rune(bridgeTaskText(taskResultText(task.ResultJSON), offset+size+1))
		start := min(max(0, offset), len(text))
		end := min(start+size, len(text))
		view["text"], view["textTruncated"] = string(text[start:end]), end < len(text)
		if end < len(text) {
			view["nextOffset"] = end
		}
		return nil
	}
	if !p.HasScope("resources") {
		return nil
	}
	id := mcpWorkResourceID(task)
	if id == "" {
		return nil
	}
	resource, err := repo.ResourceForUser(p.UserID, id)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	if resource.Status == model.ResourceStatusReady && resource.Kind == taskOutputMediaType(task.Type) {
		view["resource"] = map[string]any{"resourceId": resource.ID, "mediaType": resource.Kind, "mimeType": resource.MimeType, "ready": true,
			"width": resource.Width, "height": resource.Height, "durationMs": resource.DurationMs, "uri": "yingce://resources/" + resource.ID}
	}
	return nil
}

func mcpWorkTaskPending(status model.TaskStatus) bool {
	return status == model.TaskStatusQueued || status == model.TaskStatusRunning || status == model.TaskStatusTextReplay
}

// 与网页同步同一个主产物。禁止在模型原始响应、参考素材或视频封面中递归查找编号。
func mcpWorkResourceID(task *model.Task) string {
	var result map[string]any
	if json.Unmarshal([]byte(task.ResultJSON), &result) != nil {
		return ""
	}
	var first any
	switch {
	case task.Type == "canvas_image":
		if images, _ := result["images"].([]any); len(images) != 0 {
			first = images[0]
		}
	case task.Type == "canvas_audio":
		first = result["audio"]
		if audios, _ := result["audios"].([]any); len(audios) != 0 {
			first = audios[0]
		}
	case strings.HasPrefix(task.Type, "canvas_video"):
		first = result["video"]
	}
	item, _ := first.(map[string]any)
	return bridgeTaskOutputID(item)
}
