package app

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"yingce/backend/internal/model"
)

func TestCloudAgentSkillUsageStreamOrdersLabelsAndRejectsCorruption(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	skillAdministratorFixture(t, db, "user")
	for i, id := range []string{"a", "b", "c"} {
		if err := db.Create(&model.CloudAgentExecution{ID: id, UserID: "user", MemoryScope: "branch", Status: "completed"}).Error; err != nil {
			t.Fatal(err)
		}
		event := CloudAgentEvent{RunID: id, Seq: 1, Type: "tool_completed", Payload: map[string]any{"toolName": "skill_read_file", "skillId": "skill", "skillName": id, "path": "card.md", "result": map[string]any{"private": strings.Repeat("无关正文", 1024)}}}
		b, err := json.Marshal(event)
		if err != nil {
			t.Fatal(err)
		}
		// a,b share a timestamp, c is older even though its run sorts last.
		at := time.Unix(123-int64(i/2), 0)
		if err := db.Create(&model.CloudAgentEventRecord{RunID: id, UserID: "user", Sequence: 1, EventJSON: string(b), CreatedAt: at}).Error; err != nil {
			t.Fatal(err)
		}
	}
	usage, err := s.CloudAgentSkillUsage("user")
	if err != nil || len(usage.Skills) != 1 || usage.Skills[0].SkillName != "b" || usage.Skills[0].CardReads != 3 {
		t.Fatalf("incorrect skill label or counts: %+v, err=%v", usage, err)
	}
	if err := db.Create(&model.CloudAgentEventRecord{RunID: "c", UserID: "user", Sequence: 2, EventJSON: `{"type":"message_delta","runId":"other"}`}).Error; err != nil {
		t.Fatal(err)
	}
	if result, err := s.CloudAgentSkillUsage("user"); err == nil || result != nil {
		t.Fatal("mismatched receipt produced partial statistics")
	}
}

func TestCloudAgentSkillEvaluationEvidenceAndScope(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	skillAdministratorFixture(t, db, "user")
	var history []CloudAgentEvent
	for i := 0; i < 6; i++ {
		run := fmt.Sprintf("run-%d", i)
		scope := "branch"
		if i == 5 {
			scope = "elsewhere"
		}
		if err := db.Create(&model.CloudAgentExecution{ID: run, UserID: "user", MemoryScope: scope, Status: "completed"}).Error; err != nil {
			t.Fatal(err)
		}
		state := cloudAgentRuntime{Step: 1, PiModelTaskID: "model-a", SkillVersions: map[string]string{"method": "v1"}}
		state.Request.Prompt = "商品包装"
		read := skillFeedbackCall("method", cloudAgentSkillEntryPath)
		cloudAgentToolResult(run, &state, read, map[string]any{"skillId": "method", "version": "v1", "skillSource": "personal", "content": "private method", "skillName": "方法"}, nil)
		replay := skillFeedbackCall("method", cloudAgentSkillEntryPath)
		replay.ID = "replay"
		cloudAgentToolResult(run, &state, replay, map[string]any{"cacheReplay": true}, nil)
		if raw, _ := json.Marshal(state.Events); strings.Contains(string(raw), "private method") {
			t.Fatal("journal retained skill content")
		}
		// 同一批中提出的工具尚未看到正文，不归因。完成回执重放与反复核验只计一次。
		state.event(run, "tool_completed", map[string]any{"toolName": "canvas_get_state", "callId": "before", "modelStep": 1, "modelTaskId": "model-a"})
		for range 2 {
			// Reuse the skill call ID under another model task.
			state.event(run, "tool_completed", map[string]any{"toolName": "generate_media", "callId": "call", "modelStep": 2, "modelTaskId": "model-b"})
		}
		for _, status := range []string{"pending", "failed", "failed"} {
			state.event(run, "delivery_updated", map[string]any{"item": map[string]any{"callId": "call", "modelTaskId": "model-b", "tool": "generate_media", "taskId": "job", "status": status, "structureValid": i == 0}})
		}
		state.event(run, "run_completed", map[string]any{"text": "模型自称全部成功"})
		for _, e := range state.Events {
			raw, err := json.Marshal(e)
			if err != nil {
				t.Fatal(err)
			}
			if err := db.Create(&model.CloudAgentEventRecord{RunID: run, UserID: "user", Sequence: e.Seq, EventJSON: string(raw)}).Error; err != nil {
				t.Fatal(err)
			}
		}
		if i == 0 {
			history = state.Events
		}
	}
	if _, err := s.CloudAgentSkillUsage("other", "run-0"); err == nil {
		t.Fatal("foreign run accepted")
	}
	usage, err := s.CloudAgentSkillUsage("user", "run-0")
	if err != nil || len(usage.Evaluations) != 1 {
		t.Fatalf("scope: %+v %v", usage, err)
	}
	e := usage.Evaluations[0]
	if e.VersionID != "v1" || e.TaskKind != "commerce" || e.Runs != 5 || e.ReadSuccesses != 5 || e.ReadAttempts != 5 || e.ToolSuccesses != 5 || e.ToolAttempts != 5 || e.StructurePassed != 1 || e.StructureChecks != 5 || e.QualityPassed != 0 || e.QualityChecks != 5 || !slices.Contains(e.Flags, "low_quality") || e.UsageKnown {
		t.Fatalf("unexpected evidence: %+v", e)
	}
	totals := map[string]CloudAgentBudgetTotals{"run-0": {UsageKnown: true, CostKnown: true, InputTokens: 81, OutputTokens: 7, SettledMicrocredits: 90}}
	rows, unattributed := aggregateAgentSkillSamples(cloudAgentSkillSamples(history), totals, true)
	if len(rows) != 1 || unattributed != 0 || rows[0].InputTokens != 81 || rows[0].OutputTokens != 7 || rows[0].SettledMicrocredits != 90 || !slices.Contains(rows[0].Flags, "insufficient_samples") {
		t.Fatalf("single version attribution %+v", rows)
	}
}

