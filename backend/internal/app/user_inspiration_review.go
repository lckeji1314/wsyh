package app

import (
	"encoding/json"
	"errors"
	"io"
	"slices"
	"strings"
	"time"

	"yingce/backend/internal/assets"
	"yingce/backend/internal/canvas"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"

	"gorm.io/gorm"
)

func (s *Service) AdminInspirations(actor *model.User, status, search string, page, pageSize int) (*AdminInspirationPage, error) {
	result, err := s.inspirationFeedDomain().AdminUserEntries(actor, status, search, page, pageSize)
	if err != nil {
		return nil, err
	}
	if err := s.decorateUserInspirations(result.Entries); err != nil {
		return nil, err
	}
	return result, nil
}

func (s *Service) AdminInspiration(actor *model.User, id string) (*model.UserInspiration, error) {
	entry, err := s.inspirationFeedDomain().AdminUserEntry(actor, id)
	if err != nil {
		return nil, err
	}
	return s.decorateSingleUserInspiration(entry)
}

func (s *Service) ReviewInspiration(actor *model.User, id string, revision int64, approved bool, note string) (*model.UserInspiration, error) {
	entry, err := s.inspirationFeedDomain().ReviewUserEntry(actor, id, revision, approved, note)
	if err != nil {
		return nil, err
	}
	return s.decorateSingleUserInspiration(entry)
}

// Legacy linked canvases are frozen only by this explicit admin operation, never
// by a GET. The revision changes so the prepared content must be reviewed again.
func (s *Service) PrepareInspirationCanvas(actor *model.User, id string, revision int64) (*model.UserInspiration, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	entry, err := s.inspirationFeedDomain().AdminUserEntry(actor, id)
	if err != nil {
		return nil, err
	}
	if revision < 1 || entry.Revision != revision || entry.Status != model.InspirationPending {
		return nil, kernel.NewAppError(409, "灵感已变更，请刷新后准备快照")
	}
	if entry.CanvasID == "" {
		return nil, kernel.BadAuthRequest("该灵感没有关联画布")
	}
	if entry.CanvasSnapshot != "" {
		return s.decorateSingleUserInspiration(entry)
	}
	input := UserInspirationInput{Mode: "canvas", CanvasID: entry.CanvasID}
	if err := s.prepareUserInspirationInput(entry.OwnerID, &input); err != nil {
		return nil, err
	}
	entry.CanvasSnapshot, entry.CanvasResources = input.CanvasSnapshot, input.CanvasResources
	entry.Revision++
	entry.UpdatedAt = time.Now().UTC()
	metadata, _ := json.Marshal(map[string]any{"beforeRevision": revision, "revision": entry.Revision})
	audit := &model.AdminAuditEvent{ID: kernel.NewID(), ActorUserID: actor.ID, Action: "inspiration.prepare_canvas", TargetType: "user_inspiration", TargetID: entry.ID, Summary: "准备灵感画布审核快照", MetadataJSON: string(metadata), CreatedAt: entry.UpdatedAt}
	if err := s.repo.UpdateUserInspiration(entry, revision, model.InspirationPending, audit); err != nil {
		if errors.Is(err, repository.ErrInspirationRevisionConflict) {
			return nil, kernel.NewAppError(409, "灵感已变更，请刷新后准备快照")
		}
		return nil, err
	}
	return s.decorateSingleUserInspiration(entry)
}

func (s *Service) readableInspiration(actor *model.User, id string, revision int64) (*model.UserInspiration, error) {
	entry, err := s.repo.UserInspiration(strings.TrimSpace(id))
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, kernel.NotFound("灵感不存在")
	}
	if err != nil {
		return nil, err
	}
	if revision < 1 || entry.Revision != revision {
		return nil, kernel.NotFound("灵感版本已更新")
	}
	if entry.Status != model.InspirationApproved && (actor == nil || actor.ID != entry.OwnerID) {
		if actor == nil || s.RequireAdmin(actor) != nil {
			return nil, kernel.NotFound("灵感不存在")
		}
	}
	return entry, nil
}

func (s *Service) InspirationCanvas(actor *model.User, id string, revision int64) (*PublicCanvasShare, error) {
	entry, err := s.readableInspiration(actor, id, revision)
	if err != nil {
		return nil, err
	}
	if entry.CanvasSnapshot == "" {
		return nil, kernel.NotFound("灵感画布尚未准备")
	}
	project, err := canvas.RenderInspirationCanvas(entry.CanvasSnapshot, func(id string) string { return inspirationResourceURL(entry, id) })
	if err != nil {
		return nil, err
	}
	return &PublicCanvasShare{Project: project}, nil
}

