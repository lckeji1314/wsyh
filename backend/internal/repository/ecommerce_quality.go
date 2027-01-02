package repository

import (
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"yingce/backend/internal/model"
)

// Match the exact inspection context first. Archiving assigns a new round ID.
// An inspection made while that round was active must also match the exact
// evidence and fall strictly inside the archived round's own lifetime.
func (r *Repository) EcommerceQualityLookup(key *model.EcommerceQualityReview, ordinal int, archivedAt time.Time) (*model.EcommerceQualityReview, error) {
	var row model.EcommerceQualityReview
	owner := func() *gorm.DB {
		return r.db.Where("user_id = ? AND project_id = ? AND source_task_id = ? AND evidence_hash = ?", key.UserID, key.ProjectID, key.SourceTaskID, key.EvidenceHash)
	}
	if err := owner().Where("fingerprint = ?", key.Fingerprint).Order("attempt DESC").Limit(1).Find(&row).Error; err != nil {
		return nil, err
	}
	if row.ID != "" {
		return &row, nil
	}
	if ordinal <= 0 || archivedAt.IsZero() {
		return nil, nil
	}
	q := owner().Where("was_active = ? AND created_at < ? AND (task_id <> '' OR decided_at IS NOT NULL)", true, archivedAt)
	if ordinal > 1 {
		var previous model.EcommerceRound
		if err := r.db.Select("created_at").Where("user_id = ? AND project_id = ? AND ordinal = ?", key.UserID, key.ProjectID, ordinal-1).Limit(1).Find(&previous).Error; err != nil {
			return nil, err
		}
		if previous.CreatedAt.IsZero() {
			return nil, nil
		}
		q = q.Where("created_at > ?", previous.CreatedAt)
	}
	var candidates []model.EcommerceQualityReview
	if err := q.Order("attempt DESC").Find(&candidates).Error; err != nil {
		return nil, err
	}
	if len(candidates) == 0 {
		return nil, nil
	}
	for _, other := range candidates[1:] {
		if candidates[0].RoundID != other.RoundID {
			return nil, nil
		}
	}
	return &candidates[0], nil
}

// Serialize only writes for one project. Quoting and model routing run outside
// this transaction. The callback binds a task and reserves credits atomically.
func (r *Repository) WithEcommerceQualitySource(key *model.EcommerceQualityReview, revision, roundVersion int64, fn func(*Repository) error) error {
	return r.Transaction(func(tx *Repository) error {
		var p model.EcommerceProject
		if err := tx.db.Clauses(clause.Locking{Strength: "UPDATE"}).Select("id", "revision", "active_round_id").Where("user_id = ? AND id = ?", key.UserID, key.ProjectID).Take(&p).Error; err != nil {
			return err
		}
		if p.Revision != revision || (roundVersion == 0 && p.ActiveRoundID != key.RoundID) {
			return ErrEcommerceRoundConflict
		}
		if roundVersion != 0 {
			var round model.EcommerceRound
			if err := tx.db.Clauses(clause.Locking{Strength: "UPDATE"}).Select("version").Where("user_id = ? AND project_id = ? AND id = ?", key.UserID, key.ProjectID, key.RoundID).Take(&round).Error; err != nil {
				return err
			}
			if round.Version != roundVersion {
				return ErrEcommerceRoundConflict
			}
		}
		return fn(tx)
	})
}

func (r *Repository) InsertEcommerceQualityReview(row *model.EcommerceQualityReview) error {
	result := r.db.Clauses(clause.OnConflict{DoNothing: true}).Create(row)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrEcommerceRoundConflict
	}
	return nil
}

func (r *Repository) UpdateEcommerceQualityReview(before, after *model.EcommerceQualityReview) error {
	result := r.db.Model(&model.EcommerceQualityReview{}).Where("user_id = ? AND project_id = ? AND id = ? AND task_id = ? AND quote_key = ? AND updated_at = ? AND decision_revision = ?", before.UserID, before.ProjectID, before.ID, before.TaskID, before.QuoteKey, before.UpdatedAt, before.DecisionRevision).
		Select("TaskID", "Model", "QuoteKey", "QuoteHash", "ExpiresAt", "AmountMicrocredits", "Estimated", "Unavailable", "SelectionRevision", "DecisionRevision", "Decision", "Note", "DecidedAt", "UpdatedAt").Updates(after)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrEcommerceRoundConflict
	}
	return nil
}

// SaveEcommerceQualityDecision runs under WithEcommerceQualitySource. Updating
// the snapshot and appending the audit trail must commit or roll back together.
func (r *Repository) SaveEcommerceQualityDecision(before, after *model.EcommerceQualityReview) error {
	if err := r.UpdateEcommerceQualityReview(before, after); err != nil {
		return err
	}
	write := func(row *model.EcommerceQualityReview) error {
		record := model.EcommerceQualityDecision{
			ReviewID: row.ID, Revision: row.DecisionRevision,
			UserID: row.UserID, ProjectID: row.ProjectID,
			Decision: row.Decision, Note: row.Note, CreatedAt: *row.DecidedAt,
		}
		return r.db.Create(&record).Error
	}
	if before.DecisionRevision == 0 && before.DecidedAt != nil {
		if err := write(before); err != nil {
			return err
		}
	}
	return write(after)
}
