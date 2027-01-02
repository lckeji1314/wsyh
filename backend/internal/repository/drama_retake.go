package repository

import (
	"time"

	"gorm.io/gorm/clause"

	"yingce/backend/internal/model"
)

// 创建事务已锁住剧集和原段。两个窗口即使使用不同操作号，也不能并发购买同一版补片。
func (r *Repository) HasActiveDramaRetake(row *model.DramaRetake) (bool, error) {
	var count int64
	err := r.db.Model(&model.DramaRetake{}).Where("project_id = ? AND segment_id = ? AND revision = ? AND source_resource_id = ? AND status IN ?", row.ProjectID, row.SegmentID, row.Revision, row.SourceResourceID, []string{"generating", "rendering"}).Count(&count).Error
	return count > 0, err
}

// 只在覆盖正片尾部时传播续接失效，既有的并行及同场切断规则仍生效。
func (r *Repository) InvalidateDramaRetakeTail(segment *model.DramaSegment) error {
	ids, err := markLaterSegmentsStale(r.db, segment.EpisodeID, segment.SegmentIndex)
	if err != nil || len(ids) == 0 {
		return err
	}
	return r.db.Model(&model.DramaJob{}).
		Where("project_id = ? AND episode_id = ? AND shot_id IN ? AND kind IN ? AND status = ?", segment.ProjectID, segment.EpisodeID, ids, []string{model.DramaJobSegmentVideo, model.DramaJobSegmentPrompt}, model.DramaJobQueued).
		Updates(map[string]any{"status": model.DramaJobCanceled, "updated_at": time.Now()}).Error
}

func (r *Repository) DramaRetakeForOperation(userID, projectID, operationID string) (*model.DramaRetake, error) {
	var row model.DramaRetake
	err := r.db.Where("user_id = ? AND project_id = ? AND operation_id = ?", userID, projectID, operationID).First(&row).Error
	return &row, err
}

func (r *Repository) DramaRetake(userID, projectID, id string) (*model.DramaRetake, error) {
	var row model.DramaRetake
	err := r.db.Where("user_id = ? AND project_id = ? AND id = ?", userID, projectID, id).First(&row).Error
	return &row, err
}

func (r *Repository) DramaRetakes(userID, projectID, segmentID string) ([]model.DramaRetake, error) {
	rows := []model.DramaRetake{}
	err := r.db.Where("user_id = ? AND project_id = ? AND segment_id = ?", userID, projectID, segmentID).Order("created_at DESC, id DESC").Limit(100).Find(&rows).Error
	return rows, err
}

// 仅由创建和采用事务调用。版本、活动素材和状态都可能在准备媒体期间改变。
func (r *Repository) LockDramaRetakeSource(row *model.DramaRetake) (*model.DramaSegment, error) {
	var segment model.DramaSegment
	err := r.db.Clauses(clause.Locking{Strength: "UPDATE"}).
		Where("id = ? AND project_id = ? AND episode_id = ? AND revision = ? AND video_resource_id = ?", row.SegmentID, row.ProjectID, row.EpisodeID, row.Revision, row.SourceResourceID).
		Where("video_status IN ?", []string{model.DramaMediaReady, model.DramaMediaStale}).
		First(&segment).Error
	return &segment, err
}

// 新操作必须与任务和订单一起提交，重复请求不产生第二份预留。
func (r *Repository) InsertDramaRetake(row *model.DramaRetake) (bool, error) {
	result := r.db.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "user_id"}, {Name: "project_id"}, {Name: "operation_id"}}, DoNothing: true}).Create(row)
	return result.RowsAffected == 1, result.Error
}

// 只取当前阶段已结束或丢失任务的记录，避免长任务占满扫描窗口。
func (r *Repository) CompletedDramaRetakeTasks(limit int) ([]model.DramaRetake, error) {
	var rows []model.DramaRetake
	err := r.db.Model(&model.DramaRetake{}).Select("drama_retakes.*").
		Joins("LEFT JOIN tasks AS t ON t.id = CASE WHEN drama_retakes.status = 'generating' THEN drama_retakes.generate_task_id ELSE drama_retakes.render_task_id END").
		Where("drama_retakes.status IN ? AND (t.id IS NULL OR t.status IN ?)", []string{"generating", "rendering"}, []string{string(model.TaskStatusSucceeded), string(model.TaskStatusFailed), string(model.TaskStatusCancelled)}).
		Order("drama_retakes.updated_at ASC, drama_retakes.id ASC").Limit(limit).Find(&rows).Error
	return rows, err
}

// 多个进程可同时看到同一任务的终态，只有成功领取状态转换的一方可创建后续合成任务。
func (r *Repository) AdvanceDramaRetake(row *model.DramaRetake, expected string) error {
	res := r.db.Model(&model.DramaRetake{}).Where("id = ? AND user_id = ? AND project_id = ? AND status = ?", row.ID, row.UserID, row.ProjectID, expected).
		Updates(map[string]any{"status": row.Status, "render_task_id": row.RenderTaskID, "patch_resource_id": row.PatchResourceID, "patch_from_ms": row.PatchFromMs, "resource_id": row.ResourceID, "error": row.Error, "updated_at": time.Now()})
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected != 1 {
		return ErrDramaJobChanged
	}
	return nil
}

// 兼容手工导入的视频或没有历史版本的早期项目，采用前补齐原版。
func (r *Repository) EnsureDramaRetakeOriginal(row *model.DramaRetake, segment *model.DramaSegment, id string) error {
	var count int64
	if err := r.db.Model(&model.DramaTake{}).Where("project_id = ? AND owner_id = ? AND kind = ? AND resource_id = ? AND COALESCE(content_duration_ms,0) = ?", row.ProjectID, row.SegmentID, "video", row.SourceResourceID, segment.VideoContentDurationMs).Count(&count).Error; err != nil {
		return err
	}
	if count > 0 {
		return nil
	}
	return r.CreateDramaTake(&model.DramaTake{ID: id, ProjectID: row.ProjectID, OwnerID: row.SegmentID, Kind: "video", ResourceID: row.SourceResourceID, DurationMs: row.SourceDurationMs, ContentDurationMs: segment.VideoContentDurationMs, Prompt: "局部补拍前原版", CreatedAt: time.Now()})
}
