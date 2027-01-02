package database

import (
	"yingce/backend/internal/model"

	"gorm.io/gorm"
)

// 已有关联只描述当前状态，不能据此反推历史订单的计费项目。
// 保持旧任务的 drama_billing_project_id 为 NULL，避免把未确认的归属写进账单。
func migrateDramaProductionControl(tx *gorm.DB) error {
	if err := ensureColumnsIfTableExists(tx, &model.Task{}, "DramaBillingProjectID"); err != nil {
		return err
	}
	if err := ensureIndex(tx, &model.Task{}, "DramaBillingProjectID"); err != nil {
		return err
	}
	if err := ensureColumnsIfTableExists(tx, &model.DramaProduction{},
		"ScheduleToken", "ScheduleUntil", "PriceSnapshotJSON",
		"SampleEpisodeID", "SampleEpisodeRevision", "SampleResourceID"); err != nil {
		return err
	}
	if err := ensureColumnsIfTableExists(tx, &model.DramaEpisode{}, "ReviewSnapshot"); err != nil {
		return err
	}
	if err := ensureColumnsIfTableExists(tx, &model.DramaJob{}, "DispatchRank"); err != nil {
		return err
	}
	return tx.AutoMigrate(
		&model.DramaStoryFact{}, &model.DramaStoryFactVersion{},
		&model.DramaQualityReport{},
		&model.DramaDependencySnapshot{}, &model.DramaPreflightReview{},
		&model.DramaRenderState{}, &model.DramaRetake{},
		&model.DramaVoiceBatchLine{},
	)
}
