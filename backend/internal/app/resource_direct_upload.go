package app

import (
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"path"
	"strings"
	"time"

	"github.com/gabriel-vasile/mimetype"
	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
	"yingce/backend/internal/storage"
)

const directUploadTTL = 90 * time.Minute
const directUploadURLTTL = 15 * time.Minute
const directUploadOperationTimeout = 15 * time.Minute

type DirectUploadInput struct {
	FileName   string `json:"fileName"`
	Kind       string `json:"kind"`
	MimeType   string `json:"mimeType"`
	Size       int64  `json:"size"`
	Width      int    `json:"width"`
	Height     int    `json:"height"`
	DurationMs int64  `json:"durationMs"`
}

type DirectUploadReply struct {
	Transport string            `json:"transport"`
	UploadID  string            `json:"uploadId,omitempty"`
	Method    string            `json:"method,omitempty"`
	URL       string            `json:"url,omitempty"`
	Headers   map[string]string `json:"headers,omitempty"`
	ExpiresAt *time.Time        `json:"expiresAt,omitempty"`
	Resource  *model.Resource   `json:"resource,omitempty"`
}

type DirectUploadState struct {
	Status   string          `json:"status"`
	Resource *model.Resource `json:"resource,omitempty"`
	Error    string          `json:"error,omitempty"`
	Reason   string          `json:"reason,omitempty"`
}

func directUploadTemporaryKey(resource *model.Resource) string {
	return path.Join(path.Dir(resource.ObjectKey), ".uploads", resource.ID)
}

func directUploadCleanup(resource *model.Resource, key string, at time.Time) model.ResourceDeletionJob {
	return model.ResourceDeletionJob{ID: newID(), UserID: resource.UserID, ResourceID: resource.ID,
		Provider: resource.Provider, Endpoint: resource.Endpoint, Bucket: resource.Bucket,
		StorageSettingID: resource.StorageSettingID, ObjectKey: key,
		Status: model.ResourceDeletionStatusPending, NextAttemptAt: at, CreatedAt: time.Now(), UpdatedAt: time.Now()}
}

func directUploadError(err error) error {
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return NotFound("上传会话不存在")
	}
	if errors.Is(err, repository.ErrDirectUploadBusy) {
		result := NewAppError(http.StatusConflict, err.Error())
		result.Reason = "direct_upload_busy"
		result.Retryable = true
		return result
	}
	if errors.Is(err, repository.ErrDirectUploadClosed) {
		return BadAuthRequest(err.Error())
	}
	return uploadReservationError(err)
}

func directUploadStorageError(err error) error {
	if errors.Is(err, storage.ErrS3UploadMissing) {
		result := NewAppError(http.StatusConflict, "文件尚未上传完成")
		result.Reason = "direct_upload_incomplete"
		result.Retryable = true
		return result
	}
	result := WrapAppError(http.StatusBadGateway, "对象存储上传处理失败，请稍后重试", err)
	result.Retryable = true
	return result
}

