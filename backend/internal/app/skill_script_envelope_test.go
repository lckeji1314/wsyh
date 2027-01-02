package app

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/model"
	"yingce/backend/internal/skillsandbox"
)

func TestSkillScriptRequiresEntryReadForTheSelectedVersion(t *testing.T) {
	state := cloudAgentRuntime{SkillVersions: map[string]string{"director": "v1"}}
	directory := cloudAgentCall{ID: "list"}
	directory.Function.Name, directory.Function.Arguments = agenttool.SkillReadFile, `{"skillId":"director","path":""}`
	before := cloudAgentReadCacheKeyForState(nil, "user", &state, directory)
	args := agenttool.SkillReadArgs{SkillID: "director", Path: cloudAgentSkillEntryPath}
	doc := map[string]any{"version": "v1", "skillId": "director", "path": "SKILL.md", "content": "检查时使用 h3_lint.py"}
	state.recordSkillEntryRead(agenttool.SkillReadArgs{SkillID: "director"}, doc)
	state.recordSkillEntryRead(args, map[string]any{"cacheReplay": true})
	state.recordSkillEntryRead(args, map[string]any{"version": "old", "skillId": "director", "path": "SKILL.md", "content": "旧版本"})
	if skillScriptSelected(&state, "director") {
		t.Fatal("a catalog match, stale document or cache placeholder cannot authorize a script")
	}
	state.recordSkillEntryRead(args, doc)
	if !skillScriptSelected(&state, "director") || before == cloudAgentReadCacheKeyForState(nil, "user", &state, directory) {
		t.Fatal("entry read must refresh the candidate list without requiring a pinned skill")
	}
	if cloudAgentSkillCanUse(&state, "director", model.UserSkillAgentModeManual) {
		t.Fatal("reading a document cannot override a manual-only preference")
	}
	state.Skills = []cloudAgentSkill{{ID: "director", Version: "v1"}}
	if !cloudAgentSkillCanUse(&state, "director", model.UserSkillAgentModeManual) {
		t.Fatal("explicitly pinned version should remain usable")
	}
	state.SkillVersions["director"] = "v2"
	if skillScriptSelected(&state, "director") || state.validateScriptCheckpoint() == nil {
		t.Fatal("stale read evidence survived a version change")
	}
}

func agentScriptTestCall(t *testing.T, requestID, text string) (cloudAgentCall, skillScriptArgs) {
	t.Helper()
	call := cloudAgentCall{ID: requestID}
	call.Function.Name = agenttool.SkillScript
	call.Function.Arguments = `{"skillId":"director","scriptId":"lint","purpose":"检查分镜","input":{"schemaVersion":"1","type":"h3_lint","requestId":"` + requestID + `","params":{},"documents":[{"content":"` + text + `"}]}}`
	args, err := parseSkillScript(call)
	if err != nil {
		t.Fatal(err)
	}
	return call, args
}

func TestSkillScriptCheckLimitsAcrossCheckpoints(t *testing.T) {
	state := cloudAgentRuntime{}
	for index, draft := range []string{"原稿", "修正一", "修正二"} {
		call, args := agentScriptTestCall(t, "request", draft)
		if err := state.allowScriptCheck(args); err != nil {
			t.Fatalf("round %d: %v", index, err)
		}
		out := skillsandbox.EnvelopeOutput{Status: "failed"}
		for range 3 - index {
			out.Issues = append(out.Issues, skillsandbox.EnvelopeIssue{Code: "H2", Severity: "error", Message: "补齐切点"})
		}
		receipt := skillScriptBusinessReceipt(out)
		state.recordScriptCheck(call, &out, receipt)
		if receipt["remainingChecks"] != 2-index || receipt["recheckAllowed"] != (index < 2) {
			t.Fatalf("unexpected retry budget: %#v", receipt)
		}
		raw, err := cloudAgentCheckpointJSON(&state)
		if err != nil {
			t.Fatal(err)
		}
		var restored cloudAgentRuntime
		if err := json.Unmarshal(raw, &restored); err != nil || restored.validateScriptCheckpoint() != nil {
			t.Fatalf("invalid saved check: %v", err)
		}
		state = restored
		_, repeated := agentScriptTestCall(t, "changed-id", "原稿")
		if state.allowScriptCheck(repeated) == nil {
			t.Fatal("changing only requestId should not allow replay")
		}
	}
	_, extra := agentScriptTestCall(t, "extra", "修正三")
	if state.allowScriptCheck(extra) == nil {
		t.Fatal("unexpected fourth attempt")
	}
}

