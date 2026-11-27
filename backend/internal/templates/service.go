package templates

import (
	"encoding/json"
	"errors"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"

	"gorm.io/gorm"
)

type AdminGate interface {
	RequireAdmin(*model.User) error
	AppendAudit(*model.User, string, string, string, string, any) error
}

type ResourceAccessIssuer interface {
	CreationTemplateResourceAccess(resourceID string) (string, error)
}

type Service struct {
	repo   *repository.Repository
	admin  AdminGate
	access ResourceAccessIssuer
}

func New(repo *repository.Repository, admin AdminGate, access ResourceAccessIssuer) *Service {
	return &Service{repo: repo, admin: admin, access: access}
}

type TemplateInput struct {
	Title            string          `json:"title"`
	Description      string          `json:"description"`
	CoverResourceID  string          `json:"coverResourceId"`
	CoverURL         string          `json:"coverUrl"`
	Area             string          `json:"area"`
	LaunchTarget     string          `json:"launchTarget"`
	WorkbenchToolID  string          `json:"workbenchToolId"`
	CanvasShareToken string          `json:"canvasShareToken"`
	Config           json.RawMessage `json:"config"`
	HomepageVisible  bool            `json:"homepageVisible"`
	HomepageOrder    int             `json:"homepageOrder"`
	SortOrder        int             `json:"sortOrder"`
	Enabled          bool            `json:"enabled"`
}

type UserTemplateInput struct {
	Title            string          `json:"title"`
	Description      string          `json:"description"`
	CoverResourceID  string          `json:"coverResourceId"`
	CoverURL         string          `json:"coverUrl"`
	Area             string          `json:"area"`
	LaunchTarget     string          `json:"launchTarget"`
	WorkbenchToolID  string          `json:"workbenchToolId"`
	CanvasProjectID  string          `json:"canvasProjectId"`
	CanvasShareToken string          `json:"-"`
	Config           json.RawMessage `json:"config"`
	Visibility       string          `json:"visibility"`
}

type TemplateView struct {
	ID               string          `json:"id"`
	Title            string          `json:"title"`
	Description      string          `json:"description,omitempty"`
	CoverResourceID  string          `json:"coverResourceId,omitempty"`
	CoverURL         string          `json:"coverUrl,omitempty"`
	Area             string          `json:"area"`
	LaunchTarget     string          `json:"launchTarget"`
	WorkbenchToolID  string          `json:"workbenchToolId,omitempty"`
	CanvasShareToken string          `json:"canvasShareToken,omitempty"`
	Config           json.RawMessage `json:"config"`
	HomepageVisible  bool            `json:"homepageVisible"`
	HomepageOrder    int             `json:"homepageOrder"`
	SortOrder        int             `json:"sortOrder"`
	Enabled          bool            `json:"enabled"`
	OwnerType        string          `json:"ownerType,omitempty"`
	Visibility       string          `json:"visibility,omitempty"`
	Status           string          `json:"status,omitempty"`
	ReviewNote       string          `json:"reviewNote,omitempty"`
	ReviewedAt       *time.Time      `json:"reviewedAt,omitempty"`
	Version          int             `json:"version"`
	UpdatedAt        time.Time       `json:"updatedAt"`
}

func (s *Service) PublicTemplates(homepageOnly bool, area, search string, limit int) ([]TemplateView, error) {
	if limit <= 0 {
		limit = 24
	}
	if limit > 48 {
		limit = 48
	}
	items, err := s.repo.CreationTemplates(true)
	if err != nil {
		return nil, err
	}
	area = strings.TrimSpace(area)
	search = strings.ToLower(strings.TrimSpace(search))
	views := make([]TemplateView, 0, len(items))
	for _, item := range items {
		if homepageOnly && !item.HomepageVisible {
			continue
		}
		if area != "" && item.Area != area {
			continue
		}
		if search != "" && !strings.Contains(strings.ToLower(item.Title), search) {
			continue
		}
		view := templateView(item)
		s.attachCover(&view)
		views = append(views, view)
		if len(views) >= limit {
			break
		}
	}
	return views, nil
}