func (s *Service) BeginDirectUpload(userID string, input DirectUploadInput, identity string) (*DirectUploadReply, error) {
	if userID == "" {
		return nil, Unauthorized("请先登录")
	}
	key := normalizedResourceUploadKey([]string{identity})
	if key == nil || len(input.FileName) == 0 || len(input.FileName) > 255 || input.Size <= 0 {
		return nil, BadAuthRequest("上传文件或幂等标识无效")
	}
	if input.Kind != "image" && input.Kind != "video" && input.Kind != "audio" && input.Kind != "file" {
		return nil, BadAuthRequest("不支持的资源类型")
	}
	mimeType := input.MimeType
	if mimeType == "" {
		mimeType = "application/octet-stream"
	}
	mimeType, _, err := mime.ParseMediaType(mimeType)
	if err != nil || len(mimeType) > 120 {
		return nil, BadAuthRequest("文件类型无效")
	}
	if existing, err := s.resourceForUploadKey(userID, key); err != nil {
		return nil, err
	} else if existing != nil {
		retired, err := s.repo.RetireExpiredDirectUpload(userID, existing.ID)
		if err != nil {
			return nil, err
		}
		if !retired {
			return s.directUploadReply(userID, input, existing)
		}
	}
	setting, locationID, useOSS, err := s.activeResourceOSSSetting(userID)
	if err != nil {
		return nil, err
	}
	if !useOSS || setting.Provider != s3Provider {
		return &DirectUploadReply{Transport: "server"}, nil
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		return nil, err
	}
	if input.Size > megabytes(policy.Resource.ResourceUploadMB) {
		return nil, BadAuthRequest(fmt.Sprintf("单个上传文件不能超过 %dMB", policy.Resource.ResourceUploadMB))
	}
	limit, err := s.storedFileLimit(userID, policy)
	if err != nil {
		return nil, err
	}
	now := time.Now()
	resource := &model.Resource{ID: newID(), UserID: userID, Kind: input.Kind, MimeType: mimeType, Size: input.Size,
		Width: input.Width, Height: input.Height, DurationMs: input.DurationMs, UploadKey: key,
		Provider: s3Provider, Endpoint: setting.Endpoint, Bucket: setting.Bucket, StorageSettingID: locationID,
		ObjectKey: ossObjectKey(setting, userID, input.Kind, input.FileName, mimeType, now), Status: model.ResourceStatusDirectPending, CreatedAt: now, UpdatedAt: now}
	reservation := &model.UploadReservation{ID: resource.ID, UserID: userID, Size: input.Size, ExpiresAt: now.Add(directUploadTTL)}
	cleanup := directUploadCleanup(resource, directUploadTemporaryKey(resource), reservation.ExpiresAt.Add(directUploadOperationTimeout))
	resource, err = s.repo.CreateDirectUpload(resource, reservation, cleanup, megabytes(policy.Resource.DailyUploadMB), limit, 32)
	if err != nil {
		return nil, directUploadError(err)
	}
	return s.directUploadReply(userID, input, resource)
}

func (s *Service) directUploadReply(userID string, input DirectUploadInput, resource *model.Resource) (*DirectUploadReply, error) {
	if resource.Size != input.Size || (input.Kind != "file" && resource.Kind != input.Kind) {
		return nil, BadAuthRequest("上传幂等标识已用于其他文件")
	}
	if resource.Status == model.ResourceStatusReady {
		return &DirectUploadReply{Transport: "complete", Resource: resource}, nil
	}
	if resource.Provider != s3Provider || resource.Status == model.ResourceStatusPending || resource.Status == model.ResourceStatusFailed {
		return &DirectUploadReply{Transport: "server"}, nil
	}
	resource, reservation, err := s.repo.DirectUpload(userID, resource.ID)
	if err != nil {
		return nil, directUploadError(err)
	}
	if resource.Status == model.ResourceStatusReady {
		return &DirectUploadReply{Transport: "complete", Resource: resource}, nil
	}
	if resource.Status == model.ResourceStatusDirectFallback {
		return &DirectUploadReply{Transport: "server", UploadID: resource.ID}, nil
	}
	if resource.Status != model.ResourceStatusDirectPending {
		return nil, directUploadError(repository.ErrDirectUploadBusy)
	}
	setting, err := s.ossSettingForResource(userID, resource)
	if err != nil {
		return nil, err
	}
	expires := time.Now().Add(directUploadURLTTL)
	if expires.After(reservation.ExpiresAt) {
		expires = reservation.ExpiresAt
	}
	url, headers, err := storage.SignedS3UploadURL(s.storageSettingWithRuntimePolicy(setting), directUploadTemporaryKey(resource), resource.MimeType, resource.Size, expires)
	if err != nil {
		// Signing is optional transport preparation; the admitted resource can
		// still use the original server upload against the same storage.
		return s.FallbackDirectUpload(userID, resource.ID)
	}
	return &DirectUploadReply{Transport: "direct", UploadID: resource.ID, Method: http.MethodPut, URL: url, Headers: headers, ExpiresAt: &expires}, nil
}

