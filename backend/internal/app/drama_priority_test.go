package app

import (
	"errors"
	"testing"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func TestDramaPriorityAgingAndOrdering(t *testing.T) {
	now := time.Now()
	jobs := []model.DramaJob{
		{ID: "default", Priority: 100, CreatedAt: now},
		{ID: "idle", DispatchRank: -1, Priority: 1000, CreatedAt: now.Add(-time.Minute)},
		{ID: "aged", DispatchRank: -1, CreatedAt: now.Add(-time.Hour)},
		{ID: "urgent", DispatchRank: 1, Priority: 1, CreatedAt: now},
		{ID: "first", Priority: 100, CreatedAt: now.Add(-time.Minute)},
		{ID: "oldest", Priority: 1, CreatedAt: now.Add(-2 * time.Hour)},
	}
	sortDramaJobsForDispatch(jobs)
	for i, id := range []string{"oldest", "aged", "urgent", "first", "default", "idle"} {
		if jobs[i].ID != id {
			t.Fatalf("position %d: got %s, want %s", i, jobs[i].ID, id)
		}
	}
}

func TestDramaPriorityBatchIsScopedAtomicAndDoesNotSubmit(t *testing.T) {
	svc, upstream := newDramaTestService(t)
	project := createTestDramaWithMedia(t, svc, DramaReviewEvery, DramaMediaManual).Project.ID
	jobs := []model.DramaJob{
		{ID: newID(), ProjectID: project, Kind: model.DramaJobSegmentVideo, EpisodeID: "one", Status: model.DramaJobQueued},
		{ID: newID(), ProjectID: project, Kind: model.DramaJobSegmentVideo, EpisodeID: "one", Status: model.DramaJobQueued},
		{ID: newID(), ProjectID: project, Kind: model.DramaJobSegmentVideo, EpisodeID: "two", Status: model.DramaJobQueued},
		{ID: newID(), ProjectID: project, Kind: model.DramaJobSegmentVideo, EpisodeID: "one", Status: model.DramaJobRunning},
	}
	if err := svc.repo.CreateDramaJobs(jobs); err != nil {
		t.Fatal(err)
	}
	plan, err := svc.DramaJobPriority("usr-drama", project, jobs[1].ID)
	if err != nil || plan.Total != 2 || len(plan.Items) != 2 || plan.Items[0].JobID != jobs[1].ID {
		t.Fatalf("unexpected queue preview: %+v, %v", plan, err)
	}
	req := DramaPriorityRequest{Rank: "idle", Jobs: []DramaPriorityTarget{plan.Items[0].DramaPriorityTarget, plan.Items[1].DramaPriorityTarget}}
	if _, err := svc.SetDramaJobPriority("unknown", project, req); err == nil {
		t.Fatal("another user reordered jobs")
	}
	bad := DramaPriorityRequest{Rank: "priority", Jobs: []DramaPriorityTarget{req.Jobs[0], {JobID: jobs[2].ID, UpdatedAt: jobs[2].UpdatedAt}}}
	if _, err := svc.SetDramaJobPriority("usr-drama", project, bad); err == nil {
		t.Fatal("mixed episode batch was accepted")
	}
	if n, err := svc.SetDramaJobPriority("usr-drama", project, req); err != nil || n != 2 {
		t.Fatalf("set batch priority: %d, %v", n, err)
	}
	if err := svc.repo.BindDramaJobTask(&jobs[0], model.DramaJobQueued, ""); !errors.Is(err, repository.ErrDramaJobChanged) {
		t.Fatalf("an old dispatcher claimed a reordered job: %v", err)
	}
	updated, err := svc.DramaJobPriority("usr-drama", project, jobs[1].ID)
	if err != nil || len(updated.Items) != 2 || updated.Items[0].Rank != "idle" || updated.Items[1].Rank != "idle" {
		t.Fatalf("updated plan: %+v, %v", updated, err)
	}
	req.Jobs[0] = updated.Items[0].DramaPriorityTarget
	req.Jobs[1].UpdatedAt = req.Jobs[1].UpdatedAt.Add(-time.Minute)
	req.Rank = "priority"
	if _, err := svc.SetDramaJobPriority("usr-drama", project, req); err == nil {
		t.Fatal("stale batch was accepted")
	}
	job, err := svc.repo.DramaJob(project, jobs[1].ID)
	if err != nil || job.DispatchRank != -1 || job.Status != model.DramaJobQueued || job.TaskID != "" || len(upstream.requests) != 0 {
		t.Fatalf("partial or unauthorized dispatch: %+v, %v", job, err)
	}
}

func TestDramaHealthUsesSettledTaskOnce(t *testing.T) {
	svc, upstream := newDramaTestService(t)
	project := createTestDramaWithMedia(t, svc, DramaReviewEvery, DramaMediaManual).Project.ID
	row, err := svc.repo.DramaProduction(project)
	if err != nil {
		t.Fatal(err)
	}
	run := dramaRun{s: svc, production: row, settings: DramaSettings{Models: fakeDramaModels}}
	choice := DramaModelChoice{ChannelID: "ch", ModelKey: newID()}
	task := &model.Task{
		ID: newID(), ProjectID: project, UserID: "usr-drama", Type: "canvas_image",
		InputJSON: `{"config":{"channelId":"ch"},"metadata":{"dramaKeyframe":true}}`,
		Model:     "ch::" + choice.ModelKey, Status: model.TaskStatusSucceeded,
	}
	job := &model.DramaJob{ID: newID(), ProjectID: project, Kind: model.DramaJobSegmentVideo, TaskID: task.ID, Status: model.DramaJobRunning}
	if err := upstream.db.Create(job).Error; err != nil {
		t.Fatal(err)
	}
	for range 3 {
		if _, err := run.settleTaskAttempt(job, task, ""); err != nil {
			t.Fatal(err)
		}
	}
	key := dramaHealthKey(task.UserID, "image", choice)
	globalDramaModelHealth.mu.Lock()
	count := len(globalDramaModelHealth.samples[key])
	globalDramaModelHealth.mu.Unlock()
	if count != 1 {
		t.Fatalf("image subtask recorded %d times, want one", count)
	}
	task.Status = model.TaskStatusFailed
	for _, status := range []int{400, 503, 503} {
		task.ID = newID()
		call := model.ApiCallLog{ID: newID(), TaskID: task.ID, Status: model.ApiCallStatusFailed, RequestKind: "create", StatusCode: status}
		if err := upstream.db.Create(&call).Error; err != nil {
			t.Fatal(err)
		}
		run.recordDramaTaskHealth(task, false)
	}
	if globalDramaModelHealth.isUnhealthy(task.UserID, "image", choice) {
		t.Fatal("input rejection counted as upstream failure")
	}
	task.ID = newID()
	if err := upstream.db.Create(&model.ApiCallLog{ID: newID(), TaskID: task.ID, Status: model.ApiCallStatusFailed, RequestKind: "create", StatusCode: 503}).Error; err != nil {
		t.Fatal(err)
	}
	run.recordDramaTaskHealth(task, false)
	if !globalDramaModelHealth.isUnhealthy(task.UserID, "image", choice) ||
		globalDramaModelHealth.isUnhealthy("another", "image", choice) || globalDramaModelHealth.isUnhealthy(task.UserID, "video", choice) {
		t.Fatal("upstream health should be isolated by user, capability and actual model")
	}
}

func TestDramaPriorityHonorsManualVideoChoiceAndDisabledFallback(t *testing.T) {
	run := dramaRun{project: &model.Project{UserID: "user"}}
	run.settings.FallbackModels.Image = DramaModelChoice{LogicalModelID: "previous-backup"}
	if choice, ok := run.resolveDramaFallbackModel("image", fakeDramaModels.Image, true); ok || choice != fakeDramaModels.Image {
		t.Fatal("disabled auto-selection switched the model")
	}
	run.settings.AutoFallbackModel = true
	segment := model.DramaSegment{VideoModelJSON: `{"channelId":"ch","modelKey":"video"}`}
	if choice, ok := run.resolveDramaVideoFallback(segment, fakeDramaModels.Video, true); ok || choice != fakeDramaModels.Video {
		t.Fatal("manual segment model was replaced")
	}
}

func TestDramaPriorityFallbackRequiresFitAndKnownComparablePrice(t *testing.T) {
	primary := DramaModelChoice{LogicalModelID: "primary"}
	prices := map[string]int64{"primary": 10, "higher": 11, "equal": 10, "lower": 8, "incompatible": 1}
	quote := func(choice DramaModelChoice) (int64, bool) {
		amount, ok := prices[choice.LogicalModelID]
		return amount, ok
	}
	fits := func(option DramaModelOption) bool {
		return dramaFallbackVideoOptionFits(option, "9:16", DramaContinuityScene)
	}
	var options []DramaModelOption
	for _, id := range []string{"primary", "unknown", "incompatible", "higher", "equal", "lower"} {
		options = append(options, DramaModelOption{Choice: DramaModelChoice{LogicalModelID: id}, VideoRatios: []string{"9:16"}, TailFrameChain: id != "incompatible"})
	}
	for _, tc := range []struct {
		explicit string
		want     string
	}{
		{"", "lower"},
		{"equal", "equal"},
		{"unknown", "primary"},
		{"higher", "primary"},
		{"incompatible", "primary"},
		{"unavailable", "primary"},
	} {
		selected, switched := selectDramaFallback(options, primary, DramaModelChoice{LogicalModelID: tc.explicit}, quote, fits)
		if switched != (tc.want != "primary") || selected.LogicalModelID != tc.want {
			t.Fatalf("explicit=%q got %v (%t), want %s", tc.explicit, selected, switched, tc.want)
		}
	}
	delete(prices, "primary")
	if _, switched := selectDramaFallback(options, primary, DramaModelChoice{}, quote, fits); switched {
		t.Fatal("unpriced primary accepted automatic switch")
	}
}
