package repository

import (
	"gorm.io/gorm"
	"strings"
	"time"
	"yingce/backend/internal/model"
)

func (r *Repository) WorkbenchRun(userID, id string) (*model.WorkbenchRun, error) {
	var row model.WorkbenchRun
	err := r.db.First(&row, "id = ? AND user_id = ?", id, userID).Error
	return &row, err
}
func (r *Repository) WorkbenchRunByClientKey(userID, key string) (*model.WorkbenchRun, error) {
	var row model.WorkbenchRun
	err := r.db.First(&row, "user_id = ? AND client_key = ?", userID, key).Error
	return &row, err
}
func (r *Repository) CreateWorkbenchRun(row *model.WorkbenchRun) error { return r.db.Create(row).Error }
func (r *Repository) WorkbenchRuns(userID, projectID string) ([]model.WorkbenchRun, error) {
	rows := []model.WorkbenchRun{}
	q := r.db.Where("user_id = ?", userID)
	if projectID != "" {
		q = q.Where("ecommerce_project_id = ?", projectID)
	}
	err := q.Order("updated_at DESC, id DESC").Limit(100).Find(&rows).Error
	return rows, err
}
func (r *Repository) WorkbenchRunSteps(userID, runID string) ([]model.WorkbenchRunStep, error) {
	rows := []model.WorkbenchRunStep{}
	err := r.db.Where("user_id = ? AND run_id = ?", userID, runID).Order("created_at,id").Find(&rows).Error
	return rows, err
}
func (r *Repository) WorkbenchRunStep(userID, runID, id string) (*model.WorkbenchRunStep, error) {
	var row model.WorkbenchRunStep
	err := r.db.First(&row, "id = ? AND user_id = ? AND run_id = ?", id, userID, runID).Error
	return &row, err
}
func (r *Repository) WorkbenchRunStepByKey(userID, runID, key string) (*model.WorkbenchRunStep, error) {
	var row model.WorkbenchRunStep
	err := r.db.First(&row, "user_id = ? AND run_id = ? AND client_key = ?", userID, runID, key).Error
	return &row, err
}
func (r *Repository) SaveWorkbenchRunStep(row *model.WorkbenchRunStep) error {
	return r.db.Save(row).Error
}

func (r *Repository) TouchSubmittedWorkbenchRunStep(id, taskID string) error {
	return r.db.Model(&model.WorkbenchRunStep{}).Where("id = ? AND task_id = ? AND status = ?", id, taskID, "submitted").UpdateColumn("updated_at", time.Now()).Error
}
func (r *Repository) InvalidateWorkbenchRunPrepared(runID string) error {
	return r.db.Model(&model.WorkbenchRunStep{}).Where("run_id = ? AND status = ?", runID, "prepared").Updates(map[string]any{"status": "stale", "updated_at": time.Now()}).Error
}

func (r *Repository) SupersedeWorkbenchQuotes(runID, kind, shotID string) error {
	return r.db.Model(&model.WorkbenchRunStep{}).Where("run_id = ? AND kind = ? AND shot_id = ? AND status = ?", runID, kind, shotID, "prepared").Updates(map[string]any{"status": "stale", "updated_at": time.Now()}).Error
}

func (r *Repository) InvalidateWorkbenchRunRenders(runID string) error {
	return r.db.Model(&model.WorkbenchRunStep{}).Where("run_id = ? AND kind = ? AND status = ?", runID, "render", "prepared").Updates(map[string]any{"status": "stale", "updated_at": time.Now()}).Error
}
func (r *Repository) MutateWorkbenchRun(userID, id string, revision int64, fn func(*model.WorkbenchRun, *Repository) error) error {
	return r.Transaction(func(repo *Repository) error {
		q := repo.db.Model(&model.WorkbenchRun{}).Where("id = ? AND user_id = ?", id, userID)
		if revision > 0 {
			q = q.Where("revision = ?", revision)
		}
		result := q.UpdateColumn("revision", gorm.Expr("revision"))
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return ErrCreationConflict
		}
		row, err := repo.WorkbenchRun(userID, id)
		if err != nil {
			return err
		}
		if err = fn(row, repo); err != nil {
			return err
		}
		row.Revision++
		row.UpdatedAt = time.Now()
		return repo.db.Save(row).Error
	})
}
func (r *Repository) SubmittedWorkbenchRunSteps(limit int) ([]model.WorkbenchRunStep, error) {
	rows := []model.WorkbenchRunStep{}
	err := r.db.Where("status = ?", "submitted").Order("updated_at,id").Limit(limit).Find(&rows).Error
	return rows, err
}

func (r *Repository) WorkbenchRunStorageUsage(userID string) (int64, int64, error) {
	var usage struct {
		Count int64
		Bytes int64
	}
	byteSum := func(columns ...string) string {
		parts := make([]string, 0, len(columns))
		for _, column := range columns {
			expression := "length(CAST(COALESCE(" + column + ",'') AS BLOB))"
			if r.Dialect() == "postgres" {
				expression = "octet_length(COALESCE(" + column + ",''))"
			}
			parts = append(parts, expression)
		}
		return strings.Join(parts, "+")
	}
	query := "SELECT (SELECT COUNT(*) FROM workbench_runs WHERE user_id = ?) + (SELECT COUNT(*) FROM workbench_run_steps WHERE user_id = ?) AS count, (SELECT COALESCE(SUM(" + byteSum("input_json", "plan_json") + "),0) FROM workbench_runs WHERE user_id = ?) + (SELECT COALESCE(SUM(" + byteSum("request_json", "result_json", "quote_json", "resource_signatures_json", "price_signature") + "),0) FROM workbench_run_steps WHERE user_id = ?) AS bytes"
	err := r.db.Raw(query, userID, userID, userID, userID).Scan(&usage).Error
	return usage.Count, usage.Bytes, err
}