func TestCloudAgentSkillEvaluationPublicCountsHideVersionsAndBilling(t *testing.T) {
	samples := map[string]*skillEvaluationRun{}
	for _, version := range []string{"v1", "v2"} {
		samples[version] = &skillEvaluationRun{reads: map[evaluationVersion]*skillEvaluationRead{
			{"demo", version, "writing"}: {name: "方法", source: "platform", attempts: 2, successes: 1},
		}}
	}
	totals := map[string]CloudAgentBudgetTotals{"v1": {UsageKnown: true, CostKnown: true, InputTokens: 12, SettledMicrocredits: 100}}
	visible, _ := aggregateAgentSkillSamples(samples, totals, false)
	if len(visible) != 1 || visible[0].Runs != 2 || visible[0].ReadAttempts != 4 || visible[0].ReadSuccesses != 2 {
		t.Fatalf("unexpected public assessment: %+v", visible)
	}
	admin, _ := aggregateAgentSkillSamples(samples, totals, true)
	raw, err := json.Marshal(visible)
	private, adminErr := json.Marshal(admin)
	if err != nil || adminErr != nil || len(admin) != 2 {
		t.Fatalf("invalid assessments: %v, %v, %v", admin, err, adminErr)
	}
	for _, key := range []string{"versionId", "flags", "usageKnown", "costKnown", "inputTokens", "outputTokens", "settledMicrocredits"} {
		if strings.Contains(string(raw), key) || !strings.Contains(string(private), key) {
			t.Fatalf("wrong visibility of %s, user: %s, admin: %s", key, raw, private)
		}
	}
}

