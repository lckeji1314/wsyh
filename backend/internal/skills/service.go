package skills

import (
	"context"

	"yingce/backend/internal/repository"
)

// Service 是技能域入口。组合根注入仓库、数据目录和后台循环，禁止 import internal/service。
type Service struct {
	repo          *repository.Repository
	dataDir       string
	runWorkerLoop func(func(context.Context)) bool
	adminNotifier func(context.Context, AdminNotice)
}

func New(repo *repository.Repository, dataDir string, runWorkerLoop func(func(context.Context)) bool) *Service {
	if runWorkerLoop == nil {
		runWorkerLoop = func(func(context.Context)) bool { return false }
	}
	return &Service{repo: repo, dataDir: dataDir, runWorkerLoop: runWorkerLoop}
}

// SetAdminNotifier 注入后台管理员提醒回调，由组合根负责落库和推送。
func (s *Service) SetAdminNotifier(fn func(context.Context, AdminNotice)) {
	s.adminNotifier = fn
}
