package app

import (
	"context"
	"errors"
	"fmt"
	"log/slog"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// Canvas Event Handlers - 事件处理器

// handleMessageStart 处理消息开始事件
func (s *Service) handleMessageStart(ctx context.Context, userID, runID string) (any, error) {
	// 记录消息开始
	slog.Debug("agent message_start", "run", runID)

	if err := s.mutateAgentPiEvent(ctx, userID, runID, func(state *cloudAgentRuntime) {
		state.IsGenerating = true
	}); err != nil {
		return nil, err
	}

	return map[string]any{"ok": true}, nil
}

// handleMessageDelta 处理消息增量事件
func (s *Service) handleMessageDelta(ctx context.Context, userID, runID string, data map[string]any) (any, error) {
	delta, _ := data["delta"].(string)
	messageID, _ := data["messageId"].(string)
	slog.Debug("agent message_delta", "run", runID, "message_id", messageID, "len", len(delta))

	// 推送实时增量到前端
	if err := s.broadcastAgentEventContext(ctx, userID, runID, "message_delta", map[string]any{
		"delta":     delta,
		"messageId": messageID,
	}); err != nil {
		if errors.Is(err, repository.ErrCloudAgentRunnerLost) || ctx.Err() != nil {
			return nil, err
		}
		slog.Warn("agent message_delta broadcast failed", "run", runID, "error", err)
	}

	return map[string]any{"ok": true}, nil
}

// handleMessageEnd 处理消息结束事件（关键修复点）
func (s *Service) handleMessageEnd(ctx context.Context, userID, runID string, data map[string]any) (any, error) {
	slog.Debug("agent message_end", "run", runID, "role", data["role"])

	// 检查消息角色，防止将用户消息误认为助手消息
	role, _ := data["role"].(string)
	if role == "user" {
		// 这是用户消息结束，不是助手响应，直接返回
		slog.Debug("agent message_end ignored", "run", runID, "role", "user")
		return map[string]any{"ok": true, "ignored": true, "reason": "user message"}, nil
	}

	// 只处理助手消息结束
	if role != "assistant" {
		slog.Debug("agent message_end ignored", "run", runID, "role", role)
		return map[string]any{"ok": true, "ignored": true, "reason": fmt.Sprintf("non-assistant role: %s", role)}, nil
	}

	interrupted, _ := data["interrupted"].(bool)
	var responses int
	if err := s.mutateAgentPiEvent(ctx, userID, runID, func(state *cloudAgentRuntime) {
		state.IsGenerating = false
		if !interrupted {
			state.PiAssistantResponses++
		}
		responses = state.PiAssistantResponses
	}); err != nil {
		return nil, err
	}
	slog.Debug("agent assistant response completed", "run", runID, "count", responses)
	return map[string]any{"ok": true, "assistantResponses": responses}, nil
}

// handleError 处理错误事件
func (s *Service) handleError(ctx context.Context, userID, runID string, data map[string]any) (any, error) {
	errorMsg, _ := data["error"].(string)
	if err := s.mutateAgentPiEvent(ctx, userID, runID, func(state *cloudAgentRuntime) {
		state.IsGenerating = false
		state.LastError = errorMsg
	}); err != nil {
		return nil, err
	}
	slog.Warn("agent runtime error", "run", runID)
	return map[string]any{"ok": true}, nil
}

var errPiEventAfterTerminal = errors.New("Pi event arrived after terminal state")

// Load the transcript only inside the fenced CAS. On a concurrent user update
// retry the event against the latest state, never copy stale control fields.
func (s *Service) mutateAgentPiEvent(ctx context.Context, userID, runID string, apply func(*cloudAgentRuntime)) error {
	repo := s.repo.WithCloudAgentRunnerContext(ctx)
	for attempt := 0; attempt < 4; attempt++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		revision, err := repo.CloudAgentRevision(userID, runID)
		if err != nil {
			return err
		}
		err = repo.MutateCloudAgent(userID, runID, revision, func(current *model.CloudAgentExecution, _ *repository.Repository) error {
			if cloudAgentRunTerminal(current.Status) {
				return errPiEventAfterTerminal
			}
			state, err := cloudAgentDecode(current)
			if err != nil {
				return err
			}
			apply(&state)
			return cloudAgentSave(current, &state)
		})
		if errors.Is(err, errPiEventAfterTerminal) {
			return nil
		}
		if !errors.Is(err, repository.ErrCreationConflict) {
			return err
		}
	}
	return repository.ErrCreationConflict
}

func (s *Service) broadcastAgentEventContext(ctx context.Context, userID, runID, kind string, payload map[string]any) error {
	return s.mutateAgentPiEvent(ctx, userID, runID, func(state *cloudAgentRuntime) {
		state.event(runID, kind, payload)
	})
}
