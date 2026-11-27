package app

import (
	"strings"

	"yingce/backend/internal/assets"
	"yingce/backend/internal/model"
	creationtemplates "yingce/backend/internal/templates"
)

type (
	CreationTemplateInput     = creationtemplates.TemplateInput
	CreationTemplateUserInput = creationtemplates.UserTemplateInput
	CreationTemplateView      = creationtemplates.TemplateView
)

type creationTemplateGate struct{ svc *Service }

func (g creationTemplateGate) RequireAdmin(user *model.User) error {
	if g.svc == nil {
		return Unauthorized("请先登录")
	}
	return g.svc.RequireAdmin(user)
}

func (g creationTemplateGate) AppendAudit(actor *model.User, action, targetType, targetID, summary string, metadata any) error {
	if g.svc == nil {
		return Unauthorized("请先登录")
	}
	return g.svc.appendAdminAudit(actor, action, targetType, targetID, summary, metadata)
}

func (g creationTemplateGate) CreationTemplateResourceAccess(resourceID string) (string, error) {
	if g.svc == nil {
		return "", Unauthorized("请先登录")
	}
	resource, err := g.svc.repo.Resource(strings.TrimSpace(resourceID))
	if err != nil {
		return "", NotFound("模板封面资源不存在")
	}
	if resource.Kind != "image" || resource.Status != model.ResourceStatusReady {
		return "", BadAuthRequest("模板封面资源不可用")
	}
	access, err := g.svc.resolveResourceAccess(resource, ResourceAccessOptions{Purpose: assets.PurposeDisplay})
	if err != nil {
		return "", err
	}
	return access.URL, nil
}

func (s *Service) creationTemplateDomain() *creationtemplates.Service {
	if s == nil {
		return creationtemplates.New(nil, nil, nil)
	}
	return creationtemplates.New(s.repo, creationTemplateGate{svc: s}, creationTemplateGate{svc: s})
}

func (s *Service) EnsureBuiltinCreationTemplates() error {
	return s.creationTemplateDomain().EnsureBuiltinCatalog()
}

func (s *Service) PublicCreationTemplates(homepageOnly bool, area, search string, limit int) ([]CreationTemplateView, error) {
	return s.creationTemplateDomain().PublicTemplates(homepageOnly, area, search, limit)
}

func (s *Service) PublicCreationTemplate(actor *model.User, id string) (*CreationTemplateView, error) {
	return s.creationTemplateDomain().PublicTemplate(actor, id)
}

func (s *Service) MyCreationTemplates(actor *model.User) ([]CreationTemplateView, error) {
	return s.creationTemplateDomain().MyTemplates(actor)
}

func (s *Service) CreateMyCreationTemplate(actor *model.User, req CreationTemplateUserInput) (*CreationTemplateView, error) {
	if err := s.prepareUserCanvasTemplate(actor, &req); err != nil {
		return nil, err
	}
	return s.creationTemplateDomain().CreateUserTemplate(actor, req)
}

func (s *Service) UpdateMyCreationTemplate(actor *model.User, id string, req CreationTemplateUserInput) (*CreationTemplateView, error) {
	if err := s.prepareUserCanvasTemplate(actor, &req); err != nil {
		return nil, err
	}
	return s.creationTemplateDomain().UpdateUserTemplate(actor, id, req)
}

func (s *Service) DeleteMyCreationTemplate(actor *model.User, id string) error {
	return s.creationTemplateDomain().DeleteUserTemplate(actor, id)
}

func (s *Service) ReviewCreationTemplate(actor *model.User, id string, approve bool, note string) (*CreationTemplateView, error) {
	return s.creationTemplateDomain().ReviewTemplate(actor, id, approve, note)
}

func (s *Service) prepareUserCanvasTemplate(actor *model.User, req *CreationTemplateUserInput) error {
	if req == nil || req.LaunchTarget != model.CreationTemplateTargetCanvas || strings.TrimSpace(req.CanvasProjectID) == "" {
		return nil
	}
	if actor == nil {
		return Unauthorized("请先登录")
	}
	share, err := s.CreateCanvasShare(actor.ID, strings.TrimSpace(req.CanvasProjectID), CanvasShareRequest{ExpiresDays: 0})
	if err != nil {
		return err
	}
	req.CanvasShareToken = share.Token
	return nil
}

func (s *Service) AdminCreationTemplates(actor *model.User) ([]CreationTemplateView, error) {
	return s.creationTemplateDomain().AdminTemplates(actor)
}

func (s *Service) CreateCreationTemplate(actor *model.User, req CreationTemplateInput) (*CreationTemplateView, error) {
	return s.creationTemplateDomain().CreateTemplate(actor, req)
}

func (s *Service) UpdateCreationTemplate(actor *model.User, id string, req CreationTemplateInput) (*CreationTemplateView, error) {
	return s.creationTemplateDomain().UpdateTemplate(actor, id, req)
}

func (s *Service) SetCreationTemplateEnabled(actor *model.User, id string, enabled bool) error {
	return s.creationTemplateDomain().SetTemplateEnabled(actor, id, enabled)
}

func (s *Service) DeleteCreationTemplate(actor *model.User, id string) error {
	return s.creationTemplateDomain().DeleteTemplate(actor, id)
}
