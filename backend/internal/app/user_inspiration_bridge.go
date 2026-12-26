package app

import (
	"encoding/json"
	"errors"
	"net/url"
	"slices"
	"strconv"
	"strings"

	"yingce/backend/internal/assets"
	"yingce/backend/internal/canvas"
	"yingce/backend/internal/inspirations"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"

	"gorm.io/gorm"
)

type UserInspirationInput = inspirations.UserEntryInput
type AdminInspirationPage = inspirations.AdminUserEntryPage

func (s *Service) userInspirationDomain() *inspirations.Service {
	if s.userInspirations != nil {
		return s.userInspirations
	}
	return inspirations.New(s.repo, platformHost{svc: s})
}

func (s *Service) UserInspirations(userID string, options ...model.InspirationQuery) ([]model.UserInspiration, error) {
	entries, err := s.userInspirationDomain().UserEntries(userID, options...)
	if err != nil {
		return nil, err
	}
	if err := s.decorateInspirationAuthors(entries); err != nil {
		return nil, err
	}
	resourceIDs := []string{}
	for _, entry := range entries {
		resourceIDs = append(resourceIDs, entry.CoverResourceID, entry.WorkResourceID)
		resourceIDs = append(resourceIDs, assets.ResourceID(entry.PreviewImage), assets.ResourceID(entry.PreviewVideo))
	}
	resources, err := s.inspirationResources(resourceIDs)
	if err != nil {
		return nil, err
	}
	for index := range entries {
		decorateUserInspiration(&entries[index], resources)
	}
	return entries, nil
}

func (s *Service) UserInspiration(userID, id string) (*model.UserInspiration, error) {
	entry, err := s.userInspirationDomain().UserEntry(userID, id)
	if err != nil {
		return nil, err
	}
	return s.decorateSingleUserInspiration(entry)
}

func (s *Service) CreateUserInspiration(userID string, input UserInspirationInput) (*model.UserInspiration, error) {
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	if err := s.prepareUserInspirationInput(userID, &input); err != nil {
		return nil, err
	}
	entry, err := s.userInspirationDomain().CreateUserEntry(userID, input)
	if err != nil {
		return nil, err
	}
	return s.decorateSingleUserInspiration(entry)
}

func (s *Service) UpdateUserInspiration(userID, id string, input UserInspirationInput) (*model.UserInspiration, error) {
	if strings.TrimSpace(userID) == "" {
		return nil, kernel.Unauthorized("请先登录")
	}
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	before, err := s.repo.UserInspiration(id)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, kernel.NotFound("灵感不存在")
	}
	if err != nil {
		return nil, err
	}
	if before.OwnerID != userID {
		return nil, kernel.Forbidden("只有作者可以修改该灵感")
	}
	if input.Revision < 1 || input.Revision != before.Revision {
		return nil, kernel.NewAppError(409, "灵感已变更，请刷新后再保存")
	}
	if err := s.prepareUserInspirationInput(userID, &input); err != nil {
		return nil, err
	}
	entry, err := s.userInspirationDomain().UpdateUserEntry(userID, id, input)
	if err != nil {
		return nil, err
	}
	s.invalidatePublicHome()
	return s.decorateSingleUserInspiration(entry)
}

func (s *Service) DeleteUserInspiration(userID, id string) error {
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	if err := s.userInspirationDomain().DeleteUserEntry(userID, id); err != nil {
		return err
	}
	s.invalidatePublicHome()
	return nil
}

