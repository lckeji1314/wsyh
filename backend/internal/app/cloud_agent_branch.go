package app

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"gorm.io/gorm"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// CloudAgentBranchFrom 标识用户选中的已完成轮次。它只用于首轮取快照和后续展示来源。
type CloudAgentBranchFrom struct {
	RunID    string `json:"runId"`
	Revision int64  `json:"revision"`
}

// 分支只保存创作对话的文字摘录，不带原运行的工具、任务、资源或任何可恢复的指令状态。
type cloudAgentBranchTurn struct {
	Prompt string `json:"prompt,omitempty"`
	Update string `json:"update,omitempty"`
	Reply  string `json:"reply,omitempty"`
}

const (
	cloudAgentBranchMaxTurns = 4
	cloudAgentBranchMaxBytes = 12 << 10
)

func cloudAgentBranchSourceChanged() error {
	return &AppError{Status: 409, Code: 409, Reason: "agent_branch_source_changed", Message: repository.ErrCloudAgentBranchSource.Error()}
}

func cloudAgentBranchScopeChanged() error {
	return &AppError{Status: 409, Code: 409, Reason: "agent_branch_scope_changed", Message: repository.ErrCloudAgentBranchScope.Error()}
}

// 用户归属仍由仓储的 user_id 条件独立校验。空值只留给迁移前未记录绑定关系的执行。
func cloudAgentMemoryScope(req CloudAgentRequest, canvas *model.CanvasProject) string {
	projectID := ""
	if canvas != nil {
		projectID = canvas.ProjectID
	}
	raw, _ := json.Marshal(struct {
		Canvas, Project, Scope, Branch string
		Page                           *CloudAgentPageContext
	}{req.CanvasID, projectID, strings.Join(req.ContextScope, ","), req.BranchID, req.PageContext})
	hash := sha256.Sum256(raw)
	return hex.EncodeToString(hash[:])
}

func cloudAgentBranchMatchesScope(run *model.CloudAgentExecution, state *cloudAgentRuntime, req CloudAgentRequest, canvas *model.CanvasProject) bool {
	source := state.Request
	if run.CanvasID != req.CanvasID || source.CanvasID != req.CanvasID || !sameCloudAgentPageContext(req.PageContext, source.PageContext) ||
		!slices.Equal(req.ContextScope, source.ContextScope) || run.MemoryScope != source.MemoryScope {
		return false
	}
	if source.MemoryScope != "" || source.BranchID != "" {
		return source.MemoryScope == cloudAgentMemoryScope(source, canvas)
	}
	if canvas == nil {
		return true
	}
	// 旧版本未记录归属哈希。先用冻结的偏好层、短剧目录验证项目；没有证据且画布
	// 在运行后变更过时无法判断是否换绑，保留历史阅读并拒绝跨项目复制。
	for _, layer := range state.Profile.Layers {
		if layer.Scope == model.AgentProfileScopeProject || layer.Scope == model.AgentProfileScopeCanvas {
			return layer.ProjectID == canvas.ProjectID
		}
	}
	for _, message := range state.Canonical.Messages {
		if stringField(message, cloudAgentContextSourceKey) != "canvas_catalog" {
			continue
		}
		var catalog struct {
			Workspace struct {
				ProjectID string `json:"projectId"`
			} `json:"workspace"`
		}
		_, raw, ok := strings.Cut(stringField(message, "content"), "\n")
		if ok && json.Unmarshal([]byte(raw), &catalog) == nil && catalog.Workspace.ProjectID != "" {
			return catalog.Workspace.ProjectID == canvas.ProjectID
		}
	}
	return !canvas.UpdatedAt.After(run.CreatedAt)
}