func TestCloudAgentSkillPublicReplayKeepsBusinessResults(t *testing.T) {
	events := []CloudAgentEvent{
		{Type: "tool_completed", Payload: map[string]any{
			"toolName": "skill_read_file", "arguments": "private-path", "path": "private-path", "skillName": "分镜检查",
			"skillEvidence": map[string]any{"versionId": "private-version"},
			"result":        map[string]any{"version": "private-version", "files": []any{"SKILL.md", "private-path"}, "contentHash": "private-hash"},
		}},
		{Type: "approval_requested", Payload: map[string]any{
			"toolName": "skill_script", "preview": map[string]any{"skillScript": map[string]any{
				"purpose": "检查时长", "versionId": "private-version", "path": "private-path", "confirmation": "never-public", "inputJson": "{}",
			}},
		}},
		{Type: "tool_completed", Payload: map[string]any{
			"toolName": "skill_script", "scriptOutputJson": "private-envelope", "result": map[string]any{
				"completed": true, "status": "failed", "data": map[string]any{"notes": "private-data"},
				"metrics": map[string]any{"fail": 1.0, "internal": "private-metric"}, "errorCode": "private-code",
			},
		}},
	}
	before, _ := json.Marshal(events)
	user, err := json.Marshal(cloudAgentSkillEventViews(events, false))
	if err != nil || strings.Contains(string(user), "private-") || strings.Contains(string(user), "never-public") ||
		!strings.Contains(string(user), "分镜检查") || !strings.Contains(string(user), "检查时长") ||
		!strings.Contains(string(user), `"fileCount":2`) || !strings.Contains(string(user), `"fail":1`) {
		t.Fatalf("unexpected user replay: %s, %v", user, err)
	}
	admin, err := json.Marshal(cloudAgentSkillEventViews(events, true))
	after, _ := json.Marshal(events)
	if err != nil || strings.Contains(string(admin), "never-public") || !strings.Contains(string(admin), "private-envelope") || string(before) != string(after) {
		t.Fatalf("invalid admin view or mutated journal: %s, %v", admin, err)
	}
}

func TestCloudAgentSkillEvaluationManualAndTaskSelection(t *testing.T) {
	s, ids, state := skillFeedbackFixture(t, map[string]map[string]string{"镜头分镜": nil, "镜头包装": nil})
	state.Request.Prompt = "为商品设计包装"
	pool, err := s.cloudAgentSkillPoolForSearch("user", &state)
	if err != nil {
		t.Fatal(err)
	}
	result, err := cloudAgentSearchSkills(pool, "镜头", 1)
	if err != nil {
		t.Fatal(err)
	}
	matches := result["matches"].([]map[string]any)
	if len(matches) != 1 || matches[0]["skillId"] != ids["镜头包装"] {
		t.Fatalf("unexpected result %+v", matches)
	}
	id := ids["镜头包装"]
	read := skillFeedbackCall(id, cloudAgentSkillEntryPath)
	if _, err := cloudAgentReadToolCached(s.repo, "user", &state, read, s); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SetSkillAgentMode("user", id, "manual"); err != nil {
		t.Fatal(err)
	}
	if _, err := cloudAgentReadToolCached(s.repo, "user", &state, read, s); err == nil {
		t.Fatal("revoked automatic read returned cached content")
	}
	if available, err := s.cloudAgentSkillPoolForSearch("user", &state); err != nil || len(available) != 1 || available[0].ID == id {
		t.Fatalf("manual skill remained discoverable: %+v %v", available, err)
	}
	pinned, err := s.cloudAgentBuildSkillPool("user", "", []string{id})
	if err != nil {
		t.Fatal(err)
	}
	state.SkillVersions, state.Skills = pinned.Versions, pinned.Pinned
	if _, err := s.cloudAgentSkillForRead("user", &state, id); err != nil {
		t.Fatal(err)
	}
}

