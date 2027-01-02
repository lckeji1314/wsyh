package app

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"sync"

	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// Pi 尚未对第二个调用执行自己的校验。仅接受两个固定的无必填参数对象合同，
// 且原始参数必须为空对象。旧合同、未授权工具和未知约束均回到原串行路径。
func cloudAgentParallelReadAllowed(state *cloudAgentRuntime, call cloudAgentCall) bool {
	name := call.Function.Name
	if name != agenttool.CanvasGetState && name != agenttool.CanvasListNodeTypes {
		return false
	}
	policy := agenttool.Of(name)
	if !policy.ReadOnly() || policy.OutsideTransaction || !cloudAgentToolAllowed(state.Request, name) ||
		slices.ContainsFunc(state.Plan, func(item cloudAgentPlanItem) bool { return item.ToolName == name }) ||
		decodeCloudAgentJSONObject(call.Function.Arguments, &struct{}{}) != nil {
		return false
	}
	binding, ok := cloudAgentRegistry().Lookup(name)
	if !ok || binding.Handler.Read == nil {
		return false
	}
	for _, tool := range state.Canonical.Tools {
		fn, _ := tool["function"].(map[string]any)
		if fn["name"] != name {
			continue
		}
		params, _ := fn["parameters"].(map[string]any)
		required, ok := params["required"].([]any)
		if !ok || len(required) != 0 || params["type"] != "object" || len(params) != 4 {
			return false
		}
		raw, err := json.Marshal(params)
		return err == nil && bytes.Equal(raw, binding.Definition.Parameters)
	}
	return false
}

func cloudAgentParallelReadPair(run *model.CloudAgentExecution, state *cloudAgentRuntime, call cloudAgentCall) bool {
	if run == nil || state == nil || run.ID == "" || run.UserID == "" || state.RuntimeRunID != run.ID ||
		!cloudAgentPiCanStartTool(run, state) || state.ActiveTaskID != "" || state.PiModelTaskID == "" ||
		state.Request.CanvasID == "" || state.ReadLoopNudge || state.PlanReplanRequired || len(state.PendingInterjections) != 0 ||
		state.ReadToolCalls > cloudAgentMaxReadToolCallsPerRun-2 || state.CallIndex < 0 || state.CallIndex > len(state.Calls)-2 {
		return false
	}
	pair := state.Calls[state.CallIndex : state.CallIndex+2]
	if pair[0].Function.Name == pair[1].Function.Name || !cloudAgentToolCallsEquivalent(pair[0], call) || validateCloudAgentCalls(pair) != nil {
		return false
	}
	// 参数纠偏可能已预写失败回执，Calls 会跳过该项。不得跨过它推测下一项。
	for i := len(state.Canonical.Messages) - 1; i >= 0; i-- {
		msg := state.Canonical.Messages[i]
		if msg["role"] != "assistant" {
			continue
		}
		declared := canonicalAgentToolCalls(msg["tool_calls"])
		if len(declared) != len(state.Calls) {
			return false
		}
		for j, candidate := range pair {
			if !cloudAgentParallelReadAllowed(state, candidate) {
				return false
			}
			id, err := canonicalAgentToolCallID(declared[state.CallIndex+j], "Pi 工具调用")
			original, receipt := cloudAgentPiLatestCall(state, candidate.ID)
			if err != nil || id != candidate.ID || receipt != "" || !cloudAgentToolCallsEquivalent(original, candidate) {
				return false
			}
		}
		return true
	}
	return false
}

// 只读快照与静态节点目录各一项，目录不使用画布缓存。两个执行器独立计数，
// 仅在画布版本和运行 revision 均未变化时按声明顺序一次性提交。后续 /tool 走原回执。
func (s *Service) tryCloudAgentParallelReads(ctx context.Context, run *model.CloudAgentExecution, state *cloudAgentRuntime, call cloudAgentCall) (bool, error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	if !cloudAgentParallelReadPair(run, state, call) {
		return false, nil
	}
	// 从持久化检查点取得独立的消息和缓存，事务冲突或取消时绝不发布临时结果。
	work, err := s.cloudAgentDecodeForExecution(run)
	if err != nil {
		return false, err
	}
	if work.PiModelTaskID != state.PiModelTaskID || !cloudAgentParallelReadPair(run, &work, call) {
		return false, nil
	}
	work.StepLimits = state.StepLimits
	repo := s.repo.WithContext(ctx)
	before, err := repo.CanvasProjectMetadataForUser(run.UserID, work.Request.CanvasID)
	if err != nil {
		return false, err
	}
	calls := work.Calls[work.CallIndex : work.CallIndex+2]
	groupID := fmt.Sprintf("%s:%d", work.PiModelTaskID, work.CallIndex)
	work.event(run.ID, "parallel_read_started", map[string]any{"groupId": groupID, "text": "并行读取画布和节点类型", "status": "running", "count": 2, "failed": 0})
	catalog := cloudAgentRuntime{Request: work.Request}
	var results [2]any
	var failures [2]error
	var wg sync.WaitGroup
	for i, item := range calls {
		worker := &work
		if item.Function.Name == agenttool.CanvasListNodeTypes {
			worker = &catalog
		}
		wg.Go(func() {
			if err := ctx.Err(); err != nil {
				failures[i] = err
				return
			}
			results[i], failures[i] = cloudAgentReadToolCached(repo, run.UserID, worker, item, s)
		})
	}
	wg.Wait()
	if err = ctx.Err(); err != nil {
		return false, err
	}
	work.ReadToolCalls += catalog.ReadToolCalls
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	err = repo.MutateCloudAgent(run.UserID, run.ID, run.Revision, func(current *model.CloudAgentExecution, tx *repository.Repository) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		after, err := tx.CanvasProjectMetadataForUser(run.UserID, work.Request.CanvasID)
		if err != nil {
			return err
		}
		if after.Revision != before.Revision || !cloudAgentPiCanStartTool(current, &work) {
			return repository.ErrCreationConflict
		}
		failed := 0
		for i, item := range calls {
			if failures[i] != nil {
				failed++
			}
			cloudAgentRecordToolResult(current, &work, item, results[i], failures[i])
		}
		status, text := "completed", "已读取画布和节点类型"
		if failed > 0 {
			status, text = "failed", "部分读取未完成"
		}
		work.event(run.ID, "parallel_read_completed", map[string]any{"groupId": groupID, "status": status, "count": 2, "failed": failed, "text": text})
		if work.ReadLoopNudge {
			work.event(run.ID, "read_loop_guard", map[string]any{"text": "重复只读调用已软收敛，运行继续", "toolName": work.ReadLoopToolName, "readCount": work.ReadLoopCount})
		}
		return cloudAgentSave(current, &work)
	})
	if err != nil {
		return false, err
	}
	*state = work
	return true, nil
}
