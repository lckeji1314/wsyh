package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"yingce/backend/internal/model"
)

func TestCloudAgentPlanUpdateAndPending(t *testing.T) {
	state := &cloudAgentRuntime{}
	call := cloudAgentCall{ID: "plan-1"}
	call.Function.Name = "plan_update"
	call.Function.Arguments = `{"items":[{"id":"1","title":"生成镜头1","status":"doing"},{"id":"2","title":"生成镜头2","status":"pending"}]}`
	result, err := cloudAgentApplyPlanUpdate(state, call)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := result.(map[string]any)
	pending, _ := body["pendingTitles"].([]string)
	if len(state.Plan) != 2 || len(pending) != 2 || pending[0] != "生成镜头1" {
		t.Fatalf("plan not applied: %+v pending=%v", state.Plan, pending)
	}
	if preview, ok := cloudAgentPlanApprovalPreview(call); !ok || preview.Kind != "plan" || len(preview.Items) != 2 {
		t.Fatalf("first-plan approval preview missing: %+v ok=%v", preview, ok)
	}
}

func TestCloudAgentPlanRequiresFirstApprovalOnlyInRequestApproval(t *testing.T) {
	call := cloudAgentCall{ID: "plan-1"}
	call.Function.Name = "plan_update"
	call.Function.Arguments = `{"items":[{"id":"1","title":"生成镜头1","status":"pending"},{"id":"2","title":"生成镜头2","status":"pending"}]}`
	auto := &cloudAgentRuntime{Request: CloudAgentRequest{PermissionMode: "auto"}}
	if cloudAgentPlanRequiresFirstApproval(auto, call) {
		t.Fatal("auto 模式不应为首次清单弹审批")
	}
	readOnly := &cloudAgentRuntime{Request: CloudAgentRequest{PermissionMode: "read_only"}}
	if cloudAgentPlanRequiresFirstApproval(readOnly, call) {
		t.Fatal("只读模式不应为首次清单弹审批")
	}
	need := &cloudAgentRuntime{Request: CloudAgentRequest{PermissionMode: "request_approval"}}
	if !cloudAgentPlanRequiresFirstApproval(need, call) {
		t.Fatal("request_approval 首次 ≥2 项清单应当弹审批")
	}
	need.Plan = []cloudAgentPlanItem{{ID: "1", Title: "已有", Status: "doing"}}
	if cloudAgentPlanRequiresFirstApproval(need, call) {
		t.Fatal("清单已存在时不应再弹首次审批")
	}
}

func TestCloudAgentInheritedPlanReachesFirstModelRequest(t *testing.T) {
	s, db, root := reliableAgentRoot(t)
	run, state := agentInterjectionState(t, s, root.ID)
	state.Plan = []cloudAgentPlanItem{{ID: "1", Title: "生成镜头2视频", Status: "doing"}}
	state.PlanRevision = 7
	state.ConfirmationRounds = 1
	state.ConfirmationFingerprints = []string{strings.Repeat("a", 64)}
	state.PendingConfirmationFingerprint = state.ConfirmationFingerprints[0]
	if err := cloudAgentSave(run, &state); err != nil {
		t.Fatal(err)
	}
	if err := db.Save(run).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", root.ID).Updates(map[string]any{
		"status": model.TaskStatusSucceeded, "result_json": `{"text":"先停在这里"}`,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.CloudAgentExecution{}).Where("id = ?", root.ID).Update("status", "completed").Error; err != nil {
		t.Fatal(err)
	}
	next := agentTestRequest()
	next.IdempotencyKey = "agent-plan-inherit-key"
	next.Prompt = "继续做镜头2"
	child, err := s.CreateCloudAgentRun("user", next, root.ID)
	if err != nil {
		t.Fatal(err)
	}
	var task model.Task
	if err := db.First(&task, "id = ?", child.ID).Error; err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(task.InputJSON, "plan_state") || !strings.Contains(task.InputJSON, "生成镜头2视频") {
		t.Fatalf("继承清单没有进入第一拍模型请求: %s", task.InputJSON)
	}
	_, childState := agentInterjectionState(t, s, child.ID)
	if strings.Contains(childState.Canonical.SystemPrompt, "本轮待办清单") {
		t.Fatal("运行态系统提示不应长期钉死上一轮的清单快照，后续应按当前 Plan 重拼")
	}
	if childState.PlanRevision != 7 || len(childState.Plan) != 1 || childState.Plan[0].Title != "生成镜头2视频" {
		t.Fatalf("运行态没有继承清单: %+v", childState.Plan)
	}
	if childState.ConfirmationRounds != 1 {
		t.Fatalf("运行态没有继承确认轮次: %d", childState.ConfirmationRounds)
	}
	wired := cloudAgentCanonicalWithPlan(&childState)
	if strings.Contains(wired.SystemPrompt, "生成镜头2视频") || strings.Contains(wired.SystemPrompt, "本轮待办清单") {
		t.Fatalf("清单不得写进系统提示，否则会打爆前缀缓存: %s", wired.SystemPrompt)
	}
	if len(wired.Messages) == 0 {
		t.Fatal("后续调用缺少会话")
	}
	last := wired.Messages[len(wired.Messages)-1]
	if stringField(last, "role") != "user" || !strings.Contains(stringField(last, "content"), "生成镜头2视频") {
		t.Fatalf("后续调用没有把当前清单挂在末尾消息: %+v", last)
	}
}

func TestCloudAgentAskUserRequiresChoices(t *testing.T) {
	call := cloudAgentCall{ID: "ask-1"}
	call.Function.Name = "ask_user"
	call.Function.Arguments = `{"question":"用哪个模型？","options":[{"label":"A"},{"label":"B","detail":"更稳"}]}`
	result, err := cloudAgentAskUser(call)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := result.(map[string]any)
	if body["question"] != "用哪个模型？" || body["phase"] != "question" {
		t.Fatalf("ask_user result = %+v", body)
	}
	call.Function.Arguments = `{"question":"只有一个选项","options":[{"label":"A"}]}`
	if _, err := cloudAgentAskUser(call); err == nil {
		t.Fatal("ask_user accepted a single option")
	}
}

func TestCloudAgentAskUserDecisionRequiresWritableCanvas(t *testing.T) {
	call := cloudAgentCall{ID: "question-1"}
	call.Function.Name = "ask_user"
	call.Function.Arguments = `{"question":"风格？","fields":[{"id":"style","title":"风格","type":"text"}],"recordDecision":true}`
	for _, tc := range []struct {
		mode, canvas string
		scope        []string
		want         bool
	}{
		{"read_only", "c", []string{"canvas"}, false},
		{"auto", "", nil, false},
		{"request_approval", "c", nil, false},
		{"request_approval", "c", []string{"canvas"}, true},
		{"auto", "c", []string{"canvas"}, true},
	} {
		state := &cloudAgentRuntime{Request: CloudAgentRequest{PermissionMode: tc.mode, CanvasID: tc.canvas, ContextScope: tc.scope}}
		result, err := cloudAgentAskUser(call, state)
		if err != nil {
			t.Fatal(err)
		}
		body := result.(map[string]any)
		if (body["recordDecision"] == true) != tc.want || (body["decisionCanvasId"] != nil) != tc.want || body["questionId"] != call.ID {
			t.Fatalf("%+v: %#v", tc, body)
		}
		found := false
		for _, tool := range cloudAgentTools(state.Request) {
			fn := tool["function"].(map[string]any)
			if fn["name"] != "ask_user" {
				continue
			}
			found = true
			_, exposed := fn["parameters"].(map[string]any)["properties"].(map[string]any)["recordDecision"]
			if exposed != tc.want {
				t.Fatalf("schema %+v", tc)
			}
		}
		if !found {
			t.Fatal("只读仍应能正常提问")
		}
	}
}

func TestCloudAgentAskUserMarksRecommendedChoice(t *testing.T) {
	call := cloudAgentCall{ID: "ask-recommended"}
	call.Function.Name = "ask_user"
	call.Function.Arguments = `{"question":"先做哪一步？","options":[{"label":"直接开始"},{"label":"先出分镜","recommended":true},{"label":"先定风格"}]}`
	result, err := cloudAgentAskUser(call)
	if err != nil {
		t.Fatal(err)
	}
	body := result.(map[string]any)
	options, ok := body["options"].([]map[string]any)
	if !ok || len(options) != 3 {
		t.Fatalf("options = %#v", body["options"])
	}
	if options[1]["recommended"] != true {
		t.Fatalf("推荐标记丢失: %+v", options[1])
	}
	if _, has := options[0]["recommended"]; has {
		t.Fatalf("未推荐的选项不应带 recommended 字段: %+v", options[0])
	}
	// 推荐标记不参与确认点指纹：同一组选项换个推荐项不算重复确认。
	plain := []map[string]any{{"label": "A"}, {"label": "B"}}
	marked := []map[string]any{{"label": "A"}, {"label": "B", "recommended": true}}
	if cloudAgentConfirmationPointFingerprint("先做哪一步", plain, nil) != cloudAgentConfirmationPointFingerprint("先做哪一步", marked, nil) {
		t.Fatal("recommended 标记不应改变确认点指纹")
	}
}