func (s *Service) prepareUserInspirationInput(userID string, input *UserInspirationInput) error {
	if strings.TrimSpace(userID) == "" {
		return kernel.Unauthorized("请先登录")
	}
	if strings.TrimSpace(input.Mode) != "canvas" {
		return nil
	}
	project, err := s.repo.CanvasProjectForUser(userID, strings.TrimSpace(input.CanvasID))
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return kernel.BadAuthRequest("画布不存在或不属于当前账号")
		}
		return err
	}
	if len(project.PayloadJSON) > 32<<20 {
		return kernel.BadAuthRequest("画布内容超过灵感快照限制")
	}
	input.CanvasSnapshot, input.CanvasResources, err = canvas.CaptureInspirationCanvas(project)
	if err != nil {
		return err
	}
	for _, id := range input.CanvasResources {
		if _, err := s.inspirationSnapshotResource(userID, project.ID, id); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) decorateSingleUserInspiration(entry *model.UserInspiration) (*model.UserInspiration, error) {
	entries := []model.UserInspiration{*entry}
	if err := s.decorateUserInspirations(entries); err != nil {
		return nil, err
	}
	return &entries[0], nil
}

func (s *Service) decorateUserInspirations(entries []model.UserInspiration) error {
	if err := s.decorateInspirationAuthors(entries); err != nil {
		return err
	}
	resourceIDs := []string{}
	for _, entry := range entries {
		resourceIDs = append(resourceIDs, entry.CoverResourceID, entry.WorkResourceID)
		resourceIDs = append(resourceIDs, entry.CanvasResources...)
		resourceIDs = append(resourceIDs, assets.ResourceID(entry.PreviewImage), assets.ResourceID(entry.PreviewVideo))
		for _, reference := range entry.References {
			resourceIDs = append(resourceIDs, reference.ResourceID)
		}
	}
	resources, err := s.inspirationResources(resourceIDs)
	if err != nil {
		return err
	}
	for index := range entries {
		decorateUserInspiration(&entries[index], resources)
	}
	return nil
}

func (s *Service) decorateInspirationAuthors(entries []model.UserInspiration) error {
	if len(entries) == 0 {
		return nil
	}
	ids, seen := []string{}, map[string]bool{}
	for _, entry := range entries {
		if !seen[entry.OwnerID] {
			ids = append(ids, entry.OwnerID)
			seen[entry.OwnerID] = true
		}
	}
	users, avatars, err := s.repo.InspirationAuthors(ids)
	if err != nil {
		return err
	}
	for index := range entries {
		entry := &entries[index]
		user := users[entry.OwnerID]
		entry.Author = &model.InspirationAuthor{ID: entry.OwnerID, Name: kernel.DefaultString(user.DisplayName, kernel.DefaultString(user.Username, "已注销用户"))}
		if user.AvatarMode == "custom" && user.AvatarVersion != "" {
			entry.Author.AvatarURL = "/api/inspirations/" + url.PathEscape(entry.ID) + "/author-avatar?revision=" + strconv.FormatInt(entry.Revision, 10) + "&v=" + url.QueryEscape(user.AvatarVersion)
		} else if user.AvatarMode != "default" && inspirations.ValidUserEntryMediaURL(avatars[entry.OwnerID]) {
			entry.Author.AvatarURL = avatars[entry.OwnerID]
		}
	}
	return nil
}

func (s *Service) inspirationResources(ids []string) (map[string]model.Resource, error) {
	ids = slices.Compact(slices.Sorted(slices.Values(ids)))
	if len(ids) > 0 && ids[0] == "" {
		ids = ids[1:]
	}
	resources, err := s.repo.ResourcesByIDs(ids)
	if err != nil {
		return nil, err
	}
	resolved := make(map[string]model.Resource, len(resources))
	for _, resource := range resources {
		if resource.Status != model.ResourceStatusReady {
			continue
		}
		access, err := s.resolveResourceAccess(&resource, ResourceAccessOptions{Purpose: assets.PurposeDisplay})
		if err != nil {
			return nil, err
		}
		resource.PublicURL = access.URL
		resolved[resource.ID] = resource
	}
	return resolved, nil
}

func inferInspirationMediaKind(rawURL string) string {
	parsed, err := url.Parse(strings.TrimSpace(rawURL))
	target := strings.ToLower(strings.TrimSpace(rawURL))
	if err == nil && parsed.Path != "" {
		target = strings.ToLower(parsed.Path)
	}
	for _, ext := range []string{".mp4", ".webm", ".mov", ".m4v", ".ogv"} {
		if strings.HasSuffix(target, ext) {
			return "video"
		}
	}
	if strings.TrimSpace(rawURL) != "" {
		return "image"
	}
	return ""
}

