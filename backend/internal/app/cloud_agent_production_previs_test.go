package app

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func TestProductionPrevisOfficeAndLocalCamera(t *testing.T) {
	s, canvas := previsMutationFixture(t)
	req := agentTestRequest()
	req.CanvasID = canvas.ID
	req.PermissionMode = "request_approval"
	a := productionAction{Domain: "previs", Action: "scene", Mode: "read", UserID: "user", RunID: "office-run", StepID: "plan", ProjectID: canvas.ID, State: &cloudAgentRuntime{Request: req}}
	before, err := s.productionPrevis(t.Context(), a)
	if err != nil || before.Version == "" {
		t.Fatalf("canvas digest missing: %v", err)
	}
	a.Action = "models"
	a.Params = json.RawMessage(`{"modelQuery":"办公椅"}`)
	models, err := s.productionPrevis(t.Context(), a)
	if err != nil || len(creationMaps(models.Data.(map[string]any)["items"])) == 0 {
		t.Fatalf("missing office catalog: %v", err)
	}
	a.Mode, a.Action, a.Version, a.ObjectID = "prepare", "create", before.Version, "office"
	a.Params = json.RawMessage(`{"title":"办公室谈判","templateId":"dialogue"}`)
	plan, err := s.productionPrevis(t.Context(), a)
	if err != nil || plan.Version != before.Version || plan.ReceiptRef != "" {
		t.Fatalf("unsafe prepare: %+v %v", plan, err)
	}
	a.Mode = "execute"
	if _, err = s.productionPrevis(t.Context(), a); err == nil {
		t.Fatal("unapproved execution")
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		t.Fatal(err)
	}
	initial := previsMutationCall(t, "create-office", "previs_scene_create", map[string]any{"canvasSnapshotHash": before.Version, "title": "办公室谈判", "templateId": "dialogue", "sceneId": "office"})
	created, err := applyCloudAgentPrevisMutation(s.repo, "user", canvas.ID, initial, policy)
	if err != nil {
		t.Fatal(err)
	}
	snapshot := previsResultString(t, created, "snapshotHash")
	patch := func(hash string, ops string) (any, error) {
		t.Helper()
		return applyCloudAgentPrevisMutation(s.repo, "user", canvas.ID, previsMutationCall(t, "frame-office", "previs_apply_patch", map[string]any{"sceneId": "office", "operations": json.RawMessage(ops), "snapshotHash": hash}), policy)
	}
	established, err := patch(snapshot, `[
 {"type":"object_add","id":"chair","kind":"prop","propId":"a38786","position":[0,0,-1]},
 {"type":"object_add","id":"desk","kind":"prop","propId":"a16978","position":[0,0,0]},
 {"type":"object_update","id":"office-actor-1","position":[0,0,-1]},
 {"type":"object_update","id":"office-actor-2","position":[0,0,1]},
 {"type":"shot_add","id":"reverse","cameraId":"office-camera-1","duration":4},
 {"type":"camera_add","id":"third","position":[2,1,3],"target":[0,1,0]},
 {"type":"shot_add","id":"boss","cameraId":"third","shotSize":"close_up"},
 {"type":"camera_add","id":"fourth","position":[1,1,3],"target":[0,1,0]},
 {"type":"shot_add","id":"push","cameraId":"fourth","cameraMove":"push_in"},
 {"type":"camera_keyframe_upsert","id":"fourth","position":[1,1,3],"time":0},
 {"type":"camera_keyframe_upsert","id":"fourth","position":[0.5,1,2],"time":2,"params":{"timeBezier":[0.2,0,0.8,1]}}
 ]`)
	if err != nil {
		t.Fatal(err)
	}
	base := previsResultString(t, established, "snapshotHash")
	for _, bad := range []string{
		`[{"type":"camera_update","id":"office-camera-1","focalLength":70}]`,
		`[{"type":"camera_update","id":"office-camera-1","shotId":"boss","cameraId":"wrong","focalLength":70}]`,
		`[{"type":"camera_keyframe_upsert","id":"fourth","position":[0,1,1],"time":1,"params":{"timeBezier":[-1,0,2,1]}}]`,
		`[{"type":"object_replace_model","id":"chair","propId":"invalid-id"}]`,
	} {
		if _, err = patch(base, bad); err == nil {
			t.Fatalf("invalid operation succeeded: %s", bad)
		}
	}
	closer, err := patch(base, `[{"type":"camera_update","id":"office-camera-1","shotId":"reverse","cameraId":"second","focalLength":70,"params":{"sensor":{"width":36,"height":24,"fit":"horizontal"},"focusSubjectId":"office-actor-2","focusAnchor":"eyes","lensKey":{"time":1,"aperture":4}}}]`)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = patch(base, `[{"type":"camera_update","id":"second","focalLength":80}]`); err == nil {
		t.Fatal("stale snapshot accepted")
	}
	_, doc, err := cloudAgentPrevisCanvas(s.repo, "user", canvas.ID)
	if err != nil {
		t.Fatal(err)
	}
	scene, _ := findPrevisScene(creationMaps(doc["previsScenes"]), "office")
	optics := projectAgentPrevisOptics(scene, "reverse")
	if optics["cameraId"] != "second" || optics["lensKeysCount"] != 1 || len(creationMaps(scene["cameras"])) != 4 || len(creationMaps(scene["shots"])) != 4 || creationHash(scene) != previsResultString(t, closer, "snapshotHash") {
		t.Fatalf("camera split lost data: %+v", optics)
	}
	first, _ := findPrevisShot(scene, "office-shot-1")
	if first["cameraId"] != "office-camera-1" || numberValue(cloudAgentPrevisFindByID(creationMaps(scene["cameras"]), "office-camera-1")["focalLength"], 0) == 70 {
		t.Fatal("modified the original shot")
	}
	a.Mode, a.Action, a.Version, a.Params = "read", "status", "", json.RawMessage(`{"shotId":"reverse","includeOptics":true}`)
	if current, err := s.productionPrevis(t.Context(), a); err != nil || current.Version != creationHash(scene) {
		t.Fatalf("wrong returned version: %v", err)
	}
	a.State.Request.TargetScope = &CloudAgentTargetScope{}
	if _, err := s.productionPrevis(t.Context(), a); err == nil {
		t.Fatal("target escaped canvas selection")
	}
	a.State.Request.TargetScope = nil
	a.UserID = "other"
	if _, err := s.productionPrevis(t.Context(), a); err == nil {
		t.Fatal("cross-account scene read")
	}
}

