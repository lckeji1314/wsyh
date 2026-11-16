package inspirations

import (
	"errors"
	"net"
	"net/url"
	"path"
	"strings"
	"unicode/utf8"

	"yingce/backend/internal/assets"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"

	"gorm.io/gorm"
)

type UserEntryInput struct {
	ClientID    string                       `json:"clientId"`
	Visibility  string                       `json:"visibility"`
	Mode        string                       `json:"mode"`
	Title       string                       `json:"title"`
	Description string                       `json:"description"`
	Image       string                       `json:"image"`
	Prompt      string                       `json:"prompt"`
	PromptZh    string                       `json:"promptZh"`
	Category    string                       `json:"category"`
	Tags        []string                     `json:"tags"`
	Ratio       string                       `json:"ratio"`
	References  []model.InspirationReference `json:"references"`
}

func (s *Service) UserEntries(userID string) ([]model.UserInspiration, error) {
	if strings.TrimSpace(userID) == "" {
		return nil, kernel.Unauthorized("请先登录")
	}
	return s.repo.VisibleUserInspirations(userID)
}

func (s *Service) UserEntry(userID, id string) (*model.UserInspiration, error) {
	if strings.TrimSpace(userID) == "" {
		return nil, kernel.Unauthorized("请先登录")
	}
	entry, err := s.repo.UserInspiration(strings.TrimSpace(id))
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, kernel.NotFound("灵感不存在或不可见")
	}
	if err != nil {
		return nil, err
	}
	if entry.OwnerID != userID && entry.Visibility != "public" {
		return nil, kernel.NotFound("灵感不存在或不可见")
	}
	return entry, nil
}

func (s *Service) CreateUserEntry(userID string, input UserEntryInput) (*model.UserInspiration, error) {
	if strings.TrimSpace(userID) == "" {
		return nil, kernel.Unauthorized("请先登录")
	}
	entry, err := normalizeUserEntry(input)
	if err != nil {
		return nil, err
	}
	entry.ID = "user:" + kernel.NewID()
	entry.OwnerID = userID
	if err := s.validateUserEntryResources(entry); err != nil {
		return nil, err
	}
	entry.CreatedAt, entry.UpdatedAt = s.now(), s.now()
	return s.repo.CreateUserInspiration(entry)
}

func (s *Service) UpdateUserEntry(userID, id string, input UserEntryInput) (*model.UserInspiration, error) {
	existing, err := s.ownedUserEntry(userID, id)
	if err != nil {
		return nil, err
	}
	entry, err := normalizeUserEntry(input)
	if err != nil {
		return nil, err
	}
	entry.ID, entry.OwnerID, entry.ClientID = existing.ID, existing.OwnerID, existing.ClientID
	if err := s.validateUserEntryResources(entry); err != nil {
		return nil, err
	}
	entry.CreatedAt, entry.UpdatedAt = existing.CreatedAt, s.now()
	if err := s.repo.UpdateUserInspiration(entry); err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, kernel.NotFound("灵感不存在或已删除")
		}
		return nil, err
	}
	return entry, nil
}

func (s *Service) DeleteUserEntry(userID, id string) error {
	entry, err := s.ownedUserEntry(userID, id)
	if err != nil {
		return err
	}
	if err := s.repo.DeleteUserInspiration(userID, entry.ID); errors.Is(err, gorm.ErrRecordNotFound) {
		return kernel.NotFound("灵感不存在或已删除")
	} else {
		return err
	}
}

func (s *Service) ownedUserEntry(userID, id string) (*model.UserInspiration, error) {
	entry, err := s.UserEntry(userID, id)
	if err != nil {
		return nil, err
	}
	if entry.OwnerID != userID {
		return nil, kernel.Forbidden("只有作者可以修改或删除该灵感")
	}
	return entry, nil
}