func (s *Service) CopyInspirationCanvas(actor *model.User, id string, revision int64) (_ *model.CanvasProject, resultErr error) {
	if actor == nil || actor.Status != model.UserStatusActive {
		return nil, kernel.Unauthorized("请先登录")
	}
	entry, err := s.readableInspiration(actor, id, revision)
	if err != nil {
		return nil, err
	}
	if entry.CanvasSnapshot == "" {
		return nil, kernel.NotFound("灵感画布尚未准备")
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		return nil, err
	}
	mapped := map[string]string{}
	type copiedResource struct {
		resource *model.Resource
		day      string
	}
	created := []copiedResource{}
	completed := false
	defer func() {
		if completed {
			return
		}
		for _, copied := range created {
			resource := copied.resource
			cleanupErr := s.deleteStoredResourceObject(actor.ID, resource)
			if cleanupErr == nil {
				cleanupErr = s.repo.DeleteResource(actor.ID, resource.ID)
			}
			if cleanupErr == nil {
				s.releaseRetryUploadQuota(actor.ID, copied.day, resource.Size)
			}
			resultErr = errors.Join(resultErr, cleanupErr)
		}
	}()
	for _, sourceID := range entry.CanvasResources {
		delivery, err := s.InspirationResource(actor, id, revision, sourceID, "")
		if err != nil {
			return nil, err
		}
		source, body := delivery.Resource, delivery.Stream.Body
		maxInspirationResourceMB := max(policy.Resource.ResourceUploadMB, 200)
		if source.Size <= 0 || source.Size > megabytes(maxInspirationResourceMB) {
			body.Close()
			return nil, kernel.BadAuthRequest("画布素材超过当前上传限制")
		}
		day, err := s.reserveUserUploadQuota(actor.ID, source.Size)
		if err != nil {
			body.Close()
			return nil, err
		}
		resource, stored, err := s.storeResource(actor.ID, source.Kind, "", source.MimeType, source.Size, source.Width, source.Height, source.DurationMs, &publicationReader{io.LimitedReader{R: body, N: source.Size}}, nil, false)
		closeErr := body.Close()
		if err != nil {
			s.releaseUserUploadQuota(actor.ID, day, source.Size)
			return nil, err
		}
		if stored {
			s.commitUserUploadQuota(actor.ID, source.Size)
			created = append(created, copiedResource{resource: resource, day: day})
		} else {
			s.releaseUserUploadQuota(actor.ID, day, source.Size)
		}
		if closeErr != nil {
			return nil, closeErr
		}
		mapped[sourceID] = assets.FileURL(resource.ID)
	}
	if _, err := s.readableInspiration(actor, id, revision); err != nil {
		return nil, err
	}
	project, err := canvas.RenderInspirationCanvas(entry.CanvasSnapshot, func(id string) string { return mapped[id] })
	if err != nil {
		return nil, err
	}
	copy, err := s.canvasDomain().CopyInspirationCanvas(actor.ID, project)
	if err != nil {
		return nil, err
	}
	completed = true
	return copy, nil
}

func (s *Service) inspirationSnapshotResource(ownerID, canvasID, resourceID string) (*model.Resource, error) {
	resource, err := s.repo.ResourceForUser(ownerID, resourceID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		allowed, checkErr := s.repo.PublishedOfficialResource(resourceID)
		if checkErr != nil {
			return nil, checkErr
		}
		if !allowed {
			allowed, checkErr = s.repo.RetainedCanvasOfficialResource(ownerID, canvasID, resourceID)
		}
		if checkErr != nil {
			return nil, checkErr
		}
		if !allowed {
			return nil, kernel.Forbidden("画布包含不可公开的资源")
		}
		resource, err = s.repo.Resource(resourceID)
	}
	if err != nil {
		return nil, err
	}
	if resource.Status != model.ResourceStatusReady {
		return nil, kernel.BadAuthRequest("画布资源尚未就绪")
	}
	return resource, nil
}

func (s *Service) InspirationResource(actor *model.User, id string, revision int64, resourceID, rangeHeader string) (*ResourceDelivery, error) {
	entry, err := s.readableInspiration(actor, id, revision)
	if err != nil {
		return nil, err
	}
	allowed := resourceID != "" && (resourceID == entry.CoverResourceID || resourceID == entry.WorkResourceID || slices.Contains(entry.CanvasResources, resourceID))
	for _, reference := range entry.References {
		allowed = allowed || (resourceID != "" && reference.ResourceID == resourceID)
	}
	if !allowed {
		return nil, kernel.NotFound("灵感素材不存在")
	}
	resource, err := s.repo.Resource(resourceID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, kernel.NotFound("灵感素材不存在")
		}
		return nil, err
	}
	if resource.UserID != entry.OwnerID && !slices.Contains(entry.CanvasResources, resourceID) {
		return nil, kernel.NotFound("灵感素材不存在")
	}
	if resource.Status != model.ResourceStatusReady {
		return nil, kernel.NotFound("灵感素材不可用")
	}
	stream, err := s.openResourceRange(resource.UserID, resource, rangeHeader)
	if err != nil {
		return nil, err
	}
	// Always proxy through the revision gate; a long-lived CDN URL would outlive moderation.
	return &ResourceDelivery{Resource: resource, Stream: stream, Access: &assets.ResourceAccess{ResourceID: resource.ID, Delivery: assets.DeliveryProxy, RequestedVariant: assets.VariantOriginal, ActualVariant: assets.VariantOriginal}}, nil
}

func (s *Service) InspirationAuthorAvatar(actor *model.User, id string, revision int64, version string) ([]byte, error) {
	entry, err := s.readableInspiration(actor, id, revision)
	if err != nil {
		return nil, err
	}
	owner, err := s.repo.User(entry.OwnerID)
	if err != nil {
		return nil, err
	}
	if owner.AvatarMode != "custom" || version == "" || owner.AvatarVersion != version {
		return nil, kernel.NotFound("作者头像已更新")
	}
	avatar, err := s.repo.UserAvatar(owner.ID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, kernel.NotFound("作者头像不存在")
		}
		return nil, err
	}
	return avatar.Data, nil
}