func (s *Service) DirectUploadStatus(userID, id string) (*DirectUploadState, error) {
	resource, _, err := s.repo.DirectUpload(userID, id)
	if errors.Is(err, repository.ErrDirectUploadClosed) || errors.Is(err, repository.ErrUploadReservationExpired) {
		return &DirectUploadState{Status: "failed", Error: err.Error(), Reason: "direct_upload_closed"}, nil
	}
	if err != nil {
		return nil, directUploadError(err)
	}
	if resource.Status == model.ResourceStatusReady {
		return &DirectUploadState{Status: "ready", Resource: resource}, nil
	}
	return &DirectUploadState{Status: "pending"}, nil
}

func (s *Service) CompleteDirectUpload(ctx context.Context, userID, id string) (*model.Resource, error) {
	resource, err := s.repo.ClaimDirectUpload(userID, id, model.ResourceStatusDirectPending, model.ResourceStatusDirectFinalizing)
	if err != nil {
		return nil, directUploadError(err)
	}
	if resource.Status == model.ResourceStatusReady {
		return resource, nil
	}
	claimedAt := resource.UpdatedAt
	defer func() {
		_ = s.repo.ResetDirectUpload(userID, id, claimedAt, model.ResourceStatusDirectFinalizing, model.ResourceStatusDirectPending)
	}()
	setting, err := s.ossSettingForResource(userID, resource)
	if err != nil {
		return nil, err
	}
	operation, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	prefixBytes := int64(4096)
	if resource.Kind == "image" || resource.Kind == "file" {
		prefixBytes = resourceImageProbeBytes
	}
	object, err := storage.InspectS3Upload(operation, s.storageSettingWithRuntimePolicy(setting), directUploadTemporaryKey(resource), prefixBytes)
	if err != nil {
		return nil, directUploadStorageError(err)
	}
	if object.Size != resource.Size {
		return nil, BadAuthRequest("上传文件大小与申请不一致")
	}
	detected := strings.Split(mimetype.Detect(object.Prefix).String(), ";")[0]
	kind := uploadedResourceKind(detected)
	if resource.Kind != "file" && resource.Kind != kind {
		return nil, BadAuthRequest("实际文件内容与声明的资源类型不一致")
	}
	if kind == "image" {
		resource.Width, resource.Height = imageDimensions(object.Prefix)
	}
	etag, err := storage.CommitS3Upload(operation, s.storageSettingWithRuntimePolicy(setting), directUploadTemporaryKey(resource), resource.ObjectKey, object.ETag, detected)
	if err != nil {
		return nil, directUploadStorageError(err)
	}
	resource.Kind, resource.MimeType, resource.ETag = kind, detected, etag
	return s.finishDirectUpload(resource, model.ResourceStatusDirectFinalizing)
}

func (s *Service) finishDirectUpload(resource *model.Resource, from model.ResourceStatus) (*model.Resource, error) {
	policy, err := s.RuntimePolicy()
	if err != nil {
		return nil, err
	}
	limit, err := s.storedFileLimit(resource.UserID, policy)
	if err != nil {
		return nil, err
	}
	ready, completed, err := s.repo.CompleteDirectUpload(resource, from, limit, megabytes(policy.Resource.DailyUploadMB))
	if err != nil {
		return nil, directUploadError(err)
	}
	if completed {
		s.recordActivity(resource.UserID, "resource", 1)
		s.maybeStartPlaybackTranscode(ready)
	}
	return ready, nil
}