func normalizeUserEntry(input UserEntryInput) (*model.UserInspiration, error) {
	entry := &model.UserInspiration{
		Visibility: strings.TrimSpace(input.Visibility), Mode: strings.TrimSpace(input.Mode),
		Title: strings.TrimSpace(input.Title), Description: strings.TrimSpace(input.Description),
		Image: strings.TrimSpace(input.Image), Prompt: strings.TrimSpace(input.Prompt), PromptZh: strings.TrimSpace(input.PromptZh),
		Category: strings.TrimSpace(input.Category), Ratio: strings.TrimSpace(input.Ratio), Tags: []string{},
	}
	if entry.Visibility == "" {
		entry.Visibility = "private"
	}
	if entry.Visibility != "private" && entry.Visibility != "public" {
		return nil, kernel.BadAuthRequest("可见范围只能是私有或公开")
	}
	if entry.Mode != "image" && entry.Mode != "video" && entry.Mode != "text" {
		return nil, kernel.BadAuthRequest("创作类型只能是图片、视频或文本")
	}
	for _, field := range []struct {
		name, value string
		limit       int
		required    bool
	}{
		{"标题", entry.Title, 200, true}, {"描述", entry.Description, 500, false},
		{"封面地址", entry.Image, 2000, true}, {"提示词", entry.Prompt, 100000, true},
		{"中文提示词", entry.PromptZh, 100000, false}, {"分类", entry.Category, 80, false},
		{"画幅", entry.Ratio, 32, false}, {"导入标识", input.ClientID, 200, false},
	} {
		if (field.required && field.value == "") || utf8.RuneCountInString(field.value) > field.limit {
			return nil, kernel.BadAuthRequest(field.name + "为空或超过长度限制")
		}
	}
	if !validUserEntryImage(entry.Image) {
		return nil, kernel.BadAuthRequest("封面须使用公开 HTTP(S) 图片地址或本站 /inspirations/ 静态图片，不支持私有资源、临时签名或本地地址")
	}
	if len(input.Tags) > 30 {
		return nil, kernel.BadAuthRequest("标签最多 30 个")
	}
	seen := map[string]bool{}
	for _, raw := range input.Tags {
		tag := strings.TrimSpace(raw)
		if utf8.RuneCountInString(tag) > 80 {
			return nil, kernel.BadAuthRequest("标签不能超过 80 个字符")
		}
		if tag != "" && !seen[tag] {
			entry.Tags = append(entry.Tags, tag)
			seen[tag] = true
		}
	}
	if clientID := strings.TrimSpace(input.ClientID); clientID != "" {
		entry.ClientID = &clientID
	}
	if len(input.References) > 30 {
		return nil, kernel.BadAuthRequest("参考素材最多 30 条")
	}
	entry.References = []model.InspirationReference{}
	seenReferences := map[string]bool{}
	for _, reference := range input.References {
		reference.URL = strings.TrimSpace(reference.URL)
		if reference.Kind != "image" && reference.Kind != "video" && reference.Kind != "audio" {
			return nil, kernel.BadAuthRequest("参考素材类型只能是图片、视频或音频")
		}
		if utf8.RuneCountInString(reference.URL) > 2000 || reference.URL == "" {
			return nil, kernel.BadAuthRequest("参考素材链接为空或超过 2000 字符")
		}
		resourceID := assets.ResourceID(reference.URL)
		if resourceID != "" && reference.URL == assets.FileURL(resourceID) {
			if entry.Visibility != "private" {
				return nil, kernel.BadAuthRequest("本站私人素材仅可用于私有灵感；公开灵感请使用公开素材链接")
			}
		} else if !validUserEntryImage(reference.URL) {
			return nil, kernel.BadAuthRequest("参考素材须使用公开 HTTP(S) 链接或本站资源文件链接，不支持临时授权或本地地址")
		}
		if seenReferences[reference.URL] {
			return nil, kernel.BadAuthRequest("参考素材链接重复，请删除重复项")
		}
		seenReferences[reference.URL] = true
		entry.References = append(entry.References, reference)
	}
	return entry, nil
}

func (s *Service) validateUserEntryResources(entry *model.UserInspiration) error {
	for _, reference := range entry.References {
		id := assets.ResourceID(reference.URL)
		if id == "" {
			continue
		}
		resource, err := s.repo.ResourceForUser(entry.OwnerID, id)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return kernel.BadAuthRequest("参考素材不存在或不属于当前账号")
		}
		if err != nil {
			return err
		}
		if resource.Status != "ready" || resource.Kind != reference.Kind {
			return kernel.BadAuthRequest("参考素材不可用或与所选类型不符")
		}
	}
	return nil
}

// 本功能不授予素材访问权，也不保存短期签名；封面只引用可直接展示的公开地址。
func validUserEntryImage(value string) bool {
	u, err := url.Parse(value)
	if err != nil || u.User != nil || u.Fragment != "" || strings.ContainsAny(value, "\\\r\n\t") {
		return false
	}
	cleanPath := path.Clean(u.Path)
	if strings.HasPrefix(cleanPath, "/api/") || cleanPath == "/api" {
		return false
	}
	if u.IsAbs() {
		if (u.Scheme != "https" && u.Scheme != "http") || u.Hostname() == "" || u.Opaque != "" {
			return false
		}
		host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
		ip := net.ParseIP(host)
		if host == "localhost" || strings.HasSuffix(host, ".localhost") || strings.HasSuffix(host, ".local") || (ip != nil && (ip.IsPrivate() || ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsUnspecified())) {
			return false
		}
	} else if u.Host != "" || !strings.HasPrefix(u.Path, "/inspirations/") || cleanPath != u.Path {
		return false
	}
	query, err := url.ParseQuery(u.RawQuery)
	if err != nil {
		return false
	}
	for key := range query {
		key = strings.ToLower(key)
		if strings.Contains(key, "token") || strings.Contains(key, "signature") || strings.Contains(key, "credential") || strings.Contains(key, "secret") || strings.HasPrefix(key, "x-amz-") || strings.HasPrefix(key, "x-goog-") || strings.HasPrefix(key, "x-oss-") || key == "sig" || key == "auth" || key == "authorization" || key == "auth_key" || key == "authkey" || key == "key" || key == "api_key" || key == "apikey" || key == "access_key" || key == "accesskey" || key == "awsaccesskeyid" || key == "ossaccesskeyid" {
			return false
		}
	}
	return true
}
