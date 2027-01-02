package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"yingce/backend/internal/model"
)

const cloudAgentToolAttemptLimit = 3

type cloudAgentToolRepair struct {
	GroupID string `json:"groupId"`
	Attempt int    `json:"attempt"`
	Scope   string `json:"scope,omitempty"`
}

func cloudAgentRetryReceipt(groupID string, attempt int, status string) map[string]any {
	terminal := status == "exhausted"
	severity := "warning"
	if terminal {
		severity = "error"
	}
	return map[string]any{
		"groupId": groupID, "attempt": attempt, "maxAttempts": cloudAgentToolAttemptLimit,
		"status": status, "severity": severity, "terminal": terminal,
	}
}

// The first record keeps its historical tool-name key. A second target of
// the same tool gets a separate bounded key. Neither prompt text nor transient
// snapshot hashes participate in the identity of an operation.
func cloudAgentToolRepairKey(state *cloudAgentRuntime, call cloudAgentCall) (string, string) {
	name := call.Function.Name
	step := ""
	for _, item := range state.Plan {
		if item.ToolName != name {
			continue
		}
		if item.Status == "doing" || (item.Status == "done" && len(item.ResultRefs) > 0 && strings.HasSuffix(item.ResultRefs[0], "/"+call.ID)) {
			step = item.ID
			break
		}
	}
	var args map[string]any
	_ = json.Unmarshal([]byte(call.Function.Arguments), &args)
	ids := []string{}
	add := func(fields map[string]any) {
		for _, field := range []string{"nodeId", "targetNodeId", "shotId", "sceneId", "rowId", "assetId", "taskId", "batchId", "connectionId", "skillId"} {
			if v := stringField(fields, field); v != "" {
				ids = append(ids, field+"="+v)
			}
		}
	}
	add(args)
	ops := creationMaps(args["ops"])
	creating := slices.ContainsFunc(ops, func(op map[string]any) bool { return stringField(op, "type") == "add_node" })
	for _, op := range ops {
		add(op)
		// A new node ID is chosen by the model and can change during a
		// correction. Existing targets and edge endpoints are stable.
		switch stringField(op, "type") {
		case "add_node", "":
		case "connect_nodes":
			if !creating {
				ids = append(ids, "from="+stringField(op, "fromNodeId"), "to="+stringField(op, "toNodeId"))
			}
		default:
			if id := stringField(op, "id"); id != "" {
				ids = append(ids, "id="+id)
			}
		}
	}
	for _, item := range creationMaps(args["items"]) {
		add(item)
	}
	for _, field := range []string{"nodeIds", "targetNodeIds"} {
		if list, ok := args[field].([]any); ok {
			for _, entry := range list {
				if v, ok := entry.(string); ok && v != "" {
					ids = append(ids, field+"="+v)
				}
			}
		}
	}
	slices.Sort(ids)
	scope := creationHash([]any{name, step, slices.Compact(ids)})
	if _, ok := state.ToolRepairs[scope]; ok {
		return scope, scope
	}
	if prior, ok := state.ToolRepairs[name]; ok && prior.Scope != "" && prior.Scope != scope {
		return scope, scope
	}
	return name, scope
}

func cloudAgentTrackToolRepair(runID string, state *cloudAgentRuntime, call cloudAgentCall, result any, err error, payload map[string]any) bool {
	if err == nil && len(state.ToolRepairs) == 0 {
		return false
	}
	key, scope := cloudAgentToolRepairKey(state, call)
	previous, exists := state.ToolRepairs[key]
	if err == nil {
		if exists {
			payload["retry"] = cloudAgentRetryReceipt(previous.GroupID, previous.Attempt, "recovered")
			delete(state.ToolRepairs, key)
		}
		return false
	}
	detail, _ := result.(map[string]any)
	var argumentErr *cloudAgentArgumentError
	argumentRepairable := errors.As(err, &argumentErr)
	var admissionErr *cloudAgentMediaAdmissionError
	admissionRepairable := errors.As(err, &admissionErr) && admissionErr.Retryable && detail["phase"] == "admission" && detail["taskSubmitted"] != true
	if (!argumentRepairable && !admissionRepairable) || detail["taskSubmitted"] == true || detail["phase"] == "completion" || detail["submissionOutcome"] == "unknown" || detail["errorClass"] == cloudAgentToolErrorExternalUncertain {
		return false
	}
	if state.ToolRepairs == nil {
		state.ToolRepairs = map[string]cloudAgentToolRepair{}
	}
	if !exists {
		if len(state.ToolRepairs) >= 64 {
			return true
		}
		previous.GroupID = runID + ":repair:" + call.ID
	}
	previous.Scope = scope
	previous.Attempt = min(cloudAgentToolAttemptLimit, previous.Attempt+1)
	state.ToolRepairs[key] = previous
	exhausted := previous.Attempt >= cloudAgentToolAttemptLimit
	status := "retrying"
	if exhausted {
		status = "exhausted"
		detail["retryable"] = false
	}
	retry := cloudAgentRetryReceipt(previous.GroupID, previous.Attempt, status)
	payload["retry"], detail["retry"] = retry, retry
	if exhausted {
		for i, item := range state.Plan {
			if item.Status != "doing" || item.ToolName != call.Function.Name {
				continue
			}
			// A failed target blocks dependent work. Other ready steps and
			// previously verified receipts remain intact.
			state.Plan = slices.Clone(state.Plan)
			item.BlockedReason = "该步骤已耗尽自动纠错次数，请核对目标后局部返工"
			item.Verification = "unverified"
			item.ResultRefs = []string{runID + "/" + firstNonEmpty(state.PiModelTaskID, fmt.Sprintf("step-%d", state.Step)) + "/" + call.ID}
			state.Plan[i] = item
			state.planChanged(runID)
			return false
		}
	}
	return exhausted
}

func cloudAgentRecordToolResult(run *model.CloudAgentExecution, state *cloudAgentRuntime, call cloudAgentCall, result any, err error) {
	if !cloudAgentToolResult(run.ID, state, call, result, err) {
		return
	}
	run.Status = "failed"
	run.FailureMessage = truncateRunes(fmt.Sprintf("自动纠正已尝试 %d 次，仍未完成：%s", cloudAgentToolAttemptLimit, cloudAgentSafeToolError(err)), 1000)
	cloudAgentDropInterjections(run.ID, "本轮已结束："+truncateRunes(run.FailureMessage, 120), state)
	state.event(run.ID, "run_failed", map[string]any{
		"text": run.FailureMessage, "reason": "tool_retry_exhausted", "toolName": call.Function.Name,
		"callId": call.ID, "attempts": cloudAgentToolAttemptLimit, "severity": "error", "terminal": true,
	})
}