func (s *Service) PublicTemplate(actor *model.User, id string) (*TemplateView, error) {
	item, err := s.repo.CreationTemplate(strings.TrimSpace(id))
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, kernel.NotFound("模板不存在")
		}
		return nil, err
	}
	if item.Enabled && item.Status == model.CreationTemplateStatusPublished && item.Visibility == model.CreationTemplateVisibilityPublic {
		view := templateView(*item)
		s.attachCover(&view)
		return &view, nil
	}
	if actor != nil {
		if item.OwnerType == model.CreationTemplateOwnerUser && item.OwnerUserID == actor.ID {
			view := templateView(*item)
			s.attachCover(&view)
			return &view, nil
		}
		if s.admin != nil && s.admin.RequireAdmin(actor) == nil {
			view := templateView(*item)
			s.attachCover(&view)
			return &view, nil
		}
	}
	return nil, kernel.NotFound("模板不存在")
}

func (s *Service) MyTemplates(actor *model.User) ([]TemplateView, error) {
	if actor == nil {
		return nil, kernel.Unauthorized("请先登录")
	}
	items, err := s.repo.CreationTemplatesByOwner(actor.ID)
	if err != nil {
		return nil, err
	}
	views := make([]TemplateView, 0, len(items))
	for _, item := range items {
		view := templateView(item)
		s.attachCover(&view)
		views = append(views, view)
	}
	return views, nil
}

func (s *Service) AdminTemplates(actor *model.User) ([]TemplateView, error) {
	if err := s.requireAdmin(actor); err != nil {
		return nil, err
	}
	items, err := s.repo.CreationTemplates(false)
	if err != nil {
		return nil, err
	}
	views := make([]TemplateView, 0, len(items))
	for _, item := range items {
		view := templateView(item)
		s.attachCover(&view)
		views = append(views, view)
	}
	return views, nil
}

func (s *Service) CreateTemplate(actor *model.User, req TemplateInput) (*TemplateView, error) {
	if err := s.requireAdmin(actor); err != nil {
		return nil, err
	}
	item, err := s.normalize(actor, req)
	if err != nil {
		return nil, err
	}
	item.ID = kernel.NewID()
	item.OwnerType = model.CreationTemplateOwnerOfficial
	item.Visibility = model.CreationTemplateVisibilityPublic
	item.Status = statusForEnabled(item.Enabled)
	item.Version = 1
	item.CreatedBy, item.UpdatedBy = actor.ID, actor.ID
	item.CreatedAt, item.UpdatedAt = time.Now().UTC(), time.Now().UTC()
	if err := s.repo.CreateCreationTemplate(item); err != nil {
		return nil, err
	}
	if err := s.audit(actor, "creation_template.create", item.ID, "创建创作模板", map[string]any{"area": item.Area, "target": item.LaunchTarget, "enabled": item.Enabled}); err != nil {
		return nil, err
	}
	return s.adminView(item)
}

func (s *Service) CreateUserTemplate(actor *model.User, req UserTemplateInput) (*TemplateView, error) {
	if actor == nil {
		return nil, kernel.Unauthorized("请先登录")
	}
	visibility, err := parseUserVisibility(req.Visibility)
	if err != nil {
		return nil, err
	}
	count, err := s.repo.CountCreationTemplatesByOwner(actor.ID)
	if err != nil {
		return nil, err
	}
	if count >= 50 {
		return nil, kernel.BadAuthRequest("个人模板数量已达上限")
	}
	item, err := s.normalize(actor, userTemplatePayload(req))
	if err != nil {
		return nil, err
	}
	item.ID = kernel.NewID()
	item.OwnerType = model.CreationTemplateOwnerUser
	item.OwnerUserID = actor.ID
	item.Visibility = visibility
	item.Status = model.CreationTemplateStatusPublished
	if visibility == model.CreationTemplateVisibilityPublic {
		item.Status = model.CreationTemplateStatusPending
	}
	item.Enabled = true
	item.HomepageVisible = false
	item.HomepageOrder = 0
	item.SortOrder = 0
	item.Version = 1
	item.CreatedBy, item.UpdatedBy = actor.ID, actor.ID
	item.CreatedAt, item.UpdatedAt = time.Now().UTC(), time.Now().UTC()
	if err := s.repo.CreateCreationTemplate(item); err != nil {
		return nil, err
	}
	return s.adminView(item)
}

