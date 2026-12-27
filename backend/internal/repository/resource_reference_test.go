package repository

import (
	"errors"
	"fmt"
	"testing"
	"time"

	"yingce/backend/internal/model"
)

func TestResourceReferenceSnapshotExcludingAssetsEmptyFastPath(t *testing.T) {
	repo, _ := newWP06Repository(t)
	snapshot, err := repo.ResourceReferenceSnapshotExcludingAssets("u-e2-empty", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshot.Documents) != 0 || len(snapshot.Direct) != 0 {
		t.Fatalf("snapshot = %+v, want empty", snapshot)
	}
	if snapshot.Documents == nil || snapshot.Direct == nil {
		t.Fatalf("snapshot slices must be non-nil: %+v", snapshot)
	}
}

func TestResourceReferenceSnapshotExcludingAssetsCollectsDirectAndDocuments(t *testing.T) {
	repo, db := newWP06Repository(t)
	const userID = "u-e2-refs"
	const resourceID = "res-e2-ref"
	now := time.Now()
	for _, row := range []any{
		&model.Asset{ID: "asset-excluded", UserID: userID, Title: "排除素材", PayloadJSON: `{"resourceId":"res-e2-ref"}`},
		&model.Asset{ID: "asset-kept", UserID: userID, Title: "保留素材", PayloadJSON: `{"resourceId":"res-e2-ref"}`},
		&model.Project{ID: "proj-e2", UserID: userID, Name: "项目", CoverResourceID: resourceID, StyleProfileJSON: `{"resourceId":"res-e2-ref"}`},
		&model.VoiceProfile{ID: "voice-e2", UserID: userID, Name: "嗓音", Provider: "p", VoiceKey: "k", SampleResourceID: resourceID},
		&model.Announcement{ID: "ann-e2", Title: "公告", CreatedBy: userID, ImageResourceID: resourceID},
		&model.AnnouncementImageDraft{ResourceID: resourceID, UserID: userID, CreatedAt: now},
		&model.UserFeedback{ID: "fb-e2", UserID: userID, Title: "反馈", Attachments: `["res-e2-ref"]`},
		&model.WorkbenchTool{ID: "wt-e2", Name: "工作台工具", IconResourceID: resourceID, CoverResourceID: resourceID, Enabled: true},
		&model.Tool{ID: 42, OwnerID: userID, Label: "工具集", Cover: "cover", MediaURL: "media", ExtraInfoJSON: `["res-e2-ref"]`},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatalf("create %T: %v", row, err)
		}
	}

	snapshot, err := repo.ResourceReferenceSnapshotExcludingAssets(userID, []string{"asset-excluded"}, []string{resourceID})
	if err != nil {
		t.Fatal(err)
	}
	documents := map[string]ResourceReferenceDocument{}
	for _, document := range snapshot.Documents {
		documents[document.Kind+":"+document.ID] = document
	}
	if _, exists := documents["素材:asset-excluded"]; exists {
		t.Fatal("excluded asset must not be collected")
	}
	for _, key := range []string{"素材:asset-kept", "项目:proj-e2", "工具:42", FeedbackResourceReferenceKind + ":fb-e2"} {
		if _, exists := documents[key]; !exists {
			t.Fatalf("missing document %s in %v", key, documents)
		}
	}
	direct := map[string]ResourceDirectReference{}
	for _, reference := range snapshot.Direct {
		direct[reference.Kind+":"+reference.ID] = reference
	}
	for kind, resource := range map[string]string{
		"项目主图":    resourceID,
		"声音":      resourceID,
		"公告":      resourceID,
		"公告草稿":    resourceID,
		"工作台工具图标": resourceID,
		"工作台工具封面": resourceID,
	} {
		reference, exists := direct[kind+":"+"ann-e2"]
		if kind == "项目主图" {
			reference, exists = direct[kind+":"+"proj-e2"]
		} else if kind == "声音" {
			reference, exists = direct[kind+":"+"voice-e2"]
		} else if kind == "公告草稿" {
			reference, exists = direct[kind+":"+resourceID]
		} else if kind == "工作台工具图标" || kind == "工作台工具封面" {
			reference, exists = direct[kind+":"+"wt-e2"]
		}
		if !exists || reference.ResourceID != resource {
			t.Fatalf("direct reference %s = %+v (exists=%v), want resource %s", kind, reference, exists, resource)
		}
	}
}