func TestCloudAgentAskUserAcceptsDynamicForm(t *testing.T) {
	call := cloudAgentCall{ID: "ask-form-1"}
	call.Function.Name = "ask_user"
	call.Function.Arguments = `{"question":"确认创作方向","questionId":"canvas-setup","fields":[{"id":"genre","title":"题材","type":"single_select","options":[{"id":"comedy","label":"搞笑"},{"id":"other","label":"其他"}],"defaultValue":"comedy","allowCustom":true},{"id":"aspectRatio","title":"画幅","type":"segmented","options":[{"id":"9:16","label":"9:16"},{"id":"16:9","label":"16:9"}],"defaultValue":"9:16"},{"id":"notes","title":"补充说明","type":"textarea","placeholder":"可选"}]}`
	result, err := cloudAgentAskUser(call)
	if err != nil {
		t.Fatal(err)
	}
	body := result.(map[string]any)
	if body["kind"] != "form" || body["questionId"] != "canvas-setup" {
		t.Fatalf("dynamic form payload = %+v", body)
	}
	fields, ok := body["fields"].([]map[string]any)
	if !ok || len(fields) != 3 {
		t.Fatalf("dynamic form fields = %#v", body["fields"])
	}
}

func TestCloudAgentAskUserAcceptsMultiSelectField(t *testing.T) {
	call := cloudAgentCall{ID: "ask-multi-select"}
	call.Function.Name = "ask_user"
	call.Function.Arguments = `{"question":"确认视频输出","fields":[{"id":"outputs","title":"输出内容","type":"multi_select","options":[{"id":"video","label":"视频","recommended":true},{"id":"cover","label":"封面"}],"defaultValue":["video"]}]}`
	result, err := cloudAgentAskUser(call)
	if err != nil {
		t.Fatal(err)
	}
	body := result.(map[string]any)
	fields, ok := body["fields"].([]map[string]any)
	if !ok || len(fields) != 1 {
		t.Fatalf("multi_select fields = %#v", body["fields"])
	}
	if fields[0]["type"] != "multi_select" {
		t.Fatalf("multi_select type was lost: %+v", fields[0])
	}
	if values, ok := fields[0]["defaultValue"].([]string); !ok || len(values) != 1 || values[0] != "video" {
		t.Fatalf("multi_select defaultValue = %#v", fields[0]["defaultValue"])
	}
}

func TestCloudAgentAskUserTracksConfirmationRoundsAndDefaults(t *testing.T) {
	call := cloudAgentCall{ID: "ask-1"}
	call.Function.Name = "ask_user"
	call.Function.Arguments = `{"question":"选哪个方向？","options":[{"label":"A"},{"label":"B"}]}`
	state := &cloudAgentRuntime{}
	result, err := cloudAgentAskUser(call, state)
	if err != nil {
		t.Fatal(err)
	}
	body := result.(map[string]any)
	if body["phase"] != "question" || body["round"] != 1 || state.ConfirmationRounds != 1 || state.PendingConfirmationFingerprint == "" {
		t.Fatalf("first ask_user payload/state = %+v / %+v", body, state)
	}
	call.Function.Arguments = `{"question":"哪一个方向更合适？","options":[{"label":"B"},{"label":"A"}]}`
	result, err = cloudAgentAskUser(call, state)
	if err != nil {
		t.Fatal(err)
	}
	body = result.(map[string]any)
	if body["phase"] != "defaulted" || body["defaulted"] != true || body["reason"] != "repeated_confirmation_point" || state.ConfirmationRounds != 1 {
		t.Fatalf("repeated ask_user payload/state = %+v / %+v", body, state)
	}
	call.Function.Arguments = `{"question":"换一个说法","options":[{"label":"A"},{"label":"C"}]}`
	result, err = cloudAgentAskUser(call, state)
	if err != nil {
		t.Fatal(err)
	}
	body = result.(map[string]any)
	if body["phase"] != "question" || body["round"] != 2 || state.ConfirmationRounds != cloudAgentMaxConfirmationRounds {
		t.Fatalf("second confirmation payload/state = %+v / %+v", body, state)
	}
	call.Function.Arguments = `{"question":"最后一个方向","options":[{"label":"D"},{"label":"E"}]}`
	result, err = cloudAgentAskUser(call, state)
	if err != nil {
		t.Fatal(err)
	}
	body = result.(map[string]any)
	if body["phase"] != "defaulted" || body["defaulted"] != true || body["reason"] != "confirmation_round_limit" || state.ConfirmationRounds != cloudAgentMaxConfirmationRounds {
		t.Fatalf("exhausted ask_user payload/state = %+v / %+v", body, state)
	}
}
func TestCloudAgentPlanNudgePrefersLatestUserInstruction(t *testing.T) {
	state := &cloudAgentRuntime{
		Canonical: canonicalAgentRequest{Messages: []map[string]any{{"role": "user", "content": "改成 16:9"}}},
	}
	content := stringField(cloudAgentPlanNudgeMessage(state, "生成镜头2视频"), "content")
	if !strings.Contains(content, "改成 16:9") || !strings.Contains(content, "生成镜头2视频") || !strings.Contains(content, "pending_plan") {
		t.Fatalf("nudge missing user-first prefix: %s", content)
	}
}