func (s *Service) UpdateUserTemplate(actor *model.User, id string, req UserTemplateInput) (*TemplateView, error) {
	if actor == nil {
		return nil, kernel.Unauthorized("请先登录")
	}
	before, err := s.repo.CreationTemplate(strings.TrimSpace(id))
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, kernel.NotFound("模板不存在")
		}
		return nil, err
	}
	if before.OwnerType != model.CreationTemplateOwnerUser || before.OwnerUserID != actor.ID {
		return nil, kernel.NotFound("模板不存在")
	}
	if req.LaunchTarget == "" {
		req.LaunchTarget = before.LaunchTarget
	}
	if req.Area == "" {
		req.Area = before.Area
	}
	if req.LaunchTarget != before.LaunchTarget || req.Area != before.Area {
		return nil, kernel.BadAuthRequest("模板类型和打开方式不可修改")
	}
	if req.LaunchTarget == model.CreationTemplateTargetCanvas && strings.TrimSpace(req.CanvasShareToken) == "" {
		req.CanvasShareToken = before.CanvasShareToken
	}
	if req.LaunchTarget == model.CreationTemplateTargetWorkbench && strings.TrimSpace(req.WorkbenchToolID) == "" {
		req.WorkbenchToolID = before.WorkbenchToolID
	}
	if len(req.Config) == 0 || string(req.Config) == "null" {
		req.Config = json.RawMessage(before.ConfigJSON)
	}
	if strings.TrimSpace(req.Visibility) == "" {
		req.Visibility = before.Visibility
	}
	visibility, err := parseUserVisibility(req.Visibility)
	if err != nil {
		return nil, err
	}
	item, err := s.normalize(actor, userTemplatePayload(req))
	if err != nil {
		return nil, err
	}
	item.ID = before.ID
	item.OwnerType, item.OwnerUserID = before.OwnerType, before.OwnerUserID
	item.Visibility = visibility
	item.Status = model.CreationTemplateStatusPublished
	if visibility == model.CreationTemplateVisibilityPublic {
		item.Status = model.CreationTemplateStatusPending
	}
	item.Enabled = true
	item.HomepageVisible = false
	item.HomepageOrder = 0
	item.SortOrder = 0
	item.ReviewNote = ""
	item.ReviewedBy = ""
	item.ReviewedAt = nil
	item.Version = before.Version + 1
	item.CreatedBy, item.CreatedAt = before.CreatedBy, before.CreatedAt
	item.UpdatedBy, item.UpdatedAt = actor.ID, time.Now().UTC()
	if err := s.repo.SaveCreationTemplate(item); err != nil {
		return nil, err
	}
	return s.adminView(item)
}

func (s *Service) DeleteUserTemplate(actor *model.User, id string) error {
	if actor == nil {
		return kernel.Unauthorized("请先登录")
	}
	item, err := s.repo.CreationTemplate(strings.TrimSpace(id))
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return kernel.NotFound("模板不存在")
		}
		return err
	}
	if item.OwnerType != model.CreationTemplateOwnerUser || item.OwnerUserID != actor.ID {
		return kernel.NotFound("模板不存在")
	}
	return s.repo.DeleteCreationTemplate(item.ID)
}

