package repository

import (
	"encoding/json"
	"maps"
	"slices"
	"time"

	"gorm.io/gorm/clause"

	"yingce/backend/internal/model"
)

type CreativeRecordView struct {
	ID        string
	Kind      string
	Name      string
	Version   int64
	DataJSON  string
	CreatedAt time.Time
	UpdatedAt time.Time
}

func (r *Repository) CreativeRecords(userID, kind, recordID string) ([]CreativeRecordView, error) {
	query := r.db.Table("creative_records AS c").
		Select("c.id, c.kind, v.name, v.version, v.data_json, c.created_at, v.created_at AS updated_at").
		Joins("JOIN creative_revisions AS v ON c.id = v.record_id AND c.user_id = v.user_id").
		Where("c.user_id = ?", userID)
	if recordID != "" {
		query = query.Where("c.id = ?", recordID).Order("v.version DESC")
	} else {
		query = query.Where("c.kind = ? AND c.version = v.version", kind).Order("c.updated_at DESC, c.id DESC")
	}
	var rows []CreativeRecordView
	err := query.Scan(&rows).Error
	return rows, err
}

// LockCreativeOwner 在同一账号的写事务之间串行核算存储。SQLite 由上层锁串行写入。
func (r *Repository) LockCreativeOwner(userID string) error {
	return r.db.Select("id").Clauses(clause.Locking{Strength: "UPDATE"}).First(&model.User{}, "id = ?", userID).Error
}

func (r *Repository) CreativeRecordForUpdate(userID, id string) (model.CreativeRecord, error) {
	var current model.CreativeRecord
	err := r.db.Clauses(clause.Locking{Strength: "UPDATE"}).First(&current, "id = ? AND user_id = ?", id, userID).Error
	return current, err
}

func (r *Repository) CreativeRevisionBytes(userID, recordID string, version int64) (int64, error) {
	var revision model.CreativeRevision
	err := r.db.Select("byte_count").First(&revision, "record_id = ? AND version = ? AND user_id = ?", recordID, version, userID).Error
	return revision.ByteCount, err
}

func (r *Repository) CreativeResourcesReady(userID string, ids []string) (bool, error) {
	for len(ids) > 0 {
		n := min(400, len(ids))
		var found []string
		err := r.db.Model(&model.Resource{}).Clauses(clause.Locking{Strength: "SHARE"}).
			Where("user_id = ? AND id IN ? AND status = ?", userID, ids[:n], model.ResourceStatusReady).
			Order("id").Pluck("id", &found).Error
		if err != nil || len(found) != n {
			return false, err
		}
		ids = ids[n:]
	}
	return true, nil
}

// SaveCreativeRevision 由调用方持有账号和当前版本的事务锁。运行中任务只保留最新检查点。
func (r *Repository) SaveCreativeRevision(record model.CreativeRecord, revision model.CreativeRevision, ids []string, keepHistory bool) error {
	if record.Version == 1 {
		if err := r.db.Create(&record).Error; err != nil {
			return err
		}
	} else {
		result := r.db.Model(&model.CreativeRecord{}).
			Where("id = ? AND user_id = ? AND version = ?", record.ID, record.UserID, record.Version-1).
			Updates(map[string]any{"version": record.Version, "updated_at": record.UpdatedAt})
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return ErrCreationConflict
		}
		if !keepHistory {
			if err := r.clearCreativeRevisions(record.UserID, record.ID); err != nil {
				return err
			}
		}
	}
	if err := r.db.Create(&revision).Error; err != nil {
		return err
	}
	if len(ids) == 0 {
		return nil
	}
	refs := make([]model.CreativeResource, 0, len(ids))
	for _, id := range ids {
		refs = append(refs, model.CreativeResource{RecordID: record.ID, UserID: record.UserID, Version: record.Version, ResourceID: id})
	}
	return r.db.CreateInBatches(refs, 200).Error
}

func (r *Repository) clearCreativeRevisions(userID, recordID string) error {
	if err := r.db.Delete(&model.CreativeResource{}, "user_id = ? AND record_id = ?", userID, recordID).Error; err != nil {
		return err
	}
	return r.db.Delete(&model.CreativeRevision{}, "user_id = ? AND record_id = ?", userID, recordID).Error
}

func (r *Repository) DeleteCreativeRecord(userID, id string, version int64) error {
	result := r.db.Delete(&model.CreativeRecord{}, "id = ? AND user_id = ? AND version = ?", id, userID, version)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrCreationConflict
	}
	return r.clearCreativeRevisions(userID, id)
}

func (r *Repository) creativeResourceReferences(userID string, ids []string) ([]ResourceDirectReference, error) {
	if _, team := model.TeamIDFromContentKey(userID); team || len(ids) == 0 {
		return nil, nil
	}
	// 所有保留版本都保护素材，按档案当前名称统一展示。缺少版本详情也不能漏掉占用。
	var refs []ResourceDirectReference
	err := r.db.Table("creative_resources AS ref").
		Select("DISTINCT COALESCE(c.kind, '') AS kind, ref.record_id AS id, COALESCE(v.name, '') AS title, ref.resource_id").
		Joins("LEFT JOIN creative_records AS c ON c.id = ref.record_id AND c.user_id = ref.user_id").
		Joins("LEFT JOIN creative_revisions AS v ON v.record_id = ref.record_id AND v.version = c.version AND v.user_id = ref.user_id").
		Where("ref.user_id = ? AND ref.resource_id IN ?", userID, ids).Scan(&refs).Error
	if err != nil {
		return nil, err
	}
	for i, ref := range refs {
		switch ref.Kind {
		case "persona":
			refs[i].Kind = "数字人档案"
		case "performance":
			refs[i].Kind = "数字人作品"
		case "template":
			refs[i].Kind = "复刻模板"
		case "remake":
			refs[i].Kind = "复刻记录"
		default:
			refs[i].Kind = "创作记录"
		}
	}

	series, err := r.videoSeriesResourceReferences(userID, ids)
	if err != nil {
		return nil, err
	}
	refs = append(refs, series...)

	commerce, err := r.ecommerceDeliveryReferences(userID, ids)
	if err != nil {
		return nil, err
	}
	refs = append(refs, commerce...)

	// 只保护有效租约中的原片和可选成片。完成后的证据清单仍是可重建缓存。
	comparisons := make(map[string]string, len(ids))
	for _, id := range ids {
		encoded, _ := json.Marshal(id)
		comparisons[string(encoded)] = id
	}
	var jobs []model.RemakeMediaJob
	if err := r.db.Select("id", "stage", "resource_id", "result_json").
		Where("user_id = ? AND (resource_id IN ? OR result_json IN ?) AND status = ? AND lease_until > ?", userID, ids, slices.Collect(maps.Keys(comparisons)), "running", time.Now()).
		Find(&jobs).Error; err != nil {
		return nil, err
	}
	for _, job := range jobs {
		if slices.Contains(ids, job.ResourceID) {
			refs = append(refs, ResourceDirectReference{Kind: "视频拆镜", ID: job.ID, Title: job.Stage, ResourceID: job.ResourceID})
		}
		if id, ok := comparisons[job.ResultJSON]; ok {
			refs = append(refs, ResourceDirectReference{Kind: "成片比较", ID: job.ID, Title: job.Stage, ResourceID: id})
		}
	}
	return refs, nil
}
