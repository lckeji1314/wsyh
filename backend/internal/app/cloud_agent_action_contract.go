package app

import (
	"encoding/json"
	"regexp"
	"strings"

	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/model"
)

type cloudAgentActionContract struct {
	RequiredTool string `json:"requiredTool,omitempty"`
	Label        string `json:"label,omitempty"`
}

// 只为明确的落库请求催办；未匹配并不禁止模型按正常审批流程调用工具。
var (
	dramaProjectAction   = regexp.MustCompile(`(创建|新建|建立|导入|生成)(一个|一部|个|这部|新的?|为|到)?短剧(项目|作品|制作台)?([，。；！,;!：:《]|$)|做成(一部)?短剧([，。；！,;!：:《]|$)|写入(到)?(万世映画|影策)?短剧(制作台|制作|项目|作品)`)
	dramaEpisodeAction   = regexp.MustCompile(`(新增|添加|新建|增加|写入|追加|加)(一个|一|第[零〇一二两三四五六七八九十百0-9]+|下(?:一)?|新)(集|章)(正文|剧本|内容)?([，。；！,;!：:《]|$)|(?:新增|添加|新建|追加)(分集|章节)`)
	dramaActionCancelled = regexp.MustCompile(
		`(不要|别|不必|不需要|无需|不用|不再|先不|暂不|暂时不|取消|暂停|停止|暂缓|不)(再|直接|立即|自动|继续|帮我)?(写入|写到|写进|写|新建|建档|建项目|创建|添加|新增|加集|导入|保存|执行|做成短剧|生成短剧)` +
			`|(^|[，。；,;！!])(先等等|等等|算了|先停|不做了|先不做|(?:取消|暂停|停止)(本次|这个)?(操作|任务|项目)?(吧|了)?([，。；,;！!]|$))` +
			`|只(看|发|给|输出|返回|分析|聊|讨论)|只(要|做|改)(文字|正文|大纲|剧本|分析|建议|对白|台词)|先看(看)?(正文|大纲)` +
			`|改为(只)?(文字|分析|大纲)|换个(任务|话题)|((改|换)(成|为)|改)(帮我)?(写|画|设计|制作|生成)`)
)

func cloudAgentRequestAction(req CloudAgentRequest) cloudAgentActionContract {
	if req.PermissionMode == "read_only" {
		return cloudAgentActionContract{}
	}
	return cloudAgentActionContractFor(req.Prompt, req.PageContext)
}

func cloudAgentActionContractFor(prompt string, page *CloudAgentPageContext) cloudAgentActionContract {
	text := strings.TrimSpace(prompt)
	if text == "" || strings.HasPrefix(text, "{") || strings.HasPrefix(text, "[") {
		return cloudAgentActionContract{}
	}
	// 不把粘贴的正文、表单标签或操作示例当作写入请求。
	if dramaActionCancelled.MatchString(strings.Join(strings.Fields(text), "")) {
		return cloudAgentActionContract{}
	}
	text, _, _ = strings.Cut(text, "\n")
	text = strings.Join(strings.Fields(text), "")
	if cloudAgentActionContractQuestion(text) {
		return cloudAgentActionContract{}
	}
	if page != nil && page.Kind == "drama" && dramaEpisodeAction.MatchString(text) {
		return cloudAgentActionContract{RequiredTool: agenttool.DramaEpisodeCreate, Label: "新增短剧集"}
	}
	if (page == nil || page.Kind == "workspace") && dramaProjectAction.MatchString(text) {
		return cloudAgentActionContract{RequiredTool: agenttool.DramaProjectCreate, Label: "创建短剧作品"}
	}
	return cloudAgentActionContract{}
}