func (s *Service) ReviewTemplate(actor *model.User, id string, approve bool, note string) (*TemplateView, error) {
	if err := s.requireAdmin(actor); err != nil {
		return nil, err
	}
	item, err := s.repo.CreationTemplate(strings.TrimSpace(id))
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, kernel.NotFound("模板不存在")
		}
		return nil, err
	}
	if item.OwnerType != model.CreationTemplateOwnerUser {
		return nil, kernel.BadAuthRequest("官方模板请使用发布或下线操作")
	}
	if item.Visibility != model.CreationTemplateVisibilityPublic {
		return nil, kernel.BadAuthRequest("只有公开模板需要审核")
	}
	note = strings.TrimSpace(note)
	if utf8.RuneCountInString(note) > 500 {
		return nil, kernel.BadAuthRequest("审核备注不能超过 500 个字符")
	}
	now := time.Now().UTC()
	item.ReviewedBy, item.ReviewedAt = actor.ID, &now
	if approve {
		item.Status = model.CreationTemplateStatusPublished
		item.ReviewNote = ""
	} else {
		item.Status = model.CreationTemplateStatusRejected
		item.ReviewNote = note
	}
	item.Enabled = true
	item.Version++
	item.UpdatedBy, item.UpdatedAt = actor.ID, now
	if err := s.repo.SaveCreationTemplate(item); err != nil {
		return nil, err
	}
	if err := s.audit(actor, "creation_template.review", item.ID, map[bool]string{true: "通过创作模板审核", false: "拒绝创作模板审核"}[approve], map[string]any{"approved": approve, "note": note, "version": item.Version}); err != nil {
		return nil, err
	}
	return s.adminView(item)
}

func (s *Service) UpdateTemplate(actor *model.User, id string, req TemplateInput) (*TemplateView, error) {
	if err := s.requireAdmin(actor); err != nil {
		return nil, err
	}
	before, err := s.repo.CreationTemplate(id)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, kernel.NotFound("模板不存在")
		}
		return nil, err
	}
	if before.OwnerType == model.CreationTemplateOwnerUser {
		return nil, kernel.BadAuthRequest("个人模板请在模板审核中处理")
	}
	item, err := s.normalize(actor, req)
	if err != nil {
		return nil, err
	}
	item.ID = before.ID
	item.OwnerType, item.OwnerUserID, item.Visibility = before.OwnerType, before.OwnerUserID, before.Visibility
	item.Status = statusForEnabled(item.Enabled)
	item.Version = before.Version + 1
	item.CreatedBy, item.CreatedAt = before.CreatedBy, before.CreatedAt
	item.UpdatedBy, item.UpdatedAt = actor.ID, time.Now().UTC()
	if err := s.repo.SaveCreationTemplate(item); err != nil {
		return nil, err
	}
	if err := s.audit(actor, "creation_template.update", id, "更新创作模板", map[string]any{"beforeVersion": before.Version, "version": item.Version, "enabled": item.Enabled}); err != nil {
		return nil, err
	}
	return s.adminView(item)
}

func (s *Service) SetTemplateEnabled(actor *model.User, id string, enabled bool) error {
	if err := s.requireAdmin(actor); err != nil {
		return err
	}
	item, err := s.repo.CreationTemplate(id)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return kernel.NotFound("模板不存在")
		}
		return err
	}
	if item.OwnerType == model.CreationTemplateOwnerUser {
		return kernel.BadAuthRequest("个人模板请使用审核操作")
	}
	if enabled {
		if err := s.validateStored(actor, item); err != nil {
			return err
		}
	}
	before := item.Enabled
	item.Enabled = enabled
	item.Status = statusForEnabled(enabled)
	item.Version++
	item.UpdatedBy, item.UpdatedAt = actor.ID, time.Now().UTC()
	if err := s.repo.SaveCreationTemplate(item); err != nil {
		return err
	}
	return s.audit(actor, "creation_template.publish", id, map[bool]string{true: "发布创作模板", false: "下线创作模板"}[enabled], map[string]any{"before": before, "enabled": enabled, "version": item.Version})
}