func TestSkillScriptCheckStopsOnRepeatedFindingsOrUncertainResult(t *testing.T) {
	first, _ := agentScriptTestCall(t, "first", "第一稿")
	second, args := agentScriptTestCall(t, "second", "第二稿")
	for _, outcome := range []string{"failed", "ok", "error", "unknown"} {
		t.Run(outcome, func(t *testing.T) {
			state := cloudAgentRuntime{PiModelTaskID: "first-step"}
			out := &skillsandbox.EnvelopeOutput{Status: "failed", Issues: []skillsandbox.EnvelopeIssue{{Severity: "error", Code: "H2", Message: "补齐切点"}}}
			state.recordScriptCheck(first, out, map[string]any{})
			if state.allowScriptCheck(args) == nil {
				t.Fatal("a speculative second check in the same model response must not run")
			}
			state.PiModelTaskID = "second-step"
			out.Status = outcome
			if outcome == "unknown" {
				out = nil
			}
			receipt := map[string]any{}
			state.recordScriptCheck(second, out, receipt)
			if receipt["recheckAllowed"] != false || receipt["remainingChecks"] != 0 {
				t.Fatalf("must stop after %s: %#v", outcome, receipt)
			}
		})
	}
}

func TestSkillScriptAutoClaimCannotBeUserApproval(t *testing.T) {
	call, _ := agentScriptTestCall(t, "lint-1", "分镜")
	state := cloudAgentRuntime{
		Request: CloudAgentRequest{PermissionMode: "auto", SkillsEnabled: true, SkillSandboxEnabled: true},
		Calls:   []cloudAgentCall{call}, SkillVersions: map[string]string{"director": "v1"},
		SkillEntryReads: map[string]string{"director": "v1"},
		AutoScriptClaim: &cloudAgentApproval{ID: "skill_auto-one", ScriptClaimed: true, Call: call, CallHash: cloudAgentApprovalCallHash(call),
			Preview: cloudAgentApprovalPreview{SkillScript: &skillScriptCard{SkillID: "director", VersionID: "v1", Confirmation: strings.Repeat("1", 64)}}},
	}
	run := &model.CloudAgentExecution{ID: "run", Status: "running"}
	if err := state.validateScriptCheckpoint(); err != nil || cloudAgentApprovedCallPending(run, &state, "") || cloudAgentPiCanStartTool(run, &state) {
		t.Fatalf("auto claim should fence a duplicate call without triggering approval follow-up: %v", err)
	}
	state.Request.PermissionMode = "request_approval"
	if state.validateScriptCheckpoint() == nil {
		t.Fatal("an auto claim should not be valid for an interactive approval")
	}
}

