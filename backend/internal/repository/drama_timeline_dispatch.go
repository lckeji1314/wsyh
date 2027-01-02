package repository

import "yingce/backend/internal/model"

// 同一生效位置至少有两条确认时才可能冲突。按项目一次筛出需做来源校验的集，避免逐段读库。
func (r *Repository) DramaTimelineCandidateEpisodes(projectID string) ([]string, error) {
	var ids []string
	err := r.db.Model(&model.DramaStoryFact{}).
		Where("project_id = ? AND predicate = ? AND status = ?", projectID, "timeline", "confirmed").
		Group("episode_id, shot_number").Having("COUNT(*) > 1").Pluck("episode_id", &ids).Error
	return ids, err
}

// DramaTimelineMarkers 只取当前集的已确认标注。调用方还需核实来源，时序归属由领域规则判定。
func (r *Repository) DramaTimelineMarkers(projectID, episodeID string) ([]model.DramaStoryFact, error) {
	var markers []model.DramaStoryFact
	err := r.db.Where("project_id = ? AND episode_id = ? AND predicate = ? AND status = ?", projectID, episodeID, "timeline", "confirmed").
		Order("shot_number").Find(&markers).Error
	return markers, err
}

// DramaTaskHasDispatchHistory 检查原单所有调用及路由尝试，包含轮询和先前路由的未知回执。
// 仅新的 not_sent 记录不能推翻更早的已受理证据。
func (r *Repository) DramaTaskHasDispatchHistory(taskID string) (bool, error) {
	var log model.ApiCallLog
	hit := r.db.Select("id").Where("task_id = ?", taskID).Limit(1).Find(&log)
	if hit.Error != nil || hit.RowsAffected > 0 {
		return hit.RowsAffected > 0, hit.Error
	}
	var attempt model.RouteAttempt
	hit = r.db.Select("id").Where("task_id = ? AND (COALESCE(dispatch_state, '') <> ? OR COALESCE(provider_request_id, '') <> '')", taskID, "not_sent").Limit(1).Find(&attempt)
	return hit.RowsAffected > 0, hit.Error
}