// The controlled channel extracts the declared output fields from each actual
// input. Pass/fail is computed by the caller from a fixed sample, not supplied
// by the channel. This checks selection, versions and cost, not artistic merit.
func TestCloudAgentSkillEvaluationControlledComparison(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	t.Setenv("REDIS_URL", "")
	const prompt = "商品分镜，主体为杯子，镜头时长为4秒。"
	base, db, _ := agentMediaFixture(t)
	skillAdministratorFixture(t, db, "user")
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		var request struct {
			Model    string           `json:"model"`
			Messages []map[string]any `json:"messages"`
		}
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Error(err)
			w.WriteHeader(400)
			return
		}
		body, _ := json.Marshal(request.Messages)
		text := string(body)
		if request.Model != "text-test" || !strings.Contains(text, prompt) {
			t.Error("sample or model changed")
		}
		sample := map[string]any{}
		if strings.Contains(text, "字段 subject") {
			sample["subject"] = "杯子"
		}
		if strings.Contains(text, "字段 duration") {
			sample["duration"] = 4
		}
		raw, _ := json.Marshal(sample)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{"message": map[string]any{"content": string(raw)}}}, "usage": map[string]int{"prompt_tokens": 20, "completion_tokens": 9, "total_tokens": 29}})
	}))
	defer upstream.Close()
	if err := db.Model(&model.ModelChannel{}).Where("id = ?", "channel").Updates(map[string]any{"base_url": upstream.URL, "api_key": "test-only"}).Error; err != nil {
		t.Fatal(err)
	}
	s := New(base.repo, base.dataDir)
	s.disablePiRuntime = true
	defer s.Close()
	method := SkillMutationRequest{SkillName: "商品镜头字段", Description: "统一商品分镜结构", Tag: "drama", Instruction: "# 方法\n字段 subject\n禁止文字", IsPrivate: true}
	a, err := s.CreateSkill("user", method)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.SetSkillAgentMode("user", a.SkillID, "manual"); err != nil {
		t.Fatal(err)
	}
	run := func(label string, selected []string, wantFields int) []AgentSkillEvaluation {
		t.Helper()
		pool, err := s.cloudAgentBuildSkillPool("user", prompt, selected)
		if err != nil {
			t.Fatal(err)
		}
		if len(selected) == 0 && pool.Versions[a.SkillID] != "" {
			t.Fatal("disabled method was discovered")
		}
		state := cloudAgentRuntime{Step: 1, Skills: pool.Pinned, SkillVersions: pool.Versions}
		state.Request.Prompt = prompt
		input := prompt
		for index, id := range selected {
			call := skillFeedbackCall(id, cloudAgentSkillEntryPath)
			call.ID = fmt.Sprintf("read-%d", index)
			page, err := cloudAgentReadToolCached(s.repo, "user", &state, call, s)
			if err != nil {
				t.Fatal(err)
			}
			input += "\n" + stringField(page.(map[string]any), "content")
			cloudAgentToolResult(label, &state, call, page, nil)
		}
		req := creationTextRequest()
		req.Prompt = input
		req.Input["prompt"] = input
		req.Input["textOptions"] = map[string]any{"stream": false, "maxOutputTokens": 256}
		req.admission = &taskAdmission{ID: newID(), MaxCharge: 100}
		task, err := s.CreateTask("user", req)
		if err != nil {
			t.Fatal(err)
		}
		if err = s.ProcessNextTask(); err != nil {
			t.Fatal(err)
		}
		stored, order, err := s.repo.TaskWithBillingForUser("user", task.ID)
		if err != nil || order == nil || order.AmountMicrocredits != 100 || stored.Status != model.TaskStatusSucceeded {
			t.Fatalf("case %s task or order: %v", label, err)
		}
		var output struct {
			Text string `json:"text"`
		}
		var fields map[string]any
		if json.Unmarshal([]byte(stored.ResultJSON), &output) != nil || json.Unmarshal([]byte(output.Text), &fields) != nil {
			t.Fatalf("%s missing structured result", label)
		}
		if len(fields) != wantFields || wantFields > 0 && fields["subject"] != "杯子" || wantFields > 1 && intValue(fields["duration"]) != 4 {
			t.Fatalf("case %s did not use the selected version: %v", label, fields)
		}
		result, _ := aggregateAgentSkillSamples(cloudAgentSkillSamples(state.Events), nil, true)
		t.Logf("controlled sample %s fields=%d/2 order=%d", label, len(fields), order.AmountMicrocredits)
		return result
	}
	if got := run("off", nil, 0); len(got) != 0 {
		t.Fatal("off control counted as a use")
	}
	if got := run("first", []string{a.SkillID}, 1); len(got) != 1 || got[0].VersionID != a.VersionID {
		t.Fatalf("first version: %+v", got)
	}
	method.Instruction += "\n字段 duration"
	b, err := s.UpdateSkill("user", a.SkillID, method)
	if err != nil || a.VersionID == b.VersionID {
		t.Fatalf("version update failed: %v", err)
	}
	if got := run("second", []string{b.SkillID}, 2); len(got) != 1 || got[0].VersionID != b.VersionID {
		t.Fatalf("second version: %+v", got)
	}
	method.SkillName, method.Instruction = "加注文字", "# 参考\n必须添加文字"
	conflict, err := s.CreateSkill("user", method)
	if err != nil {
		t.Fatal(err)
	}
	got := run("conflicting", []string{b.SkillID, conflict.SkillID}, 2)
	if calls.Load() != 4 || len(got) != 2 {
		t.Fatalf("unexpected test calls=%d groups=%d", calls.Load(), len(got))
	}
	for _, entry := range got {
		if !slices.Contains(entry.Flags, "conflict") || entry.SharedRuns != 1 || entry.CostKnown || entry.UsageKnown {
			t.Fatalf("contradictory rules or shared billing lost: %+v", entry)
		}
	}
}