func TestCloudAgentPendingPlanPreventsTextOnlyCompletion(t *testing.T) {
	s, db, root := reliableAgentRoot(t)
	run, err := s.repo.CloudAgent("user", root.ID)
	if err != nil {
		t.Fatal(err)
	}
	state, err := cloudAgentDecode(run)
	if err != nil {
		t.Fatal(err)
	}
	state.Plan = []cloudAgentPlanItem{{ID: "1", Title: "生成镜头1", Status: "doing"}}
	if err := cloudAgentSave(run, &state); err != nil {
		t.Fatal(err)
	}
	if err := db.Save(run).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", root.ID).Updates(map[string]any{
		"status": model.TaskStatusSucceeded, "result_json": `{"text":"先看到这里"}`,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := s.advanceCloudAgentByID("user", root.ID); err != nil {
		t.Fatal(err)
	}
	run, state = agentInterjectionState(t, s, root.ID)
	if run.Status != "running" {
		t.Fatalf("未完成清单时不该收尾，status=%s", run.Status)
	}
	found := false
	for _, message := range state.Canonical.Messages {
		content, _ := message["content"].(string)
		if strings.Contains(content, "生成镜头1") && strings.Contains(content, "pending_plan") {
			found = true
		}
	}
	if !found {
		t.Fatalf("没有催办未完成项: %+v", state.Canonical.Messages)
	}
	if state.Canonical.ToolChoice != "auto" {
		t.Fatal("旧计划催办不得强制工具调用")
	}
	// An unchanged plan gets one reminder, not an endless loop of paid steps.
	if err := s.advanceCloudAgentByID("user", root.ID); err != nil {
		t.Fatal(err)
	}
	_, state = agentInterjectionState(t, s, root.ID)
	if err := db.Model(&model.Task{}).Where("id = ?", state.ActiveTaskID).Updates(map[string]any{
		"status": model.TaskStatusSucceeded, "result_json": `{"text":"按最新要求停止生成，保留草稿。"}`,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := s.advanceCloudAgentByID("user", root.ID); err != nil {
		t.Fatal(err)
	}
	run, state = agentInterjectionState(t, s, root.ID)
	if run.Status != "completed" || state.Plan[0].Status == "done" {
		t.Fatalf("应允许结束对话而不伪造计划完成: status=%s plan=%+v", run.Status, state.Plan)
	}
}

func p1PlanCall(body string) cloudAgentCall {
	call := cloudAgentCall{ID: "plan-call"}
	call.Function.Name, call.Function.Arguments = "plan_update", body
	return call
}

func TestCloudAgentPlanDAGAndRevisions(t *testing.T) {
	const plan = `{"items":[{"id":"publish","title":"交付","status":"pending","dependsOn":["edit","read"]},{"id":"read","title":"读画布","status":"pending"},{"id":"edit","title":"编辑","status":"doing","role":"剪辑"}]}`
	state := cloudAgentRuntime{}
	if _, err := cloudAgentApplyPlanUpdate(&state, p1PlanCall(plan)); err != nil {
		t.Fatal(err)
	}
	view := cloudAgentPlanView(&state)
	if state.PlanRevision != 1 || strings.Join(view.ReadyIDs, ",") != "read,edit" || strings.Join(view.BlockedIDs, ",") != "publish" || cloudAgentNextPlanTitle(&state) != "编辑" {
		t.Fatalf("bad schedule: %+v", view)
	}
	state.ActionNudged = true
	same := strings.Replace(plan, "{", `{"baseRevision":1,`, 1)
	if _, err := cloudAgentApplyPlanUpdate(&state, p1PlanCall(same)); err != nil || !state.ActionNudged || state.PlanRevision != 1 {
		t.Fatalf("no-op woke the runner: %v", err)
	}
	for _, bad := range []string{
		plan, `{"baseRevision":0,"items":[]}`, `{"baseRevision":1}`, `{"baseRevision":1,"items":null}`,
		strings.Replace(same, `"edit","read"`, `"read","read"`, 1),
		strings.Replace(same, `"edit","read"`, `"absent"`, 1),
		strings.Replace(same, `"edit","read"`, `"publish"`, 1),
		strings.Replace(same, `"status":"pending"`, `"status":"doing"`, 1),
		strings.Replace(same, `"status":"pending"`, `"status":"done"`, 1),
		strings.Replace(same, `"id":"read"`, `"id":"edit"`, 1),
		strings.Replace(same, `"role":"剪辑"`, `"dependsOn":["publish"]`, 1),
		strings.Replace(same, `"role":"剪辑"`, `"verification":"verified"`, 1),
		strings.Replace(same, `"role":"剪辑"`, `"resultRefs":["forged"]`, 1),
		strings.Replace(same, `"role":"剪辑"`, `"toolName":"bash"`, 1),
	} {
		if _, err := cloudAgentApplyPlanUpdate(&state, p1PlanCall(bad)); err == nil || state.PlanRevision != 1 || !state.ActionNudged || len(state.Plan) != 3 {
			t.Fatalf("invalid update changed the plan: %s", bad)
		}
	}
	if _, err := cloudAgentApplyPlanUpdate(&state, p1PlanCall(`{"baseRevision":1,"items":[]}`)); err != nil || len(state.Plan) != 0 || state.PlanRevision != 2 || state.ActionNudged {
		t.Fatalf("cancel: %v %+v", err, state.Plan)
	}
	if _, err := cloudAgentApplyPlanUpdate(&state, p1PlanCall(plan)); err == nil {
		t.Fatal("cleared plan resurrected by a stale call")
	}
}

func TestCloudAgentPlanReplanPreservesIndependentProof(t *testing.T) {
	state := cloudAgentRuntime{PlanRevision: 4, Plan: []cloudAgentPlanItem{
		{ID: "1", Title: "剧情", Status: "done", Verification: "reported"},
		{ID: "2", Title: "分镜", Status: "done", DependsOn: []string{"1"}, Verification: "verified", ResultRefs: []string{"old"}},
		{ID: "3", Title: "成片", Status: "doing", DependsOn: []string{"2"}},
		{ID: "4", Title: "角色", Status: "done", ToolName: "canvas_create_character", Verification: "verified", ResultRefs: []string{"retained"}},
	}}
	state.PendingInterjections = []cloudAgentInterjection{{ID: "change", Text: "只调整剧情"}}
	state.ActionNudged = true
	if len(cloudAgentPiDeliverInterjections("r", &state)) != 1 || !state.PlanReplanRequired || state.PlanRevision != 5 || state.ActionNudged || len(cloudAgentPlanView(&state).ReadyIDs) > 0 {
		t.Fatal("delivery didn't suspend stale work")
	}
	if !strings.Contains(cloudAgentPiPlanNudgePrompt(&state, cloudAgentNextPlanTitle(&state)), "只调整剧情") {
		t.Fatal("nudge lost delivered instruction")
	}
	if len(cloudAgentPiDeliverInterjections("r", &state)) != 0 || state.PlanRevision != 5 {
		t.Fatal("duplicate delivery")
	}
	const change = `{"baseRevision":5,"items":[{"id":"1","title":"新剧情","status":"pending"},{"id":"2","title":"分镜","status":"done","dependsOn":["1"]},{"id":"3","title":"成片","status":"doing","dependsOn":["2"]},{"id":"4","title":"角色","status":"done","toolName":"canvas_create_character"}]}`
	state.Request.PermissionMode = "request_approval"
	if !cloudAgentPlanRequiresFirstApproval(&state, p1PlanCall(change)) {
		t.Fatal("structural change escaped review")
	}
	if _, err := cloudAgentApplyPlanUpdate(&state, p1PlanCall(change)); err != nil {
		t.Fatal(err)
	}
	if state.PlanRevision != 6 || state.PlanReplanRequired || state.Plan[1].Status != "pending" || state.Plan[2].Status != "pending" || len(state.Plan[1].ResultRefs) != 0 || state.Plan[3].ResultRefs[0] != "retained" || cloudAgentNextPlanTitle(&state) != "新剧情" {
		t.Fatalf("bad partial replan: %+v", state.Plan)
	}
}

func TestCloudAgentPlanBoundReceiptRequiresRealResult(t *testing.T) {
	req := agentTestRequest()
	req.PermissionMode = "request_approval"
	state := cloudAgentRuntime{Request: req, Canonical: canonicalAgentRequest{Tools: cloudAgentTools(req)}}
	body := `{"items":[{"id":"1","title":"写入","status":"doing","toolName":"canvas_apply_ops"},{"id":"2","title":"复核","status":"pending","dependsOn":["1"]}]}`
	if _, err := cloudAgentApplyPlanUpdate(&state, p1PlanCall(strings.Replace(body, "doing", "done", 1))); err == nil {
		t.Fatal("model fabricated proof")
	}
	if _, err := cloudAgentApplyPlanUpdate(&state, p1PlanCall(body)); err != nil {
		t.Fatal(err)
	}
	call := cloudAgentCall{ID: "w"}
	call.Function.Name, call.Function.Arguments = "canvas_apply_ops", "{}"
	state.PiModelTaskID = "step"
	state.Calls = []cloudAgentCall{call}
	state.Approval = &cloudAgentApproval{ID: "approval", Call: call, Decision: "approve"}
	original := cloudAgentPlanView(&state)
	for _, r := range []map[string]any{{"phase": "requested"}, {"canvasId": "other", "snapshotHash": "x", "committed": true}, {"canvasId": req.CanvasID, "committed": false}, {"readLoopGuard": true}} {
		state.observePlanResult("run", call, r, nil)
	}
	if state.PlanRevision != 1 {
		t.Fatal("invalid evidence")
	}
	receipt := map[string]any{"canvasId": req.CanvasID, "snapshotHash": "v2", "committed": true}
	state.observePlanResult("run", call, receipt, nil)
	if state.Plan[0].Status == "done" {
		t.Fatal("tool receipt alone advanced a canvas write")
	}
	state.storeDelivery("run", CloudAgentDeliveryItem{Tool: call.Function.Name, CallID: call.ID, StepID: "1", ModelTaskID: state.PiModelTaskID, SourceVersion: "v2", Status: "verified"})
	cloudAgentToolResult("run", &state, call, receipt, nil)
	first := state.Plan[0]
	if first.Status != "done" || first.Verification != "verified" || first.ApprovalID != "approval" || strings.Join(first.ResultRefs, ",") != "run/step/w" || cloudAgentNextPlanTitle(&state) != "复核" || state.PlanRevision != 2 || original.Items[0].Status != "doing" {
		t.Fatalf("receipt: %+v", state.Plan)
	}
	if cloudAgentPlanGate(&state, call) == nil {
		t.Fatal("completed write could be run again")
	}
}

func TestCloudAgentPlanMediaCompletionOnly(t *testing.T) {
	call := cloudAgentCall{ID: "one"}
	call.Function.Name = "generate_media"
	state := cloudAgentRuntime{MediaTaskID: "task", Calls: []cloudAgentCall{call}, Plan: []cloudAgentPlanItem{{ID: "make", Title: "生成", Status: "doing", ToolName: "generate_media"}}}
	for _, bad := range []map[string]any{
		{"taskSubmitted": true, "taskId": "task"},
		{"taskSubmitted": true, "taskId": "task", "phase": "completion", "status": model.TaskStatusFailed, "nodeId": "x"},
		{"taskSubmitted": true, "taskId": "task", "phase": "completion", "status": model.TaskStatusSucceeded, "writebackError": "failed", "nodeId": "x"},
		{"taskSubmitted": true, "taskId": "other", "phase": "completion", "status": model.TaskStatusSucceeded, "nodeId": "x"},
	} {
		state.observePlanResult("r", call, bad, nil)
	}
	if state.Plan[0].Status != "doing" {
		t.Fatal("partial work accepted")
	}
	result := map[string]any{"taskSubmitted": true, "taskId": "task", "phase": "completion", "status": model.TaskStatusSucceeded, "nodeId": "x"}
	state.observePlanResult("r", call, result, nil)
	if state.Plan[0].Status == "done" {
		t.Fatal("media status alone was accepted")
	}
	state.storeDelivery("r", CloudAgentDeliveryItem{Tool: call.Function.Name, CallID: call.ID, StepID: "make", TaskID: "task", NodeID: "x", Status: "verified"})
	state.observePlanResult("r", call, result, nil)
	if state.Plan[0].Verification != "verified" || state.Plan[0].ResultRefs[1] != "task" {
		t.Fatal("missing media completion")
	}
	call.Function.Name = "generate_media_batch"
	batch := &cloudAgentMediaBatch{ID: "b", CallID: call.ID, Phase: cloudAgentMediaBatchPhaseCanaryDone, Items: []cloudAgentMediaBatchItem{{Status: cloudAgentMediaBatchItemSucceeded}, {Status: cloudAgentMediaBatchItemPending}}}
	state = cloudAgentRuntime{Calls: []cloudAgentCall{call}, MediaBatch: batch, Plan: []cloudAgentPlanItem{{ID: "batch", Title: "批次", Status: "doing", ToolName: call.Function.Name}}}
	state.observePlanResult("r", call, cloudAgentMediaBatchResult(batch), nil)
	if state.Plan[0].Status == "done" || state.Plan[0].ApprovalID != "b" {
		t.Fatal("bad trial")
	}
	call.ID, call.Function.Name = "cont", "media_batch_control"
	state.Calls[0] = call
	batch.CallID, batch.Phase = call.ID, cloudAgentMediaBatchPhaseDone
	batch.Items[1].Status = cloudAgentMediaBatchItemFailed
	state.observePlanResult("r", call, cloudAgentMediaBatchResult(batch), nil)
	if state.Plan[0].Status == "done" {
		t.Fatal("failed batch accepted")
	}
	batch.Items[1].Status = cloudAgentMediaBatchItemSucceeded
	bindVerifiedBatchForPlanTest(&state, batch)
	state.observePlanResult("r", call, cloudAgentMediaBatchResult(batch), nil)
	if state.Plan[0].Status != "done" {
		t.Fatal("successful continuation not confirmed")
	}
}

func bindVerifiedBatchForPlanTest(state *cloudAgentRuntime, batch *cloudAgentMediaBatch) {
	for i := range batch.Items {
		node := []string{"a", "b"}[i]
		batch.Items[i].NodeID, batch.Items[i].TaskIDs = node, []string{"task-" + node}
		state.storeDelivery("r", CloudAgentDeliveryItem{CallID: batch.CallID, Tool: "generate_media_batch", BatchID: batch.ID, TaskID: "task-" + node, NodeID: node, Status: "verified"})
	}
}

func TestCloudAgentPlanPiActualRequestAndReceipt(t *testing.T) {
	s, db, root := interjectionPiRoot(t)
	run, state := agentInterjectionState(t, s, root.ID)
	const plan = `{"items":[{"id":"b","title":"输出清单","status":"pending","dependsOn":["a"]},{"id":"a","title":"核对节点类型","status":"doing","toolName":"canvas_list_node_types"}]}`
	if _, err := cloudAgentApplyPlanUpdate(&state, p1PlanCall(plan)); err != nil {
		t.Fatal(err)
	}
	interjectionSaveState(t, s, db, run, &state)
	result := interjectionModelStep(t, s, db, "user", root.ID, []map[string]any{{"role": "user", "content": "开始"}}, `{"toolCalls":[{"id":"read","function":{"name":"canvas_list_node_types","arguments":"{}"}}]}`)
	var task model.Task
	if err := db.First(&task, "id = ?", result["modelTaskId"]).Error; err != nil {
		t.Fatal(err)
	}
	var input map[string]any
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		t.Fatal(err)
	}
	projected := stateCanonicalFromInput(input)
	found := 0
	for _, m := range projected.Messages {
		if m[cloudAgentContextSourceKey] != "plan_state" {
			continue
		}
		found++
		if raw := runtimeContentText(m["content"]); !strings.Contains(raw, `"readyIds":["a"]`) || !strings.Contains(raw, "输出清单") {
			t.Fatal(raw)
		}
	}
	if found != 1 {
		t.Fatalf("expected one live plan, got %d", found)
	}
	_, state = agentInterjectionState(t, s, root.ID)
	for _, m := range state.Canonical.Messages {
		if m[cloudAgentContextSourceKey] == "plan_state" {
			t.Fatal("plan polluted persistent history")
		}
	}
	run, state = agentInterjectionState(t, s, root.ID)
	if err := s.advanceCloudAgentTool(run, &state); err != nil {
		t.Fatal(err)
	}
	_, state = agentInterjectionState(t, s, root.ID)
	if state.PlanRevision != 2 || state.Plan[1].Verification != "verified" || cloudAgentNextPlanTitle(&state) != "输出清单" {
		t.Fatalf("tool failed to unlock successor: %+v", state.Plan)
	}
	if _, err := s.InterjectCloudAgent("user", root.ID, "msg", "只输出文字"); err != nil {
		t.Fatal(err)
	}
	_, queued := agentInterjectionState(t, s, root.ID)
	if queued.PlanRevision != 2 || queued.PlanReplanRequired {
		t.Fatal("queued message changed the plan before delivery")
	}
	interjectionModelStep(t, s, db, "user", root.ID, []map[string]any{{"role": "user", "content": "继续"}}, `{"text":"收到","toolCalls":[]}`)
	_, state = agentInterjectionState(t, s, root.ID)
	if !state.PlanReplanRequired || state.PlanRevision != 3 || state.Plan[1].Verification != "verified" {
		t.Fatalf("replan facts %+v", state.Plan)
	}
}

func TestCloudAgentPlanRejectsBlockedWriteBeforeApproval(t *testing.T) {
	s, db, root := interjectionPiRoot(t)
	run, state := agentInterjectionState(t, s, root.ID)
	state.Request.PermissionMode = "request_approval"
	state.Canonical.Tools = cloudAgentTools(state.Request)
	const initial = `{"items":[{"id":"write","title":"写入","status":"pending","dependsOn":["read"],"toolName":"canvas_apply_ops"},{"id":"read","title":"先分析","status":"pending"}]}`
	if _, err := cloudAgentApplyPlanUpdate(&state, p1PlanCall(initial)); err != nil {
		t.Fatal(err)
	}
	call := cloudAgentCall{ID: "blocked-write"}
	call.Function.Name, call.Function.Arguments = "canvas_apply_ops", "{}"
	state.Calls = []cloudAgentCall{call}
	state.Canonical.Messages = append(state.Canonical.Messages, map[string]any{"role": "assistant", "tool_calls": state.Calls})
	interjectionSaveState(t, s, db, run, &state)
	run, state = agentInterjectionState(t, s, root.ID)
	if err := s.advanceCloudAgentTool(run, &state); err != nil {
		t.Fatal(err)
	}
	run, state = agentInterjectionState(t, s, root.ID)
	if state.Approval != nil || state.CallIndex != 1 || run.Status != "running" || state.PlanRevision != 1 {
		t.Fatalf("blocked call advanced plan or requested approval: %s %+v", run.Status, state.Approval)
	}
	if content, ok := cloudAgentToolMessage(&state, call.ID); !ok || !strings.Contains(content, "readyIds") {
		t.Fatalf("missing schedule on refusal %s", content)
	}
}

func TestCloudAgentPlanSameBatchAndRepeatedRead(t *testing.T) {
	state := cloudAgentRuntime{PlanRevision: 1, Step: 3, Plan: []cloudAgentPlanItem{
		{ID: "read", Title: "状态", ToolName: "canvas_get_state", Status: "done", Verification: "verified"},
		{ID: "write", Title: "写入", ToolName: "canvas_apply_ops", Status: "pending"},
	}}
	var read, write cloudAgentCall
	read.Function.Name, write.Function.Name = "canvas_get_state", "canvas_apply_ops"
	if cloudAgentPlanGate(&state, read) != nil || cloudAgentPlanGate(&state, write) == nil {
		t.Fatal("read verification or write guard incorrect")
	}
	if _, err := cloudAgentApplyPlanUpdate(&state, p1PlanCall(`{"baseRevision":1,"items":[]}`)); err != nil {
		t.Fatal(err)
	}
	if cloudAgentPlanGate(&state, write) == nil {
		t.Fatal("stale write after cancellation")
	}
	state.Step++
	if err := cloudAgentPlanGate(&state, write); err != nil {
		t.Fatalf("later step incorrectly blocked: %v", err)
	}
}

func TestCloudAgentPlanLegacyAndReconfirmation(t *testing.T) {
	req := agentTestRequest()
	req.PermissionMode = "request_approval"
	state := cloudAgentRuntime{Request: req, Canonical: canonicalAgentRequest{Tools: cloudAgentTools(req)}}
	call := p1PlanCall(`{"items":[{"id":"a","title":"A","status":"pending"},{"id":"b","title":"B","status":"pending","dependsOn":["a"]}]}`)
	if !cloudAgentPlanRequiresFirstApproval(&state, call) {
		t.Fatal("missing initial approval")
	}
	if _, err := cloudAgentApplyPlanUpdate(&state, call); err != nil {
		t.Fatal(err)
	}
	progress := p1PlanCall(`{"baseRevision":1,"items":[{"id":"a","title":"A","status":"done"},{"id":"b","title":"B","status":"doing","dependsOn":["a"]}]}`)
	if cloudAgentPlanRequiresFirstApproval(&state, progress) {
		t.Fatal("progress requested a new approval")
	}
	changed := p1PlanCall(strings.Replace(progress.Function.Arguments, `"title":"B"`, `"title":"C"`, 1))
	if !cloudAgentPlanRequiresFirstApproval(&state, changed) {
		t.Fatal("scope change not reviewed")
	}
	if _, err := cloudAgentApplyPlanUpdate(&state, call); err == nil {
		t.Fatal("missing version was accepted")
	}
	state.Canonical.Tools = []map[string]any{{"function": map[string]any{"name": "plan_update", "parameters": map[string]any{"properties": map[string]any{"items": map[string]any{}}}}}}
	if _, err := cloudAgentApplyPlanUpdate(&state, p1PlanCall(`{"items":[]}`)); err != nil {
		t.Fatalf("frozen v17 contract rejected: %v", err)
	}
}

func TestCloudAgentDeliveryRecheckBindsToCurrentCanvas(t *testing.T) {
	s, db, root := interjectionPiRoot(t)
	run, state := agentInterjectionState(t, s, root.ID)
	state.RuntimeRunID = run.ID
	state.Plan = []cloudAgentPlanItem{
		{ID: "write", ToolName: "canvas_apply_ops", Title: "写入", Status: "doing"},
		{ID: "next", Title: "下游", Status: "pending", DependsOn: []string{"write"}},
		{ID: "independent", Title: "另一项", Status: "done", Verification: "reported"},
	}
	canvas, err := s.repo.CanvasProjectForUser(run.UserID, run.CanvasID)
	if err != nil {
		t.Fatal(err)
	}
	doc, err := creationDocument(canvas.PayloadJSON)
	if err != nil {
		t.Fatal(err)
	}
	hash := cloudAgentCanvasHash(doc)
	call := cloudAgentCall{ID: "write-call"}
	call.Function.Name = "canvas_apply_ops"
	state.Calls = []cloudAgentCall{call}
	result := map[string]any{"canvasId": run.CanvasID, "snapshotHash": hash, "committed": true}
	s.observeAgentDelivery(s.repo, run, &state, call, result, nil)
	if state.Delivery == nil || state.Delivery.Status != "unknown" {
		t.Fatal("a tool's own success claim was accepted")
	}
	state.event(run.ID, "canvas_updated", map[string]any{
		"callId": call.ID, "canvasId": run.CanvasID, "deliveryVerified": true, "snapshotHash": hash,
	})
	s.observeAgentDelivery(s.repo, run, &state, call, result, nil)
	state.observePlanResult(run.ID, call, result, nil)
	if state.Delivery.Status != "verified" || state.Plan[0].Status != "done" {
		t.Fatalf("missing stored evidence: %+v", state.Delivery)
	}
	verify := cloudAgentCall{ID: "check"}
	verify.Function.Name, verify.Function.Arguments = "delivery_verify", `{"callId":"write-call"}`
	if _, err := cloudAgentHandleDeliveryVerify(s.repo, "other", &state, verify, s); err == nil {
		t.Fatal("cross-user verification was accepted")
	}
	if err := db.Model(&model.CanvasProject{}).Where("id = ?", run.CanvasID).Update("payload_json", `{"nodes":[{"id":"new","type":"text"}],"connections":[]}`).Error; err != nil {
		t.Fatal(err)
	}
	got, err := cloudAgentHandleDeliveryVerify(s.repo, run.UserID, &state, verify, s)
	if err != nil {
		t.Fatal(err)
	}
	s.observeAgentDelivery(s.repo, run, &state, verify, got, nil)
	if state.Delivery.Status != "blocked" || state.Plan[0].Status == "done" || state.Plan[0].BlockedReason == "" ||
		state.Plan[1].Status != "pending" || state.Plan[2].Status != "done" || len(cloudAgentPlanView(&state).ReadyIDs) != 0 {
		t.Fatalf("stale verification failed to block only dependents: %+v", state.Plan)
	}
	if err := db.Model(&model.CanvasProject{}).Where("id = ?", run.CanvasID).Update("payload_json", canvas.PayloadJSON).Error; err != nil {
		t.Fatal(err)
	}
	got, err = cloudAgentHandleDeliveryVerify(s.repo, run.UserID, &state, verify, s)
	if err != nil {
		t.Fatal(err)
	}
	s.observeAgentDelivery(s.repo, run, &state, verify, got, nil)
	if state.Plan[0].Status != "done" || state.Delivery.Status != "verified" {
		t.Fatal("same receipt could not be rechecked")
	}
	state.invalidateUndoneDelivery(run.ID, call.ID, hash)
	if state.Delivery.Status != "blocked" {
		t.Fatal("undo left the old delivery valid")
	}
	if _, err := cloudAgentHandleDeliveryVerify(s.repo, run.UserID, &state, verify, s); err == nil {
		t.Fatal("an undone action was promoted solely by matching its old snapshot")
	}
}

func TestCloudAgentDeliveryScopedRecheckPreservesUnrelatedEdits(t *testing.T) {
	s, db, root := interjectionPiRoot(t)
	run, state := agentInterjectionState(t, s, root.ID)
	save := func(raw string) {
		t.Helper()
		if err := db.Model(&model.CanvasProject{}).Where("id = ?", run.CanvasID).Update("payload_json", raw).Error; err != nil {
			t.Fatal(err)
		}
	}
	save(agentTargetTestDocument)
	canvas, err := s.repo.CanvasProjectForUser(run.UserID, run.CanvasID)
	if err != nil {
		t.Fatal(err)
	}
	state.Request.PermissionMode = "request_approval"
	state.Request.TargetScope = &CloudAgentTargetScope{
		Kind: "region", Mode: "edit", CanvasRevision: canvas.Revision, NodeIDs: []string{"a"},
		Rect: &CloudAgentTargetRect{Width: 1500, Height: 700},
	}
	if err := s.freezeAgentTarget("user", &state.Request, canvas); err != nil {
		t.Fatal(err)
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		t.Fatal(err)
	}
	state.Plan = []cloudAgentPlanItem{
		{ID: "edit", ToolName: "canvas_apply_ops", Title: "改标题", Status: "doing"},
		{ID: "after", Title: "下一步", Status: "pending", DependsOn: []string{"edit"}},
	}
	call := cloudAgentCall{ID: "scoped-write"}
	call.Function.Name = "canvas_apply_ops"
	call.Function.Arguments = `{"snapshotHash":"` + state.Request.TargetScope.SnapshotHash + `","ops":[{"type":"update_node","id":"a","patch":{"title":"正式标题"}}]}`
	state.Calls = []cloudAgentCall{call}
	value, err := applyCloudAgentCanvas(repoForAgentTarget(s.repo, &state), run.UserID, run.CanvasID, call, policy, cloudAgentCanvasEventRecorder(run.ID, &state))
	if err != nil {
		t.Fatal(err)
	}
	s.observeAgentDelivery(s.repo, run, &state, call, value, nil)
	state.observePlanResult(run.ID, call, value, nil)
	if state.Delivery == nil || state.Delivery.Status != "verified" || state.Delivery.Items[0].TargetStamp == "" || state.Plan[0].Status != "done" {
		t.Fatalf("missing original scoped delivery: %+v", state.Delivery)
	}
	hash := state.Delivery.Items[0].SourceVersion
	after, err := s.repo.CanvasProjectForUser(run.UserID, run.CanvasID)
	if err != nil {
		t.Fatal(err)
	}
	doc, err := creationDocument(after.PayloadJSON)
	if err != nil {
		t.Fatal(err)
	}
	nodes := cloudAgentLayoutNodesByID(doc)
	nodes["b"]["title"] = "其他用户编辑"
	doc["viewport"] = map[string]any{"x": 521, "y": 50, "zoom": 1.1}
	verify := func(want string) {
		t.Helper()
		data, err := json.Marshal(doc)
		if err != nil {
			t.Fatal(err)
		}
		save(string(data))
		out, err := s.recheckCloudAgentDelivery(t.Context(), run, &state, "edit", call.ID)
		if err != nil || out.Status != want || out.Items[0].SourceVersion != hash {
			t.Fatalf("scoped recheck %s: %+v %v", want, out, err)
		}
		state.applyAgentRecheck(run.ID, out)
	}
	verify("verified")
	if state.Plan[0].Status != "done" {
		t.Fatal("unrelated change blocked the existing approval")
	}
	nodes["a"]["title"] = "用户覆盖"
	verify("blocked")
	nodes["a"]["title"] = "正式标题"
	verify("verified")
	if strings.Join(cloudAgentPlanView(&state).ReadyIDs, ",") != "after" {
		t.Fatal("the original verified work did not release an unstarted dependent")
	}
	doc["connections"] = []any{map[string]any{"id": "linked", "fromNodeId": "a", "toNodeId": "b"}}
	verify("blocked")
	state.invalidateUndoneDelivery(run.ID, call.ID, hash)
	if state.Delivery.Items[0].Reason != "operation_undone" {
		t.Fatal("undo could not identify its original full snapshot")
	}
}

func TestCloudAgentDeliveryBoundedAndIsolated(t *testing.T) {
	state := &cloudAgentRuntime{}
	state.storeDelivery("run", CloudAgentDeliveryItem{CallID: "older", Tool: "generate_media", TaskID: "old", Status: "blocked"})
	for i := 0; i <= agentDeliveryMaxItems; i++ {
		state.storeDelivery("run", CloudAgentDeliveryItem{CallID: "same", ModelTaskID: creationHash(i), Tool: "generate_media", TaskID: creationHash(i), Status: "verified"})
	}
	if len(state.Delivery.Items) > agentDeliveryMaxItems || !state.Delivery.EarlierUnverified || state.Delivery.Status != "partial" {
		t.Fatalf("delivery window: %+v", state.Delivery)
	}
	if _, err := chooseAgentDelivery(state.Delivery, "", "same", ""); err == nil {
		t.Fatal("ambiguous repeated call id was accepted")
	}
	item, err := chooseAgentDelivery(state.Delivery, "", "same", creationHash(10))
	if err != nil || item.ModelTaskID != creationHash(10) {
		t.Fatalf("wrong delivery: %+v %v", item, err)
	}
	if strings.Contains(agentDeliveryCompletionPayload(state)["text"].(string), "Agent 已完成") {
		t.Fatal("partially verified conversation was announced as completed")
	}
}

func TestCloudAgentPlanTrialReviewKeepsOriginalBatch(t *testing.T) {
	req := agentTestRequest()
	req.PermissionMode = "request_approval"
	req.Budget.MaxGenerationTasks = 3
	batch := &cloudAgentMediaBatch{ID: "original", CallID: "generate", Phase: cloudAgentMediaBatchPhaseDone, Items: []cloudAgentMediaBatchItem{{Status: cloudAgentMediaBatchItemSucceeded}, {Status: cloudAgentMediaBatchItemFailed}}}
	var call cloudAgentCall
	call.ID, call.Function.Name = "generate", "generate_media_batch"
	state := cloudAgentRuntime{Request: req, Canonical: canonicalAgentRequest{Tools: cloudAgentTools(req)}, Calls: []cloudAgentCall{call}, MediaBatch: batch, Plan: []cloudAgentPlanItem{{ID: "b", Title: "批次", Status: "doing", ToolName: "generate_media_batch"}}}
	state.observePlanResult("run", call, cloudAgentMediaBatchResult(batch), nil)
	if cloudAgentPlanGate(&state, call) == nil || cloudAgentNextPlanTitle(&state) != "" {
		t.Fatal("partial batch may be resubmitted")
	}
	update := p1PlanCall(`{"baseRevision":1,"items":[{"id":"b","title":"批次","status":"doing","toolName":"generate_media_batch"},{"id":"a","title":"复核","status":"pending","dependsOn":["b"]}]}`)
	if _, err := cloudAgentApplyPlanUpdate(&state, update); err != nil {
		t.Fatal(err)
	}
	if state.Plan[0].ApprovalID != batch.ID || state.Plan[0].BlockedReason == "" {
		t.Fatal("lost original batch on replan")
	}
	call.ID, call.Function.Name, call.Function.Arguments = "retry", "media_batch_control", `{"action":"retry"}`
	state.Calls[0] = call
	batch.CallID = call.ID
	batch.Items[1].Status = cloudAgentMediaBatchItemSucceeded
	bindVerifiedBatchForPlanTest(&state, batch)
	if err := cloudAgentPlanGate(&state, call); err != nil {
		t.Fatal(err)
	}
	state.observePlanResult("run", call, cloudAgentMediaBatchResult(batch), nil)
	if state.Plan[0].Verification != "verified" || state.Plan[0].BlockedReason != "" || cloudAgentNextPlanTitle(&state) != "复核" {
		t.Fatalf("recovery failed %+v", state.Plan)
	}
}

// Real SDK, worker, approval and DB. Only the vendor responses are scripted.
func TestCloudAgentPlanPiApprovalAndDependencyRoundTrip(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node not installed")
	}
	if _, err := agentRuntimeDirForTest(); err != nil {
		t.Skip(err.Error())
	}
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	t.Setenv("REDIS_URL", "")
	const first = `{"items":[{"id":"read","title":"读取类型","status":"doing","toolName":"canvas_list_node_types"},{"id":"finish","title":"整理结果","status":"pending","dependsOn":["read"]}]}`
	const finish = `{"baseRevision":2,"items":[{"id":"read","title":"读取类型","status":"done","toolName":"canvas_list_node_types"},{"id":"finish","title":"整理结果","status":"done","dependsOn":["read"]}]}`
	var count atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Messages []map[string]any }
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		step := count.Add(1)
		msg := map[string]any{"content": "已整理"}
		call := func(id, name, args string) {
			msg["content"] = ""
			msg["tool_calls"] = []any{map[string]any{"type": "function", "id": id, "function": map[string]any{"name": name, "arguments": args}}}
		}
		var snapshots []cloudAgentRuntimeContext
		for _, m := range body.Messages {
			if m["role"] != "user" {
				continue
			}
			raw := runtimeContentText(m["content"])
			if !strings.HasPrefix(raw, cloudAgentRuntimeContextMarker) {
				continue
			}
			var snapshot cloudAgentRuntimeContext
			if json.Unmarshal([]byte(strings.TrimPrefix(raw, cloudAgentRuntimeContextMarker)), &snapshot) == nil && snapshot.Kind == cloudAgentContextPlan {
				snapshots = append(snapshots, snapshot)
			}
		}
		if step > 1 && (len(snapshots) != 1 || snapshots[0].PlanRevision != int(step-1)) {
			t.Errorf("step %d: bad plan projection %+v", step, snapshots)
		}
		switch step {
		case 1:
			call("plan", "plan_update", first)
		case 2:
			call("read-tool", "canvas_list_node_types", "{}")
		case 3:
			if len(snapshots) == 1 && strings.Join(snapshots[0].ReadyIDs, ",") != "finish" {
				t.Error("read receipt did not unlock finish")
			}
			call("finish-plan", "plan_update", finish)
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{"message": msg}}})
	}))
	defer upstream.Close()
	s, db, _, _ := creationTestService(t)
	s = New(s.repo, channelTestDataDir(t))
	t.Cleanup(func() { _ = s.Close() })
	if err := db.Model(&model.ModelChannel{}).Where("id = ?", "channel").Updates(map[string]any{"base_url": upstream.URL, "api_key": "test-only"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.CanvasProject{ID: "agent-canvas", UserID: "user", PayloadJSON: `{"nodes":[]}`}).Error; err != nil {
		t.Fatal(err)
	}
	stop := make(chan struct{})
	defer close(stop)
	go func() {
		for {
			select {
			case <-stop:
				return
			case <-time.After(20 * time.Millisecond):
				_ = s.ProcessNextTask()
			}
		}
	}()
	req := agentTestRequest()
	req.PermissionMode = "request_approval"
	req.Budget.MaxSteps = 6
	root, err := s.CreateCloudAgentRun("user", req, "")
	if err != nil {
		t.Fatal(err)
	}
	waiting := waitCloudAgentStatus(t, s, root.ID, "waiting_approval")
	if waiting.Approval == nil || count.Load() != 1 {
		t.Fatalf("missing first plan approval: calls=%d", count.Load())
	}
	_, before := agentInterjectionState(t, s, root.ID)
	if len(before.Plan) > 0 || before.PlanRevision != 0 {
		t.Fatal("unapproved plan applied")
	}
	if err := s.DecideCloudAgentApproval("user", root.ID, waiting.Approval.ID, "approve", "确认计划"); err != nil {
		t.Fatal(err)
	}
	waitCloudAgentStatus(t, s, root.ID, "completed")
	_, state := agentInterjectionState(t, s, root.ID)
	if count.Load() != 4 || state.PlanRevision != 3 || len(state.Plan) != 2 || state.Plan[0].Verification != "verified" ||
		state.Plan[1].Verification != "reported" || len(cloudAgentPendingPlanItems(state.Plan)) != 0 {
		t.Fatalf("calls=%d plan=%+v rev=%d", count.Load(), state.Plan, state.PlanRevision)
	}
}

