package app

import (
	"encoding/json"
	"fmt"
	"slices"
	"sort"
	"strings"

	agenttool "yingce/backend/internal/agent/tool"
)

// The unit is a frozen skill version participating in a run. A successful read
// alone says nothing about the outcome. No skill text is kept in the journal.
type AgentSkillEvaluation struct {
	SkillID         string `json:"skillId"`
	SkillName       string `json:"skillName,omitempty"`
	Source          string `json:"source"`
	TaskKind        string `json:"taskKind"`
	Runs            int    `json:"runs"`
	ReadAttempts    int    `json:"readAttempts"`
	ReadSuccesses   int    `json:"readSuccesses"`
	ToolAttempts    int    `json:"toolAttempts"`
	ToolSuccesses   int    `json:"toolSuccesses"`
	StructureChecks int    `json:"structureChecks"`
	StructurePassed int    `json:"structurePassed"`
	QualityChecks   int    `json:"qualityChecks"`
	QualityPassed   int    `json:"qualityPassed"`
	SharedRuns      int    `json:"sharedRuns"`
	*agentSkillEvaluationDetails
}

type agentSkillEvaluationDetails struct {
	VersionID           string   `json:"versionId"`
	UsageKnown          bool     `json:"usageKnown"`
	CostKnown           bool     `json:"costKnown"`
	InputTokens         int64    `json:"inputTokens"`
	OutputTokens        int64    `json:"outputTokens"`
	SettledMicrocredits int64    `json:"settledMicrocredits"`
	Flags               []string `json:"flags"`
}

func cloudAgentSkillTaskQuery(state *cloudAgentRuntime) string {
	for i := len(state.Events) - 1; i >= 0; i-- {
		e := state.Events[i]
		if e.Type == "user_interjection_delivered" && stringField(e.Payload, "text") != "" {
			return strings.ToLower(cloudAgentTruncateRunes(stringField(e.Payload, "text"), 512))
		}
	}
	return strings.ToLower(cloudAgentTruncateRunes(state.Request.Prompt, 512))
}

var skillTaskTerms = []struct {
	kind string
	keys []string
}{
	{"previs", []string{"世界引擎", "场景预演", "机位", "运镜轨迹", "previs"}},
	{"commerce", []string{"电商", "商品", "产品图", "包装", "主图", "sku", "ecommerce"}},
	{"drama", []string{"短剧", "分镜", "剧情", "剧本", "剧集", "drama", "storyboard"}},
	{"visual", []string{"审片", "构图", "画面", "视觉", "图片", "视频", "镜头", "image", "video"}},
	{"writing", []string{"文案", "口播", "写作", "润色", "提纲", "writing"}},
}

func cloudAgentSkillTaskKind(state *cloudAgentRuntime, query string) string {
	if state != nil && state.Request.PageContext != nil && state.Request.PageContext.Kind == "drama" {
		return "drama"
	}
	for _, group := range skillTaskTerms {
		for _, term := range group.keys {
			if strings.Contains(query, term) {
				return group.kind
			}
		}
	}
	if state != nil && state.Request.DramaLinked {
		return "drama"
	}
	return "general"
}

// A small task-specific boost is applied only to skills already matching the
// requested search terms. Listing an empty query stays in directory order.
func cloudAgentSkillTaskAffinity(state *cloudAgentRuntime, skill cloudAgentSkill, tag, kind, query string) int {
	if slices.ContainsFunc(state.Skills, func(s cloudAgentSkill) bool { return s.ID == skill.ID && s.Version == skill.Version }) {
		if strings.Contains(query, "@[skill:"+strings.ToLower(skill.ID)+"]") {
			return 4
		}
		return 3
	}
	if skill.Name != "" && strings.Contains(query, strings.ToLower(skill.Name)) {
		return 2
	}
	if kind != "general" && cloudAgentSkillTaskKind(nil, strings.ToLower(tag+" "+skill.Name+" "+skill.Description)) == kind {
		return 1
	}
	return 0
}

// Only explicit, standalone requirements count as contrary evidence; e.g.
// mentioning a negative example inside a paragraph is insufficient.
func skillMethodConstraints(content string) []string {
	var labels []string
	for _, line := range strings.Split(content, "\n") {
		line = strings.Trim(line, " \t\r*•-。.!！")
		var label string
		switch line {
		case "禁止文字", "禁止添加文字", "画面不得出现文字", "不得叠加文字":
			label = "-text"
		case "必须添加文字", "画面必须出现文字", "必须叠加文字":
			label = "+text"
		case "禁止对白", "不得添加对白", "禁止添加对白":
			label = "-dialogue"
		case "必须添加对白", "必须有对白":
			label = "+dialogue"
		case "禁止配乐", "不得添加配乐":
			label = "-music"
		case "必须配乐", "必须添加配乐":
			label = "+music"
		}
		if label != "" && !slices.Contains(labels, label) {
			labels = append(labels, label)
		}
	}
	return labels
}

