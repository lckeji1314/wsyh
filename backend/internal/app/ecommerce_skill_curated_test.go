package app

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/ecommerceskills"
	"yingce/backend/internal/model"
)

type ecommerceFixtureTransport func(*http.Request) (*http.Response, error)

func (transport ecommerceFixtureTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	return transport(request)
}

func TestEcommerceCuratedSyncLoadsRemoteMethodAndRetainsLastVerifiedRevision(t *testing.T) {
	svc, _ := knowledgeTestService(t)
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin, Status: model.UserStatusActive}
	const targetID = "ecom-product-shots-ad-creative"
	for _, skill := range ecommerceskills.ManagedCatalog() {
		if skill.ID != targetID {
			if err := svc.SetEcommerceManagedSkillEnabled(admin, skill.ID, false); err != nil {
				t.Fatal(err)
			}
		}
	}
	read := func(filename string) []byte {
		content, err := os.ReadFile("../ecommerceskills/" + filename)
		if err != nil {
			t.Fatal(err)
		}
		return content
	}
	manifest := read("packages/" + targetID + "/SKILL.md")
	manifest = bytes.Replace(manifest, []byte("一个镜头只讲一件事。"), []byte("每一静帧附上可见证据。"), 1)
	// The full upstream document can be larger than 32 KB. Only reviewed
	// sections are selected; the reference material still belongs in the snapshot.
	manifest = append(manifest, []byte("\n## 附录\n"+strings.Repeat("完整参考资料", 3000))...)
	license := read("licenses/dlazy-ai--ecommerce-skills.txt")
	commit := strings.Repeat("a", 40)
	requests := 0
	client := &http.Client{Transport: ecommerceFixtureTransport(func(request *http.Request) (*http.Response, error) {
		requests++
		if request.URL.Host != "api.github.com" {
			t.Fatal(request.URL)
		}
		var content []byte
		switch request.URL.Path {
		case "/repos/dlazy-ai/ecommerce-skills/commits/main":
			content = []byte(commit)
		case "/repos/dlazy-ai/ecommerce-skills/contents/LICENSE":
			content = license
		case "/repos/dlazy-ai/ecommerce-skills/contents/skills/product-video-ad/skill.md":
			content = manifest
		default:
			t.Fatalf("requested disabled skill or executable file: %s", request.URL)
		}
		if strings.Contains(request.URL.Path, "/contents/") && request.URL.Query().Get("ref") != commit {
			t.Fatal("source file not pinned to branch head")
		}
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(bytes.NewReader(content))}, nil
	})}
	find := func() EcommerceManagedSkill {
		items, err := svc.EcommerceManagedSkills(admin)
		if err != nil {
			t.Fatal(err)
		}
		for _, item := range items {
			if item.ID == targetID {
				return item
			}
		}
		t.Fatal("curated item disappeared")
		return EcommerceManagedSkill{}
	}
	now := time.Now().UTC()
	if err := svc.syncEcommerceCuratedSkills(context.Background(), client, now); err != nil {
		t.Fatal(err)
	}
	// 检测到上游新版本时只登记待审核候选，在线版本保持为已审核的种子版本。
	active := find()
	if active.SourceCommit == commit || active.SyncError != "" || active.LastCheckedAt == "" || strings.Contains(active.Instructions, "每一静帧附上可见证据") || requests != 3 {
		t.Fatalf("detected update changed the live revision before review: %s %s %d", active.SourceCommit, active.SyncError, requests)
	}
	pending, err := svc.repo.PendingSkillUpdateCandidates(targetID, model.SkillUpdateSourceEcommerceCurated)
	if err != nil || len(pending) != 1 {
		t.Fatalf("pending curated candidates: %#v %v", pending, err)
	}
	candidate := pending[0]
	if candidate.SkillID != targetID || candidate.SkillName != active.Name || candidate.CandidateCommit != commit || candidate.CurrentContentHash != creationHash(active.ManagedSkill.Snapshot()) || candidate.CurrentVersionID != active.CurrentVersionID || candidate.CandidateVersionLabel != shortEcommerceCommit(commit) || candidate.Status != model.SkillUpdateCandidatePending || !strings.Contains(candidate.PayloadJSON, "每一静帧附上可见证据") {
		t.Fatalf("candidate does not describe the detected revision: %#v", candidate)
	}
	inbox, err := svc.AdminNotifications(admin, AdminNotificationListRequest{Kind: "skill_update"})
	if err != nil || len(inbox.Items) != 1 || inbox.UnreadCount != 1 || inbox.Items[0].TargetID != candidate.ID || inbox.Items[0].Status != model.AdminNotificationStatusUnread || inbox.Items[0].Title != "技能有新版本待审核："+active.Name {
		t.Fatalf("skill update notice: %#v %v", inbox, err)
	}
	if err := svc.syncEcommerceCuratedSkills(context.Background(), client, now.Add(time.Hour)); err != nil || requests != 3 {
		t.Fatalf("rechecked too early: %d %v", requests, err)
	}
	commit = strings.Repeat("b", 40)
	manifest = []byte("## 四、工具调用\n上游移除了方法章节")
	if err := svc.syncEcommerceCuratedSkills(context.Background(), client, now.Add(7*time.Hour)); err != nil {
		t.Fatal(err)
	}
	failed := find()
	if failed.SourceCommit != active.SourceCommit || failed.ContentHash != active.ContentHash || !strings.Contains(failed.SyncError, "缺少章节") {
		t.Fatalf("invalid remote method replaced working revision: %s %s", failed.SourceCommit, failed.SyncError)
	}
	if pending, err = svc.repo.PendingSkillUpdateCandidates(targetID, model.SkillUpdateSourceEcommerceCurated); err != nil || len(pending) != 1 || pending[0].ID != candidate.ID {
		t.Fatalf("failed check disturbed the pending candidate: %#v %v", pending, err)
	}
	license = []byte("different license")
	if err := svc.syncEcommerceCuratedSkills(context.Background(), client, now.Add(14*time.Hour)); err != nil {
		t.Fatal(err)
	}
	failed = find()
	if failed.SourceCommit != active.SourceCommit || !strings.Contains(failed.SyncError, "许可") {
		t.Fatal("license change was not surfaced")
	}
	draft := EcommerceDraft{Platform: "taobao", ImageType: "poster", ProductName: "保温杯"}
	candidates, err := svc.ecommerceCandidates(ecommerceSkillMatch(draft, nil, "", false))
	if err != nil || len(candidates) != 1 || candidates[0].ID != targetID || candidates[0].ContentHash != active.ContentHash {
		t.Fatalf("expected only the last approved revision, got %d candidates: %v", len(candidates), err)
	}
	if block := chooseEcommerceTestMethods(t, svc, draft, active.Name); !strings.Contains(block, "一个镜头只讲一件事") || strings.Contains(block, "每一静帧附上可见证据") {
		t.Fatal("runtime used an unreviewed revision")
	}
	reviewed, err := svc.AdminApproveSkillUpdate(admin, candidate.ID, AdminSkillUpdateReviewRequest{Note: "核对上游清单后更新"})
	if err != nil {
		t.Fatal(err)
	}
	approvedCommit := candidate.CandidateCommit
	if reviewed.Status != model.SkillUpdateCandidateApplied || reviewed.AppliedVersionID != candidate.CandidateVersionID || reviewed.ReviewedBy != admin.ID || reviewed.ReviewedAt == nil || reviewed.ReviewNote != "核对上游清单后更新" {
		t.Fatalf("approved candidate state: %#v", reviewed)
	}
	approved := find()
	if approved.SourceCommit != approvedCommit || approved.SyncError != "" || approved.LastCheckedAt == "" || approved.ContentHash == active.ContentHash || !strings.Contains(approved.Instructions, "每一静帧附上可见证据") {
		t.Fatalf("bad publication after review: %s %s", approved.SourceCommit, approved.SyncError)
	}
	if pending, err = svc.repo.PendingSkillUpdateCandidates(targetID, model.SkillUpdateSourceEcommerceCurated); err != nil || len(pending) != 0 {
		t.Fatalf("approved candidate still pending: %#v %v", pending, err)
	}
	if inbox, err = svc.AdminNotifications(admin, AdminNotificationListRequest{Kind: "skill_update"}); err != nil || inbox.UnreadCount != 0 || len(inbox.Items) != 1 || inbox.Items[0].Status != model.AdminNotificationStatusRead {
		t.Fatalf("approved update notice not marked read: %#v %v", inbox, err)
	}
	candidates, err = svc.ecommerceCandidates(ecommerceSkillMatch(draft, nil, "", false))
	if err != nil || len(candidates) != 1 || candidates[0].ID != targetID || candidates[0].ContentHash != approved.ContentHash {
		t.Fatalf("expected the approved revision, got %d candidates: %v", len(candidates), err)
	}
	if block := chooseEcommerceTestMethods(t, svc, draft, approved.Name); !strings.Contains(block, "每一静帧附上可见证据") {
		t.Fatal("runtime did not use the selected revision")
	}
	if block := chooseEcommerceTestMethods(t, svc, draft); block != "" {
		t.Fatal("single candidate was auto-applied after an empty choice")
	}
	history, err := svc.AdminEcommerceSkillVersions(admin, targetID, 1, 10)
	if err != nil || history.Total != 2 || history.CurrentVersionID != reviewed.AppliedVersionID || history.Items[1].ID != active.CurrentVersionID {
		t.Fatalf("incorrect curated history: %+v, %v", history, err)
	}
	reverted, err := svc.AdminRollbackEcommerceSkillVersion(admin, targetID, AdminSkillRollbackRequest{
		CurrentVersionID: approved.CurrentVersionID, VersionID: active.CurrentVersionID,
	})
	if err != nil || reverted.VersionID == active.CurrentVersionID || find().Instructions != active.Instructions {
		t.Fatalf("curated rollback did not restore the reviewed method under a new version: %+v, %v", reverted, err)
	}
	if err := svc.SetEcommerceManagedSkillEnabled(admin, targetID, false); err != nil {
		t.Fatal(err)
	}
	if got, _ := svc.selectEcommerceAgentMethods(t.Context(), draft, "保温杯", func(context.Context, string) (string, error) {
		t.Fatal("empty catalogue triggered a selector call")
		return "", nil
	}); got != "" {
		t.Fatal("empty catalogue returned a method")
	}
}

