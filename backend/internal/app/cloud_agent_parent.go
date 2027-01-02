package app

import (
	"reflect"

	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
)

// The same canvas can be used in different selections. Professional sources
// are positional (sourceIndex) and their frozen versions must also match.
func cloudAgentContinuationBindingsChanged(previous, next CloudAgentRequest) bool {
	if !reflect.DeepEqual(agentTargetIdentity(previous.TargetScope), agentTargetIdentity(next.TargetScope)) {
		return true
	}
	if previous.TargetScope != nil && (previous.TargetScope.Binding != next.TargetScope.Binding || previous.TargetScope.Digest != next.TargetScope.Digest) {
		return true
	}
	return (len(previous.ProfessionalSources) != 0 || len(next.ProfessionalSources) != 0) &&
		!reflect.DeepEqual(previous.ProfessionalSources, next.ProfessionalSources)
}

// An old policy can provide conversation history, never authority to resume.
// Reconcile the actual tasks including child work and sidecar vision orders;
// a terminal execution alone does not establish that payment has settled.
func (s *Service) guardCloudAgentParentContract(run *CloudAgentRun, state *cloudAgentRuntime, userID string) error {
	blocked := kernel.NewAppError(409, "原运行仍有待核实任务或费用，请先核对原任务和订单，勿重复提交")
	if run.CleanupPending || !cloudAgentRunTerminal(run.Status) ||
		(run.Status == "completed" && (state.hasRunningSubagents() || cloudAgentMediaBatchActive(state))) {
		return blocked
	}
	rows, err := cloudAgentBudgetRows(s.repo, userID, run.ID, state, false)
	if err != nil {
		return err
	}
	if _, err = cloudAgentBudgetExposure(rows, ""); err != nil {
		return err
	}
	seen := make(map[string]bool, len(rows.Tasks))
	for _, task := range rows.Tasks {
		seen[task.ID] = true
		if task.ID == run.ID && task.Status == model.TaskStatusTextReplay {
			continue
		}
		if !cloudAgentTaskTerminal(task.Status) {
			return blocked
		}
		if task.ID != run.ID && task.Status == model.TaskStatusFailed {
			full, err := s.repo.TaskForUser(userID, task.ID)
			if err != nil {
				return err
			}
			recovery, err := s.cloudAgentTaskRecovery(full)
			if err != nil {
				return err
			}
			if recovery.Action == "query_original" {
				return blocked
			}
		}
	}
	for _, order := range rows.Orders {
		if order.Status == model.BillingStatusUncertain ||
			(order.TaskID != run.ID && order.Status != model.BillingStatusSettled && order.Status != model.BillingStatusRefunded) {
			return blocked
		}
	}
	// Cleanup may leave a stale ID on a cancelled checkpoint. Only a real,
	// owned terminal task can clear that ambiguity.
	for _, id := range []string{state.ActiveTaskID, state.MediaTaskID} {
		if id != "" && !seen[id] {
			return blocked
		}
	}
	for _, child := range state.Subagents {
		if child.Status == "running" && !seen[child.TaskID] {
			return blocked
		}
	}
	if batch := state.MediaBatch; batch.active() {
		if len(batch.Items) == 0 {
			return blocked
		}
		for _, item := range batch.Items {
			if item.Status == cloudAgentMediaBatchItemSubmitted && !seen[item.taskID()] {
				return blocked
			}
		}
	}
	return nil
}
