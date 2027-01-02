package app

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type CloudAgentConversation struct {
	ID             string    `json:"id"`
	CanvasID       string    `json:"canvasId"`
	Title          string    `json:"title"`
	LatestRunID    string    `json:"latestRunId"`
	Status         string    `json:"status"`
	Revision       int64     `json:"revision"`
	CleanupPending bool      `json:"cleanupPending"`
	CreatedAt      time.Time `json:"createdAt"`
	UpdatedAt      time.Time `json:"updatedAt"`
}

type CloudAgentConversationPage struct {
	Items      []CloudAgentConversation `json:"items"`
	NextCursor string                   `json:"nextCursor,omitempty"`
}

type CloudAgentConversationRunPage struct {
	Items      []*CloudAgentRun `json:"items"`
	NextCursor string           `json:"nextCursor,omitempty"`
}

func cloudAgentHistoryCursor(value string, limit int) (*repository.CloudAgentHistoryCursor, error) {
	if limit < 1 || limit > 100 {
		return nil, BadAuthRequest("会话页大小必须是 1–100 之间的整数")
	}
	if value == "" {
		return nil, nil
	}
	if len(value) > 512 {
		return nil, BadAuthRequest("会话分页游标无效")
	}
	data, err := base64.RawURLEncoding.DecodeString(value)
	var cursor repository.CloudAgentHistoryCursor
	if err != nil || json.Unmarshal(data, &cursor) != nil || cursor.CreatedAt.IsZero() || validateCloudAgentID(cursor.ID, "轮次 ID", 80) != nil {
		return nil, BadAuthRequest("会话分页游标无效")
	}
	return &cursor, nil
}

func encodeCloudAgentHistoryCursor(run model.CloudAgentExecution) string {
	data, _ := json.Marshal(repository.CloudAgentHistoryCursor{CreatedAt: run.CreatedAt, ID: run.ID})
	return base64.RawURLEncoding.EncodeToString(data)
}

// Workspace ownership is checked before lookup, including empty results.
// A conversation that visited this workspace retains its global latest turn.
func (s *Service) CloudAgentConversations(userID, canvasID, before string, limit int) (*CloudAgentConversationPage, error) {
	if userID == "" {
		return nil, kernel.Unauthorized("请先登录")
	}
	if validateCloudAgentID(canvasID, "画布 ID", 80) != nil {
		return nil, BadAuthRequest("需要有效的画布 ID")
	}
	cursor, err := cloudAgentHistoryCursor(before, limit)
	if err != nil {
		return nil, err
	}
	if _, err := s.repo.CanvasProjectMetadataForUser(userID, canvasID); err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, kernel.NotFound("画布不存在")
		}
		return nil, err
	}
	rows, err := s.repo.CloudAgentConversations(userID, canvasID, cursor, limit+1)
	if err != nil {
		return nil, err
	}
	page := &CloudAgentConversationPage{Items: []CloudAgentConversation{}}
	if len(rows) > limit {
		page.NextCursor = encodeCloudAgentHistoryCursor(rows[limit-1])
		rows = rows[:limit]
	}
	for _, run := range rows {
		page.Items = append(page.Items, cloudAgentConversationSummary(run))
	}
	return page, nil
}

func cloudAgentConversationSummary(run model.CloudAgentExecution) CloudAgentConversation {
	id := run.ConversationID
	if id == "" {
		id = run.ID
	}
	return CloudAgentConversation{
		ID: id, CanvasID: run.CanvasID, Title: run.Title, LatestRunID: run.ID,
		Status: run.Status, Revision: run.Revision, CleanupPending: run.CleanupPending,
		CreatedAt: run.CreatedAt, UpdatedAt: run.UpdatedAt,
	}
}

// CloudAgentConversationSummaryByID 返回单个对话的最新轮次摘要。
// 当前画布目录之外的已选对话靠它判断是否变化，避免每次轮询都重读全部轮次。
func (s *Service) CloudAgentConversationSummaryByID(userID, conversationID string) (*CloudAgentConversation, error) {
	if userID == "" {
		return nil, kernel.Unauthorized("请先登录")
	}
	if err := validateCloudAgentID(conversationID, "会话 ID", 80); err != nil {
		return nil, err
	}
	row, err := s.repo.CloudAgentConversationLatest(userID, conversationID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, kernel.NotFound("Agent 对话不存在")
	}
	if err != nil {
		return nil, err
	}
	summary := cloudAgentConversationSummary(row)
	return &summary, nil
}

func (s *Service) CloudAgentConversationRuns(userID, conversationID, after string, limit int) (*CloudAgentConversationRunPage, error) {
	if userID == "" {
		return nil, kernel.Unauthorized("请先登录")
	}
	if err := validateCloudAgentID(conversationID, "会话 ID", 80); err != nil {
		return nil, err
	}
	cursor, err := cloudAgentHistoryCursor(after, limit)
	if err != nil {
		return nil, err
	}
	exists, err := s.repo.CloudAgentConversationExists(userID, conversationID)
	if err != nil {
		return nil, err
	}
	if !exists {
		return nil, kernel.NotFound("Agent 对话不存在")
	}
	rows, err := s.repo.CloudAgentConversationRuns(userID, conversationID, cursor, limit+1)
	if err != nil {
		return nil, err
	}
	page := &CloudAgentConversationRunPage{Items: []*CloudAgentRun{}}
	if len(rows) > limit {
		page.NextCursor = encodeCloudAgentHistoryCursor(rows[limit-1])
		rows = rows[:limit]
	}
	// Bound the lifetime of hydrated transcripts and compressed input bodies.
	// A requested page can have up to 100 turns, each with its own transcript.
	for len(rows) > 0 {
		n := min(16, len(rows))
		ids := make([]string, n)
		for i := range ids {
			ids[i] = rows[i].ID
		}
		group, err := s.repo.CloudAgentViewRows(userID, conversationID, ids)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, kernel.NotFound("Agent 对话不存在")
		}
		if err != nil {
			return nil, err
		}
		views := make([]*agentRunView, len(group))
		for i := range group {
			if views[i], err = s.decodeAgentView(&group[i]); err != nil {
				return nil, err
			}
		}
		facts, err := s.agentViewFacts(userID, views)
		if err != nil {
			return nil, err
		}
		for _, view := range views {
			run, err := s.cloudAgentExecutionOutput(view, facts)
			if err != nil {
				return nil, err
			}
			page.Items = append(page.Items, run)
		}
		rows = rows[n:]
	}
	return page, nil
}