func TestSkillScriptDecisionOnlyAllowsRejectWhilePaused(t *testing.T) {
	const decision = `{"runId":"run","approvalId":"one","decision":"approve"}`
	var req SkillScriptRequest
	if err := json.Unmarshal([]byte(decision), &req); err != nil || req.RunID != "run" || req.ApprovalID != "one" || req.Decision != "approve" {
		t.Fatalf("approval request failed: %+v %v", req, err)
	}
	t.Setenv("CANVAS_SKILL_PYTHON_ENABLED", "true")
	s, admin := skillGovernanceFixture(t)
	if result, err := s.RunSkillScript(t.Context(), admin.ID, req); err == nil || result != nil {
		t.Fatal("legacy approval accepted")
	}
	before := defaultFeatureAvailability()
	before.SkillScriptEnabled = true
	saveAdmissionFeatures(t, s, before)
	stored, err := s.AdminFeatureAvailability(admin)
	if err != nil || stored.SkillScriptEnabled {
		t.Fatalf("old setting revived: %v", err)
	}
	updated, err := s.UpdateFeatureAvailability(admin, before)
	if err != nil || updated.SkillScriptEnabled || updated.ShortDramaEnabled != before.ShortDramaEnabled {
		t.Fatalf("feature lock changed other settings: %v", err)
	}
	if enabled, err := before.Enabled("skillScript"); err != nil || enabled {
		t.Fatalf("unfiltered feature: %v", err)
	}
	for _, field := range []string{`"confirmation":"client"`, `"decision":"reject"`, `"Decision":"reject"`, `"source":"inline"`} {
		if json.Unmarshal([]byte(decision[:len(decision)-1]+","+field+"}"), &req) == nil {
			t.Errorf("accepted client field %s", field)
		}
	}

	call := cloudAgentCall{ID: "call"}
	call.Function.Name, call.Function.Arguments = agenttool.SkillScript, `{"scriptId":"selected"}`
	card := &skillScriptCard{Expires: time.Now().Add(time.Minute).Unix(), Confirmation: strings.Repeat("a", 64)}
	approval := cloudAgentApproval{ID: "one", Call: call, CallHash: cloudAgentApprovalCallHash(call), Preview: cloudAgentApprovalPreview{SkillScript: card}}
	if err := validateSkillScriptDecision(&approval, "approve", true); err == nil {
		t.Fatal("a valid legacy approval must not restart a paused script")
	}
	if err := validateSkillScriptDecision(&approval, "reject", true); err != nil {
		t.Fatal(err)
	}
	if validateSkillScriptDecision(&approval, "approve", false) == nil {
		t.Error("generic approvals must not grant script execution")
	}
	if err := validateSkillScriptDecision(&approval, "reject", false); err != nil {
		t.Fatalf("generic rejection should remain possible: %v", err)
	}
	for name, change := range map[string]func(*cloudAgentApproval){
		"claimed":    func(a *cloudAgentApproval) { a.ScriptClaimed = true },
		"expired":    func(a *cloudAgentApproval) { a.Preview.SkillScript.Expires = 1 },
		"unbound":    func(a *cloudAgentApproval) { a.Preview.SkillScript.Confirmation = "" },
		"updated":    func(a *cloudAgentApproval) { a.Call.Function.Arguments = `{"scriptId":"other"}` },
		"other tool": func(a *cloudAgentApproval) { a.Call.Function.Name = agenttool.SkillReadFile },
	} {
		changed, copyCard := approval, *card
		changed.Preview.SkillScript = &copyCard
		change(&changed)
		if validateSkillScriptDecision(&changed, "approve", true) == nil {
			t.Errorf("accepted %s approval", name)
		}
	}
}

func TestSkillScriptApprovalCardPublicFields(t *testing.T) {
	card := skillScriptCard{
		SkillID: "director", VersionID: "version", Path: "scripts/h3_lint.py",
		SHA256: "checksum", Adapter: "h3_lint", ResourcesDigest: "resources", Confirmation: "only-server",
		Purpose: "校验", InputJSON: `{"params":{"duration":10}}`, Expires: 99,
	}
	stored := card
	for _, admin := range []bool{false, true} {
		preview := cloudAgentApprovalPreviewFor(cloudAgentApprovalPreview{SkillScript: &stored}, admin)
		raw, err := json.Marshal(preview.SkillScript)
		if err != nil {
			t.Fatal(err)
		}
		var fields map[string]any
		if err := json.Unmarshal(raw, &fields); err != nil {
			t.Fatal(err)
		}
		if fields["purpose"] != card.Purpose || fields["inputJson"] != card.InputJSON || fields["expires"] != float64(99) {
			t.Fatalf("approval omitted business fields: %s", raw)
		}
		if _, ok := fields["confirmation"]; ok || !admin && len(fields) != 3 {
			t.Errorf("unexpected fields in approval, admin=%t: %s", admin, raw)
		}
		if admin && (fields["path"] != card.Path || fields["sha256"] != card.SHA256 || fields["versionId"] != card.VersionID) {
			t.Errorf("admin lost audit details: %s", raw)
		}
		if stored != card {
			t.Fatal("projecting the card changed the server-side approval")
		}
	}
}

