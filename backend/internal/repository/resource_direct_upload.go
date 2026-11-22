package repository

import (
	"errors"
	"path"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"yingce/backend/internal/model"
)

var ErrDirectUploadBusy = errors.New("上传正在处理，请稍后查询状态")
var ErrDirectUploadClosed = errors.New("上传已取消或失败，请重新选择文件")

const DirectUploadLease = 16 * time.Minute

// Expired transport sessions relinquish their logical identity so offline
// clients can retry later. Explicit cancellation keeps the identity closed.
func (r *Repository) RetireExpiredDirectUpload(userID, id string) (bool, error) {
	retired := false
	err := r.db.Transaction(func(tx *gorm.DB) error {
		if err := lockUploadStorage(tx, userID); err != nil {
			return err
		}
		repo := New(tx)
		resource, err := repo.ResourceForUser(userID, id)
		if err != nil {
			return err
		}
		if resource.Status != model.ResourceStatusDirectPending && resource.Status != model.ResourceStatusDirectFallback && resource.Status != model.ResourceStatusDirectUploading && resource.Status != model.ResourceStatusDirectFinalizing {
			return nil
		}
		var reservation model.UploadReservation
		err = tx.Where("id = ? AND user_id = ?", id, userID).First(&reservation).Error
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		if err == nil && reservation.ExpiresAt.After(time.Now()) {
			return nil
		}
		resource.UploadKey, resource.Status, resource.Error = nil, model.ResourceStatusDirectCancelled, "上传会话已到期"
		if err := tx.Save(resource).Error; err != nil {
			return err
		}
		if err := repo.ReleaseUploadSession(userID, id); err != nil {
			return err
		}
		retired = true
		return nil
	})
	return retired, err
}

func (r *Repository) CreateDirectUpload(resource *model.Resource, reservation *model.UploadReservation, cleanup model.ResourceDeletionJob, dailyLimit, storedLimit int64, sessionLimit int) (*model.Resource, error) {
	var result *model.Resource
	err := r.db.Transaction(func(tx *gorm.DB) error {
		if err := lockUploadStorage(tx, resource.UserID); err != nil {
			return err
		}
		repo := New(tx)
		existing, err := repo.ResourceByUploadKey(resource.UserID, *resource.UploadKey)
		if err == nil {
			result = existing
			return nil
		}
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		if err := repo.ReserveUploadSession(reservation, dailyLimit, storedLimit, sessionLimit); err != nil {
			return err
		}
		if err := tx.Create(resource).Error; err != nil {
			return err
		}
		if err := tx.Create(&cleanup).Error; err != nil {
			return err
		}
		result = resource
		return nil
	})
	return result, err
}

func (r *Repository) DirectUpload(userID, id string) (*model.Resource, *model.UploadReservation, error) {
	resource, err := r.ResourceForUser(userID, id)
	if err != nil {
		return nil, nil, err
	}
	if resource.Provider != "s3" || resource.UploadKey == nil {
		return nil, nil, gorm.ErrRecordNotFound
	}
	if resource.Status == model.ResourceStatusReady {
		return resource, nil, nil
	}
	if resource.Status == model.ResourceStatusDeleted || resource.Status == model.ResourceStatusDirectCancelled || resource.Status == model.ResourceStatusFailed {
		return resource, nil, ErrDirectUploadClosed
	}
	if resource.Status != model.ResourceStatusDirectPending && resource.Status != model.ResourceStatusDirectFallback && resource.Status != model.ResourceStatusDirectUploading && resource.Status != model.ResourceStatusDirectFinalizing {
		return nil, nil, gorm.ErrRecordNotFound
	}
	var reservation model.UploadReservation
	if err := r.db.Where("id = ? AND user_id = ? AND expires_at > ?", id, userID, time.Now()).First(&reservation).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return resource, nil, ErrUploadReservationExpired
		}
		return nil, nil, err
	}
	if (resource.Status == model.ResourceStatusDirectUploading || resource.Status == model.ResourceStatusDirectFinalizing) && resource.UpdatedAt.Before(time.Now().Add(-DirectUploadLease)) {
		next := model.ResourceStatusDirectPending
		if resource.Status == model.ResourceStatusDirectUploading {
			next = model.ResourceStatusDirectFallback
		}
		result := r.db.Model(&model.Resource{}).Where("id = ? AND user_id = ? AND status = ? AND updated_at = ?", id, userID, resource.Status, resource.UpdatedAt).
			Updates(map[string]any{"status": next, "updated_at": time.Now().UTC().Truncate(time.Microsecond)})
		if result.Error != nil {
			return nil, nil, result.Error
		}
		return r.DirectUpload(userID, id)
	}
	return resource, &reservation, nil
}

