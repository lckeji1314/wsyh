// Package inspirations 管理用户自建灵感、作者权限和审核流程。
package inspirations

import (
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type AdminGate interface {
	RequireAdmin(*model.User) error
}

type Service struct {
	repo  *repository.Repository
	admin AdminGate
	now   func() time.Time
}

func New(repo *repository.Repository, admin AdminGate) *Service {
	return &Service{repo: repo, admin: admin, now: time.Now}
}
