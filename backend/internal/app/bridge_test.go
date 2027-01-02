package app

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/bridge"
	"yingce/backend/internal/database"
	"yingce/backend/internal/model"
	"yingce/backend/internal/platform"
	"yingce/backend/internal/repository"
)

func newBridgeTestService(t *testing.T, enable bool) (*Service, string) {
	t.Helper()
	tmp := t.TempDir()
	db, err := gorm.Open(sqlite.Open(filepath.Join(tmp, "bridge-test.db")), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := database.MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	svc := New(repository.New(db), tmp)
	t.Cleanup(func() { _ = svc.Close() })
	admin := &model.User{ID: "admin-bridge", Username: "admin", Role: model.UserRoleAdmin, Status: model.UserStatusActive}
	user := &model.User{ID: "user-bridge", Username: "alice", Role: model.UserRoleUser, Status: model.UserStatusActive}
	_ = db.Create(admin).Error
	_ = db.Create(user).Error
	if enable {
		features := platform.DefaultFeatureAvailability()
		features.LocalBridgeEnabled = true
		if _, err := svc.UpdateFeatureAvailability(admin, features); err != nil {
			t.Fatal(err)
		}
	}
	return svc, user.ID
}

func TestBridgeLatestReleaseNeedsConfiguredHTTPS(t *testing.T) {
	svc := &Service{}
	t.Setenv("CANVAS_BRIDGE_VERSION", "")
	t.Setenv("CANVAS_BRIDGE_DOWNLOAD_BASE_URL", "")
	m := svc.BridgeLatestRelease()
	if m.Version != "2.1.0" || m.DownloadReady || m.BaseURL != "" || m.InstallScript != "" || m.WindowsScript != "" || m.ChecksumsURL != "" || len(m.Artifacts) != 0 || m.UnsignedNotice != "" {
		t.Fatalf("unexpected unconfigured release: %+v", m)
	}

	t.Setenv("CANVAS_BRIDGE_VERSION", " 2.2.0-beta.3 ")
	for _, invalid := range []string{"http://downloads.example", "https://name@downloads.example", "https://downloads.example/?channel=test", "https://downloads.example/#test", "/bridge"} {
		t.Setenv("CANVAS_BRIDGE_DOWNLOAD_BASE_URL", invalid)
		if m := svc.BridgeLatestRelease(); m.Version != "2.2.0-beta.3" || m.DownloadReady || m.BaseURL != "" {
			t.Fatalf("invalid base URL exposed: %+v", m)
		}
	}
}

func TestBridgeLatestReleaseChecksums(t *testing.T) {
	const base = "https://downloads.example/bridge-v2.2.0-beta.3"
	const version = "2.2.0-beta.3"
	const mac = "Yingce-Bridge_2.2.0-beta.3_aarch64.dmg"
	const win = "Yingce Bridge_2.2.0-beta.3_x64-setup.exe"
	const linux = "yingce-bridge_2.2.0-beta.3_linux_amd64.tar.gz"
	const winCLI = "yingce-bridge_2.2.0-beta.3_windows_amd64.exe"
	line := func(filename string) string { return strings.Repeat("a", 64) + "  " + filename + "\r\n" }
	t.Setenv("CANVAS_BRIDGE_SIGNED", "")
	sums := line("install.sh") + line("install.ps1") + line("yingce-bridge_2.1.0_windows_amd64.exe") +
		line("../"+mac) + line(win) + line(win) + "bad  " + linux + "\n"
	if m := bridgeReleaseFromChecksums(version, base, sums); m.DownloadReady || m.InstallScript != "" || m.WindowsScript != "" || len(m.Artifacts) != 0 {
		t.Fatalf("unexpected unverified downloads: %+v", m)
	}
	m := bridgeReleaseFromChecksums(version, base, line("install.sh")+line(winCLI)+line(mac))
	if !m.DownloadReady || len(m.Artifacts) != 2 || m.Artifacts[0].Filename != mac || m.Artifacts[0].Kind != "desktop" || m.Artifacts[1].Kind != "cli" ||
		m.InstallScript != "" || m.WindowsScript != "" || m.UnsignedNotice == "" {
		t.Fatalf("incomplete release advertised unsupported installer: %+v", m)
	}
	t.Setenv("CANVAS_BRIDGE_SIGNED", "true")
	sums = line("install.sh") + line("install.ps1") + line(win) + line(mac) + line(linux) + strings.Repeat("f", 64) + " *" + winCLI
	m = bridgeReleaseFromChecksums(version, base, sums)
	if !m.DownloadReady || m.BaseURL != base || m.ChecksumsURL != base+"/SHA256SUMS" || m.InstallScript != base+"/install.sh" ||
		m.WindowsScript != base+"/install.ps1" || len(m.Artifacts) != 4 || m.Artifacts[0].URL != base+"/Yingce%20Bridge_2.2.0-beta.3_x64-setup.exe" ||
		m.Artifacts[2].URL != base+"/"+linux || m.UnsignedNotice != "" {
		t.Fatalf("unexpected configured release: %+v", m)
	}
	// 同一版本同时保留旧安装包时，每个平台只展示一份，优先使用新文件名。
	const newWin = "Creator-Connector_2.2.0-beta.3_x64-setup.exe"
	const newMac = "Creator-Connector_2.2.0-beta.3_aarch64.dmg"
	const newIntel = "Creator-Connector_2.2.0-beta.3_x64.dmg"
	const rawWin = "创作连接器_2.2.0-beta.3_x64-setup.exe"
	m = bridgeReleaseFromChecksums(version, base, line(win)+line(mac)+line("Yingce-Bridge_2.2.0-beta.3_x64.dmg")+line(rawWin)+line(newWin)+line(newMac)+line(newIntel))
	if !m.DownloadReady || len(m.Artifacts) != 3 || m.Artifacts[0].URL != base+"/"+newWin ||
		m.Artifacts[1].URL != base+"/"+newMac || m.Artifacts[2].URL != base+"/"+newIntel {
		t.Fatalf("unexpected desktop package selection: %+v", m)
	}
	m = bridgeReleaseFromChecksums(version, base, line(rawWin))
	if !m.DownloadReady || len(m.Artifacts) != 1 || m.Artifacts[0].Filename != rawWin {
		t.Fatalf("raw desktop package not recognized: %+v", m)
	}
}

func TestBridgeDisabledByDefault(t *testing.T) {
	svc, userID := newBridgeTestService(t, false)
	if _, err := svc.ListBridgeDevices(userID); err == nil {
		t.Fatal("expected bridge feature disabled error")
	}
}

func TestBridgePairingTokenLifecycleAndReuseRevocation(t *testing.T) {
	svc, userID := newBridgeTestService(t, true)
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pubB64 := base64.RawStdEncoding.EncodeToString(pub)
	authRes, err := svc.CreateBridgeDeviceAuth(BridgeDeviceAuthRequest{
		DeviceInstanceID: "inst-test-0001",
		DeviceName:       "Studio Mac",
		Platform:         "darwin",
		Arch:             "arm64",
		ClientVersion:    "2.0.0-alpha.1",
		PublicKey:        pubB64,
		ServerInstance:   "https://yingce.example",
	}, "127.0.0.1", "https://yingce.example")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.PreviewBridgePairing(userID, authRes.UserCode); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.DecideBridgePairing(userID, authRes.UserCode, "approve", "我的主力机"); err != nil {
		t.Fatal(err)
	}
	ts := time.Now().UTC().Unix()
	sig := base64.RawStdEncoding.EncodeToString(ed25519.Sign(priv, bridge.PairingExchangeMessage(authRes.DeviceCode, "https://yingce.example", ts)))
	tok, err := svc.ExchangeBridgeDeviceToken(BridgeTokenExchangeRequest{
		DeviceCode: authRes.DeviceCode,
		PublicKey:  pubB64,
		Timestamp:  ts,
		Signature:  sig,
	})
	if err != nil || tok.Status != "approved" || tok.AccessToken == "" || tok.RefreshToken == "" {
		t.Fatalf("unexpected token exchange result: %#v %v", tok, err)
	}
	// Replay of consumed pairing code must fail.
	if _, err := svc.ExchangeBridgeDeviceToken(BridgeTokenExchangeRequest{
		DeviceCode: authRes.DeviceCode,
		PublicKey:  pubB64,
		Timestamp:  ts,
		Signature:  sig,
	}); err == nil {
		t.Fatal("consumed pairing code must not exchange twice")
	}
	oldRefresh := tok.RefreshToken
	refHash := bridge.HashToken(oldRefresh)
	refSig := base64.RawStdEncoding.EncodeToString(ed25519.Sign(priv, bridge.TokenRefreshMessage(tok.DeviceID, refHash, ts)))
	refreshed, err := svc.RefreshBridgeDeviceToken(BridgeTokenRefreshRequest{
		DeviceID:     tok.DeviceID,
		RefreshToken: oldRefresh,
		Timestamp:    ts,
		Signature:    refSig,
	})
	if err != nil || refreshed.RefreshToken == oldRefresh {
		t.Fatalf("expected rotated refresh token: %#v %v", refreshed, err)
	}
	// Reusing old refresh token MUST revoke the device.
	if _, err := svc.RefreshBridgeDeviceToken(BridgeTokenRefreshRequest{
		DeviceID:     tok.DeviceID,
		RefreshToken: oldRefresh,
		Timestamp:    ts,
		Signature:    refSig,
	}); err == nil {
		t.Fatal("expected refresh token reuse error")
	}
	dev, err := svc.GetBridgeDevice(userID, tok.DeviceID)
	if err != nil || dev.Status != bridge.DeviceStatusRevoked {
		t.Fatalf("expected device revoked after refresh reuse, got %#v %v", dev, err)
	}
}

func TestBridgeAgentWriteRequiresLiveRunner(t *testing.T) {
	s, userID := newBridgeTestService(t, true)
	dev := pairTestBridgeDevice(t, s, userID)
	session, err := s.OpenBridgeSession(dev)
	if err != nil {
		t.Fatal(err)
	}
	defer s.CloseBridgeSession(session)
	const runID = "bridge-agent-owner"
	if err := s.repo.EnsureCloudAgent(&model.CloudAgentExecution{ID: runID, UserID: userID, Status: "running", Revision: 1, StateJSON: "{}"}); err != nil {
		t.Fatal(err)
	}
	if ok, err := s.repo.ClaimCloudAgentRunner(userID, runID, "owner", time.Minute); err != nil || !ok {
		t.Fatalf("claim: %v %v", ok, err)
	}
	stale := repository.WithCloudAgentRunner(t.Context(), runID, "former")
	live := repository.WithCloudAgentRunner(t.Context(), runID, "owner")
	state := cloudAgentRuntime{RuntimeRunID: runID, Request: CloudAgentRequest{PermissionMode: "auto", BridgeEnabled: true}}
	approve := func(name string, args any) cloudAgentCall {
		t.Helper()
		raw, err := json.Marshal(args)
		if err != nil {
			t.Fatal(err)
		}
		call := cloudAgentCall{ID: name + "-call"}
		call.Function.Name, call.Function.Arguments = name, string(raw)
		state.Approval = &cloudAgentApproval{ID: name, Decision: "approve", Call: call, CallHash: cloudAgentApprovalCallHash(call)}
		return call
	}
	for _, command := range []string{bridge.CmdShellExec, bridge.CmdShellPreset} {
		if !blockedAgentShellJob(command, "", "agent:old-job") || !blockedAgentShellJob(command, runID, "") || blockedAgentShellJob(command, "", "manual") {
			t.Fatalf("incorrect shell job ownership check: %s", command)
		}
		old := approve(agenttool.BridgeSubmitJob, BridgeJobCreateRequest{DeviceID: dev.ID, Command: command, Arguments: json.RawMessage(`{}`)})
		state.runnerCtx = live
		if _, err := cloudAgentPreviewBridgeSubmitJob(s.repo, userID, "", old); err == nil {
			t.Fatalf("shell offered: %s", command)
		}
		if _, err := cloudAgentHandleBridgeSubmitJob(s.repo, userID, &state, old, s); err == nil {
			t.Fatalf("shell restored: %s", command)
		}
	}
	submit := approve(agenttool.BridgeSubmitJob, BridgeJobCreateRequest{DeviceID: dev.ID, Command: bridge.CmdProbeSystem, Arguments: json.RawMessage(`{}`)})
	state.runnerCtx = stale
	if _, err := cloudAgentHandleBridgeSubmitJob(s.repo, userID, &state, submit, s); !errors.Is(err, repository.ErrCloudAgentRunnerLost) {
		t.Fatalf("stale device dispatch: %v", err)
	}
	opID := "agent:" + runID + ":" + submit.ID
	if _, err := s.repo.BridgeJobByOperation(userID, opID); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("stale owner created a job: %v", err)
	}
	state.runnerCtx = live
	for range 2 {
		if _, err := cloudAgentHandleBridgeSubmitJob(s.repo, userID, &state, submit, s); err != nil {
			t.Fatal(err)
		}
	}
	job, err := s.repo.BridgeJobByOperation(userID, opID)
	if err != nil {
		t.Fatal(err)
	}
	cancel := approve(agenttool.BridgeCancelJob, map[string]string{"jobId": job.ID})
	state.runnerCtx = nil
	if _, err := cloudAgentHandleBridgeCancelJob(s.repo.WithContext(stale), userID, &state, cancel, s); !errors.Is(err, repository.ErrCloudAgentRunnerLost) {
		t.Fatalf("stale gateway cancellation: %v", err)
	}
	if out, err := s.repo.PendingBridgeOutbox(dev.ID, 10); err != nil || len(out) != 1 || out[0].JobID != job.ID || out[0].MessageType != bridge.MsgJobOffer {
		t.Fatalf("expected only one offer after replay and rejected cancellation: %+v %v", out, err)
	}
	state.runnerCtx = live
	if _, err := cloudAgentHandleBridgeCancelJob(s.repo, userID, &state, cancel, s); err != nil {
		t.Fatal(err)
	}
	if _, err := s.CancelBridgeJob(userID, job.ID, ""); err != nil {
		t.Fatal(err)
	}
	if out, err := s.repo.PendingBridgeOutbox(dev.ID, 10); err != nil || len(out) != 2 || out[1].MessageType != bridge.MsgJobCancel {
		t.Fatalf("expected exactly one cancellation: %+v %v", out, err)
	}
}

