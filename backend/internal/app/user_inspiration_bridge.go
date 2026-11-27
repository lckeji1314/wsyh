package app

import (
	"errors"
	"strings"
	"time"

	"yingce/backend/internal/assets"
	"yingce/backend/internal/inspirations"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"

	"gorm.io/gorm"
)

type UserInspirationInput = inspirations.UserEntryInput

const userInspirationMediaTTL = 7 * 24 * time.Hour

func (s *Service) UserInspirations(userID string) ([]model.UserInspiration, error) {
	entries, err := s.inspirationFeedDomain().UserEntries(userID)
	if err != nil {
		return nil, err
	}
	for index := range entries {
		if err := s.decorateUserInspiration(&entries[index]); err != nil {
			return nil, err
		}
	}
	return entries, nil
}

func (s *Service) UserInspiration(userID, id string) (*model.UserInspiration, error) {
	entry, err := s.inspirationFeedDomain().UserEntry(userID, id)
	if err != nil {
		return nil, err
	}
	if err := s.decorateUserInspiration(entry); err != nil {
		return nil, err
	}
	return entry, nil
}

func (s *Service) CreateUserInspiration(userID string, input UserInspirationInput) (*model.UserInspiration, error) {
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	if err := s.ensureUserInspirationCanvas(userID, input.CanvasID); err != nil {
		return nil, err
	}
	entry, err := s.inspirationFeedDomain().CreateUserEntry(userID, input)
	if err != nil {
		return nil, err
	}
	if err := s.decorateUserInspiration(entry); err != nil {
		return nil, err
	}
	return entry, nil
}

func (s *Service) UpdateUserInspiration(userID, id string, input UserInspirationInput) (*model.UserInspiration, error) {
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	if err := s.ensureUserInspirationCanvas(userID, input.CanvasID); err != nil {
		return nil, err
	}
	entry, err := s.inspirationFeedDomain().UpdateUserEntry(userID, id, input)
	if err != nil {
		return nil, err
	}
	if err := s.decorateUserInspiration(entry); err != nil {
		return nil, err
	}
	return entry, nil
}

func (s *Service) DeleteUserInspiration(userID, id string) error {
	return s.inspirationFeedDomain().DeleteUserEntry(userID, id)
}

// ensureUserInspirationCanvas 校验画布归属，并为作品创建永久公开分享，供访客预览和复制同款。
func (s *Service) ensureUserInspirationCanvas(userID, canvasID string) error {
	canvasID = strings.TrimSpace(canvasID)
	if canvasID == "" {
		return nil
	}
	if _, err := s.repo.CanvasProjectForUser(userID, canvasID); err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return kernel.BadAuthRequest("画布不存在或不属于当前账号")
		}
		return err
	}
	_, err := s.CreateCanvasShare(userID, canvasID, CanvasShareRequest{ExpiresDays: 0})
	return err
}

func (s *Service) decorateUserInspiration(entry *model.UserInspiration) error {
	if entry == nil {
		return nil
	}
	cover := entry.Image
	if entry.CoverResourceID != "" {
		url, err := s.signUserInspirationResource(entry.OwnerID, entry.CoverResourceID)
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		if url != "" {
			cover = url
		}
	}
	if cover == "" && entry.Mode == "image" {
		if entry.WorkResourceID != "" {
			url, err := s.signUserInspirationResource(entry.OwnerID, entry.WorkResourceID)
			if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
				return err
			}
			if url != "" {
				cover = url
			}
		}
		if cover == "" {
			cover = entry.WorkURL
		}
	}
	entry.Image = cover
	if entry.WorkResourceID != "" {
		url, err := s.signUserInspirationResource(entry.OwnerID, entry.WorkResourceID)
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		if url != "" {
			entry.WorkURL = url
		}
	}
	for index := range entry.References {
		resourceID := entry.References[index].ResourceID
		if resourceID == "" {
			continue
		}
		url, err := s.signUserInspirationResource(entry.OwnerID, resourceID)
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		if url != "" {
			entry.References[index].URL = url
		}
	}
	if entry.CanvasID != "" {
		share, err := s.CanvasShareStatus(entry.OwnerID, entry.CanvasID)
		if err == nil && share.Enabled && share.Token != "" {
			title := "画布"
			if project, projectErr := s.repo.CanvasProjectForUser(entry.OwnerID, entry.CanvasID); projectErr == nil {
				title = kernel.DefaultString(project.Title, title)
			}
			entry.Canvas = &model.UserInspirationCanvas{ID: entry.CanvasID, Title: title, Token: share.Token}
		}
	}
	return nil
}

func (s *Service) signUserInspirationResource(ownerID, resourceID string) (string, error) {
	resource, err := s.repo.ResourceForUser(ownerID, resourceID)
	if err != nil {
		return "", err
	}
	if resource.Status != "ready" {
		return "", nil
	}
	return s.signedResourceAccessURL(resource, assets.VariantOriginal, time.Now().UTC().Add(userInspirationMediaTTL), false)
}