func cloudAgentActionContractQuestion(text string) bool {
	for _, marker := range []string{"能不能", "可不可以", "可以吗", "能否", "可否", "是否", "怎么", "如何", "为什么", "什么是", "了解", "介绍", "建议", "想法", "方向", "打算", "准备写入", "计划创建", "构思", "分析", "润色", "大纲", "示例", "解释", "翻译", "先别", "暂不"} {
		if strings.Contains(text, marker) {
			return true
		}
	}
	return strings.HasSuffix(text, "吗") || strings.HasSuffix(text, "？") || strings.HasSuffix(text, "?")
}

// 只接受最后一次真实提问的答案。字段名、选项说明和显示标签均不能触发业务动作。
func cloudAgentAnswersQuestion(prompt string, events []CloudAgentEvent, fingerprint string) bool {
	var q map[string]any
	for i := len(events) - 1; i >= 0; i-- {
		if events[i].Type == "user_question" {
			q = events[i].Payload
			break
		}
	}
	options, fields := creationMaps(q["options"]), creationMaps(q["fields"])
	if q == nil || q["phase"] != "question" || fingerprint == "" || fingerprint != cloudAgentConfirmationPointFingerprint("", options, fields) {
		return false
	}
	text := strings.TrimSpace(prompt)
	if !strings.HasPrefix(text, "{") {
		if dramaActionCancelled.MatchString(text) {
			return false
		}
		if text == "直接开始" || text == "按推荐方案开始" {
			return true
		}
		for _, option := range options {
			if text != "" && text == stringValue(option["label"]) {
				return true
			}
		}
		return false
	}
	var answer struct {
		Type            string
		QuestionID      string
		Answers         map[string]any
		AdditionalNotes string
	}
	if len(fields) == 0 || json.Unmarshal([]byte(text), &answer) != nil || answer.Type != "form_answer" ||
		answer.QuestionID == "" || answer.QuestionID != stringValue(q["questionId"]) ||
		len(answer.Answers) == 0 || dramaActionCancelled.MatchString(strings.Join(strings.Fields(answer.AdditionalNotes), "")) {
		return false
	}
	for _, field := range fields {
		id := stringValue(field["id"])
		value, ok := answer.Answers[id]
		if !ok && field["required"] == true {
			return false
		}
		if !ok {
			continue
		}
		delete(answer.Answers, id)
		values := []any{value}
		selected, multi := value.([]any)
		if multi != (field["type"] == "multi_select") {
			return false
		}
		if multi {
			if len(selected) == 0 && field["required"] == true {
				return false
			}
			values = selected
		}
		for _, v := range values {
			s, valid := v.(string)
			if !valid || (strings.TrimSpace(s) == "" && field["required"] == true) || dramaActionCancelled.MatchString(strings.Join(strings.Fields(s), "")) {
				return false
			}
			if choices := creationMaps(field["options"]); len(choices) > 0 && s != "" {
				matched := false
				for _, option := range choices {
					if firstNonEmpty(stringValue(option["id"]), stringValue(option["label"])) == s {
						if dramaActionCancelled.MatchString(stringValue(option["label"])) {
							return false
						}
						matched = true
					}
				}
				if !matched && field["allowCustom"] != true {
					return false
				}
			}
		}
	}
	return len(answer.Answers) == 0
}

func (state *cloudAgentRuntime) updateActionForInterjection(text string) {
	next := cloudAgentActionContractFor(text, state.Request.PageContext)
	if state.Request.PermissionMode == "read_only" || dramaActionCancelled.MatchString(strings.Join(strings.Fields(text), "")) {
		next = cloudAgentActionContract{}
	} else if next.RequiredTool == "" || next.RequiredTool == state.Request.ActionContract.RequiredTool {
		return // 修改标题等补充要求不撤销原目标，也不重置已收到的回执。
	}
	if cloudAgentPiRequiredActionPending(state) {
		state.PiResumePrompt = ""
	}
	state.Request.ActionContract = next
	state.RequiredActionOutcome = ""
	state.RequiredActionNudged = false
}

func cloudAgentActionContractSatisfied(state *cloudAgentRuntime) bool {
	return state == nil || state.Request.ActionContract.RequiredTool == "" || state.RequiredActionOutcome == "applied"
}

