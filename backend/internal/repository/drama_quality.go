package repository

import (
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"yingce/backend/internal/model"
)

// 列表与渲染采用同一有效性判断。换顺序时展示最新序号，修订、源视频、出点或规则变更会使旧结论失效。
func (r *Repository) currentDramaQualityQuery(userID, projectID, episodeID, rule string) *gorm.DB {
	query := r.db.Table("drama_quality_reports AS qc").
		Joins("JOIN drama_segments AS s ON s.id = qc.segment_id AND s.project_id = qc.project_id AND s.episode_id = qc.episode_id AND s.revision = qc.revision AND s.video_resource_id = qc.resource_id AND COALESCE(s.video_content_duration_ms, 0) = qc.content_duration_ms").
		Joins("JOIN resources AS media ON media.id = qc.resource_id AND media.user_id = qc.user_id AND media.mime_type LIKE 'video/%' AND media.status = ?", model.ResourceStatusReady).
		Where("qc.user_id = ? AND qc.project_id = ? AND qc.rule_version = ?", userID, projectID, rule)
	if episodeID != "" {
		query = query.Where("qc.episode_id = ?", episodeID)
	}
	return query
}

func (r *Repository) DramaQualityBlocker(userID, projectID, episodeID, rule string) (*model.DramaQualityReport, error) {
	var report model.DramaQualityReport
	err := r.currentDramaQualityQuery(userID, projectID, episodeID, rule).
		Select("qc.id, s.segment_index").
		Where("qc.decision = ? OR (qc.status IN ? AND COALESCE(qc.decision, '') <> ?)", "retake", []string{"failed", "unavailable"}, "accept").
		Order("s.segment_index").Take(&report).Error
	return &report, err
}

func (r *Repository) CurrentDramaQuality(userID, projectID, episodeID, rule string, offset, limit int) ([]model.DramaQualityReport, int64, error) {
	query := r.currentDramaQualityQuery(userID, projectID, episodeID, rule)
	var total int64
	if err := query.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	rows := []model.DramaQualityReport{}
	err := query.Select("qc.id, qc.episode_id, qc.segment_id, s.segment_index, qc.revision, qc.resource_id, qc.content_duration_ms, qc.rule_version, qc.status, qc.issues_json, qc.decision, qc.note, qc.review_version, qc.reviewed_at, qc.created_at").Order("qc.created_at DESC, qc.id DESC").Offset(offset).Limit(limit).Scan(&rows).Error
	return rows, total, err
}

func (r *Repository) DramaQualityBySource(userID string, segment model.DramaSegment, rule string) (*model.DramaQualityReport, error) {
	var row model.DramaQualityReport
	err := r.db.Where("user_id = ? AND project_id = ? AND segment_id = ? AND revision = ? AND resource_id = ? AND content_duration_ms = ? AND rule_version = ?",
		userID, segment.ProjectID, segment.ID, segment.Revision, segment.VideoResourceID, segment.VideoContentDurationMs, rule).First(&row).Error
	return &row, err
}

func (r *Repository) DramaQualityShotIntents(segment model.DramaSegment) ([]model.DramaShot, error) {
	var shots []model.DramaShot
	err := r.db.Select("segment_index, duration_ms, transition, action").
		Where("project_id = ? AND episode_id = ? AND segment_index = ?", segment.ProjectID, segment.EpisodeID, segment.SegmentIndex).
		Order("position").Find(&shots).Error
	return shots, err
}

// 仅提取当前批需要的段标识和剪辑范围，避免取回整集提示词和所有历史报告。
func (r *Repository) MissingDramaQuality(userID, projectID, episodeID, rule string, limit int) ([]model.DramaSegment, int64, error) {
	query := r.db.Table("drama_segments AS s").
		Joins("JOIN resources AS media ON media.id = s.video_resource_id AND media.user_id = ? AND media.mime_type LIKE 'video/%' AND media.status = ?", userID, model.ResourceStatusReady).
		Joins("LEFT JOIN drama_quality_reports AS qc ON qc.segment_id = s.id AND qc.user_id = ? AND qc.project_id = s.project_id AND qc.episode_id = s.episode_id AND qc.resource_id = s.video_resource_id AND qc.revision = s.revision AND qc.content_duration_ms = COALESCE(s.video_content_duration_ms, 0) AND qc.rule_version = ?", userID, rule).
		Where("s.project_id = ? AND s.episode_id = ? AND s.video_status = ?", projectID, episodeID, model.DramaMediaReady).
		Where("qc.id IS NULL OR (qc.status = ? AND qc.decision = '')", "unavailable")
	var total int64
	if err := query.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	var rows []model.DramaSegment
	err := query.Select("s.id, s.project_id, s.episode_id, s.segment_index, s.revision, s.video_resource_id, s.video_content_duration_ms, s.video_status").
		Order("CASE WHEN qc.id IS NULL THEN 0 ELSE 1 END, s.segment_index").Limit(limit).Scan(&rows).Error
	return rows, total, err
}

// 先锁定当前段，再处理质检结论。项目被删除或结果迟到时禁止将其当作当前版本。
func (r *Repository) LockDramaQualitySource(report *model.DramaQualityReport) (*model.DramaSegment, error) {
	var segment model.DramaSegment
	err := r.db.Clauses(clause.Locking{Strength: "UPDATE"}).
		Where("project_id = ? AND episode_id = ? AND id = ? AND revision = ? AND video_resource_id = ? AND COALESCE(video_content_duration_ms, 0) = ?",
			report.ProjectID, report.EpisodeID, report.SegmentID, report.Revision, report.ResourceID, report.ContentDurationMs).
		First(&segment).Error
	return &segment, err
}

func (r *Repository) StoreDramaQuality(report *model.DramaQualityReport) error {
	result := r.db.Clauses(clause.OnConflict{DoNothing: true}).Create(report)
	if result.Error != nil || result.RowsAffected == 1 || report.Status == "unavailable" {
		return result.Error
	}
	// 检测环境恢复后只补齐未审且尚未检测的旧记录，已审或已有实际结论时不能覆盖。
	return r.db.Model(&model.DramaQualityReport{}).
		Where("user_id = ? AND project_id = ? AND segment_id = ? AND revision = ? AND resource_id = ? AND content_duration_ms = ? AND rule_version = ?",
			report.UserID, report.ProjectID, report.SegmentID, report.Revision, report.ResourceID, report.ContentDurationMs, report.RuleVersion).
		Where("status = ? AND decision = ?", "unavailable", "").
		Updates(map[string]any{"status": report.Status, "issues_json": report.IssuesJSON, "review_version": gorm.Expr("review_version + 1")}).Error
}

func (r *Repository) DramaQualityByID(userID, projectID, id string) (*model.DramaQualityReport, error) {
	var row model.DramaQualityReport
	err := r.db.Where("user_id = ? AND project_id = ? AND id = ?", userID, projectID, id).First(&row).Error
	return &row, err
}

func (r *Repository) ReviewDramaQuality(report *model.DramaQualityReport, decision, note string) (bool, error) {
	res := r.db.Model(&model.DramaQualityReport{}).Where("id = ? AND user_id = ? AND project_id = ? AND review_version = ?", report.ID, report.UserID, report.ProjectID, report.ReviewVersion).
		Updates(map[string]any{"decision": decision, "note": note, "review_version": gorm.Expr("review_version + 1"), "reviewed_at": time.Now()})
	return res.RowsAffected == 1, res.Error
}