func TestCloudAgentPlanFreshReadAndCheckpoint(t *testing.T) {
	s, _, root := interjectionPiRoot(t)
	run, state := agentInterjectionState(t, s, root.ID)
	var call cloudAgentCall
	call.ID, call.Function.Name, call.Function.Arguments = "read-1", "canvas_get_state", "{}"
	state.Calls = []cloudAgentCall{call}
	result, err := cloudAgentReadToolCached(s.repo, "user", &state, call, s)
	if err != nil {
		t.Fatal(err)
	}
	cloudAgentToolResult(root.ID, &state, call, result, nil)
	reads := state.ReadToolCalls
	state.Plan = []cloudAgentPlanItem{{ID: "check", Title: "重新核实", ToolName: "canvas_get_state", Status: "doing", Verification: "unverified"}}
	state.PlanRevision = 1
	call.ID = "read-2"
	state.CallIndex = 0
	state.Calls = []cloudAgentCall{call}
	result, err = cloudAgentReadToolCached(s.repo, "user", &state, call, s)
	if err != nil {
		t.Fatal(err)
	}
	cloudAgentToolResult(root.ID, &state, call, result, nil)
	if state.Plan[0].Verification != "verified" || state.ReadToolCalls != reads+1 {
		t.Fatalf("expected fresh bounded read: %+v, reads %d->%d", state.Plan, reads, state.ReadToolCalls)
	}
	state.Plan[0].ResultRefs = nil
	if err := validateCloudAgentRuntime(run, &state); err == nil || !strings.Contains(err.Error(), "回执") {
		t.Fatalf("missing evidence accepted: %v", err)
	}
}

