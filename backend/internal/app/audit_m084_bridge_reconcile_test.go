package app

import (
	"encoding/json"
	"errors"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"yingce/backend/internal/bridge"
	"yingce/backend/internal/database"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/platform"
	"yingce/backend/internal/repository"
)

func newAuditM084Service(t *testing.T) (*Service, *gorm.DB, string) {
	t.Helper()
	tmp := t.TempDir()
	db, err := gorm.Open(sqlite.Open(filepath.Join(tmp, "bridge-audit.db")), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := database.MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	svc := New(repository.New(db), tmp)
	admin := &model.User{ID: "admin-m084", Username: "admin-m084", Role: model.UserRoleAdmin, Status: model.UserStatusActive}
	user := &model.User{ID: "user-m084", Username: "user-m084", Role: model.UserRoleUser, Status: model.UserStatusActive}
	if err := db.Create(admin).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(user).Error; err != nil {
		t.Fatal(err)
	}
	features := platform.DefaultFeatureAvailability()
	features.LocalBridgeEnabled = true
	if _, err := svc.UpdateFeatureAvailability(admin, features); err != nil {
		t.Fatal(err)
	}
	return svc, db, user.ID
}

func seedAuditM084Job(t *testing.T, db *gorm.DB, jobID, userID, deviceID, phase, reconcile string) *model.BridgeJob {
	t.Helper()
	job := &model.BridgeJob{
		ID: jobID, UserID: userID, OperationID: "op-" + jobID, DeviceID: deviceID,
		Command: bridge.CmdShellExec, RecoveryClass: bridge.RecoveryReadOnly, PayloadJSON: `{}`,
		Summary: "audit", CallHash: "hash-" + jobID, TimeoutSec: 60,
		ExecutionPhase: phase, ReconcileState: reconcile, CancelIntent: bridge.CancelNotRequested,
		EffectState: bridge.EffectPossible, ActiveAttemptID: "att-" + jobID,
	}
	if err := db.Create(job).Error; err != nil {
		t.Fatal(err)
	}
	attempt := &model.BridgeJobAttempt{
		ID: "att-" + jobID, JobID: jobID, UserID: userID, DeviceID: deviceID,
		AttemptGeneration: 1, CallHash: "hash-" + jobID,
		ExecutionPhase: phase, ReconcileState: reconcile, CancelIntent: bridge.CancelNotRequested,
		EffectState: bridge.EffectPossible,
	}
	if err := db.Create(attempt).Error; err != nil {
		t.Fatal(err)
	}
	return job
}

func blockAuditM084JobUpdates(t *testing.T, db *gorm.DB) {
	t.Helper()
	if err := db.Exec(`CREATE TRIGGER audit_m084_block_job_update BEFORE UPDATE ON bridge_jobs BEGIN SELECT RAISE(ABORT, 'audit_m084_blocked'); END`).Error; err != nil {
		t.Fatal(err)
	}
}

func TestAuditM084ReconcileSnapshotPropagatesTxError(t *testing.T) {
	svc, db, userID := newAuditM084Service(t)
	seedAuditM084Job(t, db, "job-reconcile-err", userID, "dev-m084", bridge.PhaseStartAuthorized, bridge.ReconcileObserved)
	blockAuditM084JobUpdates(t, db)

	err := svc.handleBridgeReconcileSnapshot(&BridgeSession{DeviceID: "dev-m084"}, bridge.ReconcileSnapshotPayload{}, time.Now().UTC())
	if err == nil {
		t.Fatal("reconcile snapshot must return ledger persistence errors")
	}
	var stored model.BridgeJob
	if err := db.First(&stored, "id = ?", "job-reconcile-err").Error; err != nil {
		t.Fatal(err)
	}
	if stored.ReconcileState != bridge.ReconcileObserved {
		t.Fatalf("failed transaction changed reconcile state: %s", stored.ReconcileState)
	}
	var events int64
	if err := db.Model(&model.BridgeJobEvent{}).Where("job_id = ?", "job-reconcile-err").Count(&events).Error; err != nil {
		t.Fatal(err)
	}
	if events != 0 {
		t.Fatalf("failed transaction appended %d events", events)
	}
}

func TestAuditM084JobStartedReturnsUpdateError(t *testing.T) {
	svc, db, userID := newAuditM084Service(t)
	seedAuditM084Job(t, db, "job-started-err", userID, "dev-m084", bridge.PhaseStartAuthorized, bridge.ReconcileObserved)
	blockAuditM084JobUpdates(t, db)

	sess := &BridgeSession{DeviceID: "dev-m084", UserID: userID}
	err := svc.handleBridgeJobStarted(sess, bridge.JobStartedPayload{JobID: "job-started-err", AttemptID: "att-job-started-err", PermitID: "permit-1"}, time.Now().UTC())
	if err == nil {
		t.Fatal("job started must return state update errors")
	}
	var stored model.BridgeJob
	if err := db.First(&stored, "id = ?", "job-started-err").Error; err != nil {
		t.Fatal(err)
	}
	if stored.ExecutionPhase != bridge.PhaseStartAuthorized {
		t.Fatalf("failed update changed job phase: %s", stored.ExecutionPhase)
	}
	var events int64
	if err := db.Model(&model.BridgeJobEvent{}).Where("job_id = ?", "job-started-err").Count(&events).Error; err != nil {
		t.Fatal(err)
	}
	if events != 0 {
		t.Fatalf("failed transaction appended %d events", events)
	}
}

func TestAuditM084ReconcileBridgeJobRequiresOutcomeUnknown(t *testing.T) {
	svc, db, userID := newAuditM084Service(t)
	running := seedAuditM084Job(t, db, "job-running", userID, "dev-m084", bridge.PhaseRunning, bridge.ReconcileObserved)
	succeeded := seedAuditM084Job(t, db, "job-succeeded", userID, "dev-m084", bridge.PhaseSucceeded, bridge.ReconcileOutcomeUnknown)
	for _, job := range []*model.BridgeJob{running, succeeded} {
		_, err := svc.ReconcileBridgeJob(userID, job.ID, BridgeReconcileRequest{Outcome: bridge.PhaseSucceeded, Note: "人工核对"})
		var appErr *kernel.AppError
		if !errors.As(err, &appErr) || appErr.Status != http.StatusConflict {
			t.Fatalf("ReconcileBridgeJob(%s) = %v, want 409", job.ID, err)
		}
		var stored model.BridgeJob
		if err := db.First(&stored, "id = ?", job.ID).Error; err != nil {
			t.Fatal(err)
		}
		if stored.ExecutionPhase != job.ExecutionPhase || stored.ReconcileState != job.ReconcileState {
			t.Fatalf("rejected reconcile changed job %s: %s / %s", job.ID, stored.ExecutionPhase, stored.ReconcileState)
		}
	}

	unknown := seedAuditM084Job(t, db, "job-unknown", userID, "dev-m084", bridge.PhaseStartAuthorized, bridge.ReconcileOutcomeUnknown)
	view, err := svc.ReconcileBridgeJob(userID, unknown.ID, BridgeReconcileRequest{Outcome: bridge.PhaseFailed, Note: "设备账本缺失"})
	if err != nil {
		t.Fatalf("outcome_unknown reconcile failed: %v", err)
	}
	if view.ExecutionPhase != bridge.PhaseFailed || view.ReconcileState != bridge.ReconcileHumanReconciled {
		t.Fatalf("unexpected reconciled state: %#v", view)
	}
}

func TestMCPBridgeDeviceApprovalAndScope(t *testing.T) {
	svc, db, userID := newAuditM084Service(t)
	t.Cleanup(func() {
		_ = svc.Close()
		if sqlDB, err := db.DB(); err == nil {
			_ = sqlDB.Close()
		}
	})
	t.Setenv("CANVAS_PUBLIC_BASE_URL", "https://media.example.test")
	ctx := t.Context()
	dev := &model.BridgeDevice{ID: "brd_media", UserID: userID, DeviceInstanceID: "studio", Status: bridge.DeviceStatusActive,
		Name: "Studio", Description: "private-config", KeyThumbprint: "private-key", TagsJSON: `["private-tag"]`}
	if err := db.Create(dev).Error; err != nil {
		t.Fatal(err)
	}
	session, err := svc.OpenBridgeSession(dev)
	if err != nil {
		t.Fatal(err)
	}
	defer svc.CloseBridgeSession(session)
	snapshot := func(grant int64) {
		t.Helper()
		raw, err := json.Marshal(bridge.CapabilitySnapshot{
			Protocol: bridge.CapabilityProtocolVersion, GrantRevision: grant,
			Probe:        bridge.ProbeSummary{DetectedTools: map[string]string{"ffprobe": "private-version"}, Adapters: []string{"comfyui", "jianying", "private-adapter"}},
			TrustProfile: bridge.TrustProfileSummary{GrantRevision: grant, Shell: bridge.ShellCapabilitySummary{Mode: bridge.ShellModeOff}},
		})
		if err != nil {
			t.Fatal(err)
		}
		if err = svc.HandleBridgeMessage(session, bridge.Envelope{Protocol: bridge.ControlProtocolVersion, Type: bridge.MsgCapabilitiesSnapshot, Payload: raw}); err != nil {
			t.Fatal(err)
		}
	}
	snapshot(1)
	artifact := model.BridgeArtifact{ID: "braf_clip", UserID: userID, Filename: "clip.mp4", SizeBytes: 1024, Status: "ready", SHA256: strings.Repeat("a", 64), StorageKey: "private-path"}
	if err := db.Create(&artifact).Error; err != nil {
		t.Fatal(err)
	}
	principal := func(name string, scopes ...string) *MCPAccessPrincipal {
		t.Helper()
		created, err := svc.CreateMCPAccessToken(userID, MCPAccessTokenInput{Name: name, Scopes: scopes, ExpiresInDays: 1})
		if err != nil {
			t.Fatal(err)
		}
		p, err := svc.AuthenticateMCPAccessToken(created.Token)
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	read := principal("reader", "bridge_read")
	owner := principal("owner", "bridge_read", "bridge_run")
	other := principal("other", "bridge_read", "bridge_run")
	call := func(p *MCPAccessPrincipal, name string, args map[string]any) (any, error) {
		t.Helper()
		raw, err := json.Marshal(args)
		if err != nil {
			t.Fatal(err)
		}
		return svc.MCPCallTool(ctx, p, name, raw)
	}
	noLeak := func(v any) string {
		t.Helper()
		raw, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		for _, secret := range []string{"private-", "media.example.test", "sig=", "downloadUrl", "keyThumbprint", "trustProfile"} {
			if strings.Contains(string(raw), secret) {
				t.Fatalf("device metadata leaked %s", secret)
			}
		}
		return string(raw)
	}
	devices, err := call(read, "bridge_device_list", map[string]any{})
	if err != nil || !strings.Contains(noLeak(devices), "bridge_media_inspect") {
		t.Fatalf("device discovery: %v", err)
	}
	artifacts, err := call(read, "bridge_artifact_list", map[string]any{})
	if err != nil || !strings.Contains(noLeak(artifacts), artifact.ID) {
		t.Fatalf("artifact discovery: %v", err)
	}
	args := map[string]any{"deviceId": dev.ID, "artifactId": artifact.ID, "idempotencyKey": "inspect-old"}
	if _, err := call(read, "bridge_media_inspect", args); err == nil {
		t.Fatal("read permission dispatched a job")
	}
	for _, invalid := range []map[string]any{
		{"deviceId": dev.ID, "checkpoint": "../model.safetensors", "prompt": "scene", "idempotencyKey": "invalid-path"},
		{"deviceId": dev.ID, "checkpoint": "model.safetensors", "prompt": "scene", "workflow": map[string]any{}, "idempotencyKey": "invalid-workflow"},
	} {
		if _, err := call(owner, "bridge_comfyui_render", invalid); err == nil {
			t.Fatal("accepted a custom graph or path")
		}
	}
	prepare := func() *model.MCPWorkAction {
		t.Helper()
		proposal, err := call(owner, "bridge_media_inspect", args)
		if err != nil {
			t.Fatal(err)
		}
		noLeak(proposal)
		row, err := svc.repo.MCPWorkByKey(userID, "mcp", owner.TokenID, stringValue(args["idempotencyKey"]))
		if err != nil || row.Status != "pending" {
			t.Fatalf("missing website approval: %v", err)
		}
		return row
	}
	approve := func(w *model.MCPWorkAction) error {
		t.Helper()
		_, err := svc.DecideMCPWork(ctx, userID, w.ID, "approve", w.Fingerprint, 0, 0, false)
		return err
	}
	old := prepare()
	snapshot(2)
	if err := approve(old); err == nil {
		t.Fatal("accepted a stale device grant")
	}
	args["idempotencyKey"] = "inspect-new"
	work := prepare()
	if work.ID != prepare().ID {
		t.Fatal("retry created a different proposal")
	}
	if jobs, err := svc.ListBridgeJobs(userID, dev.ID, 10); err != nil || len(jobs) != 0 {
		t.Fatalf("job before approval: %d %v", len(jobs), err)
	}
	for range 2 {
		if err := approve(work); err != nil {
			t.Fatal(err)
		}
	}
	jobs, err := svc.ListBridgeJobs(userID, dev.ID, 10)
	if err != nil || len(jobs) != 1 {
		t.Fatalf("duplicate dispatch: %d %v", len(jobs), err)
	}
	job := jobs[0]
	if job.Command != bridge.CmdMediaInspect || job.OperationID != "mcp:"+work.ID || len(job.InputArtifacts) != 1 || job.InputArtifacts[0].ArtifactID != artifact.ID ||
		!strings.HasPrefix(job.InputArtifacts[0].DownloadURL, "https://media.example.test/api/bridge/") {
		t.Fatal("missing restricted media job or signed input")
	}
	if err := svc.handleBridgeJobElevation(session, bridge.JobElevationRequiredPayload{JobID: job.ID, AttemptID: job.ActiveAttemptID, Detail: "private-detail", Reason: bridge.ReasonGrantExpired}, time.Now().UTC()); err != nil {
		t.Fatal(err)
	}
	ids := map[string]any{"workId": work.ID, "jobId": job.ID, "waitSec": 1}
	progress, err := call(owner, "bridge_job_get", ids)
	if err != nil || !strings.Contains(noLeak(progress), bridge.PhaseAwaitingLocalElevation) {
		t.Fatalf("missing local gate: %v", err)
	}
	if _, err := call(other, "bridge_job_get", ids); err == nil {
		t.Fatal("another grant read the job")
	}
	delete(ids, "waitSec")
	ids["idempotencyKey"] = "cancel-inspect"
	if _, err := call(other, "bridge_job_cancel", ids); err == nil {
		t.Fatal("another grant cancelled the job")
	}
	for range 2 {
		cancelled, err := call(owner, "bridge_job_cancel", ids)
		if err != nil || !strings.Contains(noLeak(cancelled), bridge.PhaseCancelled) {
			t.Fatalf("cancel job: %v", err)
		}
	}
	var count int64
	if err = db.Model(&model.BridgeControlOutbox{}).Where("job_id = ? AND message_type = ?", job.ID, bridge.MsgJobCancel).Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("cancel outbox count=%d err=%v", count, err)
	}
}

func TestMCPBridgeDeviceSafeWorkflowAndResult(t *testing.T) {
	payload := map[string]any{}
	if err := mcpComfyPayload(map[string]any{"checkpoint": "local.safetensors", "prompt": "lake", "aspectRatio": "16:9"}, payload, map[string]any{}); err != nil {
		t.Fatal(err)
	}
	graph := payload["workflow"].(map[string]any)
	if len(graph) != 7 || graph["7"].(map[string]any)["class_type"] != "SaveImage" {
		t.Fatal("unexpected workflow")
	}
	job := &BridgeJobView{
		BridgeJob: model.BridgeJob{ExecutionPhase: bridge.PhaseSucceeded, CancelIntent: "private-value", ProgressMessage: "private-command", OutputTail: "private-log"},
		Result:    json.RawMessage(`{"width":1024,"firstFile":"/private-path/output.png","videoCodec":"private-key","durationSec":{"url":"private-url"}}`),
	}
	out, err := json.Marshal(mcpDeviceProgress("work", job))
	if err != nil || strings.Contains(string(out), "private-") || !strings.Contains(string(out), `"width":1024`) {
		t.Fatal("device result did not respect the output field whitelist")
	}
}
