package app

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/agent/orchestration"
	agentruntime "yingce/backend/internal/agent/runtime"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func TestCloudAgentAdmissionFairnessAndCancellation(t *testing.T) {
	now := time.Now()
	queue := agentAdmission{users: map[string]int{"busy": 1}, active: 1, lastUser: "busy"}
	busy := &agentAdmissionWaiter{user: "busy", entered: now}
	normal := &agentAdmissionWaiter{user: "normal", entered: now}
	recovery := &agentAdmissionWaiter{user: "recovery", recovery: true, entered: now}
	queue.queue = []*agentAdmissionWaiter{busy, normal, recovery}
	if queue.next(now) != recovery {
		t.Fatal("missing bounded recovery priority")
	}
	queue.recoveries = 2
	if queue.next(now) != normal {
		t.Fatal("continuous recoveries starved ordinary work")
	}
	if queue.next(now.Add(6*time.Second)) != normal {
		t.Fatal("an aged backlog took two turns while another account waited")
	}
	queue.lastUser = normal.user
	if queue.next(now.Add(6*time.Second)) != busy {
		t.Fatal("aged work did not get a turn after another account")
	}
	queue.remove(normal)
	if queue.waiting() != 2 {
		t.Fatal("cancelled ticket retained")
	}
	s, _, root := interjectionPiRoot(t)
	s.agentAdmission.active = 64
	ctx := agentruntime.WithAdmission(t.Context(), time.Now().Add(20*time.Millisecond), false)
	invoked := false
	err := s.withGlobalAgentSlot(ctx, "user", root.ID, func(context.Context) error { invoked = true; return nil })
	if reason, ok := agentruntime.AdmissionReason(err); !ok || reason != "queue_timeout" || invoked || s.agentAdmission.waiting() != 0 {
		t.Fatalf("deadline leaked a ticket or executed work: %v", err)
	}
}

func TestCloudAgentAdmissionRetainsFIFOAfterRemoteContention(t *testing.T) {
	now := time.Now()
	a := &agentAdmission{}
	first := &agentAdmissionWaiter{user: "a", entered: now}
	second := &agentAdmissionWaiter{user: "a", entered: now}
	other := &agentAdmissionWaiter{user: "b", entered: now}
	a.queue = []*agentAdmissionWaiter{first, second, other}
	if !a.take(first, 2) || a.waiting() != 3 || a.take(second, 2) {
		t.Fatal("in-flight cross-instance claim lost its queue position")
	}
	a.requeue(first, 100*time.Millisecond, true)
	if !a.take(other, 2) {
		t.Fatal("denied account blocked another account")
	}
	a.remove(other)
	a.release(other.user)
	if a.next(now.Add(time.Second)) != first || a.active != 0 || a.waiting() != 2 {
		t.Fatal("a local successor overtook an older waiter")
	}
}

func TestCloudAgentRunnerLeaseOwnershipAndHandoff(t *testing.T) {
	s, _, root := interjectionPiRoot(t)
	var stale context.Context
	called := 0
	other := &Service{repo: s.repo}
	err := s.withAgentRunnerLease(t.Context(), "user", root.ID, func(owner context.Context) error {
		stale = owner
		if err := other.withAgentRunnerLease(t.Context(), "user", root.ID, func(context.Context) error {
			t.Fatal("second owner ran before the first released")
			return nil
		}); !errors.Is(err, errAgentRunnerBusy) {
			t.Fatalf("competing owner: %v", err)
		}
		if err := s.withAgentRunnerHandoff(owner, "user", root.ID, func(context.Context) error { called++; return nil }); err != nil {
			return err
		}
		s.agentRunnerFailure(owner, "user", root.ID, &agentruntime.AdmissionError{Reason: "queue_full"})
		return nil
	})
	if err != nil || called != 1 {
		t.Fatalf("first owner: %d, %v", called, err)
	}
	if err := other.withAgentRunnerLease(t.Context(), "user", root.ID, func(owner context.Context) error {
		if stale.Err() == nil || s.repo.ValidateCloudAgentRunner(stale, "user", root.ID) == nil {
			t.Fatal("a drained owner remained valid")
		}
		s.agentRunnerFailure(stale, "user", root.ID, errors.New("late failure"))
		return s.repo.ValidateCloudAgentRunner(owner, "user", root.ID)
	}); err != nil {
		t.Fatal(err)
	}
	run, state := agentInterjectionState(t, s, root.ID)
	if run.Status != "running" || run.RunnerToken != "" || run.RunnerExpiresAt != 0 || len(state.TaskIDs) != 1 || len(state.Events) == 0 || state.Events[len(state.Events)-1].Type != "agent_queue" {
		t.Fatal("queue refusal terminated or charged the original run")
	}
}