func TestCloudAgentPlanReplanAndCompactionBoundaries(t *testing.T) {
	s, _, root := interjectionPiRoot(t)
	run, state := agentInterjectionState(t, s, root.ID)
	state.Plan = []cloudAgentPlanItem{{ID: "read", Title: "INTERNAL_PLAN_TEST", Status: "doing"}}
	state.PlanRevision = 2
	msg := []map[string]any{{"role": "system", "content": cloudAgentCompactionSummarySystemPromptPrefix + " Summarize."}, {"role": "user", "content": "Summarize earlier turns"}}
	req, _, err := s.buildCloudAgentPiStepRequest(run, msg, "off", true, nil, &state, false)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(req.Input)
	if err != nil || strings.Contains(string(raw), "INTERNAL_PLAN_TEST") {
		t.Fatal("ordinary plan injected into internal summary")
	}
	state.PendingInterjections = []cloudAgentInterjection{{ID: "m1", Text: "改变方案"}}
	cloudAgentPiDeliverInterjections(root.ID, &state)
	var write cloudAgentCall
	write.Function.Name = "canvas_apply_ops"
	if cloudAgentPlanGate(&state, write) == nil {
		t.Fatal("write accepted before replan")
	}
	if _, err := cloudAgentApplyPlanUpdate(&state, p1PlanCall(`{"baseRevision":3,"items":[{"id":"read","title":"INTERNAL_PLAN_TEST","status":"doing"}]}`)); err != nil {
		t.Fatal(err)
	}
	if state.PlanRevision != 4 || state.PlanReplanRequired || cloudAgentPlanGate(&state, write) != nil {
		t.Fatal("reconfirmed plan did not resume")
	}
}

