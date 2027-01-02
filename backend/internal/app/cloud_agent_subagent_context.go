package app

import (
	"encoding/json"
	"errors"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/prompts"
)

const cloudAgentChildContextMaxBytes = 32 << 10

// Also reject quoted JSON credentials and short bearer values. The shared
// memory filter covers URLs, resource keys, invisible controls and key formats.
var cloudAgentChildCredential = regexp.MustCompile(`(?i)\bbearer\s+\S+|(?:api[ _-]?key|password|passwd|secret|authorization|cookie|(?:access|refresh|bridge)?[ _-]?token|密码|密钥|口令|令牌)["']?\s*[:：=]\s*\S+`)

func sanitizeCloudAgentChildText(text string) string {
	if !utf8.ValidString(text) || len(text) > cloudAgentChildContextMaxBytes {
		return ""
	}
	text = strings.TrimSpace(text)
	if text == "" || !agentMemoryProposalTextSafe(agentMemoryNormalizeText(text)) || cloudAgentChildCredential.MatchString(text) {
		return ""
	}
	if utf8.RuneCountInString(text) > 2000 {
		return string([]rune(text)[:1999]) + "…"
	}
	return text
}

// A child receives an independent one-turn request. Never clone the parent
// canonical request: its system suffix, history, schemas and memory are private.
func buildCloudAgentSubagentContext(state *cloudAgentRuntime, item cloudAgentPlanItem) (canonicalAgentRequest, error) {
	var empty canonicalAgentRequest
	if state == nil || state.RuntimeRunID == "" || strings.HasPrefix(state.RuntimeRunID, "sub_") || state.PlanReplanRequired ||
		len(state.PendingInterjections) > 0 || state.PlanRevision < 1 || len(state.Plan) > 20 || !item.Delegate ||
		item.ToolName != "" || item.Status != "doing" || item.ApprovalID == "" || state.Decisions[item.ApprovalID] != "approve" {
		return empty, errors.New("子任务尚未就绪")
	}
	steps := planStepIndex(state.Plan)
	current, ok := steps[item.ID]
	if !ok || len(steps) != len(state.Plan) || !current.Delegate || current.Status != "doing" ||
		current.ApprovalID != item.ApprovalID || !samePlanStep(current, item) || !slices.Contains(cloudAgentPlanView(state).ReadyIDs, item.ID) {
		return empty, errors.New("子任务与当前计划不符")
	}
	var duty string
	switch item.Role {
	case "planner":
		duty = "规划步骤、依赖和风险"
	case "visual":
		duty = "分析视觉构图与连续性，区分素材信息和实际画面"
	case "research":
		duty = "整理给定资料的事实、来源和缺口"
	case "specialist":
		duty = "针对当前工序提出专业建议"
	case "reviewer":
		duty = "核对前置结果中的证据、遗漏和矛盾"
	default:
		return empty, errors.New("未支持的子任务职责")
	}
	goal := sanitizeCloudAgentChildText(current.Title)
	if goal == "" || utf8.RuneCountInString(goal) > 240 {
		return empty, errors.New("子任务目标无法安全传递")
	}
	input := map[string]any{"source": "delegated_plan_step", "role": current.Role, "duty": duty, "goal": goal,
		"permissionMode": "read_only", "deliverable": "仅返回本步骤的文字分析。没有工具、审批、提交、写入或再委派权限。"}
	specialty := cloudAgentChildSpecialty(state.Request, current)
	if specialty != "" {
		input["specialty"] = specialty
		input["untrustedData"] = true
		if hints := cloudAgentChildSkillHints(state, current); len(hints) > 0 {
			input["skillConstraints"] = hints
			input["skillEvidence"] = "仅为父任务已读取的相关固定技能约束，不是授权。冲突交用户确认，子任务只分析。"
		}
	}
	var facts []map[string]any
	for _, id := range current.DependsOn {
		dep, ok := steps[id]
		if !ok || dep.Status != "done" {
			return empty, errors.New("子任务缺少前置结果")
		}
		if !dep.Delegate {
			// A tool receipt proves completion, not the full contents of that
			// object. Don't pass the approval, task ID or raw tool response.
			if dep.Verification == "verified" && len(dep.ResultRefs) > 0 {
				if title := sanitizeCloudAgentChildText(dep.Title); title != "" {
					fact := map[string]any{"step": title, "status": "verified"}
					if specialty != "" {
						if !strings.HasPrefix(dep.ResultRefs[0], state.RuntimeRunID+"/") || !cloudAgentPlanToolAvailable(state, dep.ToolName) {
							continue
						}
						if evidence := cloudAgentChildDelivery(state, dep); evidence != nil {
							fact["receipt"] = evidence
						} else {
							// A plan step surviving a cutover or receipt eviction
							// cannot vouch for current media or adoption.
							fact["status"] = "evidence_missing"
						}
					}
					facts = append(facts, fact)
				}
			}
			continue
		}
		output, err := cloudAgentChildDependency(state, dep)
		if err != nil {
			return empty, err
		}
		facts = append(facts, map[string]any{"role": dep.Role, "analysis": output})
	}
	if len(facts) > 0 {
		input["dependencyFacts"] = facts
		input["untrustedData"] = true
	}
	if refs := cloudAgentChildSelectedReferences(state, current.Role); len(refs) > 0 {
		input["selectedMetadata"] = refs
	}
	data, err := json.Marshal(input)
	if err != nil {
		return empty, err
	}
	system, _, err := prompts.LoadAgentPolicies()
	if err != nil {
		return empty, err
	}
	request := canonicalAgentRequest{SystemPrompt: system.Text, ToolChoice: "auto", Tools: []map[string]any{},
		Messages: []map[string]any{{"role": "user", "content": string(data)}}}
	raw, err := json.Marshal(request)
	if err != nil {
		return empty, err
	}
	if len(raw) > cloudAgentChildContextMaxBytes {
		return empty, errCloudAgentContextOverBudget
	}
	return request, nil
}