func TestEcommerceCuratedReleaseRetainsMethodUntilApproved(t *testing.T) {
	svc, _ := knowledgeTestService(t)
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin, Status: model.UserStatusActive}
	catalog := ecommerceskills.ManagedCatalog()
	seed := catalog[0]
	old := seed
	old.Priority += 17
	old.Terms = []string{"旧版关键词"}
	old.SourceCommit = strings.Repeat("b", 40)
	oldSnapshot := old.Snapshot()
	state := ecommerceCuratedState{Seed: creationHash(oldSnapshot), Adopted: &oldSnapshot,
		Revision: newID(), Commit: old.SourceCommit, AdoptedAt: time.Now().UTC()}
	raw, err := json.Marshal(state)
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.repo.SaveSystemSetting(&model.SystemSetting{Key: ecommerceCuratedPrefix + old.ID, ValueJSON: string(raw)}); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := svc.syncEcommerceCuratedCatalog(t.Context(), nil, time.Now(), catalog[:1]); err != nil {
			t.Fatal(err)
		}
	}
	before, err := svc.ecommerceCuratedSkills()
	if err != nil || len(before) != 1 || before[0].CurrentVersionID != state.Revision || before[0].Priority != old.Priority || before[0].Terms[0] != "旧版关键词" {
		t.Fatalf("release changed approved filters: %v %v", len(before), err)
	}
	pending, err := svc.repo.PendingSkillUpdateCandidates(seed.ID, model.SkillUpdateSourceEcommerceCurated)
	if err != nil || len(pending) != 1 || pending[0].CandidateContentHash != creationHash(seed.Snapshot()) {
		t.Fatalf("release candidates: %v, %v", pending, err)
	}
	if _, err = svc.AdminApproveSkillUpdate(admin, pending[0].ID, AdminSkillUpdateReviewRequest{}); err != nil {
		t.Fatal(err)
	}
	after, err := svc.ecommerceCuratedSkills()
	if err != nil || len(after) != 1 || after[0].Priority != seed.Priority || after[0].SourceCommit != seed.SourceCommit {
		t.Fatalf("approved release missing: %v", err)
	}
}