func cloudAgentUsageEvent(runID, kind, tool string, payload map[string]any) CloudAgentEvent {
	return CloudAgentEvent{RunID: runID, Type: kind, Payload: payload}
}

func TestCloudAgentSkillUsageAggregatesLoadSearchAndReads(t *testing.T) {
	events := []CloudAgentEvent{
		cloudAgentUsageEvent("run-1", "tool_completed", "skills_load", map[string]any{
			"toolName": "skills_load",
			"skillIds": []any{"s1", "s2"},
		}),
		cloudAgentUsageEvent("run-1", "tool_completed", "skill_search", map[string]any{
			"toolName": "skill_search",
			"result": map[string]any{"matches": []any{
				map[string]any{"skillId": "s1", "path": "SKILL.md", "score": 3},
			}},
		}),
		cloudAgentUsageEvent("run-1", "tool_completed", "skill_read_file", map[string]any{
			"toolName": "skill_read_file", "skillId": "s1", "skillName": "短剧手册", "path": "SKILL.md",
		}),
		cloudAgentUsageEvent("run-1", "tool_completed", "skill_read_file", map[string]any{
			"toolName": "skill_read_file", "skillId": "s1", "skillName": "短剧手册", "path": "cards/ssqr-twist-ending.md",
		}),
		cloudAgentUsageEvent("run-2", "tool_completed", "skills_load", map[string]any{
			"toolName": "skills_load",
			"skillIds": []any{"s1"},
		}),
	}

	usage := cloudAgentSkillUsageFromEvents(events)

	if usage.ScannedRuns != 2 {
		t.Fatalf("scannedRuns = %d, want 2", usage.ScannedRuns)
	}
	if usage.SearchCalls != 1 {
		t.Fatalf("searchCalls = %d, want 1", usage.SearchCalls)
	}
	if len(usage.Skills) != 2 {
		t.Fatalf("skills = %d, want 2", len(usage.Skills))
	}
	// s1 has more runs enabled, so it sorts first.
	first := usage.Skills[0]
	if first.SkillID != "s1" {
		t.Fatalf("first skill = %s, want s1", first.SkillID)
	}
	if first.SkillName != "短剧手册" {
		t.Fatalf("skillName = %q, want 短剧手册", first.SkillName)
	}
	if first.RunsEnabled != 2 || first.SearchHits != 1 || first.ReadCalls != 2 {
		t.Fatalf("s1 counters = %+v", first)
	}
	if first.EntryReads != 1 || first.CardReads != 1 {
		t.Fatalf("s1 entry/card reads = %d/%d, want 1/1", first.EntryReads, first.CardReads)
	}
	if len(first.TopCards) != 1 || first.TopCards[0].Path != "cards/ssqr-twist-ending.md" {
		t.Fatalf("s1 topCards = %+v", first.TopCards)
	}
	if usage.Skills[1].RunsEnabled != 1 {
		t.Fatalf("s2 runsEnabled = %d, want 1", usage.Skills[1].RunsEnabled)
	}
}