func (s *Service) DeleteTemplate(actor *model.User, id string) error {
	if err := s.requireAdmin(actor); err != nil {
		return err
	}
	item, err := s.repo.CreationTemplate(id)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return kernel.NotFound("模板不存在")
		}
		return err
	}
	if err := s.repo.DeleteCreationTemplate(id); err != nil {
		return err
	}
	return s.audit(actor, "creation_template.delete", id, "删除创作模板", map[string]any{"title": item.Title, "area": item.Area, "target": item.LaunchTarget})
}

func (s *Service) normalize(actor *model.User, req TemplateInput) (*model.CreationTemplate, error) {
	title := strings.TrimSpace(req.Title)
	if title == "" || utf8.RuneCountInString(title) > 80 {
		return nil, kernel.BadAuthRequest("模板标题不能为空且不能超过 80 个字符")
	}
	description := strings.TrimSpace(req.Description)
	if utf8.RuneCountInString(description) > 200 {
		return nil, kernel.BadAuthRequest("模板描述不能超过 200 个字符")
	}
	area := strings.TrimSpace(req.Area)
	target := strings.TrimSpace(req.LaunchTarget)
	if !validArea(area) {
		return nil, kernel.BadAuthRequest("模板领域无效")
	}
	if !validTarget(target) {
		return nil, kernel.BadAuthRequest("模板打开方式无效")
	}
	if !targetAllowsArea(target, area) {
		return nil, kernel.BadAuthRequest("模板领域与打开方式不匹配")
	}
	coverResourceID := strings.TrimSpace(req.CoverResourceID)
	coverURL := strings.TrimSpace(req.CoverURL)
	if coverResourceID != "" {
		resource, err := s.repo.ResourceForUser(actor.ID, coverResourceID)
		if err != nil || resource.Status != model.ResourceStatusReady || resource.Kind != "image" {
			return nil, kernel.BadAuthRequest("模板封面必须引用当前账号已就绪的图片资源")
		}
	}
	if coverURL != "" && !validCoverURL(coverURL) {
		return nil, kernel.BadAuthRequest("模板封面地址必须是站内路径或 http(s) 地址")
	}
	if req.Enabled && coverResourceID == "" && coverURL == "" {
		return nil, kernel.BadAuthRequest("保存模板前必须设置封面")
	}
	if req.HomepageOrder < 0 || req.HomepageOrder > 1_000_000 || req.SortOrder < 0 || req.SortOrder > 1_000_000 {
		return nil, kernel.BadAuthRequest("模板排序值无效")
	}
	configJSON, err := optionalJSONObject(req.Config)
	if err != nil {
		return nil, err
	}
	if len(configJSON) > 20_000 {
		return nil, kernel.BadAuthRequest("模板默认参数过大")
	}
	workbenchToolID := strings.TrimSpace(req.WorkbenchToolID)
	canvasShareToken := normalizeCanvasShareToken(req.CanvasShareToken)
	switch target {
	case model.CreationTemplateTargetWorkbench:
		if workbenchToolID == "" {
			return nil, kernel.BadAuthRequest("工作台模板必须选择工具")
		}
		tool, err := s.repo.WorkbenchTool(workbenchToolID)
		if err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return nil, kernel.BadAuthRequest("工作台模板引用的工具不存在")
			}
			return nil, err
		}
		if tool.Kind != area {
			return nil, kernel.BadAuthRequest("工作台模板领域必须与工具类型一致")
		}
		if req.Enabled && !tool.Enabled {
			return nil, kernel.BadAuthRequest("工作台工具尚未开放")
		}
	case model.CreationTemplateTargetCanvas:
		if len(canvasShareToken) < 32 || len(canvasShareToken) > 128 {
			return nil, kernel.BadAuthRequest("画布模板必须填写有效的公开分享 Token")
		}
	case model.CreationTemplateTargetCreate:
		if err := validateCreateConfig(configJSON); err != nil {
			return nil, err
		}
	case model.CreationTemplateTargetEcommerce:
		if err := validateEcommerceConfig(configJSON); err != nil {
			return nil, err
		}
	}
	item := &model.CreationTemplate{
		Title: title, Description: description, CoverResourceID: coverResourceID, CoverURL: coverURL, Area: area, LaunchTarget: target,
		WorkbenchToolID: workbenchToolID, CanvasShareToken: canvasShareToken, ConfigJSON: configJSON,
		HomepageVisible: req.HomepageVisible, HomepageOrder: req.HomepageOrder, SortOrder: req.SortOrder, Enabled: req.Enabled,
	}
	return item, nil
}