func TestEcommerceCuratedMissingLegacySeedWaitsForReview(t *testing.T) {
	svc, _ := knowledgeTestService(t)
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin, Status: model.UserStatusActive}
	catalog := ecommerceskills.ManagedCatalog()
	id := catalog[0].ID
	if err := svc.repo.SaveSystemSetting(&model.SystemSetting{Key: ecommerceCuratedPrefix + id, ValueJSON: `{"seed":"unknown-legacy-source"}`}); err != nil {
		t.Fatal(err)
	}
	if err := svc.syncEcommerceCuratedCatalog(t.Context(), nil, time.Now(), catalog[:1]); err != nil {
		t.Fatal(err)
	}
	pending, err := svc.repo.PendingSkillUpdateCandidates(id, model.SkillUpdateSourceEcommerceCurated)
	if err != nil || len(pending) != 1 {
		t.Fatalf("missing release review: %v", err)
	}
	if _, err := svc.AdminRejectSkillUpdate(admin, pending[0].ID, AdminSkillUpdateReviewRequest{}); err != nil {
		t.Fatal(err)
	}
	if err := svc.syncEcommerceCuratedCatalog(t.Context(), nil, time.Now(), catalog[:1]); err != nil {
		t.Fatal(err)
	}
	if rows, err := svc.repo.PendingSkillUpdateCandidates(id, model.SkillUpdateSourceEcommerceCurated); err != nil || len(rows) != 0 {
		t.Fatalf("rejected release appeared again: %v", err)
	}
	if list, err := svc.enabledEcommerceSkills(); err != nil || len(list) != 0 {
		t.Fatalf("unverified release selectable: %v", err)
	}
}