func (r *Repository) ClaimDirectUpload(userID, id string, from, to model.ResourceStatus) (*model.Resource, error) {
	var result *model.Resource
	err := r.db.Transaction(func(tx *gorm.DB) error {
		if err := lockUploadStorage(tx, userID); err != nil {
			return err
		}
		resource, _, err := New(tx).DirectUpload(userID, id)
		if err != nil {
			return err
		}
		if resource.Status == model.ResourceStatusReady {
			result = resource
			return nil
		}
		if resource.Status != from {
			return ErrDirectUploadBusy
		}
		claimedAt := time.Now().UTC().Truncate(time.Microsecond)
		if !claimedAt.After(resource.UpdatedAt) {
			claimedAt = resource.UpdatedAt.Add(time.Microsecond)
		}
		resource.Status, resource.UpdatedAt = to, claimedAt
		if to == model.ResourceStatusDirectUploading || to == model.ResourceStatusDirectFinalizing {
			resource.ObjectKey = path.Join(path.Dir(resource.ObjectKey), resource.ID+"-"+uuid.NewString()+path.Ext(resource.ObjectKey))
			job := model.ResourceDeletionJob{ID: uuid.NewString(), UserID: userID, ResourceID: id, Provider: resource.Provider,
				Endpoint: resource.Endpoint, Bucket: resource.Bucket, StorageSettingID: resource.StorageSettingID, ObjectKey: resource.ObjectKey,
				Status: model.ResourceDeletionStatusPending, NextAttemptAt: resource.UpdatedAt.Add(DirectUploadLease + time.Minute), CreatedAt: resource.UpdatedAt, UpdatedAt: resource.UpdatedAt}
			if err := tx.Create(&job).Error; err != nil {
				return err
			}
		}
		// This timestamp identifies the lease; Save would overwrite its database-safe precision.
		updated := tx.Model(&model.Resource{}).Where("id = ? AND user_id = ?", id, userID).
			Updates(map[string]any{"status": to, "updated_at": claimedAt, "object_key": resource.ObjectKey})
		if updated.Error != nil {
			return updated.Error
		}
		if updated.RowsAffected != 1 {
			return ErrDirectUploadBusy
		}
		result = resource
		return nil
	})
	return result, err
}

func (r *Repository) ResetDirectUpload(userID, id string, claimedAt time.Time, from, to model.ResourceStatus) error {
	return r.db.Model(&model.Resource{}).Where("id = ? AND user_id = ? AND status = ? AND updated_at = ?", id, userID, from, claimedAt).
		Updates(map[string]any{"status": to, "updated_at": time.Now().UTC().Truncate(time.Microsecond)}).Error
}

func (r *Repository) CompleteDirectUpload(resource *model.Resource, from model.ResourceStatus, limit, dailyLimit int64) (*model.Resource, bool, error) {
	var result *model.Resource
	completed := false
	err := r.db.Transaction(func(tx *gorm.DB) error {
		if err := lockUploadStorage(tx, resource.UserID); err != nil {
			return err
		}
		repo := New(tx)
		current, _, err := repo.DirectUpload(resource.UserID, resource.ID)
		if err != nil {
			return err
		}
		if current.Status == model.ResourceStatusReady {
			result = current
			return nil
		}
		if current.Status != from || !current.UpdatedAt.Equal(resource.UpdatedAt) || current.ObjectKey != resource.ObjectKey {
			return ErrDirectUploadBusy
		}
		// Remove only an unclaimed cleanup job. Its row lock fences the
		// deletion worker; a worker that already claimed it wins and this
		// transaction must never publish the object as ready.
		cleanup := tx.Where("resource_id = ? AND user_id = ? AND object_key = ? AND status = ?", resource.ID, resource.UserID, resource.ObjectKey, model.ResourceDeletionStatusPending).Delete(&model.ResourceDeletionJob{})
		if cleanup.Error != nil {
			return cleanup.Error
		}
		if cleanup.RowsAffected != 1 || !current.UpdatedAt.Add(DirectUploadLease).After(time.Now()) {
			return ErrDirectUploadBusy
		}
		resource.Status, resource.UpdatedAt = model.ResourceStatusReady, time.Now()
		if err := repo.SaveResourceWithinStorageLimit(resource, limit, dailyLimit, resource.ID); err != nil {
			return err
		}
		result, completed = resource, true
		return nil
	})
	return result, completed, err
}

func (r *Repository) CancelDirectUpload(userID, id string, cleanup model.ResourceDeletionJob) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		if err := lockUploadStorage(tx, userID); err != nil {
			return err
		}
		repo := New(tx)
		resource, err := repo.ResourceForUser(userID, id)
		if err != nil {
			return err
		}
		if resource.Provider != "s3" || resource.UploadKey == nil {
			return gorm.ErrRecordNotFound
		}
		if resource.Status == model.ResourceStatusReady || resource.Status == model.ResourceStatusDirectCancelled {
			return nil
		}
		if resource.Status != model.ResourceStatusDirectPending && resource.Status != model.ResourceStatusDirectFallback && resource.Status != model.ResourceStatusDirectUploading && resource.Status != model.ResourceStatusDirectFinalizing {
			return gorm.ErrRecordNotFound
		}
		resource.Status, resource.Error, resource.UpdatedAt = model.ResourceStatusDirectCancelled, "上传已取消", time.Now()
		if err := tx.Save(resource).Error; err != nil {
			return err
		}
		if err := repo.ReleaseUploadSession(userID, id); err != nil {
			return err
		}
		return tx.Create(&cleanup).Error
	})
}
