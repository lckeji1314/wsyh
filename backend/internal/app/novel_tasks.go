package app

import (
	"encoding/base64"
	"encoding/json"
	"strings"
	"time"

	"yingce/backend/internal/repository"
)

type NovelTaskSummary = repository.NovelTaskSummary

type NovelTaskPage struct {
	Tasks      []TaskSummary    `json:"tasks"`
	NextCursor string           `json:"nextCursor,omitempty"`
	Summary    NovelTaskSummary `json:"summary"`
}

type novelTaskCursor struct {
	ProjectID string    `json:"projectId"`
	CreatedAt time.Time `json:"createdAt"`
	ID        string    `json:"id"`
}

// NovelTasks reads persisted lifecycle and billing snapshots without reconciling
// generation results or changing an order's settlement state.
func (s *Service) NovelTasks(userID, projectID string, pageSize int, cursorValue string) (*NovelTaskPage, error) {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	if pageSize < 1 || pageSize > 100 {
		return nil, BadAuthRequest("每页任务数必须在 1 至 100 之间")
	}
	var before *repository.NovelTaskCursor
	if cursorValue != "" {
		invalid := &AppError{Status: 400, Code: 400, Reason: "invalid_novel_task_cursor", Message: "生成记录分页游标无效，请刷新后重试"}
		if len(cursorValue) > 512 {
			return nil, invalid
		}
		raw, err := base64.RawURLEncoding.DecodeString(cursorValue)
		var cursor novelTaskCursor
		if err != nil || json.Unmarshal(raw, &cursor) != nil || cursor.ProjectID != projectID || cursor.CreatedAt.IsZero() || cursor.ID == "" || len(cursor.ID) > 80 || strings.TrimSpace(cursor.ID) != cursor.ID {
			return nil, invalid
		}
		before = &repository.NovelTaskCursor{CreatedAt: cursor.CreatedAt, ID: cursor.ID}
	}
	rows, err := s.repo.NovelTasksPage(userID, projectID, pageSize, before)
	if err != nil {
		return nil, err
	}
	page := &NovelTaskPage{Tasks: taskSummariesForOutputWithBilling(rows.Tasks, rows.Orders), Summary: rows.Summary}
	if rows.HasMore {
		last := rows.Tasks[len(rows.Tasks)-1]
		raw, err := json.Marshal(novelTaskCursor{ProjectID: projectID, CreatedAt: last.CreatedAt, ID: last.ID})
		if err != nil {
			return nil, err
		}
		page.NextCursor = base64.RawURLEncoding.EncodeToString(raw)
	}
	return page, nil
}
