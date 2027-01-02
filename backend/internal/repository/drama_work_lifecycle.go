package repository

import (
	"gorm.io/gorm"
	"yingce/backend/internal/model"
)

// 同一份引用清单用于展示来源、清理孤儿资源及最终物理删除检查。
// 所有分支都保留实际资源 ID，不依赖当前段仍选中该版本。
func dramaWorkResourceRefs(db *gorm.DB) *gorm.DB {
	return db.Table(`(
		SELECT id, user_id, project_id, resource_id, '短剧生产依赖' AS title FROM drama_dependency_snapshots
		UNION ALL SELECT id, user_id, project_id, resource_id, '视频质检证据' FROM drama_quality_reports
		UNION ALL SELECT id, user_id, project_id, resource_id, '后台配音' FROM drama_voice_batch_lines
		UNION ALL SELECT id, user_id, project_id, sample_resource_id, '配音参考音色' FROM drama_voice_batch_lines
		UNION ALL SELECT id, user_id, project_id, source_resource_id, '补拍原片' FROM drama_retakes
		UNION ALL SELECT id, user_id, project_id, patch_resource_id, '补拍片段' FROM drama_retakes
		UNION ALL SELECT id, user_id, project_id, resource_id, '补拍候选' FROM drama_retakes
		UNION ALL SELECT project_id, user_id, project_id, sample_resource_id, '已审核样片' FROM drama_productions
	) AS drama_work_refs`).Where("resource_id <> ''")
}

func dramaReferenceExists(query *gorm.DB) (bool, error) {
	var hit int
	err := query.Select("1").Limit(1).Scan(&hit).Error
	return hit == 1, err
}

// 调用方已锁定作品与目标集。还没有公共任务号的待派发配音、合成中的补拍、
// 已从上游收回但尚未由调度器完成写回的结果都不能随项目或分集一起丢弃。
func dramaWorkBusy(tx *gorm.DB, projectID, episodeID string) (bool, error) {
	scoped := func(entity any) *gorm.DB {
		query := tx.Model(entity).Where("project_id = ?", projectID)
		if episodeID != "" {
			query = query.Where("episode_id = ?", episodeID)
		}
		return query
	}
	activeTasks := tx.Model(&model.Task{}).Select("id").
		Where("project_id = ? AND type = ? AND status IN ?", projectID, model.TaskTypeTimelineRender, []model.TaskStatus{model.TaskStatusQueued, model.TaskStatusRunning})
	for _, query := range []*gorm.DB{
		scoped(&model.DramaJob{}).Where("status = ?", model.DramaJobRunning),
		scoped(&model.DramaVoiceBatchLine{}).Where("status IN ?", []string{"pending", "queued", "running"}),
		scoped(&model.DramaRetake{}).Where("status IN ?", []string{"generating", "rendering"}),
		scoped(&model.DramaRenderState{}).Where("task_id IN (?)", activeTasks),
	} {
		if busy, err := dramaReferenceExists(query); busy || err != nil {
			return busy, err
		}
	}
	return false, nil
}

func deleteDramaWork(tx *gorm.DB, projectID, episodeID string) error {
	for _, entity := range []any{
		&model.DramaDependencySnapshot{}, &model.DramaPreflightReview{},
		&model.DramaQualityReport{}, &model.DramaRenderState{},
		&model.DramaVoiceBatchLine{}, &model.DramaRetake{},
	} {
		query := tx.Where("project_id = ?", projectID)
		if episodeID != "" {
			query = query.Where("episode_id = ?", episodeID)
		}
		if err := query.Delete(entity).Error; err != nil {
			return err
		}
	}
	// 剧情事实是全剧资料。删集后来源失效，仍可查看和重新关联，删项目才一并清理。
	if episodeID == "" {
		for _, entity := range []any{&model.DramaStoryFactVersion{}, &model.DramaStoryFact{}} {
			if err := tx.Where("project_id = ?", projectID).Delete(entity).Error; err != nil {
				return err
			}
		}
	}
	return nil
}