func TestCloudAgentSkillUsageSeparatesEntryAndCardReads(t *testing.T) {
	events := []CloudAgentEvent{
		cloudAgentUsageEvent("run-1", "tool_completed", "skill_read_file", map[string]any{
			"toolName": "skill_read_file", "skillId": "s1", "path": cloudAgentSkillEntryPath,
		}),
		cloudAgentUsageEvent("run-1", "tool_completed", "skill_read_file", map[string]any{
			"toolName": "skill_read_file", "skillId": "s1", "path": "",
		}),
		cloudAgentUsageEvent("run-1", "tool_completed", "skill_read_file", map[string]any{
			"toolName": "skill_read_file", "skillId": "s1", "path": "cards/a.md",
		}),
	}
	usage := cloudAgentSkillUsageFromEvents(events)
	if len(usage.Skills) != 1 {
		t.Fatalf("skills = %d, want 1", len(usage.Skills))
	}
	got := usage.Skills[0]
	if got.EntryReads != 2 {
		t.Fatalf("entryReads = %d, want 2 (SKILL.md plus directory listing)", got.EntryReads)
	}
	if got.CardReads != 1 || got.ReadCalls != 3 {
		t.Fatalf("cardReads/readCalls = %d/%d, want 1/3", got.CardReads, got.ReadCalls)
	}
}

func TestCloudAgentSkillUsageCountsReadFailures(t *testing.T) {
	events := []CloudAgentEvent{
		cloudAgentUsageEvent("run-1", "tool_failed", "skill_read_file", map[string]any{
			"toolName": "skill_read_file", "skillId": "s1", "path": "cards/missing.md",
		}),
		cloudAgentUsageEvent("run-1", "tool_completed", "skill_read_file", map[string]any{
			"toolName": "skill_read_file", "skillId": "s1", "path": "cards/a.md",
		}),
	}
	usage := cloudAgentSkillUsageFromEvents(events)
	got := usage.Skills[0]
	if got.ReadFailures != 1 {
		t.Fatalf("readFailures = %d, want 1", got.ReadFailures)
	}
	if got.ReadCalls != 1 || got.CardReads != 1 {
		t.Fatalf("readCalls/cardReads = %d/%d, want 1/1", got.ReadCalls, got.CardReads)
	}
	if len(got.TopCards) != 1 || got.TopCards[0].Path != "cards/a.md" {
		t.Fatalf("topCards must only count successful reads, got %+v", got.TopCards)
	}
}

func TestCloudAgentSkillUsageTopCardsCappedAndOrdered(t *testing.T) {
	// Six distinct cards with strictly decreasing counts, so the cap has an
	// unambiguous coldest card to drop.
	counts := []struct {
		path  string
		count int
	}{
		{"cards/a.md", 6},
		{"cards/b.md", 5},
		{"cards/c.md", 4},
		{"cards/d.md", 3},
		{"cards/e.md", 2},
		{"cards/f.md", 1},
	}
	var events []CloudAgentEvent
	total := 0
	for _, card := range counts {
		for i := 0; i < card.count; i++ {
			events = append(events, cloudAgentUsageEvent("run-1", "tool_completed", "skill_read_file", map[string]any{
				"toolName": "skill_read_file", "skillId": "s1", "path": card.path,
			}))
		}
		total += card.count
	}
	usage := cloudAgentSkillUsageFromEvents(events)
	got := usage.Skills[0]
	if got.CardReads != total {
		t.Fatalf("cardReads = %d, want %d", got.CardReads, total)
	}
	if len(got.TopCards) != cloudAgentSkillUsageTopCards {
		t.Fatalf("topCards = %d, want cap %d", len(got.TopCards), cloudAgentSkillUsageTopCards)
	}
	// The cap keeps the hottest cards, so the lowest-count card is dropped.
	for _, card := range got.TopCards {
		if card.Path == "cards/f.md" {
			t.Fatalf("topCards kept the coldest card: %+v", got.TopCards)
		}
	}
	if got.TopCards[0].Path != "cards/a.md" {
		t.Fatalf("topCards[0] = %s, want the hottest card", got.TopCards[0].Path)
	}
	for i := 1; i < len(got.TopCards); i++ {
		if got.TopCards[i-1].Count < got.TopCards[i].Count {
			t.Fatalf("topCards not ordered by count desc: %+v", got.TopCards)
		}
	}
}