func TestCloudAgentAdmissionPreservesUnsubmittedDeadline(t *testing.T) {
	s, db, root := interjectionPiRoot(t)
	past := time.Now().Add(-time.Second).UTC()
	original := agentruntime.WithAdmission(t.Context(), past, false)
	err := s.withAgentRunnerLease(original, "user", root.ID, func(owner context.Context) error {
		s.agentRunnerFailure(owner, "user", root.ID, &agentruntime.AdmissionError{Reason: "queue_full"})
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(time.Minute)
	routed, err := s.routeAgentBeforeAdmission(t.Context(), "user", root.ID, &deadline)
	if err != nil || routed || !deadline.Equal(past) {
		t.Fatalf("recovery extended original deadline: %v %v %v", deadline, routed, err)
	}
	s.runOwnedCloudAgent(t.Context(), "user", root.ID)
	run, state := agentInterjectionState(t, s, root.ID)
	if run.Status != "failed" || len(state.TaskIDs) != 1 || run.FailureMessage != errAgentQueueExpired.Error() || s.agentAdmission.waiting() != 0 {
		t.Fatalf("unsubmitted timeout: status=%s tasks=%v failure=%q", run.Status, state.TaskIDs, run.FailureMessage)
	}
	last := state.Events[len(state.Events)-1]
	if last.Type != "run_failed" || stringField(last.Payload, "reason") != "queue_timeout" {
		t.Fatalf("stale queue status: %+v", last)
	}
	var orders int64
	if err := db.Model(&model.BillingOrder{}).Where("user_id = ?", "user").Count(&orders).Error; err != nil || orders != 0 {
		t.Fatalf("unsubmitted timeout purchased work: %d %v", orders, err)
	}
}

func TestCloudAgentAdmissionDoesNotWaitForApproval(t *testing.T) {
	s, db, root := interjectionPiRoot(t)
	run, state := agentInterjectionState(t, s, root.ID)
	interjectionApprovalRun(t, s, db, run, &state)
	s.agentAdmission.active = 64
	ctx := agentruntime.WithAdmission(t.Context(), time.Now().Add(-time.Second), true)
	if err := s.runCloudAgentPiSession(ctx, "user", root.ID); err != nil || s.agentAdmission.waiting() != 0 {
		t.Fatalf("paused approval entered Node queue: %v", err)
	}
}

func TestCloudAgentRunnerInterruptionHasBoundAndNeverBuys(t *testing.T) {
	s, db, root := interjectionPiRoot(t)
	for i := 0; i < 3; i++ {
		err := s.withAgentRunnerLease(t.Context(), "user", root.ID, func(owner context.Context) error {
			s.agentRunnerFailure(owner, "user", root.ID, io.ErrUnexpectedEOF)
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
		run, state := agentInterjectionState(t, s, root.ID)
		if len(state.TaskIDs) != 1 || i < 2 && run.Status != "running" || i == 2 && run.Status != "failed" {
			t.Fatalf("unexpected interruption #%d: %s %v", i+1, run.Status, state.TaskIDs)
		}
	}
	var orders int64
	if err := db.Model(&model.BillingOrder{}).Where("user_id = ?", "user").Count(&orders).Error; err != nil || orders != 0 {
		t.Fatalf("transport loss purchased work: %d %v", orders, err)
	}
}

func TestCloudAgentRunnerRepairsMissingExecutionOnly(t *testing.T) {
	s, db, root := interjectionPiRoot(t)
	if err := db.Exec("UPDATE tasks SET agent_execution_ready = false WHERE id = ?", root.ID).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Where("run_id = ?", root.ID).Delete(&model.CloudAgentMessageRecord{}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Where("run_id = ?", root.ID).Delete(&model.CloudAgentEventRecord{}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Where("id = ?", root.ID).Delete(&model.CloudAgentExecution{}).Error; err != nil {
		t.Fatal(err)
	}
	s.recoverPendingAgentRoots()
	s.recoverPendingAgentRoots()
	row, err := s.repo.CloudAgentControl("user", root.ID)
	if err != nil || row.Revision != 1 || row.Status != "running" {
		t.Fatalf("missing execution not repaired: %+v %v", row, err)
	}
	if pending, err := s.repo.CloudAgentPendingRootsAfter(""); err != nil || len(pending) != 0 {
		t.Fatalf("root still reserved: %+v %v", pending, err)
	}
	var orders int64
	if err := db.Model(&model.BillingOrder{}).Where("user_id = ?", "user").Count(&orders).Error; err != nil || orders != 0 {
		t.Fatalf("repair bought a task: %d, %v", orders, err)
	}
}

func TestStartCloudAgentPiDoesNotRestartAnActiveRunner(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	s := &Service{piRunners: map[string]context.CancelFunc{"run-a": cancel}}
	s.startCloudAgentPi("user-a", "run-a")

	if err := ctx.Err(); err != nil {
		t.Fatalf("duplicate start cancelled the active Pi runner: %v", err)
	}
}

// 审批恢复时旧会话可能还在收尾：不能取消它，也不能丢弃恢复请求。
func TestResumeCloudAgentPiQueuesRestartWhileRunnerIsExiting(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	s := &Service{piRunners: map[string]context.CancelFunc{"run-a": cancel}}
	s.resumeCloudAgentPi("user-a", "run-a")

	if err := ctx.Err(); err != nil {
		t.Fatalf("resume cancelled the exiting Pi runner: %v", err)
	}
	if _, queued := s.piRunnerRestarts["run-a"]; !queued {
		t.Fatal("resume request was dropped while the previous runner was still exiting")
	}
}

func TestCloudAgentPiSessionSnapshotMonotonic(t *testing.T) {
	s, _, _, _ := creationTestService(t)
	run, err := s.CreateCloudAgentRun("user", unboundAgentTestRequest("snapshot"), "")
	if err != nil {
		t.Fatal(err)
	}
	save := func(jsonl string) error {
		_, err := s.handlePiSessionSnapshot("user", run.ID, map[string]any{"sessionJSONL": jsonl})
		return err
	}
	const head = `{"type":"session","version":3,"id":"pi-session","cwd":"/"}` + "\n"
	const first = head + `{"type":"message","id":"a","parentId":null,"message":{"role":"user","content":"hello"}}` + "\n"
	const next = first + `{"type":"message","id":"b","parentId":"a","message":{"role":"assistant","content":[]}}` + "\n"
	const fork = first + `{"type":"message","id":"c","parentId":"a","message":{"role":"assistant","content":[]}}` + "\n"
	for _, value := range []string{first, next, next, first} {
		if err := save(value); err != nil {
			t.Fatal(err)
		}
	}
	if err := save(next + "{"); err == nil {
		t.Fatal("accepted a partial snapshot line")
	}
	if err := save(fork); !errors.Is(err, repository.ErrCreationConflict) {
		t.Errorf("accepted a divergent snapshot: %v", err)
	}
	got, err := s.repo.CloudAgentPiSession("user", run.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.SessionJSONL != next || got.Revision != 2 {
		t.Fatalf("duplicate or delayed snapshot rewrote durable history: revision=%d, jsonl=%q", got.Revision, got.SessionJSONL)
	}
}

func TestCloudAgentPiSnapshotDeltaRevisionAndReplay(t *testing.T) {
	s, _, _, _ := creationTestService(t)
	root, err := s.CreateCloudAgentRun("user", unboundAgentTestRequest("snapshot-delta"), "")
	if err != nil {
		t.Fatal(err)
	}
	packet := func(body map[string]any) map[string]json.RawMessage {
		result := map[string]json.RawMessage{}
		for k, v := range body {
			raw, err := json.Marshal(v)
			if err != nil {
				t.Fatal(err)
			}
			result[k] = raw
		}
		return result
	}
	event := func(ctx context.Context, p map[string]json.RawMessage) (any, error) {
		return s.cloudAgentPiEvent(ctx, "user", root.ID, p)
	}
	request := cloudAgentPiProcessRequest{RunId: root.ID, UserId: "user", Features: map[string]any{"snapshotDelta": true}}
	bound := bindPiSnapshotCursor(request, cloudAgentPiBridge{Event: event, Model: func(ctx context.Context, _ map[string]json.RawMessage) (any, error) {
		r, hash, ok := piSnapshotWatermark(ctx, "user", root.ID)
		if !ok || r != 2 || hash == "" {
			t.Fatal("model callback did not see the latest snapshot")
		}
		return hash, nil
	}})
	send := bound.Event
	prefix := `{"type":"session","version":3,"id":"pi-test"}` + "\n" + `{"type":"message","id":"a","message":{"role":"user","content":"` + strings.Repeat("界🎬", 10000) + `"}}` + "\n"
	const delta = `{"type":"message","id":"b","parentId":"a","message":{"role":"assistant","content":"画面已更新"}}` + "\n"
	full := packet(map[string]any{"type": "session_snapshot", "sessionJSONL": prefix})
	damaged := packet(map[string]any{"type": "session_snapshot", "sessionJSONL": prefix})
	raw := damaged["sessionJSONL"]
	raw[strings.Index(string(raw), "界")] = 0xff
	if _, err := send(t.Context(), damaged); err == nil {
		t.Fatal("malformed UTF-8 became the snapshot base")
	}
	if _, err := send(t.Context(), full); err != nil {
		t.Fatal(err)
	}
	baseUsage, err := s.repo.AgentStoredBytes("user")
	if err != nil {
		t.Fatal(err)
	}
	command := func(text string) map[string]json.RawMessage {
		return packet(map[string]any{"type": "session_snapshot_delta", "baseRevision": 1, "baseBytes": len(prefix), "baseHash": hashContentSHA256(prefix), "append": text})
	}
	if _, err := event(t.Context(), command(delta)); err == nil {
		t.Fatal("unnegotiated delta accepted")
	}
	for _, bad := range []string{"", "\n", strings.TrimSuffix(delta, "\n"), "{}\n", delta + "{\n", prefix} {
		if _, err := send(t.Context(), command(bad)); err == nil {
			t.Fatal("accepted incomplete line or new header")
		}
	}
	for field, value := range map[string]any{"baseRevision": 2, "baseBytes": len([]rune(prefix)), "baseHash": hashContentSHA256("other")} {
		p := command(delta)
		p[field] = packet(map[string]any{field: value})[field]
		if _, err := send(t.Context(), p); !errors.Is(err, repository.ErrCreationConflict) {
			t.Fatalf("%s: %v", field, err)
		}
	}
	bad := command(delta)
	bad["append"] = json.RawMessage{'"', 0xff, '"'}
	if _, err := send(t.Context(), bad); err == nil {
		t.Fatal("malformed UTF-8 accepted")
	}
	other := request
	other.UserId = "other"
	if _, err := bindPiSnapshotCursor(other, cloudAgentPiBridge{Event: event}).Event(t.Context(), command(delta)); err == nil {
		t.Fatal("cross-user append accepted")
	}
	request.SessionJSONL = prefix
	request.sessionRevision = 1
	stale := bindPiSnapshotCursor(request, cloudAgentPiBridge{Event: event}).Event
	for range 2 {
		reply, err := send(t.Context(), command(delta))
		if err != nil || reply.(map[string]any)["revision"] != int64(2) {
			t.Fatalf("delta replay: %v %v", reply, err)
		}
	}
	if _, err := stale(t.Context(), command(strings.ReplaceAll(delta, "画面已更新", "另一分支"))); !errors.Is(err, repository.ErrCreationConflict) {
		t.Fatalf("fork overwritten: %v", err)
	}
	if _, err := stale(t.Context(), command(delta)); err != nil {
		t.Fatal(err)
	}
	if h, err := bound.Model(t.Context(), nil); err != nil || h != hashContentSHA256(prefix+delta) {
		t.Fatal("wrong model watermark")
	}
	saved, err := s.repo.CloudAgentPiSession("user", root.ID)
	if err != nil || saved.SessionJSONL != prefix+delta || saved.Revision != 2 {
		t.Fatalf("delta lost or repeated: %v", err)
	}
	after, err := s.repo.AgentStoredBytes("user")
	if err != nil || after != baseUsage+int64(len(delta)) {
		t.Fatalf("quota delta=%d err=%v", after-baseUsage, err)
	}
	last := `{"type":"custom","id":"c","parentId":"b","data":"审批结束"}` + "\n"
	resumed := cloudAgentPiProcessRequest{RunId: root.ID, UserId: "user", SessionJSONL: saved.SessionJSONL, sessionRevision: saved.Revision, Features: map[string]any{"snapshotDelta": true}}
	final := packet(map[string]any{"type": "session_snapshot_delta", "baseRevision": saved.Revision, "baseBytes": len(saved.SessionJSONL), "baseHash": hashContentSHA256(saved.SessionJSONL), "append": last, "final": true})
	if _, err := bindPiSnapshotCursor(resumed, cloudAgentPiBridge{Event: event}).Event(t.Context(), final); err != nil {
		t.Fatal(err)
	}
	saved, err = s.repo.CloudAgentPiSession("user", root.ID)
	if err != nil || saved.SessionJSONL != prefix+delta+last || saved.Revision != 3 {
		t.Fatalf("resume did not append final complete entry: %v", err)
	}
}

func TestCloudAgentPiToolSchemaReference(t *testing.T) {
	t.Setenv("YINGCE_AGENT_TOOL_SCHEMA_REF", "1")
	t.Setenv("YINGCE_AGENT_SNAPSHOT_DELTA", "1")
	s, _, _, _ := creationTestService(t)
	root, err := s.CreateCloudAgentRun("user", unboundAgentTestRequest("tool-ref"), "")
	if err != nil {
		t.Fatal(err)
	}
	_, state := agentInterjectionState(t, s, root.ID)
	request, err := s.buildEnhancedPiRequest(t.Context(), EnhancedPiRequestParams{UserID: "user", RunID: root.ID, RuntimeState: &state, Canonical: &state.Canonical, SessionRevision: 7})
	if err != nil {
		t.Fatal(err)
	}
	if request.Features["snapshotRevision"] != int64(7) || request.Features["snapshotDelta"] != true {
		t.Fatal("missing session negotiation")
	}
	id, _ := request.Features["toolSchemaId"].(string)
	if id == "" || len(request.Tools) < 2 {
		t.Fatal("missing tool schema reference")
	}
	model := cloudAgentPiModelRequest{ToolSchemaID: id}
	for _, tool := range request.Tools {
		model.ToolNames = append(model.ToolNames, stringValue(tool["name"]))
	}
	check := func(user, run string, valid bool) {
		t.Helper()
		err := validateAgentBridgeTools(user, run, model, state.Canonical.Tools)
		if (err == nil) != valid {
			t.Fatalf("unexpected schema verdict: %v", err)
		}
	}
	check("user", root.ID, true)
	check("other", root.ID, false)
	check("user", root.ID+"-other", false)
	model.ToolNames[0], model.ToolNames[1] = model.ToolNames[1], model.ToolNames[0]
	check("user", root.ID, false)
	model.ToolNames[0], model.ToolNames[1] = model.ToolNames[1], model.ToolNames[0]
	model.Tools = request.Tools
	check("user", root.ID, false)
	model.Tools = nil
	t.Setenv("YINGCE_AGENT_TOOL_SCHEMA_REF", "0")
	check("user", root.ID, false)
	model = cloudAgentPiModelRequest{Tools: request.Tools}
	check("user", root.ID, true)
}

func TestCloudAgentChildCheckpointLifecycle(t *testing.T) {
	makeChild := func(step, task string, revision int) orchestration.Child {
		t.Helper()
		c, err := orchestration.NewChild("u", "parent", step, "research", "查阅材料", revision)
		if err != nil {
			t.Fatal(err)
		}
		c.TaskID = task
		return c
	}
	original := makeChild("one", "task1", 1)
	if duplicate := makeChild("one", "task1", 1); duplicate != original {
		t.Fatal("admission retry changed identity")
	}
	if _, err := orchestration.NewChild("u", original.ID, "grandchild", "research", "嵌套", 1); err == nil {
		t.Fatal("recursive delegation accepted")
	}
	validate := func(children ...orchestration.Child) error { return orchestration.Validate(children, "u", "parent") }
	other := makeChild("one", "task2", 2)
	if err := validate(original, other); err != nil {
		t.Fatal(err)
	}
	if err := validate(original, original); err == nil {
		t.Fatal("duplicate child accepted")
	}
	if err := validate(original, makeChild("two", "task1", 1)); err == nil {
		t.Fatal("shared billable task accepted")
	}
	if err := validate(original, other, makeChild("three", "task3", 1)); err == nil {
		t.Fatal("third running child accepted")
	}
	if err := orchestration.Validate(make([]orchestration.Child, orchestration.MaxChildren+1), "u", "parent"); err == nil {
		t.Fatal("oversized checkpoint accepted")
	}
	for _, tc := range []struct{ user, run string }{{"u2", "parent"}, {"u", "wrong-parent"}} {
		if err := orchestration.Validate([]orchestration.Child{original}, tc.user, tc.run); err == nil {
			t.Fatal("wrong owner or parent accepted")
		}
	}
	tampered := original
	tampered.StepID = "different"
	if err := validate(tampered); err == nil {
		t.Fatal("mismatched step accepted")
	}
	tampered = original
	tampered.ReservedMicrocredits = -1
	if err := validate(tampered); err == nil {
		t.Fatal("negative credit reservation accepted")
	}
	if err := original.Finish("succeeded", "已核对"); err != nil {
		t.Fatal(err)
	}
	if err := original.Finish("succeeded", "已核对"); err != nil {
		t.Fatal("identical replay failed", err)
	}
	if err := original.Finish("failed", "冲突"); err == nil || original.Status != "succeeded" || original.Result != "已核对" {
		t.Fatal("terminal result replaced")
	}
	if err := validate(original, other, makeChild("three", "task3", 1)); err != nil {
		t.Fatal(err)
	}
	for _, status := range []string{"cancelled", "failed"} {
		pending := makeChild("pending", "", 1)
		if err := validate(pending); err == nil {
			t.Fatal("running without a task")
		}
		if err := pending.Finish("succeeded", "未提交"); err == nil {
			t.Fatal("success without a task")
		}
		if err := pending.Finish(status, ""); err != nil {
			t.Fatal(err)
		}
		if err := validate(pending); err != nil {
			t.Fatal(err)
		}
		if err := pending.Finish("running", ""); err == nil {
			t.Fatal("resurrected terminal child")
		}
	}
}