func TestEcommerceInstalledReuploadAndRollback(t *testing.T) {
	svc, _ := knowledgeTestService(t)
	svc.dataDir = t.TempDir()
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin, Status: model.UserStatusActive}
	upload := func(body string) {
		t.Helper()
		if err := svc.InstallEcommerceSkillUpload(admin, ecommerceTestUpload(t, "coffees.md", body)); err != nil {
			t.Fatal(err)
		}
	}
	read := func() ecommerceInstalledSkill {
		t.Helper()
		rows, err := svc.ecommerceInstalledSkills()
		if err != nil || len(rows) != 1 {
			t.Fatalf("online record: %v", err)
		}
		return rows[0]
	}
	upload("旧方法")
	old := read()
	upload("新方法")
	if read().Instructions != "旧方法" {
		t.Fatal("upload silently updated a live method")
	}
	pending, err := svc.repo.PendingSkillUpdateCandidates(old.ID, model.SkillUpdateSourceEcommerceInstalled)
	if err != nil || len(pending) != 1 {
		t.Fatalf("no reupload review: %v", err)
	}
	if _, err = svc.AdminApproveSkillUpdate(admin, pending[0].ID, AdminSkillUpdateReviewRequest{}); err != nil {
		t.Fatal(err)
	}
	current := read()
	if current.Instructions != "新方法" || current.AutoUpdate {
		t.Fatal("local approval applied the wrong content or enabled remote updates")
	}
	req := AdminSkillRollbackRequest{VersionID: old.revisionID(), CurrentVersionID: current.revisionID()}
	if _, err := svc.AdminRollbackEcommerceSkillVersion(&model.User{ID: "user", Role: model.UserRoleUser}, old.ID, req); err == nil {
		t.Fatal("ordinary user performed rollback")
	}
	back, err := svc.AdminRollbackEcommerceSkillVersion(admin, old.ID, req)
	if err != nil || back.VersionID == old.revisionID() || read().Instructions != "旧方法" || back.VersionID != read().revisionID() {
		t.Fatalf("rollback: %+v, %v", back, err)
	}
	if _, err := svc.AdminRollbackEcommerceSkillVersion(admin, old.ID, req); err == nil {
		t.Fatal("replayed old rollback")
	}
}

func TestEcommerceCuratedBootstrapFreshInstall(t *testing.T) {
	svc, _ := knowledgeTestService(t)
	if _, err := svc.ecommerceCuratedSkills(); err != nil {
		t.Fatal(err)
	}
	if rows, err := svc.repo.SystemSettingsWithPrefix(ecommerceCuratedPrefix, 1); err != nil || len(rows) != 0 {
		t.Fatalf("reading the catalogue changed storage: %v", err)
	}
	if err := svc.ensureEcommerceCuratedBaselines(); err != nil {
		t.Fatal(err)
	}
	methods, err := svc.ecommerceCuratedSkills()
	if err != nil || len(methods) != len(ecommerceskills.ManagedCatalog()) || methods[0].CurrentVersionID == "" {
		t.Fatalf("new site couldn't activate initial catalogue: %v", err)
	}
	if err := svc.ensureEcommerceCuratedBaselines(); err != nil {
		t.Fatal(err)
	}
	again, err := svc.ecommerceCuratedSkills()
	if err != nil || len(again) != len(methods) || again[0].CurrentVersionID != methods[0].CurrentVersionID {
		t.Fatalf("bootstrap changed initial version: %v", err)
	}
}

