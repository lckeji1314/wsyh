package app

import (
	"encoding/json"
	"errors"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func TestDramaVisualReviewUsesOnlyConfirmedPair(t *testing.T) {
	svc, fake := newDramaTestService(t)
	const user = "usr-drama"
	project := createTestDrama(t, svc, DramaReviewAuto).Project.ID
	video := fake.resource(user, "video", "video/mp4")
	epID := newID()
	segment := model.DramaSegment{ID: newID(), ProjectID: project, EpisodeID: epID, SegmentIndex: 2, Revision: 4, VideoResourceID: video, VideoContentDurationMs: 2500}
	shot := model.DramaShot{ID: newID(), ProjectID: project, EpisodeID: epID, SegmentIndex: 2}
	for _, row := range []any{&segment, &shot} {
		if err := fake.db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	frames := []map[string]any{}
	for _, stamp := range []int{50, 2300} {
		frames = append(frames, map[string]any{"episodeId": epID, "segmentId": segment.ID, "shotId": shot.ID, "shotUpdatedAt": shot.UpdatedAt, "resourceId": video, "contentDurationMs": 2500, "timeMs": stamp, "revision": 4})
	}
	images := []map[string]any{{"storageKey": "resource:" + fake.resource(user, "image", "image/png")}, {"storageKey": "resource:" + fake.resource(user, "image", "image/png")}}
	meta := map[string]any{"source": dramaVisualSource, "visualLimitMicrocredits": 30, "visualFrames": frames}
	task := &model.Task{ID: newID(), Type: "canvas_text", UserID: user, ProjectID: project}
	order := &model.BillingOrder{UserID: user, TaskID: task.ID, AmountMicrocredits: 30}
	check := func() error {
		t.Helper()
		raw, err := json.Marshal(map[string]any{"mode": "text", "metadata": meta, "referenceImages": images})
		if err != nil {
			t.Fatal(err)
		}
		task.InputJSON = string(raw)
		return svc.repo.Transaction(func(tx *repository.Repository) error { return checkDramaVisualTask(tx, task, order) })
	}
	if err := check(); err != nil || !order.ChargeLimitSet || order.ChargeLimitMicrocredits != 30 {
		t.Fatalf("pair rejected or uncapped: %v", err)
	}
	for field, value := range map[string]any{"segmentId": newID(), "shotId": newID(), "shotUpdatedAt": "2020-01-01T00:00:01Z", "episodeId": newID(), "timeMs": 2500, "revision": 3, "resourceId": newID(), "contentDurationMs": 2000} {
		original := frames[1][field]
		frames[1][field] = value
		if check() == nil {
			t.Errorf("accepted mismatched %s", field)
		}
		frames[1][field] = original
	}
	meta["visualLimitMicrocredits"] = 29
	if check() == nil {
		t.Fatal("accepted increased charge")
	}
	meta["visualLimitMicrocredits"] = 30
	frames[1]["timeMs"] = 50
	if check() == nil {
		t.Fatal("accepted duplicate frame")
	}
	frames[1]["timeMs"] = 2300
	images[0]["storageKey"] = "resource:" + fake.resource("other-user", "image", "image/png")
	if check() == nil {
		t.Fatal("accepted another user's evidence")
	}
	// 即使未启用计费，公共任务准入仍须在入队前验证来源。误走普通存储分支会放过这份跨用户证据。
	policy, err := svc.RuntimePolicy()
	if err != nil {
		t.Fatal(err)
	}
	task.Status = model.TaskStatusQueued
	// 与 CreateTask 一致，入队前先通过项目校验解析费用归属，否则会走非短剧的存储路径。
	if err := svc.ensureTaskProjectForAdmission(user, project, task); err != nil {
		t.Fatal(err)
	}
	if task.DramaBillingProjectID == nil || *task.DramaBillingProjectID != project {
		t.Fatal("visual review lost its production binding before admission")
	}
	var rejected *AppError
	if err := svc.createTaskWithinStorageQuota(task, nil, policy); !errors.As(err, &rejected) || rejected.Status != 404 {
		t.Fatalf("foreign evidence must be rejected as unavailable before enqueueing, got %v", err)
	}
	var count int64
	if err := fake.db.Model(&model.Task{}).Where("id = ?", task.ID).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("invalid task persisted: %d %v", count, err)
	}
}

func TestDramaVisualReviewIdempotentConfirmation(t *testing.T) {
	svc, fake := newDramaTestService(t)
	project := createTestDrama(t, svc, DramaReviewAuto).Project.ID
	const user = "usr-drama"
	req := CreateTaskRequest{ProjectID: project, Type: "canvas_text", IdempotencyKey: newID(), Prompt: "画面对照"}
	id, digest, err := dramaVisualIdentity(user, req, req.IdempotencyKey)
	if err != nil {
		t.Fatal(err)
	}
	if err := fake.db.Create(&model.Task{ID: id, UserID: user, ProjectID: project, Type: req.Type, Status: model.TaskStatusQueued, InputJSON: "{}", SubmissionHash: digest}).Error; err != nil {
		t.Fatal(err)
	}
	saved, err := svc.existingDramaVisualTask(user, project, id, digest)
	if err != nil || saved == nil || saved.ID != id {
		t.Fatalf("replayed confirmation: %v %v", saved, err)
	}
	req.Prompt = "变更画面"
	id2, digest2, err := dramaVisualIdentity(user, req, req.IdempotencyKey)
	if err != nil || id2 != id || digest2 == digest {
		t.Fatal("incorrect operation binding")
	}
	if _, err := svc.existingDramaVisualTask(user, project, id2, digest2); err == nil {
		t.Fatal("same confirmation accepted new inputs")
	}
	if _, _, err := dramaVisualIdentity(user, req, ""); err == nil {
		t.Fatal("accepted missing confirmation")
	}
}