func TestBridgeJobElevationPermitReceiptAndReconcile(t *testing.T) {
	svc, userID := newBridgeTestService(t, true)
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	pubB64 := base64.RawStdEncoding.EncodeToString(pub)
	authRes, err := svc.CreateBridgeDeviceAuth(BridgeDeviceAuthRequest{
		DeviceInstanceID: "inst-job-0001",
		DeviceName:       "Win Box",
		Platform:         "windows",
		Arch:             "amd64",
		ClientVersion:    "2.0.0-alpha.1",
		PublicKey:        pubB64,
		ServerInstance:   "https://yingce.example",
	}, "127.0.0.1", "https://yingce.example")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = svc.DecideBridgePairing(userID, authRes.UserCode, "approve", "Win Box")
	ts := time.Now().UTC().Unix()
	sig := base64.RawStdEncoding.EncodeToString(ed25519.Sign(priv, bridge.PairingExchangeMessage(authRes.DeviceCode, "https://yingce.example", ts)))
	tok, err := svc.ExchangeBridgeDeviceToken(BridgeTokenExchangeRequest{DeviceCode: authRes.DeviceCode, PublicKey: pubB64, Timestamp: ts, Signature: sig})
	if err != nil {
		t.Fatal(err)
	}
	dev, err := svc.AuthenticateBridgeDevice(tok.AccessToken)
	if err != nil {
		t.Fatal(err)
	}
	sess, err := svc.OpenBridgeSession(dev)
	if err != nil {
		t.Fatal(err)
	}
	defer svc.CloseBridgeSession(sess)

	snap := bridge.CapabilitySnapshot{
		Protocol:      bridge.CapabilityProtocolVersion,
		GrantRevision: 2,
		Probe:         bridge.ProbeSummary{OS: "windows", Arch: "amd64", DetectedTools: map[string]string{"ffmpeg": "7.1"}},
		TrustProfile: bridge.TrustProfileSummary{
			GrantRevision:  2,
			WorkspaceRoots: []bridge.WorkspaceAlias{{Alias: "work", AllowRead: true, AllowShellCwd: true}},
			Shell:          bridge.ShellCapabilitySummary{Mode: bridge.ShellModeWorkspaceConfirm, MaxTimeoutSec: 120, MaxOutputBytes: 65536},
		},
	}
	snapRaw, _ := json.Marshal(snap)
	if err := svc.HandleBridgeMessage(sess, bridge.Envelope{Protocol: bridge.ControlProtocolVersion, MessageID: "m1", Type: bridge.MsgCapabilitiesSnapshot, Payload: snapRaw, IssuedAt: time.Now().UTC()}); err != nil {
		t.Fatal(err)
	}

	job, err := svc.CreateBridgeJob(userID, BridgeJobCreateRequest{
		DeviceID:   dev.ID,
		Command:    bridge.CmdShellExec,
		TimeoutSec: 60,
		Arguments:  json.RawMessage(`{"workspaceAlias":"work","command":"echo hi"}`),
	})
	if err != nil {
		t.Fatal(err)
	}
	// Simulate out-of-envelope escalation first, then user approves locally -> prepared -> start permit.
	elevRaw, _ := json.Marshal(bridge.JobElevationRequiredPayload{JobID: job.ID, AttemptID: job.ActiveAttemptID, Reason: bridge.ReasonTimeoutExceeded, Detail: "exceeds limit", GrantRevision: 2, ExpiresInSec: 300})
	if err := svc.HandleBridgeMessage(sess, bridge.Envelope{Protocol: bridge.ControlProtocolVersion, MessageID: "m2", Type: bridge.MsgJobElevationRequired, Payload: elevRaw}); err != nil {
		t.Fatal(err)
	}
	got, _ := svc.GetBridgeJob(userID, job.ID)
	if got.ExecutionPhase != bridge.PhaseAwaitingLocalElevation {
		t.Fatalf("expected awaiting_local_elevation, got %s", got.ExecutionPhase)
	}
	prepRaw, _ := json.Marshal(bridge.JobPreparedPayload{JobID: job.ID, AttemptID: job.ActiveAttemptID, PreparedNonce: "nonce-1", GrantRevision: 3, BootID: "b1", DaemonID: "d1"})
	if err := svc.HandleBridgeMessage(sess, bridge.Envelope{Protocol: bridge.ControlProtocolVersion, MessageID: "m3", Type: bridge.MsgJobPrepared, Payload: prepRaw}); err != nil {
		t.Fatal(err)
	}
	got, _ = svc.GetBridgeJob(userID, job.ID)
	if got.ExecutionPhase != bridge.PhaseStartAuthorized {
		t.Fatalf("expected start_authorized, got %s", got.ExecutionPhase)
	}
	// Missing attempt during reconcile must become outcome_unknown, never auto-retry.
	recRaw, _ := json.Marshal(bridge.ReconcileSnapshotPayload{BootID: "b2", DaemonID: "d2", Attempts: nil, RequestedAt: time.Now().UTC()})
	if err := svc.HandleBridgeMessage(sess, bridge.Envelope{Protocol: bridge.ControlProtocolVersion, MessageID: "m4", Type: bridge.MsgReconcileSnapshot, Payload: recRaw}); err != nil {
		t.Fatal(err)
	}
	got, _ = svc.GetBridgeJob(userID, job.ID)
	if got.ReconcileState != bridge.ReconcileOutcomeUnknown {
		t.Fatalf("expected outcome_unknown, got %s", got.ReconcileState)
	}
	// Late immutable receipt restores observed succeeded outcome.
	exitZero := 0
	receipt := bridge.JobReceiptPayload{
		JobID:         job.ID,
		AttemptID:     job.ActiveAttemptID,
		CallHash:      job.CallHash,
		Outcome:       bridge.PhaseSucceeded,
		EffectState:   bridge.EffectConfirmed,
		ExitCode:      &exitZero,
		OutputTail:    "hi\n",
		UntrustedData: true,
		FinishedAt:    time.Now().UTC(),
	}
	receipt.ReceiptDigest = bridge.ComputeReceiptDigest(receipt)
	rcRaw, _ := json.Marshal(receipt)
	if err := svc.HandleBridgeMessage(sess, bridge.Envelope{Protocol: bridge.ControlProtocolVersion, MessageID: "m5", Type: bridge.MsgJobReceipt, Payload: rcRaw}); err != nil {
		t.Fatal(err)
	}
	got, _ = svc.GetBridgeJob(userID, job.ID)
	if got.ExecutionPhase != bridge.PhaseSucceeded || got.ReconcileState != bridge.ReconcileObserved {
		t.Fatalf("unexpected final job state: %s / %s", got.ExecutionPhase, got.ReconcileState)
	}
	// Agent tool scoping check: hidden when BridgeEnabled=false, exposed + approval-required when true.
	if cloudAgentToolAllowed(CloudAgentRequest{PermissionMode: "auto"}, agenttool.BridgeSubmitJob) {
		t.Fatal("bridge_submit_job must stay hidden when BridgeEnabled is false")
	}
	if !cloudAgentToolAllowed(CloudAgentRequest{PermissionMode: "auto", BridgeEnabled: true}, agenttool.BridgeSubmitJob) {
		t.Fatal("bridge_submit_job must be exposed when BridgeEnabled is true")
	}
	if !agenttool.Of(agenttool.BridgeSubmitJob).ApprovalRequired("auto") {
		t.Fatal("bridge_submit_job must always require approval")
	}
}
