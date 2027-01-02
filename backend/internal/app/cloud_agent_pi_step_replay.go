package app

import (
	"context"
	"maps"
	"slices"

	"yingce/backend/internal/model"
)

// Go may commit the paid step before Pi receives /model and checkpoints the
// assistant message. Keep only the identity of that response in the same CAS.
// The task, original order and native session remain the sources of truth.
type cloudAgentStepReplay struct {
	TaskID           string `json:"taskId"`
	OrderID          string `json:"orderId"`
	SnapshotRevision int64  `json:"snapshotRevision"`
	SnapshotHash     string `json:"snapshotHash,omitempty"`
	InputHash        string `json:"inputHash"`
	ResultHash       string `json:"resultHash"`
	PromptHash       string `json:"promptHash"`
	Compaction       bool   `json:"compaction,omitempty"`
	Decisions        int    `json:"decisions,omitempty"`
	SteeringCount    int    `json:"steeringCount,omitempty"`
	SteeringHash     string `json:"steeringHash,omitempty"`
}

type piStepStart struct {
	prompt  string
	pending *cloudAgentStepReplay
}

type piStepReceiptKey struct{}

func piCommittedStep(ctx context.Context, state *cloudAgentRuntime) *cloudAgentStepReplay {
	if ctx == nil {
		return nil
	}
	p, _ := ctx.Value(piStepReceiptKey{}).(*cloudAgentStepReplay)
	if p == nil {
		return nil
	}
	copy := *p
	copy.Decisions = len(state.Decisions)
	return &copy
}

func withPiStepStart(ctx context.Context, prompt string, pending *cloudAgentStepReplay) context.Context {
	return context.WithValue(ctx, piStepStart{}, piStepStart{prompt: prompt, pending: pending})
}

// The coordinator passes pending only on the first model callback of a new
// process. A checkpoint after the step or an explicit continuation following
// an approved call belongs to the next step, even with identical user text.
func pendingPiStepReplay(state *cloudAgentRuntime, revision int64, session, prompt string) (*cloudAgentStepReplay, error) {
	p := state.PiStepReplay
	if p == nil || state.ActiveTaskID != "" || revision > p.SnapshotRevision {
		return nil, nil
	}
	digest := ""
	if session != "" {
		digest = hashContentSHA256(session)
	}
	if p.TaskID == "" || revision != p.SnapshotRevision || digest != p.SnapshotHash {
		return nil, cloudAgentPendingModelReceipt(p.TaskID)
	}
	if state.PiModelTaskID == p.TaskID && state.CallIndex > 0 {
		if cloudAgentPiLatestPageReceipt(state.Canonical.Messages) != nil ||
			(prompt != "" && (len(state.Decisions) > p.Decisions || hashContentSHA256(prompt) != p.PromptHash)) {
			return nil, nil
		}
	}
	return p, nil
}

// A required-action nudge can be consumed in the same CAS that finishes the
// task. Reconstruct that exact prompt without persisting another content copy.
func (p *cloudAgentStepReplay) restorePrompt(prompt string, state *cloudAgentRuntime) string {
	if p == nil || state.PiResumePrompt != "" || hashContentSHA256(prompt) == p.PromptHash {
		return prompt
	}
	for i := len(state.Canonical.Messages) - 1; i >= 0; i-- {
		msg := state.Canonical.Messages[i]
		if stringField(msg, "role") == "user" {
			if text := runtimeContentText(msg["content"]); text != "" && hashContentSHA256(text) == p.PromptHash {
				return text
			}
		}
	}
	return prompt
}

// Pi builds a new host-specific system message and a new timestamp on prompt.
// All conversation content, tool IDs, results and the summary purpose remain
// part of the identity. Compaction has its own authoritative system prompt.
func piStepInputHash(messages []map[string]any, thinking string, summary bool) string {
	rows := make([]map[string]any, 0, len(messages))
	for _, msg := range messages {
		role := stringField(msg, "role")
		if !summary && role == "system" {
			continue
		}
		if (role == "user" || role == "system") && msg["timestamp"] != nil {
			msg = maps.Clone(msg)
			delete(msg, "timestamp")
		}
		rows = append(rows, msg)
	}
	return creationHash([]any{summary, firstNonEmpty(thinking, "off"), rows})
}

