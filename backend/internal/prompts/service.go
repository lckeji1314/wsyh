package prompts

import (
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// AdminGate 由组合根注入，避免 prompts → service 回环。
type AdminGate interface {
	RequireAdmin(user *model.User) error
	AppendAudit(actor *model.User, action, targetType, targetID, summary string, metadata any) error
}

type Service struct {
	repo  *repository.Repository
	admin AdminGate
}

func New(repo *repository.Repository, admin AdminGate) *Service {
	return &Service{repo: repo, admin: admin}
}

func (s *Service) requireAdmin(user *model.User) error {
	if s == nil || s.admin == nil || user == nil || user.ID == "" {
		return kernel.Forbidden("需要管理员权限")
	}
	return s.admin.RequireAdmin(user)
}

func (s *Service) appendAdminAudit(actor *model.User, action, targetType, targetID, summary string, metadata any) error {
	if s == nil || s.admin == nil {
		return nil
	}
	return s.admin.AppendAudit(actor, action, targetType, targetID, summary, metadata)
}