func TestCloudAgentProfessionalStoryboardVerification(t *testing.T) {
	s, db, page := cloudAgentDramaPageFixture(t)
	req := cloudAgentDramaPageRequest(page, "episode-check", "request_approval")
	call := cloudAgentStoryboardCall(t, "drama_episode_create", "episode-create", map[string]any{
		"title": "渡口", "text": "镜号,段号,时长,画面,对白\n01,开场,2.5s,客船靠岸,到了\n02,开场,1.5s,放下跳板,慢走",
		"sourceFormat": "storyboard", "passthrough": true,
	})
	result, err := applyCloudAgentDramaEpisodeCreate(s.repo, "user", page, call, s)
	if err != nil {
		t.Fatal(err)
	}
	fields := result.(map[string]any)
	pending, ok := s.checkProfessionalDelivery(s.repo, "user", req, call, fields)
	if !ok || pending.Status != "pending" || pending.EpisodeID == "" || pending.SourceVersion == "" {
		t.Fatalf("an episode is not a delivered storyboard: %+v", pending)
	}
	project, productionRow, err := s.dramaForUser("user", page.ProjectID)
	if err != nil {
		t.Fatal(err)
	}
	episode, err := s.repo.DramaEpisode(project.ID, pending.EpisodeID)
	if err != nil {
		t.Fatal(err)
	}
	if handled, err := lateAssetRun(s, project, productionRow).applyDirectStoryboard(episode); err != nil || !handled {
		t.Fatalf("direct storyboard: handled=%v err=%v", handled, err)
	}
	verified, ok := s.recheckProfessionalDelivery("user", req, pending)
	if !ok || verified.Status != "verified" || verified.OutputCount != 2 || verified.DurationMS != 4000 || verified.Adopted {
		t.Fatalf("imported storyboard missing or auto-adopted: %+v", verified)
	}
	if foreign, _ := s.recheckProfessionalDelivery("other", req, verified); foreign.Status == "verified" {
		t.Fatal("another account verified a private storyboard")
	}
	if err := db.Model(&model.DramaShot{}).Where("episode_id = ? AND position = ?", episode.ID, 1).Update("dialogue", "已改写").Error; err != nil {
		t.Fatal(err)
	}
	if changed, _ := s.recheckProfessionalDelivery("user", req, verified); changed.Status == "verified" {
		t.Fatal("stale dialogue was accepted as the original storyboard")
	}
}