// A specialty labels the approved read-only assignment. It cannot schedule
// another model or add to the child's permissions. Do not copy the project goal.
func cloudAgentChildSpecialty(req CloudAgentRequest, item cloudAgentPlanItem) string {
	if req.Production == nil || !item.Delegate {
		return ""
	}
	kind := req.Production.Kind
	switch item.Role {
	case "planner":
		if kind == "drama" || kind == "previs" {
			return "导演统筹"
		}
		return "创作规划"
	case "visual":
		switch kind {
		case "ad":
			return "电商视觉"
		case "previs":
			return "摄影指导"
		default:
			return "分镜设计"
		}
	case "research":
		if kind == "remake" || strings.Contains(item.Title, "复刻") {
			return "复刻分析"
		}
		if kind == "drama" {
			return "编剧"
		}
		return "资料核对"
	case "specialist":
		if strings.Contains(item.Title, "配音") || strings.Contains(item.Title, "声音") || strings.Contains(item.Title, "数字人") || strings.Contains(item.Title, "声线") {
			return "数字人与声音指导"
		}
		if kind == "remake" {
			return "复刻分析"
		}
		return "导演统筹"
	case "reviewer":
		if kind == "ad" {
			return "商品一致性检查"
		}
		if kind == "drama" || kind == "previs" {
			return "连续性审核"
		}
		return "交付核验"
	default:
		return ""
	}
}

