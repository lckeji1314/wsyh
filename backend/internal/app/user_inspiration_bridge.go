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

func (s *Service) UserInspirations(userID string) ([]model.UserInspiration, error) {
	entries, err := s.inspirationFeedDomain().UserEntries(userID)
	if err != nil {
		return nil, err
	}
	if err := s.decorateUserInspirations(entries); err != nil {
		return nil, err
	}
	return entries, nil
}

func (s *Service) UserInspiration(userID, id string) (*model.UserInspiration, error) {
	entry, err := s.inspirationFeedDomain().UserEntry(userID, id)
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
	entry, err := s.inspirationFeedDomain().CreateUserEntry(userID, input)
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
	entry, err := s.inspirationFeedDomain().UpdateUserEntry(userID, id, input)
	if err != nil {
		return nil, err
	}
	return s.decorateSingleUserInspiration(entry)
}

func (s *Service) DeleteUserInspiration(userID, id string) error {
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	return s.inspirationFeedDomain().DeleteUserEntry(userID, id)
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

func inspirationResourceURL(entry *model.UserInspiration, resourceID string) string {
	return "/api/inspirations/" + url.PathEscape(entry.ID) + "/revisions/" + strconv.FormatInt(entry.Revision, 10) + "/resources/" + url.PathEscape(resourceID)
}

func (s *Service) decorateSingleUserInspiration(entry *model.UserInspiration) (*model.UserInspiration, error) {
	entries := []model.UserInspiration{*entry}
	if err := s.decorateUserInspirations(entries); err != nil {
		return nil, err
	}
	return &entries[0], nil
}

func (s *Service) decorateUserInspirations(entries []model.UserInspiration) error {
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
	resourceKinds := map[string]string{}
	resourceIDs := []string{}
	seenResources := map[string]bool{}
	for _, entry := range entries {
		if entry.WorkResourceID != "" && !seenResources[entry.WorkResourceID] {
			seenResources[entry.WorkResourceID] = true
			resourceIDs = append(resourceIDs, entry.WorkResourceID)
		}
	}
	for _, id := range resourceIDs {
		if resource, resErr := s.repo.Resource(id); resErr == nil && resource != nil {
			resourceKinds[id] = resource.Kind
		}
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
		decorateUserInspiration(entry, resourceKinds)
	}
	return nil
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

func decorateUserInspiration(entry *model.UserInspiration, resourceKinds map[string]string) {
	workKind := ""
	switch entry.Mode {
	case "image", "video":
		workKind = entry.Mode
	case "canvas":
		if entry.WorkResourceID != "" {
			workKind = resourceKinds[entry.WorkResourceID]
		}
		if workKind != "image" && workKind != "video" && entry.WorkURL != "" {
			workKind = inferInspirationMediaKind(entry.WorkURL)
		}
	}
	cover := entry.Image
	if entry.CoverResourceID != "" {
		cover = inspirationResourceURL(entry, entry.CoverResourceID)
	}
	if cover == "" && (entry.Mode == "image" || (entry.Mode == "canvas" && workKind == "image")) {
		if entry.WorkResourceID != "" {
			cover = inspirationResourceURL(entry, entry.WorkResourceID)
		}
		if cover == "" {
			cover = entry.WorkURL
		}
	}
	entry.Image = cover
	if entry.WorkResourceID != "" {
		entry.WorkURL = inspirationResourceURL(entry, entry.WorkResourceID)
	}
	for index := range entry.References {
		resourceID := entry.References[index].ResourceID
		if resourceID == "" {
			continue
		}
		entry.References[index].URL = inspirationResourceURL(entry, resourceID)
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
			var fallbackImageID, fallbackVideoID string
			for _, node := range snapshot.Nodes {
				resourceID := assets.ResourceID(node.Metadata.Content)
				if resourceID == "" || !slices.Contains(entry.CanvasResources, resourceID) {
					continue
				}
				if node.Type == "image" && fallbackImageID == "" {
					fallbackImageID = resourceID
				} else if node.Type == "video" && fallbackVideoID == "" {
					fallbackVideoID = resourceID
				}
				if fallbackImageID != "" && fallbackVideoID != "" {
					break
				}
			}
			if entry.Image == "" && fallbackImageID != "" {
				entry.Image = inspirationResourceURL(entry, fallbackImageID)
			}
			if entry.WorkURL == "" {
				if fallbackVideoID != "" {
					entry.WorkURL = inspirationResourceURL(entry, fallbackVideoID)
					workKind = "video"
				} else if fallbackImageID != "" {
					entry.WorkURL = inspirationResourceURL(entry, fallbackImageID)
					workKind = "image"
				}
			}
		}
	}
	entry.WorkKind = workKind
}
