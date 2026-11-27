package inspirations

import (
	"errors"
	"net"
	"net/url"
	"path"
	"strings"
	"unicode/utf8"

	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"

	"gorm.io/gorm"
)

type UserEntryInput struct {
	ClientID        string                       `json:"clientId"`
	Mode            string                       `json:"mode"`
	Title           string                       `json:"title"`
	Description     string                       `json:"description"`
	Image           string                       `json:"image"`
	CoverResourceID string                       `json:"coverResourceId"`
	WorkURL         string                       `json:"workUrl"`
	WorkResourceID  string                       `json:"workResourceId"`
	Prompt          string                       `json:"prompt"`
	Category        string                       `json:"category"`
	References      []model.InspirationReference `json:"references"`
	CanvasID        string                       `json:"canvasId"`
}

// UserEntries 返回全部自建灵感。自建灵感统一公开，读取不再区分访客和作者。
func (s *Service) UserEntries(_ string) ([]model.UserInspiration, error) {
	return s.repo.UserInspirations()
}

func (s *Service) UserEntry(_ string, id string) (*model.UserInspiration, error) {
	entry, err := s.repo.UserInspiration(strings.TrimSpace(id))
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, kernel.NotFound("灵感不存在")
	}
	if err != nil {
		return nil, err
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
	if strings.TrimSpace(userID) == "" {
		return nil, kernel.Unauthorized("请先登录")
	}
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
		Mode:            strings.TrimSpace(input.Mode),
		Title:           strings.TrimSpace(input.Title),
		Description:     strings.TrimSpace(input.Description),
		Image:           strings.TrimSpace(input.Image),
		CoverResourceID: strings.TrimSpace(input.CoverResourceID),
		WorkURL:         strings.TrimSpace(input.WorkURL),
		WorkResourceID:  strings.TrimSpace(input.WorkResourceID),
		Prompt:          strings.TrimSpace(input.Prompt),
		Category:        strings.TrimSpace(input.Category),
		CanvasID:        strings.TrimSpace(input.CanvasID),
		References:      []model.InspirationReference{},
	}
	if entry.Mode != "image" && entry.Mode != "video" && entry.Mode != "text" {
		return nil, kernel.BadAuthRequest("创作类型只能是图片、视频或文本")
	}
	for _, field := range []struct {
		name, value string
		limit       int
		required    bool
	}{
		{"标题", entry.Title, 200, true},
		{"描述", entry.Description, 500, false},
		{"封面地址", entry.Image, 2000, false},
		{"封面素材", entry.CoverResourceID, 80, false},
		{"作品地址", entry.WorkURL, 2000, false},
		{"作品素材", entry.WorkResourceID, 80, false},
		{"提示词", entry.Prompt, 100000, false},
		{"分类", entry.Category, 80, false},
		{"画布", entry.CanvasID, 80, false},
		{"创建标识", input.ClientID, 200, false},
	} {
		if (field.required && field.value == "") || utf8.RuneCountInString(field.value) > field.limit {
			return nil, kernel.BadAuthRequest(field.name + "为空或超过长度限制")
		}
	}
	if entry.Image != "" && !validUserEntryMediaURL(entry.Image) {
		return nil, kernel.BadAuthRequest("封面地址须使用公开 HTTP(S) 图片地址或本站 /inspirations/ 静态图片，不支持私有资源、临时签名或本地地址")
	}
	if entry.WorkURL != "" && !validUserEntryMediaURL(entry.WorkURL) {
		return nil, kernel.BadAuthRequest("作品地址须使用公开 HTTP(S) 地址或本站 /inspirations/ 静态文件，不支持私有资源、临时签名或本地地址")
	}
	hasCover := entry.Image != "" || entry.CoverResourceID != ""
	switch entry.Mode {
	case "image":
		if entry.WorkURL == "" && entry.WorkResourceID == "" {
			return nil, kernel.BadAuthRequest("请填写图片作品地址")
		}
	case "video":
		if entry.WorkURL == "" && entry.WorkResourceID == "" {
			return nil, kernel.BadAuthRequest("请填写视频作品地址")
		}
		if !hasCover {
			return nil, kernel.BadAuthRequest("请填写视频封面")
		}
	case "text":
		if !hasCover {
			return nil, kernel.BadAuthRequest("请填写作品封面")
		}
	}
	if clientID := strings.TrimSpace(input.ClientID); clientID != "" {
		entry.ClientID = &clientID
	}
	if len(input.References) > 30 {
		return nil, kernel.BadAuthRequest("参考素材最多 30 条")
	}
	seenReferences := map[string]bool{}
	for _, reference := range input.References {
		reference.Kind = strings.TrimSpace(reference.Kind)
		reference.URL = strings.TrimSpace(reference.URL)
		reference.ResourceID = strings.TrimSpace(reference.ResourceID)
		if reference.Kind != "image" && reference.Kind != "video" && reference.Kind != "audio" {
			return nil, kernel.BadAuthRequest("参考素材类型只能是图片、视频或音频")
		}
		if utf8.RuneCountInString(reference.ResourceID) > 80 {
			return nil, kernel.BadAuthRequest("参考素材标识超过长度限制")
		}
		if reference.ResourceID != "" {
			// 资源地址由接口按需重新签名，客户端传入的预览地址不落库。
			reference.URL = ""
		} else if reference.URL == "" || utf8.RuneCountInString(reference.URL) > 2000 || !validUserEntryMediaURL(reference.URL) {
			return nil, kernel.BadAuthRequest("参考素材须使用公开 HTTP(S) 链接或已上传素材")
		}
		key := "url:" + reference.URL
		if reference.ResourceID != "" {
			key = "resource:" + reference.ResourceID
		}
		if seenReferences[key] {
			return nil, kernel.BadAuthRequest("参考素材重复，请删除重复项")
		}
		seenReferences[key] = true
		entry.References = append(entry.References, reference)
	}
	return entry, nil
}

func (s *Service) validateUserEntryResources(entry *model.UserInspiration) error {
	if id := entry.CoverResourceID; id != "" {
		if err := s.validateUserEntryResource(entry.OwnerID, id, map[string]bool{"image": true}); err != nil {
			return err
		}
	}
	if id := entry.WorkResourceID; id != "" {
		allowed := map[string]bool{"image": true, "video": true}
		if entry.Mode == "text" {
			allowed["audio"] = true
			allowed["file"] = true
		}
		if err := s.validateUserEntryResource(entry.OwnerID, id, allowed); err != nil {
			return err
		}
	}
	for _, reference := range entry.References {
		if reference.ResourceID == "" {
			continue
		}
		if err := s.validateUserEntryResource(entry.OwnerID, reference.ResourceID, map[string]bool{reference.Kind: true}); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) validateUserEntryResource(ownerID, resourceID string, allowed map[string]bool) error {
	resource, err := s.repo.ResourceForUser(ownerID, resourceID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return kernel.BadAuthRequest("素材不存在或不属于当前账号")
	}
	if err != nil {
		return err
	}
	if resource.Status != "ready" || !allowed[resource.Kind] {
		return kernel.BadAuthRequest("素材不可用或与所选类型不符")
	}
	return nil
}

// 本功能不授予素材访问权，也不保存短期签名；外链只接受可直接展示的公开地址。
func validUserEntryMediaURL(value string) bool {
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
