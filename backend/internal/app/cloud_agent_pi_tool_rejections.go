package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// SDK 的参数校验发生在 /tool 之前；回填真实失败，保持调用游标与运行时一致。
func (s *Service) handlePiToolValidationFailure(userID, runID string, data map[string]any) (any, error) {
	return s.handlePiToolValidationFailureContext(context.Background(), userID, runID, data)
}

func (s *Service) handlePiToolValidationFailureContext(ctx context.Context, userID, runID string, data map[string]any) (any, error) {
	repo := s.repo.WithCloudAgentRunnerContext(ctx)
	callID, toolName := stringField(data, "callId"), stringField(data, "toolName")
	for attempt := 0; attempt < 4; attempt++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		run, err := repo.CloudAgent(userID, runID)
		if err != nil {
			return nil, err
		}
		state, err := cloudAgentDecode(run)
		if err != nil {
			return nil, err
		}
		if state.PiModelTaskID != stringField(data, "modelTaskId") {
			return nil, fmt.Errorf("工具调用 %q 的校验结果不属于当前模型步骤", callID)
		}
		declared, receipt := cloudAgentPiLatestCall(&state, callID)
		if declared.ID == "" || declared.Function.Name != toolName {
			return nil, fmt.Errorf("工具调用 %q 与模型声明的工具调用不一致", callID)
		}
		if args, ok := data["arguments"]; ok {
			raw, err := json.Marshal(args)
			if err != nil {
				return nil, err
			}
			received := declared
			received.Function.Arguments = string(raw)
			if !cloudAgentToolCallsEquivalent(declared, received) {
				return nil, fmt.Errorf("工具调用 %q 与模型声明的参数不一致", callID)
			}
		} else if state.PiModelTaskID != "" {
			return nil, fmt.Errorf("工具调用 %q 缺少可核对的参数", callID)
		} else {
			// 旧运行时不回传参数。跨步复用 ID 时不可将迟到的拒绝记到新调用。
			found := false
			for _, message := range state.Canonical.Messages {
				calls, _, _ := canonicalToolHistory.calls(message)
				for _, previous := range calls {
					if previous.ID == callID {
						if found {
							return nil, fmt.Errorf("工具调用 %q 缺少可核对的参数", callID)
						}
						found = true
					}
				}
			}
		}
		if receipt != "" {
			return map[string]any{"ok": true}, nil
		}
		if !cloudAgentPiCanStartTool(run, &state) || state.CallIndex >= len(state.Calls) ||
			!cloudAgentToolCallsEquivalent(declared, state.Calls[state.CallIndex]) {
			return nil, fmt.Errorf("工具调用 %q 不在待执行状态", callID)
		}
		if err := cloudAgentPiCheckPolicy(&state); err != nil {
			return nil, err
		}
		call := state.Calls[state.CallIndex]
		err = repo.MutateCloudAgent(userID, runID, run.Revision, func(current *model.CloudAgentExecution, _ *repository.Repository) error {
			result := map[string]any{
				"phase": "validation", "taskSubmitted": false,
				"validationError": stringField(data, "error"),
			}
			argumentErr := &cloudAgentArgumentError{BadAuthRequest("工具参数不符合声明，本次调用未执行；请按返回的 parameters 修正参数")}
			if result["validationError"] == "undeclared_tool" {
				argumentErr = &cloudAgentArgumentError{BadAuthRequest("本轮工具清单中没有该工具，调用未执行")}
			}
			cloudAgentRecordToolResult(current, &state, call, result, argumentErr)
			return cloudAgentSave(current, &state)
		})
		if !errors.Is(err, repository.ErrCreationConflict) {
			return map[string]any{"ok": err == nil}, err
		}
	}
	return nil, repository.ErrCreationConflict
}