func TestCloudAgentProfessionalProfileVerification(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	if err := db.Create(&model.Resource{ID: "identity", UserID: "user", Kind: "image", Status: model.ResourceStatusReady, MimeType: "image/png"}).Error; err != nil {
		t.Fatal(err)
	}
	record, err := s.SaveCreativeRecord("user", "", CreativeRecordInput{Kind: "persona", Name: "林青", Data: json.RawMessage(`{"source":"authorized","consent":true,"identityLocked":true,"appearance":"短发","imageResourceId":"identity","outfits":[{"id":"main","name":"常服","imageResourceId":"identity","clothing":"灰衫","hairstyle":"短发"}]}`)})
	if err != nil {
		t.Fatal(err)
	}
	req := CloudAgentRequest{ProfessionalSources: []AgentMemorySource{{Type: "persona", ID: record.ID}}}
	if err := s.validateAgentProfessionalSources("user", &req); err != nil {
		t.Fatal(err)
	}
	call := cloudAgentStoryboardCall(t, "persona_get_profile", "profile", map[string]any{"sourceIndex": 0})
	fields, err := s.professionalSourceResult("user", req, 0, call.Function.Name, "")
	if err != nil {
		t.Fatal(err)
	}
	item, ok := s.checkProfessionalDelivery(s.repo, "user", req, call, fields)
	if !ok || item.Status != "verified" || item.SourceID != record.ID || item.ResourceID != "identity" || !item.Adopted {
		t.Fatalf("unexpected profile binding: %+v", item)
	}
	fields["resourceId"] = "another"
	if forged, _ := s.checkProfessionalDelivery(s.repo, "user", req, call, fields); forged.Status == "verified" {
		t.Fatal("a mismatched receipt overrode the bound profile")
	}
	if err := db.Model(&model.Resource{}).Where("id = ?", "identity").Update("ETag", "changed").Error; err != nil {
		t.Fatal(err)
	}
	if stale, _ := s.recheckProfessionalDelivery("user", req, item); stale.Status == "verified" || stale.Adopted {
		t.Fatal("a changed profile resource retained an old verification")
	}
}

// Production plans share the existing DAG. An untrusted tool result or a
// prepared quote must never satisfy an asset dependency by itself.
func TestCloudAgentPlanProductionReceipt(t *testing.T) {
	state := cloudAgentRuntime{
		Request:   CloudAgentRequest{Production: &AgentProductionIntent{ID: "work", Kind: "canvas"}, PermissionMode: "request_approval"},
		Decisions: map[string]string{"approval": "approve"}, PlanRevision: 3,
		Plan: []cloudAgentPlanItem{
			{ID: "first", Title: "核对画布", ToolName: "canvas_get_state", Status: "done", Verification: "verified", ResultRefs: []string{"snapshot"}},
			{ID: "frame", Title: "归组", ToolName: "production_control", Domain: "canvas", Action: "frame", Status: "doing", DependsOn: []string{"first"}},
			{ID: "check", Title: "检查", Status: "pending", DependsOn: []string{"frame"}},
		},
	}
	a := productionAction{Mode: "prepare", Domain: "canvas", Action: "frame", UserID: "user", RunID: "run", ProductionID: "work", StepID: "frame", Version: "v1", Params: json.RawMessage(`{"nodeIds":["n"]}`)}
	if err := validateProductionStep(&state, a); err != nil {
		t.Fatal(err)
	}
	p := productionPayload{Action: a, Prepared: productionResult{Version: "v1"}, AuthorizationRevision: 1}
	raw, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	a.Mode, a.OperationKey, a.ApprovalID = "execute", "operation", "approval"
	a.Binding = &model.AgentProductionBinding{ID: "binding", RunID: a.RunID, UserID: a.UserID, ProductionID: a.ProductionID, StepID: a.StepID,
		Domain: a.Domain, Action: a.Action, OperationKey: a.OperationKey, PlanRevision: 3, ApprovalID: a.ApprovalID, InputDigest: productionInputDigest(p), PayloadJSON: string(raw), ObjectVersion: "v1"}
	if err := validateProductionStep(&state, a); err != nil {
		t.Fatal(err)
	}
	wrong := a
	wrong.Params = json.RawMessage(`{"nodeIds":["changed"]}`)
	if validateProductionStep(&state, wrong) == nil {
		t.Fatal("changed target received approval")
	}
	wrong = a
	wrong.StepID = "check"
	if validateProductionStep(&state, wrong) == nil {
		t.Fatal("wrong step was accepted")
	}
	state.observeProductionStep("run", a, productionResult{Pending: true}, nil)
	if state.PlanRevision != 3 || len(cloudAgentPlanView(&state).ReadyIDs) != 0 {
		t.Fatal("released successor before the original receipt")
	}
	a.Binding.ReceiptRef = "mutation-1"
	for _, test := range []struct {
		result productionResult
		fail   bool
	}{
		{productionResult{Waiting: true, ReceiptRef: "mutation-1"}, false},
		{productionResult{ReceiptRef: "another-result"}, false},
		{productionResult{}, false},
		{productionResult{ReceiptRef: "mutation-1"}, true},
	} {
		testState := state
		var cause error
		if test.fail {
			cause = BadAuthRequest("未完成")
		}
		testState.observeProductionStep("run", a, test.result, cause)
		if testState.Plan[1].Status == "done" || len(cloudAgentPlanView(&testState).ReadyIDs) > 0 {
			t.Fatal("incomplete receipt opened dependency")
		}
	}
	result := productionResult{ReceiptRef: "mutation-1"}
	stale := state
	stale.PlanRevision++
	stale.observeProductionStep("run", a, result, nil)
	if stale.Plan[1].Status == "done" {
		t.Fatal("stale receipt made progress")
	}
	state.observeProductionStep("run", a, result, nil)
	state.observeProductionStep("run", a, result, nil)
	if state.PlanRevision != 4 || state.Plan[1].Status != "done" || state.Plan[1].Verification != "verified" || cloudAgentNextPlanTitle(&state) != "检查" {
		t.Fatalf("receipt failed: %+v", state.Plan)
	}
}