func TestProductionPrevisBrowserClaimAndReceipt(t *testing.T) {
	s, canvas := previsMutationFixture(t)
	req := agentTestRequest()
	req.CanvasID = canvas.ID
	req.PermissionMode = "auto"
	policy, err := s.RuntimePolicy()
	if err != nil {
		t.Fatal(err)
	}
	doc, err := creationDocument(canvas.PayloadJSON)
	if err != nil {
		t.Fatal(err)
	}
	create := previsMutationCall(t, "create", "previs_scene_create", map[string]any{"canvasSnapshotHash": cloudAgentCanvasHash(doc), "sceneId": "talk", "title": "谈判", "templateId": "dialogue"})
	if _, err = applyCloudAgentPrevisMutation(s.repo, "user", canvas.ID, create, policy); err != nil {
		t.Fatal(err)
	}
	root, err := s.CreateCloudAgentRun("user", req, "")
	if err != nil {
		t.Fatal(err)
	}
	call := previsMutationCall(t, "review", "previs_preview", map[string]any{"sceneId": "talk", "shotId": "talk-shot-1", "output": "review", "subjectId": "talk-actor-1", "partnerId": "talk-actor-2"})
	result, err := cloudAgentPrevisPreview(s.repo, "user", canvas.ID, call)
	if err != nil || !cloudAgentPageObservationRequired(call, result) {
		t.Fatalf("not waiting: %v", err)
	}
	raw, _ := json.Marshal(result)
	run, state := agentInterjectionState(t, s, root.ID)
	state.Canonical.Messages = []map[string]any{{"role": "assistant", "tool_calls": []cloudAgentCall{call}}, {"role": "tool", "tool_call_id": call.ID, "content": string(raw)}}
	if err = s.repo.MutateCloudAgent("user", root.ID, run.Revision, func(current *model.CloudAgentExecution, _ *repository.Repository) error {
		cloudAgentApplyPageObservation(run, current, &state, call, result, nil)
		return cloudAgentSave(current, &state)
	}); err != nil {
		t.Fatal(err)
	}
	run, state = agentInterjectionState(t, s, root.ID)
	if run.Status != "waiting_user" || cloudAgentPageObservationExpired(run, &state, time.Now().Add(time.Minute)) || !cloudAgentPageObservationExpired(run, &state, time.Now().Add(11*time.Minute)) {
		t.Fatal("render did not have its own deadline")
	}
	request := CloudAgentPageObservationRequest{CallID: "review", Action: "previs", Message: "test"}
	if err = s.ObserveCloudAgentPage("user", root.ID, request); err == nil {
		t.Fatal("plain text accepted as a rendered result")
	}
	receipt := &CloudAgentPrevisReceipt{Phase: "claim", ClaimID: strings.Repeat("a", 32), SnapshotHash: previsResultString(t, result, "snapshotHash")}
	request.Previs = receipt
	if err = s.ObserveCloudAgentPage("user", root.ID, request); err != nil {
		t.Fatal(err)
	}
	receipt.ClaimID = strings.Repeat("b", 32)
	if err = s.ObserveCloudAgentPage("user", root.ID, request); err == nil {
		t.Fatal("second tab acquired live claim")
	}
	receipt.ClaimID, receipt.Phase = strings.Repeat("a", 32), "complete"
	receipt.Risks = []previsCaptureRisk{{Start: 4, End: 9, Message: "镜外区间"}}
	if err = s.ObserveCloudAgentPage("user", root.ID, request); err == nil {
		t.Fatal("out-of-shot evidence accepted")
	}
	receipt.Risks[0].End = 4.5
	for range 2 {
		if err = s.ObserveCloudAgentPage("user", root.ID, request); err != nil {
			t.Fatal(err)
		}
	}
	_, state = agentInterjectionState(t, s, root.ID)
	if state.PendingPageObservation != nil || !previsObservationStored(&state, request) {
		t.Fatal("missing browser receipt")
	}
	receipt.Phase = "claim"
	if err = s.ObserveCloudAgentPage("user", root.ID, request); err == nil {
		t.Fatal("replayed claim allowed new output")
	}
}
