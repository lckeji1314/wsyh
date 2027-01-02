package app

import (
	"errors"
	"log"

	"yingce/backend/internal/agent/orchestration"
)

// 先用 cloudAgentRemainingBudget 扣除整轮历史订单，再一次性计算同批准入。
// 每个子任务最多一份，余数及最后一份留给父任务。实际扣费仍由原订单负责。
func cloudAgentChildAllowance(state *cloudAgentRuntime, remaining int64, count int) (maxCharge int64, maxOutput int, err error) {
	if state == nil || count < 1 || count > orchestration.MaxRunning || state.Step < 0 ||
		state.Request.Budget.MaxSteps < 0 || state.StepLimits.OutputTokens < 0 {
		return 0, 0, errors.New("子任务预算参数无效")
	}
	// 0 沿用原策略的不限制语义。用减法比较，防止累加时溢出。
	if limit := cloudAgentStepLimit(state.Request); limit > 0 && limit-state.Step <= count {
		return 0, 0, errors.New("剩余步骤不足以执行子任务并汇总结果")
	}
	share := remaining / int64(count+1)
	if share <= 0 {
		return 0, 0, errors.New("剩余积分不足以执行子任务并汇总结果")
	}
	return share, cloudAgentStepOutputBudget(state.StepLimits, false), nil
}

// 用量是服务端回执的快照，重放时不累加。缓存读写已计入 InputTokens。
// 缺失或不可信的回执始终标记未知，不能用模型估算、预留额度或字符数代填。
func (s *Service) settleCloudAgentChildUsage(userID string, child *orchestration.Child) {
	if child == nil {
		return
	}
	child.InputTokens, child.OutputTokens, child.UsageKnown = 0, 0, false
	if s == nil || s.repo == nil || userID == "" || child.UserID != userID || child.TaskID == "" {
		return
	}
	usage, available, err := s.repo.APICallLogUsageForTask(userID, child.TaskID)
	if err != nil {
		log.Printf("[Agent] child usage unavailable task=%s: %v", child.TaskID, err)
		return
	}
	if !available || usage.OutputTokens < 0 || usage.CachedTokens < 0 || usage.CacheWriteTokens < 0 ||
		usage.CachedTokens > usage.InputTokens || usage.CacheWriteTokens > usage.InputTokens-usage.CachedTokens {
		return
	}
	child.InputTokens, child.OutputTokens, child.UsageKnown = usage.InputTokens, usage.OutputTokens, true
}