func TestCloudAgentPlanProductionWindow(t *testing.T) {
	req := agentTestRequest()
	req.PermissionMode = "request_approval"
	req.Production = &AgentProductionIntent{ID: "work", Kind: "canvas"}
	state := cloudAgentRuntime{Request: req, Canonical: canonicalAgentRequest{Tools: cloudAgentTools(req)}}
	const original = `{"items":[{"id":"frame","title":"分组","status":"doing","toolName":"production_control","domain":"canvas","action":"frame"},{"id":"optional","title":"附加","status":"pending","optional":true}]}`
	if _, err := cloudAgentApplyPlanUpdate(&state, p1PlanCall(original)); err != nil {
		t.Fatal(err)
	}
	if _, err := cloudAgentApplyPlanUpdate(&state, p1PlanCall(`{"baseRevision":1,"items":[]}`)); err == nil {
		t.Fatal("deleted mandatory stage")
	}
	if _, err := cloudAgentApplyPlanUpdate(&state, p1PlanCall(`{"baseRevision":1,"items":[{"id":"frame","title":"分组","status":"done","toolName":"production_control","domain":"canvas","action":"frame"}]}`)); err == nil {
		t.Fatal("reported completion accepted")
	}
	if _, err := cloudAgentApplyPlanUpdate(&state, p1PlanCall(`{"baseRevision":1,"items":[{"id":"frame","title":"分组","status":"doing","toolName":"production_control","domain":"canvas","action":"frame"}]}`)); err != nil {
		t.Fatal(err)
	}
	if len(state.Plan) != 1 || state.PlanRevision != 2 {
		t.Fatal("optional skip failed")
	}
	state.ProductionPending = "original"
	if _, err := cloudAgentApplyPlanUpdate(&state, p1PlanCall(`{"baseRevision":2,"items":[]}`)); err == nil {
		t.Fatal("replanned an in-flight step")
	}
	state.ProductionPending = ""
	state.Plan[0].DependsOn = []string{"fact"}
	state.Plan = append(state.Plan, cloudAgentPlanItem{ID: "fact", Title: "文字", Status: "done", Verification: "reported"})
	state.Step = 3
	if validateProductionStep(&state, productionAction{Mode: "prepare", Domain: "canvas", Action: "frame", StepID: "frame", ProductionID: "work"}) == nil {
		t.Fatal("reported result cannot authorize a production dependency")
	}
}

func TestCloudAgentPlanProductionHandoff(t *testing.T) {
	s, db, head := productionViewFixture(t)
	if err := db.AutoMigrate(&model.EcommerceBatch{}, &model.EcommerceBatchItem{}); err != nil {
		t.Fatal(err)
	}
	run, state := agentInterjectionState(t, s, head.RootRunID)
	batch := model.EcommerceBatch{ID: "sample", UserID: run.UserID, IdempotencyKey: "original-sample", InputHash: "sku-version", Status: "completed", Version: 3, Approved: true, SampleFirst: true}
	if err := db.Create(&batch).Error; err != nil {
		t.Fatal(err)
	}
	part := model.EcommerceBatchItem{ID: "photo", BatchID: batch.ID, UserID: run.UserID, ProjectID: "product", ImageID: "slot", TaskID: "original-task", ResourceID: "original-image", Status: "succeeded"}
	if err := db.Create(&part).Error; err != nil {
		t.Fatal(err)
	}
	bind := func(step, action, object string, revision int, result productionResult) productionAction {
		t.Helper()
		a := productionAction{StepID: step, Domain: "ecommerce", Action: action, UserID: run.UserID, RunID: run.ID, ProductionID: head.ID, ProjectID: part.ProjectID, ObjectID: object,
			ApprovalID: "ap-" + step, OperationKey: "op-" + step}
		if action == "batch_control" {
			a.Params = json.RawMessage(`{"control":"approve"}`)
		}
		p := productionPayload{Action: a, Prepared: productionResult{Version: "quote"}, Result: result, AuthorizationRevision: 1}
		raw, err := json.Marshal(p)
		if err != nil {
			t.Fatal(err)
		}
		a.Binding = &model.AgentProductionBinding{ID: "binding-" + step, UserID: a.UserID, ProductionID: head.ID, RunID: run.ID, StepID: step, Domain: a.Domain, Action: action, ProjectID: a.ProjectID, ObjectID: object,
			InputDigest: productionInputDigest(p), OperationKey: a.OperationKey, PlanRevision: revision, ObjectVersion: p.Prepared.Version, ApprovalID: a.ApprovalID,
			NativeJobID: batch.ID, ReceiptRef: result.ReceiptRef, PayloadJSON: string(raw)}
		if err := s.repo.CreateAgentProductionBinding(a.Binding); err != nil {
			t.Fatal(err)
		}
		state.Decisions[a.ApprovalID] = "approve"
		return a
	}
	state.PlanRevision = 1
	state.Plan = []cloudAgentPlanItem{
		{ID: "images", Title: "商品样稿", ToolName: "production_control", Domain: "ecommerce", Action: "images", Status: "doing"},
		{ID: "release", Title: "通过同批样稿", ToolName: "production_control", Domain: "ecommerce", Action: "batch_control", Status: "pending", DependsOn: []string{"images"}},
		{ID: "delivery", Title: "检查成品", Status: "pending", DependsOn: []string{"images"}},
	}
	wait := productionResult{Waiting: true, NativeJobID: batch.ID, Version: "2"}
	original := bind("images", "images", "", 1, wait)
	state.observeProductionStep(run.ID, original, wait, nil)
	if len(cloudAgentPlanView(&state).ReadyIDs) != 1 || cloudAgentNextPlanTitle(&state) != "通过同批样稿" {
		t.Fatalf("unexpected wait state %+v", state.Plan)
	}
	state.Plan[1].Status = "doing"
	state.PlanRevision++
	final := productionResult{ReceiptRef: batch.ID, NativeJobID: batch.ID, Version: "3"}
	resume := bind("release", "batch_control", batch.ID, state.PlanRevision, final)
	resume.Mode = "execute"
	if err := validateProductionStep(&state, resume); err != nil {
		t.Fatal(err)
	}
	wrong := resume
	wrong.ObjectID = "other"
	wrong.Mode, wrong.Binding = "prepare", nil
	if err := validateProductionStep(&state, wrong); err == nil {
		t.Fatal("accepted a different batch")
	}
	state.observeProductionStep(run.ID, resume, final, nil)
	if state.Plan[1].Status != "done" || state.Plan[0].Status == "done" {
		t.Fatal("control receipt alone released a waiting step")
	}
	if err := reconcileProductionHandoff(s.repo, run, &state, wrong, final); err != nil || state.Plan[0].Status == "done" {
		t.Fatal("unbound action advanced the plan")
	}
	oldVersion := final
	oldVersion.Version = "2"
	if err := reconcileProductionHandoff(s.repo, run, &state, resume, oldVersion); err != nil || state.Plan[0].Status == "done" {
		t.Fatal("old native revision advanced the plan")
	}
	if err := reconcileProductionHandoff(s.repo, run, &state, resume, final); err != nil {
		t.Fatal(err)
	}
	if state.Plan[0].Status != "done" || state.Plan[0].ApprovalID != original.ApprovalID || cloudAgentNextPlanTitle(&state) != "检查成品" {
		t.Fatalf("resume did not release original dependency %+v", state.Plan)
	}
	confirmed, err := s.repo.AgentProductionBinding(run.UserID, original.OperationKey)
	if err != nil || confirmed.ReceiptRef != batch.ID || confirmed.Revision != 2 {
		t.Fatalf("original receipt missing: %v", err)
	}
	if err := reconcileProductionHandoff(s.repo, run, &state, resume, final); err != nil {
		t.Fatal(err)
	}
	replayed, err := s.repo.AgentProductionBinding(run.UserID, original.OperationKey)
	if err != nil || replayed.Revision != confirmed.Revision {
		t.Fatalf("replayed control rewrote original binding: %v", err)
	}
}