func (s *Service) FallbackDirectUpload(userID, id string) (*DirectUploadReply, error) {
	resource, _, err := s.repo.DirectUpload(userID, id)
	if err != nil {
		return nil, directUploadError(err)
	}
	if resource.Status == model.ResourceStatusReady {
		return &DirectUploadReply{Transport: "complete", Resource: resource}, nil
	}
	if resource.Status != model.ResourceStatusDirectFallback {
		resource, err = s.repo.ClaimDirectUpload(userID, id, model.ResourceStatusDirectPending, model.ResourceStatusDirectFallback)
		if err != nil {
			return nil, directUploadError(err)
		}
		if resource.Status == model.ResourceStatusReady {
			return &DirectUploadReply{Transport: "complete", Resource: resource}, nil
		}
	}
	return &DirectUploadReply{Transport: "server", UploadID: id}, nil
}

func (s *Service) ValidateDirectUploadFallback(userID, id, identity string, size int64) error {
	resource, _, err := s.repo.DirectUpload(userID, id)
	if err != nil {
		return directUploadError(err)
	}
	key := normalizedResourceUploadKey([]string{identity})
	if key == nil || resource.UploadKey == nil || *resource.UploadKey != *key || resource.Size != size {
		return BadAuthRequest("上传会话与文件不一致")
	}
	if resource.Status != model.ResourceStatusDirectFallback && resource.Status != model.ResourceStatusReady {
		return directUploadError(repository.ErrDirectUploadBusy)
	}
	return nil
}

func (s *Service) UploadDirectFallbackFile(ctx context.Context, userID, id, identity string, size int64, file io.ReadSeeker) (*model.Resource, error) {
	if err := s.ValidateDirectUploadFallback(userID, id, identity, size); err != nil {
		return nil, err
	}
	resource, err := s.repo.ClaimDirectUpload(userID, id, model.ResourceStatusDirectFallback, model.ResourceStatusDirectUploading)
	if err != nil {
		return nil, directUploadError(err)
	}
	if resource.Status == model.ResourceStatusReady {
		return resource, nil
	}
	claimedAt := resource.UpdatedAt
	defer func() {
		_ = s.repo.ResetDirectUpload(userID, id, claimedAt, model.ResourceStatusDirectUploading, model.ResourceStatusDirectFallback)
	}()
	detected, err := detectUploadedMimeType(file)
	if err != nil {
		return nil, err
	}
	kind := uploadedResourceKind(detected)
	if resource.Kind != "file" && resource.Kind != kind {
		return nil, BadAuthRequest("实际文件内容与声明的资源类型不一致")
	}
	setting, err := s.ossSettingForResource(userID, resource)
	if err != nil {
		return nil, err
	}
	if kind == "image" {
		resource.Width, resource.Height, _, err = probeImageDimensions(file)
		if err != nil {
			return nil, err
		}
		if _, err := file.Seek(0, io.SeekStart); err != nil {
			return nil, err
		}
	}
	operation, cancel := context.WithTimeout(ctx, directUploadOperationTimeout)
	defer cancel()
	etag, err := storage.PutOSSObjectContext(operation, s.storageSettingWithRuntimePolicy(setting), resource.ObjectKey, detected, size, file)
	if err != nil {
		return nil, directUploadStorageError(err)
	}
	resource.Kind, resource.MimeType, resource.ETag = kind, detected, etag
	return s.finishDirectUpload(resource, model.ResourceStatusDirectUploading)
}

func (s *Service) CancelDirectUpload(userID, id string) error {
	resource, err := s.repo.ResourceForUser(userID, id)
	if err != nil {
		return directUploadError(err)
	}
	// An already-started server write is bounded; delayed deletion also
	// removes an object that arrives after cancellation wins the DB race.
	cleanup := directUploadCleanup(resource, resource.ObjectKey, time.Now().Add(directUploadOperationTimeout+time.Minute))
	return directUploadError(s.repo.CancelDirectUpload(userID, id, cleanup))
}