func decorateUserInspiration(entry *model.UserInspiration, resources map[string]model.Resource) {
	workKind := ""
	switch entry.Mode {
	case "image", "video":
		workKind = entry.Mode
	case "canvas":
		if entry.WorkResourceID != "" {
			workKind = resources[entry.WorkResourceID].Kind
		}
		if workKind != "image" && workKind != "video" && entry.WorkURL != "" {
			workKind = inferInspirationMediaKind(entry.WorkURL)
		}
	}
	cover := entry.Image
	if entry.CoverResourceID != "" {
		cover = resources[entry.CoverResourceID].PublicURL
	}
	if cover == "" && (entry.Mode == "image" || (entry.Mode == "canvas" && workKind == "image")) {
		if entry.WorkResourceID != "" {
			cover = resources[entry.WorkResourceID].PublicURL
		}
		if cover == "" {
			cover = entry.WorkURL
		}
	}
	entry.Image = cover
	if entry.WorkResourceID != "" {
		entry.WorkURL = resources[entry.WorkResourceID].PublicURL
	}
	for index := range entry.References {
		resourceID := entry.References[index].ResourceID
		if resourceID == "" {
			continue
		}
		entry.References[index].URL = resources[resourceID].PublicURL
	}
	if entry.CanvasID != "" {
		var snapshot struct {
			Title string `json:"title"`
			Nodes []struct {
				Type     string `json:"type"`
				Metadata struct {
					Content string `json:"content"`
				} `json:"metadata"`
			} `json:"nodes"`
		}
		entry.CanvasPrepared = entry.CanvasSnapshot != "" && json.Unmarshal([]byte(entry.CanvasSnapshot), &snapshot) == nil
		entry.Canvas = &model.UserInspirationCanvas{ID: entry.CanvasID, Title: kernel.DefaultString(snapshot.Title, "画布"), Revision: entry.Revision}
		if entry.CanvasPrepared {
			var fallbackImageURL, fallbackVideoURL string
			for _, node := range snapshot.Nodes {
				mediaURL := node.Metadata.Content
				if resourceID := assets.ResourceID(mediaURL); resourceID != "" {
					if !slices.Contains(entry.CanvasResources, resourceID) {
						continue
					}
					mediaURL = resources[resourceID].PublicURL
				}
				if mediaURL == "" {
					continue
				}
				if node.Type == "image" && fallbackImageURL == "" {
					fallbackImageURL = mediaURL
				} else if node.Type == "video" && fallbackVideoURL == "" {
					fallbackVideoURL = mediaURL
				}
				if fallbackImageURL != "" && fallbackVideoURL != "" {
					break
				}
			}
			if entry.Image == "" && fallbackImageURL != "" {
				entry.Image = fallbackImageURL
				entry.CoverFromCanvas = true
			}
			if entry.WorkURL == "" {
				if fallbackVideoURL != "" {
					entry.WorkURL = fallbackVideoURL
					entry.WorkFromCanvas = true
					workKind = "video"
				} else if fallbackImageURL != "" {
					entry.WorkURL = fallbackImageURL
					entry.WorkFromCanvas = true
					workKind = "image"
				}
			}
		}
	}
	entry.WorkKind = workKind
	media := func(value string) string {
		if id := assets.ResourceID(value); id != "" {
			return resources[id].PublicURL
		}
		return value
	}
	if entry.Image == "" {
		entry.Image = media(entry.PreviewImage)
	}
	if entry.WorkURL == "" {
		if value := media(entry.PreviewVideo); value != "" {
			entry.WorkURL = value
			entry.WorkKind = "video"
		} else if value := media(entry.PreviewImage); value != "" {
			entry.WorkURL = value
			entry.WorkKind = "image"
		}
	}
}