func annotateCloudAgentSkillReceipt(state *cloudAgentRuntime, call cloudAgentCall, result any, toolErr error, payload map[string]any) {
	if state == nil || payload == nil {
		return
	}
	payload["modelStep"] = state.Step
	if state.PiModelTaskID != "" {
		payload["modelTaskId"] = state.PiModelTaskID
	}
	data, _ := result.(map[string]any)
	source := stringField(data, "skillSource")
	var args agenttool.SkillReadArgs
	var restored bool
	switch call.Function.Name {
	case agenttool.SkillReadFile:
		if json.Unmarshal([]byte(call.Function.Arguments), &args) != nil {
			return
		}
		cacheKey := fmt.Sprintf("%s:skill-version:%s", cloudAgentReadCacheKey(call), state.SkillVersions[args.SkillID])
		restored = state.ToolReadReplays[cacheKey] > 0
	case agenttool.ModelList, "drama_get_context":
		workflow, _ := data["projectWorkflow"].(map[string]any)
		if stringField(workflow, "source") != "installed_project_skill" {
			return
		}
		data, source = workflow, "project"
		args.SkillID, args.Path = stringField(data, "skillId"), stringField(data, "path")
	default:
		return
	}
	version := state.SkillVersions[args.SkillID]
	if version == "" {
		return
	}
	stage := "read"
	switch {
	case toolErr != nil || data["status"] == "unavailable":
		stage = "failed"
	case data["cacheReplay"] == true:
		stage = "replay"
	case args.Path == "":
		stage = "directory"
	case restored:
		stage = "restored"
	case stringField(data, "version") != version || strings.TrimSpace(stringField(data, "content")) == "":
		stage = "empty"
	}
	evidence := map[string]any{"stage": stage, "skillId": args.SkillID, "versionId": version, "source": source, "taskKind": cloudAgentSkillTaskKind(state, cloudAgentSkillTaskQuery(state)), "offset": args.Offset}
	if hash := stringField(data, "contentHash"); hash != "" {
		evidence["hash"] = hash
	}
	if stage == "read" {
		if labels := skillMethodConstraints(stringField(data, "content")); len(labels) > 0 {
			evidence["constraints"] = labels
		}
	}
	payload["skillEvidence"] = evidence
}

type evaluationVersion struct {
	skillID, versionID, taskKind string
}

type skillEvaluationRead struct {
	name, source                   string
	attempts, successes, modelStep int
	rules                          []string
}

// Providers may reuse tool-call IDs in later model responses.
type evaluationCall struct {
	modelTaskID, callID string
}

func evaluationCallFor(p map[string]any) evaluationCall {
	return evaluationCall{stringField(p, "modelTaskId"), stringField(p, "callId")}
}

type skillEvaluationRun struct {
	reads    map[evaluationVersion]*skillEvaluationRead
	tools    map[evaluationCall]skillEvaluationTool
	outcomes map[string]skillEvaluationOutcome
	seen     map[evaluationCall]bool
}

// A delivery receipt may include the entire rolling snapshot. Only retain
// attribution and check results while scanning the recent run window.
type skillEvaluationTool struct {
	name      string
	modelStep int
	success   bool
}

type skillEvaluationOutcome struct {
	call                    evaluationCall
	tool, status            string
	structureChecked, valid bool
}

func (r *skillEvaluationRun) singleVersion() bool {
	if len(r.reads) != 1 {
		return false
	}
	for key, read := range r.reads {
		return key.versionID != "" && read.successes > 0
	}
	return false
}

func skillEvaluationData(event CloudAgentEvent) (evaluationVersion, string, string, string, []string) {
	p := event.Payload
	result, _ := p["result"].(map[string]any)
	evidence, _ := p["skillEvidence"].(map[string]any)
	stage := stringField(evidence, "stage")
	name := stringField(p, "skillName")
	id := stringField(evidence, "skillId")
	version := stringField(evidence, "versionId")
	source := stringField(evidence, "source")
	// Older receipts can prove some reads but do not link a downstream call
	// to a model step. Never substitute the current version for missing data.
	if stage == "" && p["modelStep"] == nil && stringField(p, "toolName") == agenttool.SkillReadFile {
		if stringField(p, "path") == "" || result["cacheReplay"] == true {
			return evaluationVersion{}, "", "", "", nil
		}
		id = stringField(p, "skillId")
		version = stringField(result, "version")
		stage = "failed"
		if event.Type == "tool_completed" && intValue(result["nextOffset"]) > intValue(result["offset"]) {
			stage = "read"
		}
	}
	if workflow, ok := result["projectWorkflow"].(map[string]any); ok && source == "project" {
		name = stringField(workflow, "skillName")
	}
	if source != "project" && source != "platform" && source != "personal" {
		source = "unknown"
	}
	kind := stringField(evidence, "taskKind")
	if kind == "" {
		kind = "general"
	}
	return evaluationVersion{id, version, kind}, name, source, stage, cloudAgentEventStringSlice(evidence["constraints"])
}