func withPiStepReceipt(ctx context.Context, task *model.Task, messages []map[string]any, thinking string, summary bool, steering []string) context.Context {
	start, ok := ctx.Value(piStepStart{}).(piStepStart)
	if !ok {
		return ctx
	}
	rev, digest, _ := piSnapshotWatermark(ctx, task.UserID, task.AgentRunID)
	p := &cloudAgentStepReplay{
		TaskID: task.ID, OrderID: task.BillingOrderID, SnapshotRevision: rev, SnapshotHash: digest,
		InputHash: piStepInputHash(messages, thinking, summary), ResultHash: hashContentSHA256(task.ResultJSON),
		PromptHash: hashContentSHA256(start.prompt), Compaction: summary,
	}
	if len(steering) > 0 {
		p.SteeringCount, p.SteeringHash = len(steering), creationHash(steering)
	}
	return context.WithValue(ctx, piStepReceiptKey{}, p)
}

func (p *cloudAgentStepReplay) matches(start piStepStart, messages []map[string]any, thinking string, summary bool) bool {
	if summary != p.Compaction || hashContentSHA256(start.prompt) != p.PromptHash {
		return false
	}
	if piStepInputHash(messages, thinking, summary) == p.InputHash {
		return true
	}
	// Restarting a session with a saved tool batch invokes session.prompt()
	// once more. Accept only that exact extra user prompt after a tool result.
	last := len(messages) - 1
	if summary || last <= 0 || stringField(messages[last], "role") != "user" {
		return false
	}
	content := messages[last]["content"]
	if blocks, ok := content.([]any); ok && len(blocks) == 1 {
		block, _ := blocks[0].(map[string]any)
		if len(block) == 2 && block["type"] == "text" {
			content = block["text"]
		}
	}
	text, ok := content.(string)
	if !ok || text != start.prompt {
		return false
	}
	prev := last - 1
	for prev > 0 && stringField(messages[prev], "role") == "system" {
		prev--
	}
	return stringField(messages[prev], "role") == "toolResult" && piStepInputHash(messages[:last], thinking, summary) == p.InputHash
}

func (s *Service) replayPiStep(ctx context.Context, userID, runID string, start piStepStart, messages []map[string]any, thinking string, summary bool) (any, error) {
	p := start.pending
	unverified := cloudAgentPendingModelReceipt(p.TaskID)
	rev, digest, _ := piSnapshotWatermark(ctx, userID, runID)
	if rev != p.SnapshotRevision || digest != p.SnapshotHash || !p.matches(start, messages, thinking, summary) {
		return nil, unverified
	}
	reader := s.repo.WithContext(ctx)
	run, err := reader.CloudAgent(userID, runID)
	if err != nil {
		return nil, err
	}
	state, err := cloudAgentDecode(run)
	if err != nil {
		return nil, err
	}
	if err := s.RequireSkillAccess(userID); err != nil {
		return nil, err
	}
	if err := cloudAgentPiModelAdmission(run, &state); err != nil {
		return nil, err
	}
	if state.PiStepReplay == nil || *state.PiStepReplay != *p || state.ActiveTaskID != "" ||
		state.MediaTaskID != "" || !slices.Contains(state.TaskIDs, p.TaskID) {
		return nil, unverified
	}
	current, err := reader.CloudAgentPiSessionRevision(userID, runID)
	if err != nil {
		return nil, err
	}
	if current != rev {
		return nil, unverified
	}
	task, order, err := reader.TaskWithBillingForUser(userID, p.TaskID)
	if err != nil || task == nil || task.AgentRunID != runID || task.ProjectID != state.Request.CanvasID ||
		task.Operation != cloudAgentStepOperation || task.Type != "canvas_text" || task.ApprovalID != "" ||
		task.Status != model.TaskStatusSucceeded || hashContentSHA256(task.ResultJSON) != p.ResultHash ||
		order == nil || p.OrderID == "" || task.BillingOrderID != p.OrderID || order.ID != p.OrderID ||
		order.UserID != userID || order.Status != model.BillingStatusSettled {
		return nil, unverified
	}
	result, err := decodeCloudAgentPiModelResult(task)
	if err != nil || (!summary && len(result.ToolCalls) > 0 && state.PiModelTaskID != task.ID) {
		return nil, unverified
	}
	var steering []string
	if p.SteeringCount > 0 {
		for _, msg := range state.Canonical.Messages {
			if stringField(msg, cloudAgentContextSourceKey) == "user_interjection" {
				steering = append(steering, stringField(msg, "content"))
			}
		}
		if len(steering) < p.SteeringCount {
			return nil, unverified
		}
		steering = steering[len(steering)-p.SteeringCount:]
		if creationHash(steering) != p.SteeringHash {
			return nil, unverified
		}
	}
	var reasoning cloudAgentStepReasoning
	if !summary {
		reasoning = cloudAgentStepReasoning{Text: result.Reasoning, Wire: result.ReasoningWire, Blocks: result.ReasoningBlocks}
	}
	return s.cloudAgentPiStepDelivered(userID, runID, task.ID, result, reasoning, steering), nil
}