func TestSkillScriptReceiptBindsRequestAndCapsFindings(t *testing.T) {
	card := &skillScriptCard{InputJSON: `{"schemaVersion":"1","type":"h3_lint","requestId":"run-1","params":{}}`}
	approval := &cloudAgentApproval{Preview: cloudAgentApprovalPreview{SkillScript: card}}
	const finding = `{"severity":"error","code":"H2","message":"缺少切点","location":"3"}`
	raw := `{"schemaVersion":"1","type":"h3_lint","requestId":"run-1","status":"failed","metrics":{"fail":21},"data":{"shot":3},"issues":[` +
		strings.Repeat(finding+",", 20) + `{"severity":"error","code":"H4","message":"最后一项"}]}`
	for _, invalid := range []string{strings.Replace(raw, "run-1", "run-2", 1), strings.Replace(raw, "h3_lint", "other", 1)} {
		if _, ok := skillScriptEnvelopeOutput(approval, []byte(invalid)); ok {
			t.Error("accepted receipt from a different request")
		}
	}
	out, ok := skillScriptEnvelopeOutput(approval, []byte(raw))
	if !ok || out.Status != "failed" || len(out.Issues) != 21 {
		t.Fatalf("expected a completed check with findings, got %+v", out)
	}
	receipt := skillScriptBusinessReceipt(out)
	receipt["tool"] = agenttool.SkillScript
	content, err := json.Marshal(receipt)
	if err != nil {
		t.Fatal(err)
	}
	if receipt["issueCount"] != 21 || strings.Count(string(content), "缺少切点") != 20 || strings.Contains(string(content), "最后一项") {
		t.Fatalf("receipt did not preserve the count and bound the results: %s", content)
	}
	state := &cloudAgentRuntime{Calls: []cloudAgentCall{{ID: "call"}}, CallIndex: 1}
	state.Calls[0].Function.Name = agenttool.SkillScript
	state.Canonical.Messages = []map[string]any{{"role": "tool", "tool_call_id": "call", "content": string(content)}}
	prompt := cloudAgentApprovalResumePrompt(state)
	for _, want := range []string{"技能脚本执行已暂停", "failed", "H2", "缺少切点", `"fail":21`, `"shot":3`} {
		if !strings.Contains(prompt, want) {
			t.Errorf("resume prompt lost %q: %s", want, prompt)
		}
	}
}

func TestSkillScriptReceiptExcludesInternalData(t *testing.T) {
	out := skillsandbox.EnvelopeOutput{
		Status:  "warning",
		Issues:  []skillsandbox.EnvelopeIssue{{Code: "H2", Severity: "warning", Message: "scripts/hidden.py", Location: "/tmp/input.md"}},
		Metrics: json.RawMessage(`{"fail":1}`),
		Data:    json.RawMessage(`{"items":[{"approval":"untrusted"}]}`),
	}
	receipt := skillScriptBusinessReceipt(out)
	raw, err := json.Marshal(receipt)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), "H2") || receipt["metrics"] == nil || receipt["data"] != nil ||
		strings.Contains(string(raw), "hidden.py") || strings.Contains(string(raw), "input.md") {
		t.Errorf("unexpected public receipt: %s", raw)
	}
	out.Status = "error"
	out.Error = &skillsandbox.EnvelopeError{Code: "E_INPUT", Message: "/tmp/private"}
	if receipt := skillScriptBusinessReceipt(out); receipt["issues"] != nil || receipt["metrics"] != nil || receipt["data"] != nil {
		t.Errorf("script error published partial results: %+v", receipt)
	}
	if strings.Contains(skillScriptEnvelopeErrorText(out.Error), "private") {
		t.Fatal("script error exposed an internal path")
	}
}