func cloudAgentSkillSamples(events []CloudAgentEvent) map[string]*skillEvaluationRun {
	samples := map[string]*skillEvaluationRun{}
	ordered := slices.Clone(events)
	sort.SliceStable(ordered, func(i, j int) bool {
		if ordered[i].RunID != ordered[j].RunID {
			return ordered[i].RunID < ordered[j].RunID
		}
		return ordered[i].Seq < ordered[j].Seq
	})
	recordSkillSamples(samples, ordered...)
	return samples
}

// Events belonging to a run must arrive in sequence order. Both the journal
// cursor and the sorted in-memory adapter above uphold that contract.
func recordSkillSamples(samples map[string]*skillEvaluationRun, events ...CloudAgentEvent) {
	for _, event := range events {
		if event.RunID == "" {
			continue
		}
		r := samples[event.RunID]
		p := event.Payload
		switch event.Type {
		case "tool_completed", "tool_failed":
			key, name, source, stage, constraints := skillEvaluationData(event)
			call := evaluationCallFor(p)
			if key.skillID != "" && (stage == "read" || stage == "failed" || stage == "empty") {
				if r == nil {
					r = &skillEvaluationRun{reads: map[evaluationVersion]*skillEvaluationRead{}, tools: map[evaluationCall]skillEvaluationTool{}, outcomes: map[string]skillEvaluationOutcome{}, seen: map[evaluationCall]bool{}}
					samples[event.RunID] = r
				}
				if call.callID != "" && r.seen[call] {
					continue
				}
				r.seen[call] = true
				read := r.reads[key]
				if read == nil {
					read = &skillEvaluationRead{source: source}
					r.reads[key] = read
				}
				if name != "" {
					read.name = name
				}
				if source != "unknown" {
					read.source = source
				}
				read.attempts++
				if stage == "read" && event.Type == "tool_completed" {
					if read.successes == 0 {
						read.modelStep = intValue(p["modelStep"])
					}
					read.successes++
					for _, label := range constraints {
						if !slices.Contains(read.rules, label) {
							read.rules = append(read.rules, label)
						}
					}
				}
				continue
			}
			if r == nil || call.callID == "" || r.seen[call] {
				continue
			}
			tool := stringField(p, "toolName")
			if tool == "" || cloudAgentIsSkillTool(tool) || tool == "plan_update" || tool == "ask_user" {
				continue
			}
			if result, _ := p["result"].(map[string]any); result["cacheReplay"] == true {
				continue
			}
			r.tools[call] = skillEvaluationTool{name: tool, modelStep: intValue(p["modelStep"]), success: event.Type == "tool_completed"}
		case "delivery_updated":
			if r == nil {
				continue
			}
			// Only item is the changed delivery. The rolling delivery.items
			// snapshot repeats older outputs and would double count them.
			item, ok := p["item"].(map[string]any)
			if !ok {
				raw, err := json.Marshal(p["item"])
				if err != nil || json.Unmarshal(raw, &item) != nil {
					continue
				}
			}
			if stringField(item, "callId") == "" {
				continue
			}
			identity := fmt.Sprintf("%q/%q/%q/%q/%v", stringField(item, "modelTaskId"), stringField(item, "callId"), stringField(item, "tool"), stringField(item, "taskId"), item["outputIndex"])
			if batch, node := stringField(item, "batchId"), stringField(item, "nodeId"); batch != "" && node != "" {
				identity = fmt.Sprintf("batch/%q/%q/%v", batch, node, item["outputIndex"])
			}
			valid, checked := item["structureValid"].(bool)
			r.outcomes[identity] = skillEvaluationOutcome{
				call: evaluationCallFor(item), tool: stringField(item, "tool"), status: stringField(item, "status"),
				structureChecked: checked, valid: valid,
			}
		}
	}
}

func (r *skillEvaluationRun) conflicting(key evaluationVersion) bool {
	read := r.reads[key]
	if read.successes == 0 {
		return false
	}
	for other, another := range r.reads {
		if another.successes == 0 {
			continue
		}
		if other.skillID == key.skillID && other.versionID != key.versionID {
			return true
		}
		if other.taskKind != key.taskKind {
			continue
		}
		for _, rule := range read.rules {
			if len(rule) > 1 && ((rule[0] == '+' && slices.Contains(another.rules, "-"+rule[1:])) || (rule[0] == '-' && slices.Contains(another.rules, "+"+rule[1:]))) {
				return true
			}
		}
	}
	return false
}

