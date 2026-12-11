package repository

import (
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"time"
	"yingce/backend/internal/model"
)

const sponsorAvailableSQL = "deleted = ? AND enabled = ? AND starts_at <= ? AND ends_at > ? AND (inspiration_id = '' OR EXISTS (SELECT 1 FROM user_inspirations WHERE user_inspirations.id = inspiration_sponsors.inspiration_id AND user_inspirations.status = 'approved'))"

func (r *Repository) InspirationSponsors(now time.Time) ([]model.InspirationSponsor, error) {
	now = now.UTC()
	rows := []model.InspirationSponsor{}
	err := r.db.Where(sponsorAvailableSQL, false, true, now, now).Order("position asc, id asc").Limit(3).Find(&rows).Error
	return rows, err
}
func (r *Repository) AdminInspirationSponsors(page, size int) ([]model.InspirationSponsor, int64, error) {
	var count int64
	if err := r.db.Model(&model.InspirationSponsor{}).Where("deleted = ?", false).Count(&count).Error; err != nil {
		return nil, 0, err
	}
	rows := []model.InspirationSponsor{}
	err := r.db.Where("deleted = ?", false).Order("position asc, id asc").Offset((page - 1) * size).Limit(size).Find(&rows).Error
	return rows, count, err
}
func (r *Repository) InspirationSponsor(id string) (*model.InspirationSponsor, error) {
	var row model.InspirationSponsor
	err := r.db.Where("id = ? AND deleted = ?", id, false).First(&row).Error
	return &row, err
}
func (r *Repository) SaveInspirationSponsor(row *model.InspirationSponsor, expected int64, audit *model.AdminAuditEvent) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		if expected == 0 {
			if err := tx.Create(row).Error; err != nil {
				return err
			}
		} else {
			result := tx.Model(&model.InspirationSponsor{}).Where("id = ? AND revision = ? AND deleted = ?", row.ID, expected, false).
				Select("title", "description", "sponsor_name", "cover_url", "target_url", "inspiration_id", "position", "enabled", "deleted", "starts_at", "ends_at", "revision", "updated_at").Updates(row)
			if result.Error != nil {
				return result.Error
			}
			if result.RowsAffected != 1 {
				return ErrInspirationRevisionConflict
			}
		}
		return tx.Create(audit).Error
	})
}
func (r *Repository) InspirationSponsorStats(ids []string, from, to string) ([]model.InspirationSponsorDaily, error) {
	rows := []model.InspirationSponsorDaily{}
	if len(ids) == 0 {
		return rows, nil
	}
	err := r.db.Where("sponsor_id IN ? AND day >= ? AND day <= ?", ids, from, to).Order("day asc").Find(&rows).Error
	return rows, err
}
func (r *Repository) RecordInspirationSponsorEvent(id string, revision int64, kind, day, receipt string, now time.Time) (bool, error) {
	now = now.UTC()
	accepted := false
	err := r.db.Transaction(func(tx *gorm.DB) error {
		if tx.Dialector.Name() == "sqlite" {
			if err := tx.Model(&model.InspirationSponsor{}).Where("id = ?", id).UpdateColumn("revision", gorm.Expr("revision")).Error; err != nil {
				return err
			}
		}
		var row model.InspirationSponsor
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("id = ? AND revision = ?", id, revision).Where(sponsorAvailableSQL, false, true, now, now).First(&row).Error; err != nil {
			return err
		}
		record := model.InspirationSponsorReceipt{ID: receipt, ExpiresAt: now.Add(7 * 24 * time.Hour)}
		result := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&record)
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected == 0 {
			return nil
		}
		stat := model.InspirationSponsorDaily{SponsorID: id, Day: day}
		column := "impressions"
		if kind == "click" {
			column = "clicks"
			stat.Clicks = 1
		} else {
			stat.Impressions = 1
		}
		if err := tx.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "sponsor_id"}, {Name: "day"}}, DoUpdates: clause.Assignments(map[string]any{column: gorm.Expr(column + " + 1")})}).Create(&stat).Error; err != nil {
			return err
		}
		accepted = true
		return nil
	})
	return accepted, err
}
func (r *Repository) PruneInspirationSponsorReceipts(now time.Time) error {
	now = now.UTC()
	// Bound each cleanup batch; the expiration index avoids scanning the event history.
	ids := []string{}
	if err := r.db.Model(&model.InspirationSponsorReceipt{}).Where("expires_at < ?", now).Order("expires_at asc").Limit(1000).Pluck("id", &ids).Error; err != nil {
		return err
	}
	if len(ids) == 0 {
		return nil
	}
	return r.db.Where("id IN ?", ids).Delete(&model.InspirationSponsorReceipt{}).Error
}