func TestEcommerceCuratedBootstrapExistingSiteRequiresReview(t *testing.T) {
	svc, _ := knowledgeTestService(t)
	features := defaultFeatureAvailability()
	features.EcommerceEnabled = true
	saveAdmissionFeatures(t, svc, features)
	if _, err := svc.CreateEcommerceProject("user"); err != nil {
		t.Fatal(err)
	}
	if err := svc.ensureEcommerceCuratedBaselines(); err != nil {
		t.Fatal(err)
	}
	if list, err := svc.ecommerceCuratedSkills(); err != nil || len(list) != 0 {
		t.Fatalf("old site adopted unverified methods: %v", err)
	}
	if err := svc.syncEcommerceCuratedSkills(t.Context(), nil, time.Now()); err != nil {
		t.Fatal(err)
	}
	for _, seed := range ecommerceskills.ManagedCatalog() {
		pending, err := svc.repo.PendingSkillUpdateCandidates(seed.ID, model.SkillUpdateSourceEcommerceCurated)
		if err != nil || len(pending) != 1 {
			t.Fatalf("missing initial review for %s: %v", seed.ID, err)
		}
	}
}

func TestEcommerceCuratedOfflineReleaseUsesApprovedSnapshotWithoutNetwork(t *testing.T) {
	svc, _ := knowledgeTestService(t)
	var existing, offline []ecommerceskills.ManagedSkill
	for _, method := range ecommerceskills.ManagedCatalog() {
		if method.Offline {
			offline = append(offline, method)
		} else {
			existing = append(existing, method)
		}
	}
	if len(offline) == 0 || len(existing) == 0 {
		t.Fatal("expected both existing and offline methods")
	}
	if _, err := svc.ecommerceCuratedStatesFor(existing, true); err != nil {
		t.Fatal(err)
	}
	client := &http.Client{Transport: ecommerceFixtureTransport(func(req *http.Request) (*http.Response, error) {
		t.Fatalf("offline method attempted a remote refresh: %s", req.URL)
		return nil, nil
	})}
	if err := svc.syncEcommerceCuratedCatalog(t.Context(), client, time.Now(), offline); err != nil {
		t.Fatal(err)
	}
	if methods, err := svc.ecommerceCuratedSkills(); err != nil || len(methods) != len(existing) {
		t.Fatalf("upgrade changed active methods before review: %d, %v", len(methods), err)
	}
	seed := offline[0]
	pending, err := svc.repo.PendingSkillUpdateCandidates(seed.ID, model.SkillUpdateSourceEcommerceCurated)
	if err != nil || len(pending) != 1 {
		t.Fatalf("missing offline candidate: %v", err)
	}
	var update ecommerceCuratedUpdate
	if err := json.Unmarshal([]byte(pending[0].PayloadJSON), &update); err != nil || !update.Release || update.Manifest != "" {
		t.Fatalf("expected a release without remote instructions: %v", err)
	}
	update.Release, update.Manifest = false, seed.Instructions
	if _, err := update.snapshot(seed); err == nil {
		t.Fatal("offline method accepted a remote candidate")
	}
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin, Status: model.UserStatusActive}
	if _, err := svc.AdminApproveSkillUpdate(admin, pending[0].ID, AdminSkillUpdateReviewRequest{}); err != nil {
		t.Fatal(err)
	}
	if err := svc.syncEcommerceCuratedCatalog(t.Context(), client, time.Now().Add(2*ecommerceSkillSyncInterval), offline); err != nil {
		t.Fatal(err)
	}
	methods, err := svc.ecommerceCuratedSkills()
	if err != nil || len(methods) != len(existing)+1 {
		t.Fatalf("expected one approved offline method: %d, %v", len(methods), err)
	}
	for _, active := range methods {
		if active.ID == seed.ID {
			if active.AutoUpdate || active.LastCheckedAt != "" || creationHash(active.Snapshot()) != creationHash(seed.Snapshot()) {
				t.Fatal("approval changed the offline snapshot or enabled remote tracking")
			}
			return
		}
	}
	t.Fatal("approved offline skill missing from the active catalogue")
}
