package repository

import (
	"time"

	"yingce/backend/internal/model"
)

// 分页只加载原授权下的创作任务与回执，不读取请求正文、模型输出和上游配置。
type MCPWorkTaskSummary struct {
	model.MCPWorkAction
	TaskID        string
	TaskType      string
	TaskStatus    model.TaskStatus
	TaskStage     string
	TaskProgress  int
	TaskCreatedAt time.Time
	TaskUpdatedAt time.Time
}

func (r *Repository) MCPWorkTaskPage(userID, tokenID, credentialID string, revision int64, workID string, tools []string, page int) ([]MCPWorkTaskSummary, error) {
	query := r.db.Table("mcp_work_actions AS w").
		Select("w.id, w.user_id, w.source_id, w.source_type, w.source_revision, w.credential_id, w.tool_name, w.status, w.result_json, w.target_id, "+
			"t.id AS task_id, t.type AS task_type, t.status AS task_status, t.stage AS task_stage, t.progress AS task_progress, t.created_at AS task_created_at, t.updated_at AS task_updated_at").
		Joins("JOIN tasks AS t ON t.user_id = w.user_id AND t.approval_id = w.id AND t.submission_hash = w.fingerprint").
		Where("w.user_id = ? AND w.source_type = ? AND w.source_id = ? AND w.tool_name IN ?", userID, "mcp", tokenID, tools).
		Where("w.source_revision = ? AND w.credential_id = ?", revision, credentialID).
		Where("w.status IN ? AND w.fingerprint <> '' AND t.agent_run_id = '' AND t.generation_id = '' AND t.project_id = ''", []string{"submitted", "completed", "failed"})
	if workID != "" {
		query = query.Where("w.id = ?", workID)
	}
	var rows []MCPWorkTaskSummary
	err := query.Order("t.created_at DESC, t.id DESC").Offset((page - 1) * 50).Limit(51).Scan(&rows).Error
	return rows, err
}

// 使用主键游标轮转，长时间运行的批次不会挡住后续已完成的回执。
func (r *Repository) SubmittedMCPCreativeWorks(tools []string, afterID string, limit int) ([]model.MCPWorkAction, error) {
	var rows []model.MCPWorkAction
	err := r.db.Select("id", "user_id", "result_json").
		Where("source_type = ? AND status = ? AND tool_name IN ? AND id > ?", "mcp", "submitted", tools, afterID).
		Order("id").Limit(limit).Find(&rows).Error
	return rows, err
}

// 进度未变时无需读取整批任务正文，也无需争用创作记录写锁。
func (r *Repository) MCPWorkTaskStates(userID string, ids []string) ([]model.Task, error) {
	var rows []model.Task
	err := r.db.Select("id", "status", "progress", "stage").Where("user_id = ? AND id IN ?", userID, ids).Find(&rows).Error
	return rows, err
}
