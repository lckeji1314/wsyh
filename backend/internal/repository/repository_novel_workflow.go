package repository

import (
	"time"

	"gorm.io/gorm/clause"
	"yingce/backend/internal/model"
)

func (r *Repository) NovelWorkflow(userID, projectID, id string) (*model.NovelWorkflow, error) {
	var row model.NovelWorkflow
	err := r.db.First(&row, "id = ? AND user_id = ? AND project_id = ?", id, userID, projectID).Error
	return &row, err
}

func (r *Repository) NovelWorkflowByRequest(userID, projectID, requestID string) (*model.NovelWorkflow, error) {
	var row model.NovelWorkflow
	err := r.db.First(&row, "user_id = ? AND project_id = ? AND request_id = ?", userID, projectID, requestID).Error
	return &row, err
}

func (r *Repository) NovelWorkflows(userID, projectID string) ([]model.NovelWorkflow, error) {
	rows := []model.NovelWorkflow{}
	err := r.db.Where("user_id = ? AND project_id = ?", userID, projectID).Order("created_at DESC, id DESC").Limit(50).Find(&rows).Error
	return rows, err
}

func (r *Repository) HasOpenNovelWorkflow(projectID string) (bool, error) {
	var count int64
	err := r.db.Model(&model.NovelWorkflow{}).Where("project_id = ? AND (status NOT IN ? OR current_task_id <> '')", projectID, []string{"completed", "cancelled"}).Count(&count).Error
	return count > 0, err
}

func (r *Repository) ActiveNovelWorkflows(after string, limit int) ([]model.NovelWorkflow, error) {
	rows := []model.NovelWorkflow{}
	err := r.db.Where("id > ? AND (status IN ? OR current_task_id <> '')", after, []string{"running", "waiting_author"}).Order("id").Limit(limit).Find(&rows).Error
	return rows, err
}

func (r *Repository) CreateNovelWorkflow(row *model.NovelWorkflow) error {
	return r.db.Create(row).Error
}

// The caller locks the project first, matching adoption and all manuscript writes.
func (r *Repository) SaveNovelWorkflow(row *model.NovelWorkflow, revision int64) error {
	row.Revision, row.UpdatedAt = revision+1, time.Now()
	result := r.db.Model(&model.NovelWorkflow{}).Where("id = ? AND user_id = ? AND revision = ?", row.ID, row.UserID, revision).Select("*").Omit("id", "created_at").Updates(row)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrCreationConflict
	}
	return nil
}

func (r *Repository) NovelWorkflowSteps(id string) ([]model.NovelWorkflowStep, error) {
	rows := []model.NovelWorkflowStep{}
	err := r.db.Where("workflow_id = ?", id).Order("created_at, id").Find(&rows).Error
	return rows, err
}

func (r *Repository) CreateNovelWorkflowStep(row *model.NovelWorkflowStep) error {
	return r.db.Create(row).Error
}

func (r *Repository) FinishNovelWorkflowStep(id, taskID, status, message string) error {
	return r.db.Model(&model.NovelWorkflowStep{}).Where("workflow_id = ? AND task_id = ? AND status = 'running'", id, taskID).Updates(map[string]any{"status": status, "error": message, "updated_at": time.Now()}).Error
}

// Include every order, including an earlier attempt's unsettled or refunded order.
func (r *Repository) NovelWorkflowOrders(userID, id string) ([]model.BillingOrder, error) {
	rows := []model.BillingOrder{}
	err := r.db.Where("user_id = ? AND task_id IN (?)", userID, r.db.Model(&model.NovelWorkflowStep{}).Select("task_id").Where("workflow_id = ?", id)).Find(&rows).Error
	return rows, err
}

func (r *Repository) LockNovelWorkflowCatalog(channelID, logicalID string) error {
	if channelID != "" {
		if err := r.LockSystemChannelConfiguration([]string{channelID}); err != nil {
			return err
		}
		var models []model.ChannelModel
		if err := r.db.Clauses(clause.Locking{Strength: "UPDATE"}).Where("channel_id = ?", channelID).Order("id").Find(&models).Error; err != nil {
			return err
		}
		var tiers []model.ChannelModelPriceTier
		if err := r.db.Clauses(clause.Locking{Strength: "UPDATE"}).Where("channel_model_id IN (?)", r.db.Model(&model.ChannelModel{}).Select("id").Where("channel_id = ?", channelID)).Order("id").Find(&tiers).Error; err != nil {
			return err
		}
	}
	if logicalID != "" {
		var row model.LogicalModel
		return r.db.Clauses(clause.Locking{Strength: "UPDATE"}).First(&row, "id = ?", logicalID).Error
	}
	return nil
}