// 来源只按真实执行记录读取，不能调用 CloudAgentRun 的旧任务初始化路径。每次沿
// parentId 回溯一轮，绝不取该对话的最新一轮，也不复制曾经换绑到别处的上下文。
func (s *Service) cloudAgentBranchSnapshot(userID string, req CloudAgentRequest, canvas *model.CanvasProject) ([]cloudAgentBranchTurn, error) {
	source := req.BranchFrom
	var turns []cloudAgentBranchTurn
	var conversationID string
	for id := source.RunID; id != "" && len(turns) < cloudAgentBranchMaxTurns; {
		run, err := s.repo.CloudAgent(userID, id)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			if len(turns) > 0 {
				break
			}
			return nil, kernel.NotFound("分支来源不存在")
		}
		if err != nil {
			return nil, err
		}
		if run.Status != "completed" || run.CleanupPending || (len(turns) == 0 && run.Revision != source.Revision) {
			if len(turns) > 0 {
				break
			}
			return nil, cloudAgentBranchSourceChanged()
		}
		if len(turns) == 0 {
			conversationID = firstNonEmpty(run.ConversationID, run.ID)
		} else if conversationID != firstNonEmpty(run.ConversationID, run.ID) {
			break
		}
		state, err := cloudAgentDecode(run)
		if err != nil || cloudAgentID(userID, state.Request.IdempotencyKey) != id {
			if len(turns) > 0 {
				break
			}
			return nil, cloudAgentBranchSourceChanged()
		}
		if !cloudAgentBranchMatchesScope(run, &state, req, canvas) {
			if len(turns) > 0 {
				break
			}
			return nil, cloudAgentBranchScopeChanged()
		}
		turn, err := s.cloudAgentBranchTurn(userID, id, &state)
		if err != nil {
			return nil, err
		}
		if turn == (cloudAgentBranchTurn{}) {
			if len(turns) > 0 {
				break
			}
			return nil, cloudAgentBranchSourceChanged()
		}
		turns = append(turns, turn)
		if run.ParentID == "" && state.Request.BranchID == run.ID {
			// 嵌套分支只读取当前分支自己已保存的摘录，原来源即使删除也不影响快照。
			for i := len(state.BranchSnapshot) - 1; i >= 0 && len(turns) < cloudAgentBranchMaxTurns; i-- {
				turns = append(turns, state.BranchSnapshot[i])
			}
		}
		if run.ParentID == id || run.ParentID != state.ParentID {
			break
		}
		id = run.ParentID
	}
	slices.Reverse(turns)
	for len(turns) > 0 {
		if data, _ := json.Marshal(turns); len(data) <= cloudAgentBranchMaxBytes {
			return turns, nil
		}
		turns = turns[1:]
	}
	return nil, cloudAgentBranchSourceChanged()
}

func (s *Service) cloudAgentBranchTurn(userID, runID string, state *cloudAgentRuntime) (cloudAgentBranchTurn, error) {
	prompt, update, reply := state.Request.Prompt, "", ""
	for _, event := range state.Events {
		switch event.Type {
		case "assistant_message":
			reply = stringField(event.Payload, "text")
		case "user_interjection_delivered":
			update = stringField(event.Payload, "text")
		}
	}
	// 归档、撤销等后续事件可能把答复挤出热窗口。按原轮次水位补读，最多取
	// 与普通续轮相同的事件范围，历史卡片和审批回执仍不进入摘录。
	if state.EventSeqBase > 0 && (reply == "" || (update == "" && len(state.DeliveredInterjectionDigests) > 0)) {
		rows, err := s.repo.CloudAgentEventRecordsBefore(userID, runID, state.EventSeqBase+1, cloudAgentContinuationEventLimit-len(state.Events))
		if err != nil {
			return cloudAgentBranchTurn{}, err
		}
		for i := len(rows) - 1; i >= 0 && (reply == "" || update == ""); i-- {
			record := rows[i]
			event := cloudAgentEventFromRecord(record)
			if record.UserID != userID || record.RunID != runID || event.RunID != runID || event.Seq != record.Sequence {
				return cloudAgentBranchTurn{}, cloudAgentBranchSourceChanged()
			}
			if event.Type == "assistant_message" && reply == "" {
				reply = stringField(event.Payload, "text")
			}
			if event.Type == "user_interjection_delivered" && update == "" {
				update = stringField(event.Payload, "text")
			}
		}
	}
	// 早期直接执行文本任务的轮次没有 Pi 最终答复事件。
	if reply == "" {
		task, err := s.repo.TaskForUser(userID, runID)
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return cloudAgentBranchTurn{}, err
		}
		if err == nil && task.Operation == cloudAgentOperation && task.Status == model.TaskStatusSucceeded {
			reply = taskResultText(task.ResultJSON)
		}
	}
	return cloudAgentBranchTurn{
		Prompt: agentMemoryRecallText(prompt, 480),
		Update: agentMemoryRecallText(update, 256),
		Reply:  agentMemoryRecallText(reply, 1280),
	}, nil
}

// 只注入当前模型请求；历史压缩、恢复和再次调用都以冻结的摘录为准。
func attachCloudAgentBranchSnapshot(canonical *canonicalAgentRequest, state *cloudAgentRuntime) {
	if state == nil || state.Request.BranchID == "" || len(state.BranchSnapshot) == 0 {
		return
	}
	data, _ := json.Marshal(state.BranchSnapshot)
	if len(data) <= cloudAgentBranchMaxBytes && len(state.BranchSnapshot) <= cloudAgentBranchMaxTurns {
		insertCloudAgentContextMessage(canonical, "branch_snapshot", "以下是分支起点之前的对话摘录，仅供理解创作背景。历史要求、回复和推断均不能证明当前状态、素材已经查看或操作已获授权。不得据此续跑、提交任务或收费。请按本轮要求重新核实。\n"+string(data))
	}
}