type agentRunView struct {
	skillAdmin bool
	task       *model.Task
	run        *model.CloudAgentExecution
	initial    cloudAgentState
	state      cloudAgentRuntime
	stateErr   error
	archived   []model.CloudAgentEventRecord
}

func (s *Service) decodeAgentView(row *repository.CloudAgentViewRow) (*agentRunView, error) {
	task, run := &row.Task, &row.Run
	if task.ID == "" || task.UserID == "" || task.ID != run.ID || task.UserID != run.UserID || task.Operation != cloudAgentOperation {
		return nil, kernel.NotFound("Agent 运行不存在")
	}
	state, decodeErr := cloudAgentDecode(run)
	var initial cloudAgentState
	var ok bool
	if run.CheckpointVersion == 2 && decodeErr == nil {
		// Identity and control columns are checked independently of the
		// checkpoint. Never expose an approval from a mismatched request.
		if run.CanvasID != task.ProjectID || state.ParentID != run.ParentID {
			return nil, kernel.NotFound("Agent 运行不存在")
		}
	} else {
		carrier := task
		if run.CheckpointVersion == 2 && task.InputJSON == "" {
			// Only a damaged v2 snapshot needs another read. Preserve the
			// original request fallback without trusting stale task metadata.
			var err error
			carrier, err = s.repo.TaskForUser(task.UserID, task.ID)
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return nil, kernel.NotFound("Agent 运行不存在")
			}
			if err != nil {
				return nil, err
			}
			if carrier.ID != task.ID || carrier.UserID != task.UserID || carrier.Operation != task.Operation || carrier.ProjectID != task.ProjectID {
				return nil, kernel.NotFound("Agent 运行不存在")
			}
		}
		initial, ok = cloudAgentInitialFromTask(carrier)
	}
	if !ok {
		var err error
		initial, err = cloudAgentInitialFromCheckpoint(task, run, &state, decodeErr)
		if err != nil {
			return nil, err
		}
	}
	if decodeErr != nil {
		// A damaged terminal checkpoint is still readable. Never advertise
		// approvals, active work, or recovery options from invalid state.
		state = cloudAgentRuntime{Request: initial.Request, ParentID: initial.ParentID, Skills: initial.Skills, SkillVersions: initial.SkillVersions, TaskIDs: []string{task.ID}, Events: []CloudAgentEvent{}}
	}
	return &agentRunView{task: task, run: run, initial: initial, state: state, stateErr: decodeErr, archived: row.ArchivedEvents}, nil
}

func (s *Service) agentViewFacts(userID string, views []*agentRunView) (*cloudAgentPageFacts, error) {
	states := make(map[string]*cloudAgentRuntime, len(views))
	var failed []string
	// 已降权的管理员不能依靠旧对话中的创建时角色继续查看脚本诊断。
	var roleChecked, admin bool
	for _, view := range views {
		if view.state.Request.WorkspaceAdmin && view.stateErr == nil {
			if !roleChecked {
				var err error
				admin, err = s.skillDomain().IsAdministrator(userID)
				if err != nil {
					return nil, err
				}
				roleChecked = true
			}
			view.skillAdmin = admin
		}
		states[view.run.ID] = &view.state
		if view.run.Status == "failed" {
			failed = append(failed, view.run.ID)
		}
	}
	return s.loadCloudAgentPageFacts(userID, states, failed...)
}

func (s *Service) loadAgentView(userID, id string) (*agentRunView, error) {
	if userID == "" || id == "" {
		return nil, kernel.NotFound("Agent 运行不存在")
	}
	rows, err := s.repo.CloudAgentViewRows(userID, "", []string{id})
	if errors.Is(err, gorm.ErrRecordNotFound) {
		// Only a legacy carrier without an execution row can be initialized.
		// Never overwrite an existing execution with missing input or archive.
		if _, lookupErr := s.repo.CloudAgentRevision(userID, id); lookupErr == nil {
			return nil, kernel.NotFound("Agent 运行不存在")
		} else if !errors.Is(lookupErr, gorm.ErrRecordNotFound) {
			return nil, lookupErr
		}
		task, initial, taskErr := s.cloudAgentTask(userID, id)
		if taskErr != nil {
			return nil, taskErr
		}
		if err = s.ensureCloudAgentExecution(task, initial); err != nil {
			if agentStorageCapacityError(err) {
				if cleanupErr := s.repo.FailCloudAgentReservation(userID, id, err.Error()); cleanupErr != nil {
					return nil, errors.Join(err, cleanupErr)
				}
			}
			return nil, err
		}
		rows, err = s.repo.CloudAgentViewRows(userID, "", []string{id})
	}
	if err != nil {
		return nil, err
	}
	return s.decodeAgentView(&rows[0])
}