func TestResourceReferenceSnapshotTeamPathCollectsAssetIDDocuments(t *testing.T) {
	repo, db := newWP06Repository(t)
	const teamUser = "t:team-e2"
	now := time.Now()
	for _, row := range []any{
		&model.CanvasSnapshot{ID: "snap-e2", CanvasID: "canvas-e2", UserID: teamUser, Revision: 1, Title: "历史", PayloadJSON: `{"nodes":[{"assetId":"asset-1"}]}`, CreatedAt: now},
		&model.CreationConversation{UserID: teamUser, ID: "conv-e2", Title: "对话"},
		&model.CreationConversationMessage{UserID: teamUser, ConversationID: "conv-e2", ID: "msg-e2", PayloadJSON: `{"assetId":"asset-1"}`},
		&model.Task{ID: "task-e2", UserID: teamUser, Prompt: "任务", Status: model.TaskStatusRunning, InputJSON: `{"assetId":"asset-1"}`, ResultJSON: `{}`},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatalf("create %T: %v", row, err)
		}
	}

	snapshot, err := repo.ResourceReferenceSnapshotExcludingAssets(teamUser, []string{"asset-1"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	documents := map[string]bool{}
	for _, document := range snapshot.Documents {
		documents[document.Kind+":"+document.ID] = true
	}
	for _, key := range []string{"画布历史:snap-e2", "创作对话:conv-e2", "任务:task-e2"} {
		if !documents[key] {
			t.Fatalf("team snapshot missing document %s: %v", key, documents)
		}
	}

	other, err := repo.ResourceReferenceSnapshotExcludingAssets("u-e2-not-team", []string{"asset-1"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(other.Documents) != 0 || len(other.Direct) != 0 {
		t.Fatalf("non-team empty resource snapshot = %+v", other)
	}
}

func TestResourceReferenceSnapshotFiltersTaskLogsAndResultsAcrossChunks(t *testing.T) {
	repo, db := newWP06Repository(t)
	const userID = "u-e2-chunks"
	resourceIDs := make([]string, 0, 120)
	for i := 0; i < 120; i++ {
		resourceIDs = append(resourceIDs, fmt.Sprintf("rid-e2-%03d", i))
	}
	last := resourceIDs[len(resourceIDs)-1]
	for _, row := range []any{
		&model.TaskLog{ID: "log-match", UserID: userID, TaskID: "task-e2", Message: "匹配日志", Payload: `{"resourceId":"` + last + `"}`},
		&model.TaskLog{ID: "log-unrelated", UserID: userID, TaskID: "task-e2", Message: "无关日志", Payload: `{"resourceId":"other"}`},
		&model.Result{ID: "result-match", UserID: userID, TaskID: "task-e2", Kind: "image", URL: "/api/resources/" + last + "/file", Payload: `{"resourceId":"` + last + `"}`},
		&model.Result{ID: "result-unrelated", UserID: userID, TaskID: "task-e2", Kind: "image", URL: "/api/resources/other/file", Payload: `{"resourceId":"other"}`},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatalf("create %T: %v", row, err)
		}
	}

	snapshot, err := repo.ResourceReferenceSnapshotExcludingAssets(userID, nil, resourceIDs)
	if err != nil {
		t.Fatal(err)
	}
	logs, results := map[string]bool{}, map[string]bool{}
	for _, document := range snapshot.Documents {
		switch document.Kind {
		case "任务日志":
			logs[document.ID] = true
		case "任务结果":
			results[document.ID] = true
		}
	}
	if len(logs) != 1 || !logs["log-match"] {
		t.Fatalf("task logs = %v, want only log-match", logs)
	}
	if len(results) != 1 || !results["result-match"] {
		t.Fatalf("results = %v, want only result-match", results)
	}
}

func TestResourceReferenceCreativeVersionsAndDeleteRecheck(t *testing.T) {
	repo, db := newWP06Repository(t)
	const owner = "creative-owner"
	old := model.Resource{ID: "old-outfit", UserID: owner, Status: model.ResourceStatusReady}
	asset := model.Asset{ID: "outfit", UserID: owner, PayloadJSON: `{"resourceId":"old-outfit"}`}
	ids := []string{old.ID, "shared-outfit"}
	for _, row := range []any{
		&old, &asset,
		&model.Resource{ID: ids[1], UserID: owner, Status: model.ResourceStatusReady},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	before, err := repo.ResourceReferenceSnapshotExcludingAssets(owner, []string{asset.ID}, ids)
	if err != nil || len(before.Direct) != 0 {
		t.Fatalf("before save: %+v, %v", before.Direct, err)
	}

	record := model.CreativeRecord{ID: "persona", UserID: owner, Kind: "persona"}
	for i, name := range []string{"旧名称", "当前名称"} {
		record.Version = int64(i + 1)
		revision := model.CreativeRevision{RecordID: record.ID, UserID: owner, Version: record.Version, Name: name, DataJSON: "{}"}
		if err := repo.Transaction(func(tx *Repository) error {
			return tx.SaveCreativeRevision(record, revision, ids[i:], true)
		}); err != nil {
			t.Fatal(err)
		}
	}
	snapshot, err := repo.ResourceReferenceSnapshotExcludingAssets(owner, []string{asset.ID}, ids)
	if err != nil {
		t.Fatal(err)
	}
	seen := map[string]int{}
	for _, ref := range snapshot.Direct {
		if ref.Kind == "数字人档案" && ref.ID == record.ID && ref.Title == "当前名称" {
			seen[ref.ResourceID]++
		}
	}
	if len(snapshot.Direct) != 2 || seen[old.ID] != 1 || seen[ids[1]] != 1 {
		t.Fatalf("want one reference per resource, including historical versions: %+v", snapshot.Direct)
	}
	for _, other := range []string{"another-owner", "t:another-team"} {
		refs, err := repo.ResourceReferenceSnapshot(other, "", ids)
		if err != nil || len(refs.Direct) != 0 {
			t.Fatalf("references leaked to %s: %+v, %v", other, refs.Direct, err)
		}
	}

	jobs := []model.ResourceDeletionJob{{ID: "outfit-job", ResourceID: old.ID, UserID: owner}}
	for _, purge := range []bool{false, true} {
		err := repo.DeleteAssetAndResources(owner, asset.ID, []string{old.ID}, jobs, purge)
		var blocked *AssetBusinessReferenceError
		if !errors.As(err, &blocked) || len(blocked.References) != 1 || blocked.References[0].ID != record.ID {
			t.Fatalf("purge=%v: expected creative reference, got %v", purge, err)
		}
	}
	if err := repo.DeleteAdminResources([]model.Resource{old}, jobs, []model.AdminAuditEvent{{}}); !errors.Is(err, ErrAdminResourceStillReferenced) {
		t.Fatalf("admin delete: %v", err)
	}
	if err := repo.DeleteDetachedResources([]model.Resource{old}, jobs); !errors.Is(err, ErrResourceCleanupStillReferenced) {
		t.Fatalf("detached cleanup: %v", err)
	}
	var count int64
	if err := db.Model(&model.ResourceDeletionJob{}).Where("resource_id = ?", old.ID).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("blocked deletion queued %d jobs: %v", count, err)
	}
}

func TestResourceReferenceRemakeLeaseAndRebuildableCache(t *testing.T) {
	repo, db := newWP06Repository(t)
	const owner = "remake-owner"
	source := model.Resource{ID: "remake-video", UserID: owner, Kind: "video", Status: model.ResourceStatusReady}
	frame := model.Resource{ID: "remake-frame", UserID: owner, Kind: "image", Status: model.ResourceStatusReady}
	if err := db.Create([]model.Resource{source, frame}).Error; err != nil {
		t.Fatal(err)
	}
	until := time.Now().Add(time.Hour)
	job := model.RemakeMediaJob{ID: "active", UserID: owner, ResourceID: source.ID, Variant: "shots", Status: "running", LeaseUntil: until}
	if claimed, err := repo.ClaimRemakeMedia(&job, nil); err != nil || !claimed {
		t.Fatalf("claim: %v, %v", claimed, err)
	}
	snapshot, err := repo.ResourceReferenceSnapshot(owner, "", []string{source.ID, frame.ID})
	if err != nil || len(snapshot.Direct) != 1 || snapshot.Direct[0].ID != job.ID || snapshot.Direct[0].ResourceID != source.ID {
		t.Fatalf("active lease: %+v, %v", snapshot.Direct, err)
	}
	if err := repo.DeleteDetachedResources([]model.Resource{source}, nil); !errors.Is(err, ErrResourceCleanupStillReferenced) {
		t.Fatalf("active lease cleanup: %v", err)
	}
	if updated, err := repo.UpdateRemakeMedia(owner, job.ID, "completed", "完成", until, `{"resourceId":"remake-video","shots":[{"first":{"resourceId":"remake-frame"}}]}`); err != nil || !updated {
		t.Fatalf("mark complete: %v, %v", updated, err)
	}
	expired := model.RemakeMediaJob{ID: "expired", UserID: owner, ResourceID: source.ID, Variant: "shots-audio", Status: "running", LeaseUntil: time.Now().Add(-time.Hour)}
	if err := db.Create(&expired).Error; err != nil {
		t.Fatal(err)
	}
	if renewed, err := repo.UpdateRemakeMedia(owner, expired.ID, "running", "续租", until, ""); err != nil || renewed {
		t.Fatalf("expired heartbeat: %v, %v", renewed, err)
	}
	if err := repo.DeleteDetachedResources([]model.Resource{source, frame}, nil); err != nil {
		t.Fatalf("cache or expired job pinned resources: %v", err)
	}
	retry := expired
	retry.ID, retry.LeaseUntil = "retry", until
	if claimed, err := repo.ClaimRemakeMedia(&retry, &expired); err == nil || claimed {
		t.Fatalf("claimed deleted source: %v, %v", claimed, err)
	}
}