func (s *Service) validateStored(actor *model.User, item *model.CreationTemplate) error {
	req := TemplateInput{
		Title: item.Title, Description: item.Description, CoverResourceID: item.CoverResourceID, CoverURL: item.CoverURL, Area: item.Area,
		LaunchTarget: item.LaunchTarget, WorkbenchToolID: item.WorkbenchToolID, CanvasShareToken: item.CanvasShareToken,
		Config: json.RawMessage(item.ConfigJSON), HomepageVisible: item.HomepageVisible, HomepageOrder: item.HomepageOrder,
		SortOrder: item.SortOrder, Enabled: true,
	}
	_, err := s.normalize(actor, req)
	return err
}

func (s *Service) adminView(item *model.CreationTemplate) (*TemplateView, error) {
	view := templateView(*item)
	s.attachCover(&view)
	return &view, nil
}

func (s *Service) attachCover(view *TemplateView) {
	if view.CoverResourceID == "" || s.access == nil {
		return
	}
	if url, err := s.access.CreationTemplateResourceAccess(view.CoverResourceID); err == nil && strings.TrimSpace(url) != "" {
		view.CoverURL = url
	}
}

func (s *Service) requireAdmin(actor *model.User) error {
	if s == nil || s.admin == nil {
		return errors.New("模板管理权限未配置")
	}
	return s.admin.RequireAdmin(actor)
}

func (s *Service) audit(actor *model.User, action, id, summary string, data any) error {
	if s == nil || s.admin == nil {
		return errors.New("模板审计未配置")
	}
	return s.admin.AppendAudit(actor, action, "creation_template", id, summary, data)
}

func templateView(item model.CreationTemplate) TemplateView {
	config := item.ConfigJSON
	if strings.TrimSpace(config) == "" {
		config = "{}"
	}
	return TemplateView{
		ID: item.ID, Title: item.Title, Description: item.Description, CoverResourceID: item.CoverResourceID, CoverURL: item.CoverURL,
		Area: item.Area, LaunchTarget: item.LaunchTarget, WorkbenchToolID: item.WorkbenchToolID,
		CanvasShareToken: item.CanvasShareToken, Config: json.RawMessage(config),
		HomepageVisible: item.HomepageVisible, HomepageOrder: item.HomepageOrder, SortOrder: item.SortOrder,
		Enabled: item.Enabled, OwnerType: item.OwnerType, Visibility: item.Visibility, Status: item.Status,
		ReviewNote: item.ReviewNote, ReviewedAt: item.ReviewedAt, Version: item.Version, UpdatedAt: item.UpdatedAt,
	}
}

func userTemplatePayload(req UserTemplateInput) TemplateInput {
	return TemplateInput{
		Title: req.Title, Description: req.Description, CoverResourceID: req.CoverResourceID, CoverURL: req.CoverURL, Area: req.Area,
		LaunchTarget: req.LaunchTarget, WorkbenchToolID: req.WorkbenchToolID, CanvasShareToken: req.CanvasShareToken, Config: req.Config,
		Enabled: true,
	}
}

