package repository

import (
	"errors"

	"yingce/backend/internal/model"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

var ErrNovelImportRequestConflict = errors.New("novel import request content changed")
var ErrNovelImportProjectDeleted = errors.New("imported novel project no longer exists")

func (r *Repository) NovelProjectImportReceipt(userID, requestID string) (*model.NovelProjectImportReceipt, error) {
	var receipt model.NovelProjectImportReceipt
	if err := r.db.Where("user_id = ? AND request_id = ?", userID, requestID).First(&receipt).Error; err != nil {
		return nil, err
	}
	var project model.NovelProject
	if err := r.db.Select("id").Where("id = ? AND user_id = ?", receipt.ProjectID, userID).First(&project).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, ErrNovelImportProjectDeleted
		}
		return nil, err
	}
	return &receipt, nil
}

func (r *Repository) CreateNovelProjectImport(data *NovelExportSnapshot, receipt *model.NovelProjectImportReceipt) (*model.NovelProjectImportReceipt, error) {
	if data == nil || receipt == nil || receipt.ID == "" || receipt.UserID == "" || receipt.RequestID == "" || receipt.PayloadHash == "" || receipt.ProjectID == "" || data.Project.ID != receipt.ProjectID || data.Project.UserID != receipt.UserID {
		return nil, errors.New("invalid novel import records")
	}
	var result *model.NovelProjectImportReceipt
	err := r.db.Transaction(func(tx *gorm.DB) error {
		// Claim first: the unique key serializes retries before any content writes.
		claim := tx.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "user_id"}, {Name: "request_id"}}, DoNothing: true}).Create(receipt)
		if claim.Error != nil {
			return claim.Error
		}
		if claim.RowsAffected == 0 {
			var existing model.NovelProjectImportReceipt
			if err := tx.Where("user_id = ? AND request_id = ?", receipt.UserID, receipt.RequestID).First(&existing).Error; err != nil {
				return err
			}
			if existing.PayloadHash != receipt.PayloadHash {
				return ErrNovelImportRequestConflict
			}
			var count int64
			if err := tx.Model(&model.NovelProject{}).Where("id = ? AND user_id = ?", existing.ProjectID, existing.UserID).Count(&count).Error; err != nil {
				return err
			}
			if count == 0 {
				return ErrNovelImportProjectDeleted
			}
			result = &existing
			return nil
		}
		if err := tx.Create(&data.Project).Error; err != nil {
			return err
		}
		collections := []struct {
			rows        any
			count       int
			withoutTask bool
		}{
			{&data.Chapters, len(data.Chapters), false},
			{&data.ChapterCandidates, len(data.ChapterCandidates), true},
			{&data.ChapterVersions, len(data.ChapterVersions), false},
			{&data.PlanNodes, len(data.PlanNodes), false},
			{&data.PlanCandidates, len(data.PlanCandidates), true},
			{&data.PlanVersions, len(data.PlanVersions), false},
			{&data.ReferenceBooks, len(data.ReferenceBooks), false},
			{&data.ReferenceChapters, len(data.ReferenceChapters), false},
			{&data.ReferenceEntries, len(data.ReferenceEntries), true},
			{&data.ReferenceVersions, len(data.ReferenceVersions), false},
			{&data.StoryAnalyses, len(data.StoryAnalyses), true},
			{&data.StoryVersions, len(data.StoryVersions), false},
			{&data.Audits, len(data.Audits), true},
		}
		for _, collection := range collections {
			if collection.count == 0 {
				continue
			}
			query := tx
			if collection.withoutTask {
				query = query.Omit("TaskID")
			}
			if err := query.CreateInBatches(collection.rows, 100).Error; err != nil {
				return err
			}
		}
		result = receipt
		return nil
	})
	return result, err
}