// 仅在本轮工具实际执行时记录；Pi 投影的旧会话、压缩摘要和浏览器 requested 都不是写入凭证。
func (state *cloudAgentRuntime) observeRequiredAction(tool string, result any, err error) {
	if tool != state.Request.ActionContract.RequiredTool || tool == "" || state.RequiredActionOutcome == "applied" {
		return
	}
	receipt, ok := result.(map[string]any)
	if receipt["skipped"] == true {
		return
	}
	if err != nil {
		state.RequiredActionOutcome = "failed"
		return
	}
	if ok && receipt["status"] == "applied" && stringValue(receipt["projectId"]) != "" &&
		(tool != agenttool.DramaEpisodeCreate || (state.Request.PageContext != nil && stringValue(receipt["projectId"]) == state.Request.PageContext.ProjectID && stringValue(receipt["episodeId"]) != "")) {
		// Old checkpoints had no delivery contract. On current runs distinguish
		// the persisted episode from its still pending storyboard import.
		if state.Request.MemoryScope != "" {
			if state.CallIndex < 0 || state.CallIndex >= len(state.Calls) {
				state.RequiredActionOutcome = "failed"
				return
			}
			proof := state.deliveryForCall(state.Calls[state.CallIndex])
			if proof == nil || proof.Tool != tool || (proof.Status != "verified" && proof.Status != "pending") ||
				proof.ProjectID != stringField(receipt, "projectId") ||
				(tool == agenttool.DramaEpisodeCreate && proof.EpisodeID != stringField(receipt, "episodeId")) {
				state.RequiredActionOutcome = "failed"
				return
			}
		}
		state.RequiredActionOutcome = "applied"
	}
}

func cloudAgentPiRequiredActionPending(state *cloudAgentRuntime) bool {
	if !state.RequiredActionNudged || state.RequiredActionOutcome != "" || state.Request.ActionContract.RequiredTool == "" ||
		!strings.HasPrefix(state.PiResumePrompt, cloudAgentRuntimeContextMarker) {
		return false
	}
	var frame cloudAgentRuntimeContext
	return json.Unmarshal([]byte(strings.TrimPrefix(state.PiResumePrompt, cloudAgentRuntimeContextMarker)), &frame) == nil &&
		frame.Source == "runtime" && frame.Kind == cloudAgentContextRequiredAction
}

// 已有失败回执时不因催办自动再次提交。纯文本未交付时最多提醒一次。
func cloudAgentFinishRequiredAction(run *model.CloudAgentExecution, state *cloudAgentRuntime) (string, bool) {
	contract := state.Request.ActionContract
	if cloudAgentActionContractSatisfied(state) || !cloudAgentToolAllowed(state.Request, contract.RequiredTool) {
		return "", false
	}
	if state.RequiredActionOutcome == "" && !state.RequiredActionNudged && !cloudAgentStepBudgetExhausted(state) {
		state.RequiredActionNudged = true
		// 原请求和已送达插话已在会话中；不把旧指令或整份问卷重复投影为最新要求。
		msg := cloudAgentRuntimeMessage(cloudAgentRuntimeContext{
			Kind: cloudAgentContextRequiredAction, PendingTitle: contract.Label,
			Detail: "核对最新要求和插话；若仍需写入，使用已有正文调用 " + contract.RequiredTool + " 并等待审批。取消或已执行的操作不得重提。",
		})
		return stringField(msg, "content"), true
	}
	run.Status = "failed"
	run.FailureMessage = contract.Label + "未完成：尚未取得实际写入回执，聊天正文不代表已写入。"
	if state.RequiredActionOutcome == "failed" {
		run.FailureMessage = contract.Label + "失败：写入工具返回错误，请核对操作详情。"
	}
	state.event(run.ID, "run_failed", map[string]any{"text": run.FailureMessage, "reason": "required_action_not_completed"})
	return "", true
}