func TestCloudAgentSkillUsageIgnoresNonSkillToolsAndPayloads(t *testing.T) {
	events := []CloudAgentEvent{
		cloudAgentUsageEvent("run-1", "tool_completed", "canvas_get_state", map[string]any{
			"toolName": "canvas_get_state", "result": map[string]any{"nodes": []any{}},
		}),
		cloudAgentUsageEvent("run-1", "reasoning_message", "reasoning", map[string]any{"text": "skill_search skill_read_file"}),
		cloudAgentUsageEvent("run-1", "tool_completed", "skill_read_file", map[string]any{
			"toolName": "skill_read_file", "path": "cards/orphan.md",
		}),
		cloudAgentUsageEvent("run-1", "tool_completed", "skill_search", map[string]any{
			"toolName": "skill_search", "result": map[string]any{"matches": []any{
				map[string]any{"skillId": "", "path": "SKILL.md"},
				"not-an-object",
			}},
		}),
	}
	usage := cloudAgentSkillUsageFromEvents(events)
	if len(usage.Skills) != 0 {
		t.Fatalf("skills = %d, want 0 (reads without skillId are not attributable)", len(usage.Skills))
	}
	// The search round itself is still counted even though nothing matched.
	if usage.SearchCalls != 1 {
		t.Fatalf("searchCalls = %d, want 1", usage.SearchCalls)
	}
	if usage.ScannedRuns != 1 {
		t.Fatalf("scannedRuns = %d, want 1 when skill_search was used", usage.ScannedRuns)
	}
}

func TestCloudAgentSkillUsageEmptyJournal(t *testing.T) {
	usage := cloudAgentSkillUsageFromEvents(nil)
	if usage == nil {
		t.Fatal("usage must never be nil")
	}
	if len(usage.Skills) != 0 || usage.ScannedRuns != 0 || usage.SearchCalls != 0 {
		t.Fatalf("empty usage = %+v", usage)
	}
}

func TestCloudAgentSkillUsageSkillsLoadWithoutIDsFallsBackToRunCount(t *testing.T) {
	// Journal rows written before the skillIds field existed still count the run.
	events := []CloudAgentEvent{
		cloudAgentUsageEvent("run-1", "tool_completed", "skills_load", map[string]any{
			"toolName": "skills_load", "text": "已启用 3 个技能，正文将按需读取",
		}),
		cloudAgentUsageEvent("run-1", "tool_completed", "skill_read_file", map[string]any{
			"toolName": "skill_read_file", "skillId": "s1", "path": "cards/a.md",
		}),
	}
	usage := cloudAgentSkillUsageFromEvents(events)
	if usage.ScannedRuns != 1 {
		t.Fatalf("scannedRuns = %d, want 1", usage.ScannedRuns)
	}
	if len(usage.Skills) != 1 || usage.Skills[0].RunsEnabled != 0 {
		t.Fatalf("skills = %+v, want s1 with runsEnabled 0", usage.Skills)
	}
}

func TestCloudAgentSkillUsageReadsOnlyOwnJournalAndRejectsCorruptReceipts(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	skillAdministratorFixture(t, db, "user")
	for _, item := range []struct {
		id, userID, skillID string
	}{
		{"own-usage-run", "user", "own-skill"},
		{"foreign-usage-run", "other", "foreign-skill"},
	} {
		if err := db.Create(&model.CloudAgentExecution{ID: item.id, UserID: item.userID, Status: "completed", CreatedAt: time.Now()}).Error; err != nil {
			t.Fatal(err)
		}
		body := `{"runId":"` + item.id + `","type":"tool_completed","payload":{"toolName":"skills_load","skillIds":["` + item.skillID + `"]}}`
		if err := db.Create(&model.CloudAgentEventRecord{RunID: item.id, UserID: item.userID, Sequence: 1, EventJSON: body}).Error; err != nil {
			t.Fatal(err)
		}
	}
	usage, err := s.CloudAgentSkillUsage("user")
	if err != nil {
		t.Fatal(err)
	}
	if usage.ScannedRuns != 1 || len(usage.Skills) != 1 || usage.Skills[0].SkillID != "own-skill" {
		t.Fatalf("cross-user journal leaked or own skill missing: %+v", usage)
	}
	if err := db.Model(&model.CloudAgentEventRecord{}).Where("run_id = ?", "own-usage-run").Update("event_json", "{").Error; err != nil {
		t.Fatal(err)
	}
	if _, err := s.CloudAgentSkillUsage("user"); err == nil {
		t.Fatal("corrupt receipt must not produce incomplete success metrics")
	}
}