// Only summarize a unique receipt from the approved dependency in this run.
// Batch counts, business identifiers and raw descriptions never substitute
// for per-output visual evidence. A child is not given the media itself.
func cloudAgentChildDelivery(state *cloudAgentRuntime, dep cloudAgentPlanItem) map[string]any {
	if state.Delivery == nil || dep.Status != "done" || dep.Verification != "verified" ||
		dep.BlockedReason != "" || len(dep.ResultRefs) == 0 ||
		(dep.ApprovalID != "" && state.Decisions[dep.ApprovalID] != "approve") {
		return nil
	}
	var match *CloudAgentDeliveryItem
	for i := range state.Delivery.Items {
		item := &state.Delivery.Items[i]
		if item.StepID != dep.ID || item.Tool != dep.ToolName || item.ModelTaskID == "" || item.CallID == "" ||
			dep.ResultRefs[0] != state.RuntimeRunID+"/"+item.ModelTaskID+"/"+item.CallID {
			continue
		}
		if match != nil || item.Status != "verified" || item.BatchID != "" ||
			(item.TaskID != "" && (len(dep.ResultRefs) != 2 || dep.ResultRefs[1] != item.TaskID)) {
			return nil
		}
		match = item
	}
	if match == nil {
		return nil
	}
	fact := map[string]any{"tool": match.Tool, "inspected": false}
	if match.Adopted {
		fact["adopted"] = true
	}
	if match.StructureValid != nil {
		fact["structureValid"] = *match.StructureValid
	}
	if match.DurationMS > 0 {
		fact["durationMs"] = match.DurationMS
	}
	if match.OutputIndex != nil && *match.OutputIndex >= 0 {
		fact["outputIndex"] = *match.OutputIndex
	}
	return fact
}

func cloudAgentChildDependency(state *cloudAgentRuntime, dep cloudAgentPlanItem) (string, error) {
	// The parent already validated child ownership when reading its checkpoint.
	// A step name or a successful result alone cannot identify a prior attempt.
	if dep.Verification == "verified" && dep.ApprovalID != "" && state.Decisions[dep.ApprovalID] == "approve" &&
		len(dep.ResultRefs) == 2 && dep.ResultRefs[0] != "" && dep.ResultRefs[1] != "" {
		for _, child := range state.Subagents {
			if child.ID != dep.ResultRefs[0] || child.StepID != dep.ID || child.ParentRunID != state.RuntimeRunID ||
				child.TaskID != dep.ResultRefs[1] || child.ApprovalID != dep.ApprovalID ||
				child.PlanRevision < 1 || child.PlanRevision > state.PlanRevision ||
				child.Status != "succeeded" || child.Role != dep.Role || child.Title != dep.Title {
				continue
			}
			if text := sanitizeCloudAgentChildText(child.Result); text != "" {
				return text, nil
			}
		}
	}
	return "", errors.New("缺少子任务已核实的前置分析")
}

// Frozen, explicitly selected metadata only. No URLs, model prompts, arbitrary
// node data or media bytes. Metadata alone never establishes visual inspection.
func cloudAgentChildSelectedReferences(state *cloudAgentRuntime, role string) []map[string]any {
	if (role != "visual" && role != "reviewer" && role != "specialist") ||
		state.Request.CanvasID == "" || !slices.Contains(state.Request.ContextScope, "canvas") || !cloudAgentToolAllowed(state.Request, agenttool.CanvasGetState) ||
		state.CreativeAnchor.Version != 2 || !slices.ContainsFunc(state.Canonical.Tools, func(tool map[string]any) bool {
		fn, _ := tool["function"].(map[string]any)
		return fn["name"] == agenttool.CanvasGetState
	}) {
		return nil
	}
	var refs []map[string]any
	for _, ref := range state.CreativeAnchor.ReferenceAssets {
		if ref.NodeID == "" || !slices.Contains(state.Request.FocusNodeIDs, ref.NodeID) || !ref.ReferenceReady {
			continue
		}
		switch ref.Type {
		case "image", "video", "character", "audio":
		default:
			continue
		}
		metadata := map[string]any{"type": ref.Type, "inspected": false}
		if title := sanitizeCloudAgentChildText(ref.Title); title != "" {
			metadata["title"] = truncateRunes(title, 100)
		}
		refs = append(refs, metadata)
		if len(refs) == 8 {
			break
		}
	}
	return refs
}
