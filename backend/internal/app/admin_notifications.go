package app

import (
	"context"
	"fmt"
	"log/slog"
	"strings"
	"time"

	feishuintegration "yingce/backend/internal/integrations/feishu"
	"yingce/backend/internal/model"
)

// adminNotice 是后台管理员提醒的统一输入。组合根负责去重落库，并按已启用的飞书配置推送。
type adminNotice struct {
	Kind       string
	DedupeKey  string
	Title      string
	Body       string
	TargetType string
	TargetID   string
	Link       string
}

// notifyAdmin 写入管理员收件箱；同一 DedupeKey 只提醒一次。飞书推送失败不影响提醒落库。
func (s *Service) notifyAdmin(ctx context.Context, notice adminNotice) {
	if s == nil || s.repo == nil {
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}
	title := truncateRunes(strings.TrimSpace(notice.Title), 200)
	dedupeKey := truncateRunes(strings.TrimSpace(notice.DedupeKey), 191)
	if title == "" || dedupeKey == "" {
		return
	}
	now := time.Now()
	row := &model.AdminNotification{
		ID: newID(), Kind: truncateRunes(defaultString(strings.TrimSpace(notice.Kind), "system"), 40),
		DedupeKey: dedupeKey, Title: title, Body: truncateRunes(strings.TrimSpace(notice.Body), 1000),
		TargetType: truncateRunes(strings.TrimSpace(notice.TargetType), 40), TargetID: truncateRunes(strings.TrimSpace(notice.TargetID), 160),
		Link: truncateRunes(strings.TrimSpace(notice.Link), 300), Status: model.AdminNotificationStatusUnread,
		CreatedAt: now, UpdatedAt: now,
	}
	repo := s.repo.WithContext(ctx)
	created, err := repo.CreateAdminNotificationIfAbsent(row)
	if err != nil {
		slog.Warn("admin notification persist failed", "error_type", fmt.Sprintf("%T", err))
		return
	}
	if !created {
		return
	}
	s.pushAdminNotification(ctx, row)
}

// pushAdminNotification 复用飞书反馈配置里的应用凭据推送到管理员群，失败只记录错误类型和简短原因。
func (s *Service) pushAdminNotification(ctx context.Context, row *model.AdminNotification) {
	if row == nil {
		return
	}
	config, err := s.readFeishuFeedbackConfig()
	if err != nil || !config.Enabled || config.AppID == "" || config.AppSecret == "" || config.AdminChatID == "" {
		return
	}
	sendCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	client := feishuintegration.NewClient(feishuintegration.Config{AppID: config.AppID, AppSecret: config.AppSecret, BaseURL: config.BaseURL}, nil)
	message := fmt.Sprintf("【%s后台提醒】%s", s.appearanceBrandName(), row.Title)
	if strings.TrimSpace(row.Body) != "" {
		message += "\n" + row.Body
	}
	repo := s.repo.WithContext(context.Background())
	if err := client.SendText(sendCtx, config.AdminChatID, message); err != nil {
		slog.Warn("admin notification feishu push failed", "kind", row.Kind, "error_type", fmt.Sprintf("%T", err))
		_ = repo.MarkAdminNotificationPushFailed(row.ID, truncateRunes(err.Error(), 300), time.Now())
		return
	}
	_ = repo.MarkAdminNotificationPushed(row.ID, time.Now())
}