func parseUserVisibility(value string) (string, error) {
	value = strings.TrimSpace(value)
	if value == "" {
		return model.CreationTemplateVisibilityPrivate, nil
	}
	switch value {
	case model.CreationTemplateVisibilityPrivate, model.CreationTemplateVisibilityUnlisted, model.CreationTemplateVisibilityPublic:
		return value, nil
	default:
		return "", kernel.BadAuthRequest("模板可见性无效")
	}
}

func optionalJSONObject(raw json.RawMessage) (string, error) {
	if len(raw) == 0 || string(raw) == "null" {
		return "{}", nil
	}
	var value map[string]any
	if err := json.Unmarshal(raw, &value); err != nil || value == nil {
		return "", kernel.BadAuthRequest("模板默认参数必须是 JSON 对象")
	}
	return string(raw), nil
}

func validateCreateConfig(raw string) error {
	var config struct {
		Mode    string `json:"mode"`
		Prompt  string `json:"prompt"`
		Ratio   string `json:"ratio"`
		Seconds string `json:"seconds"`
	}
	if err := json.Unmarshal([]byte(raw), &config); err != nil {
		return kernel.BadAuthRequest("创作模板默认参数无效")
	}
	if config.Mode != "" && config.Mode != "image" && config.Mode != "video" && config.Mode != "text" {
		return kernel.BadAuthRequest("创作模板模式无效")
	}
	if utf8.RuneCountInString(config.Prompt) > 12_000 {
		return kernel.BadAuthRequest("创作模板提示词过长")
	}
	return nil
}

func validateEcommerceConfig(raw string) error {
	var config struct {
		Instruction string `json:"instruction"`
		Platform    string `json:"platform"`
		Category    string `json:"category"`
	}
	if err := json.Unmarshal([]byte(raw), &config); err != nil {
		return kernel.BadAuthRequest("电商模板默认参数无效")
	}
	if utf8.RuneCountInString(config.Instruction) > 4_000 {
		return kernel.BadAuthRequest("电商模板指令过长")
	}
	return nil
}

func validArea(area string) bool {
	switch area {
	case "image", "video", "text", "canvas", "ecommerce":
		return true
	default:
		return false
	}
}

func validTarget(target string) bool {
	switch target {
	case model.CreationTemplateTargetWorkbench, model.CreationTemplateTargetCreate, model.CreationTemplateTargetCanvas, model.CreationTemplateTargetEcommerce:
		return true
	default:
		return false
	}
}

func targetAllowsArea(target, area string) bool {
	switch target {
	case model.CreationTemplateTargetWorkbench:
		return area == "image" || area == "video"
	case model.CreationTemplateTargetCreate:
		return area == "image" || area == "video" || area == "text"
	case model.CreationTemplateTargetCanvas:
		return area == "canvas"
	case model.CreationTemplateTargetEcommerce:
		return area == "ecommerce"
	default:
		return false
	}
}

func statusForEnabled(enabled bool) string {
	if enabled {
		return model.CreationTemplateStatusPublished
	}
	return model.CreationTemplateStatusDraft
}

func validCoverURL(value string) bool {
	if strings.HasPrefix(value, "/") && !strings.HasPrefix(value, "//") {
		return true
	}
	parsed, err := url.Parse(value)
	return err == nil && (parsed.Scheme == "http" || parsed.Scheme == "https") && parsed.Host != ""
}

func normalizeCanvasShareToken(value string) string {
	value = strings.TrimSpace(value)
	const marker = "/share/canvas/"
	if index := strings.Index(value, marker); index >= 0 {
		value = value[index+len(marker):]
		if cut := strings.IndexAny(value, "/?#"); cut >= 0 {
			value = value[:cut]
		}
	}
	return strings.TrimSpace(value)
}