func (r *skillEvaluationRun) includeTool(read *skillEvaluationRead, call evaluationCall) bool {
	event, ok := r.tools[call]
	// Tools proposed in the same model response as the file read could not
	// have used that response. A model step boundary is required.
	return ok && read.modelStep > 0 && event.modelStep > read.modelStep
}

func aggregateAgentSkillSamples(samples map[string]*skillEvaluationRun, totals map[string]CloudAgentBudgetTotals, admin bool) ([]AgentSkillEvaluation, int) {
	type group struct {
		evaluationVersion
		source string
	}
	entries := map[group]*AgentSkillEvaluation{}
	unknown := 0
	assessed := map[group]int{}
	for runID, r := range samples {
		single := r.singleVersion()
		seen := map[group]bool{}
		if !single {
			unknown++
		}
		for key, read := range r.reads {
			g := group{evaluationVersion: key}
			if !admin {
				g.versionID, g.source = "", read.source
			}
			entry := entries[g]
			if entry == nil {
				entry = &AgentSkillEvaluation{SkillID: key.skillID, TaskKind: key.taskKind, Source: read.source}
				if admin {
					entry.agentSkillEvaluationDetails = &agentSkillEvaluationDetails{VersionID: key.versionID, UsageKnown: true, CostKnown: true, Flags: []string{}}
				}
				entries[g] = entry
			}
			if read.name != "" && (entry.SkillName == "" || read.name < entry.SkillName) {
				entry.SkillName = read.name
			}
			if read.source != "unknown" && (entry.Source == "unknown" || read.source < entry.Source) {
				entry.Source = read.source
			}
			entry.ReadAttempts += read.attempts
			entry.ReadSuccesses += read.successes
			if seen[g] {
				continue
			}
			seen[g] = true
			entry.Runs++
			if admin && r.conflicting(key) && !slices.Contains(entry.Flags, "conflict") {
				entry.Flags = append(entry.Flags, "conflict")
			}
			// Never split a run's orders across several skills or claim the
			// marginal cost of one method. Shared reads have no sole outcome.
			if !single {
				if len(r.reads) > 1 {
					entry.SharedRuns++
				}
				if admin {
					entry.CostKnown, entry.UsageKnown = false, false
				}
				continue
			}
			if admin {
				usage, known := totals[runID]
				entry.CostKnown = entry.CostKnown && known && usage.CostKnown
				entry.UsageKnown = entry.UsageKnown && known && usage.UsageKnown
				if usage.CostKnown {
					entry.SettledMicrocredits += usage.SettledMicrocredits
				}
				if usage.UsageKnown {
					entry.InputTokens += usage.InputTokens
					entry.OutputTokens += usage.OutputTokens
				}
			}
			for call, event := range r.tools {
				if !r.includeTool(read, call) {
					continue
				}
				entry.ToolAttempts++
				if event.success {
					entry.ToolSuccesses++
				}
			}
			checks := entry.QualityChecks
			for _, item := range r.outcomes {
				if !r.includeTool(read, item.call) || item.tool != r.tools[item.call].name {
					continue
				}
				status := item.status
				if status != "verified" && status != "failed" && status != "partial" {
					continue
				}
				if item.structureChecked {
					entry.StructureChecks++
					if item.valid {
						entry.StructurePassed++
					}
				}
				entry.QualityChecks++
				if status == "verified" {
					entry.QualityPassed++
				}
			}
			if entry.QualityChecks > checks {
				assessed[g]++
			}
		}
	}
	result := make([]AgentSkillEvaluation, 0, len(entries))
	for key, e := range entries {
		if !admin {
			result = append(result, *e)
			continue
		}
		if !e.CostKnown {
			e.SettledMicrocredits = 0
		}
		if !e.UsageKnown {
			e.InputTokens, e.OutputTokens = 0, 0
		}
		if key.versionID == "" {
			e.Flags = append(e.Flags, "version_unknown")
		}
		if e.ReadAttempts > e.ReadSuccesses {
			e.Flags = append(e.Flags, "read_failed")
		}
		if assessed[key] < 5 {
			e.Flags = append(e.Flags, "insufficient_samples")
		} else if e.QualityPassed*2 < e.QualityChecks {
			e.Flags = append(e.Flags, "low_quality")
		}
		result = append(result, *e)
	}
	sort.Slice(result, func(i, j int) bool {
		a, b := result[i], result[j]
		if a.TaskKind != b.TaskKind {
			return a.TaskKind < b.TaskKind
		}
		if a.SkillID != b.SkillID {
			return a.SkillID < b.SkillID
		}
		if !admin {
			return a.Source < b.Source
		}
		return a.VersionID < b.VersionID
	})
	return result, unknown
}
