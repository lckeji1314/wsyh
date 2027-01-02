package app

import (
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/model"
)

// 直通稿把模型替身限制在出片端。每两镜一段，反复使用同一组定妆和一件道具。
// 此处的替身记录切片只能串行派发。真实并发和计费另走 HTTP 替身与公共 worker。
func createProductionStressBoard(t *testing.T, s *Service, fake *fakeDramaBackend, user string, episodes, pairs int, media string) DramaSummary {
	t.Helper()
	return createNamedDramaStressBoard(t, s, fake, user, "回声", episodes, pairs, media)
}

func createNamedDramaStressBoard(t *testing.T, s *Service, fake *fakeDramaBackend, user, title string, episodes, pairs int, media string) DramaSummary {
	t.Helper()
	actors := []string{"林岚", "许晴", "白帆", "章遥", "郑望", "秦晖", "刘东", "邓山"}
	chapters := make([]DramaChapterInput, episodes)
	for i := range chapters {
		var text strings.Builder
		text.WriteString("镜号,段号,时长,角色,道具,动作\n")
		for j := range pairs * 2 {
			fmt.Fprintf(&text, "E%02dS%03d,段%02d,2.5,%s,银戒,镜头%02d-%03d伸手接住戒指\n",
				i+1, j+1, j/2+1, actors[(i+j)%len(actors)], i+1, j+1)
		}
		chapters[i] = DramaChapterInput{Title: fmt.Sprintf("第 %d 集", i+1), Text: text.String()}
	}
	summary, err := s.CreateDrama(user, CreateDramaRequest{
		Name: title, SourceFormat: "storyboard", Start: true, Chapters: chapters,
		Settings: DramaSettings{Models: fakeDramaModels, MediaMode: media, ReviewMode: DramaReviewAuto,
			Passthrough: true, VideoContinuity: DramaContinuityParallel, Concurrency: 8, VideoConcurrency: 8},
	})
	if err != nil || len(summary.Episodes) != episodes {
		t.Fatalf("create %d episodes: got %d, err=%v", episodes, len(summary.Episodes), err)
	}
	var casts []model.DramaCast
	for i, name := range append(actors, "银戒") {
		kind := "character"
		if i == len(actors) {
			kind = "prop"
		}
		casts = append(casts, model.DramaCast{
			ID: newID(), ProjectID: summary.Project.ID, Kind: kind, Position: i, Name: name, Locked: true,
			Appearance: "定稿" + name, ImageStatus: model.DramaMediaReady, ImageResourceID: fake.resource(user, "image", "image/png"),
		})
	}
	if err := s.repo.CreateDramaCasts(casts); err != nil {
		t.Fatal(err)
	}
	return summary
}

func TestDramaProductionStressTenEpisodesThreeHundredShots(t *testing.T) {
	runDramaStressEpisodes(t, 10)
}

func TestDramaProductionStressEpisodeLadder(t *testing.T) {
	for _, episodes := range []int{13, 24} {
		t.Run(fmt.Sprintf("%d", episodes), func(t *testing.T) {
			runDramaStressEpisodes(t, episodes)
		})
	}
}

func runDramaStressEpisodes(t *testing.T, episodes int) {
	t.Helper()
	s, fake := newDramaTestService(t)
	const pairs, user = 15, "usr-drama"
	start := time.Now()
	summary := createProductionStressBoard(t, s, fake, user, episodes, pairs, DramaMediaAuto)
	projectID := summary.Project.ID
	wanted := episodes * pairs
	for tick := 0; tick < 2*episodes+48 && fake.byKind["video"] < wanted; tick++ {
		before := fake.byKind["video"]
		runDramaTicks(t, s, projectID, 1)
		if submitted := fake.byKind["video"] - before; submitted > 8 {
			t.Fatalf("tick %d exceeded video concurrency: %d", tick, submitted)
		}
	}
	// 收尾后再轮询，防止完成结果又被规划为新请求。
	runDramaTicks(t, s, projectID, 5)
	if len(fake.requests) != wanted || fake.byKind["video"] != wanted {
		t.Fatalf("expected exactly %d videos without extra generation, got %v", wanted, fake.byKind)
	}
	done, err := s.repo.DramaEpisodes(projectID)
	if err != nil || len(done) != episodes {
		t.Fatalf("episodes after production: %d, %v", len(done), err)
	}
	current := make(map[string]string, wanted)
	people, props := map[string]bool{}, map[string]bool{}
	for _, episode := range done {
		if episode.Stage != model.DramaEpisodeRender || episode.Error != "" {
			t.Fatalf("episode %d stopped at %s: %s", episode.Number, episode.Stage, episode.Error)
		}
		shots, err := s.repo.DramaShots(episode.ID)
		if err != nil || len(shots) != 2*pairs {
			t.Fatalf("episode %d: %d shots, %v", episode.Number, len(shots), err)
		}
		for i, shot := range shots {
			actors, items := decodeStringList(shot.CastIDsJSON), decodeStringList(shot.PropIDsJSON)
			if len(actors) != 1 || len(items) != 1 || shot.SegmentIndex != i/2 || shot.DurationMs != 2500 {
				t.Fatalf("bad binding or timing: episode %d shot %d", episode.Number, i)
			}
			people[actors[0]], props[items[0]] = true, true
		}
		segments, err := s.repo.DramaSegments(episode.ID)
		if err != nil || len(segments) != pairs {
			t.Fatalf("episode %d: %d segments, %v", episode.Number, len(segments), err)
		}
		for _, seg := range segments {
			if !dramaSegmentVideoDone(seg) || seg.VideoResourceID == "" || seg.TailFrameResourceID == "" || current[seg.ID] != "" {
				t.Fatalf("missing or reused result at episode %d segment %d", episode.Number, seg.SegmentIndex)
			}
			current[seg.ID] = seg.VideoResourceID
		}
	}
	if len(people) != 8 || len(props) != 1 {
		t.Fatalf("cross-episode cast drift: %d people, %d props", len(people), len(props))
	}
	var takes []model.DramaTake
	if err := fake.db.Where("project_id = ? AND kind = ?", projectID, "video").Find(&takes).Error; err != nil || len(takes) != wanted {
		t.Fatalf("takes=%d, err=%v", len(takes), err)
	}
	seen := make(map[string]bool, wanted)
	for _, take := range takes {
		if take.TaskID == "" || seen[take.TaskID] || current[take.OwnerID] != take.ResourceID {
			t.Fatalf("invalid take binding: %+v", take)
		}
		seen[take.TaskID] = true
		delete(current, take.OwnerID)
	}
	if len(current) != 0 {
		t.Fatalf("missing take for %d segments", len(current))
	}
	t.Logf("%d episodes, %d shots, %d distinct video tasks, elapsed %s", episodes, wanted*2, len(seen), time.Since(start))
	assertDramaStressDispatches(t, fake, map[string]string{projectID: user}, wanted)
}

// 直接推进真实调度，不人为等待一个周期。排队与回填延迟取持久化作业时间；
// 替身的提交计数不代替真实计费与跨进程验收。
func assertDramaStressDispatches(t *testing.T, fake *fakeDramaBackend, owners map[string]string, want int) {
	t.Helper()
	var jobs []model.DramaJob
	if err := fake.db.Select("id", "project_id", "episode_id", "shot_id", "task_id", "status", "created_at", "started_at", "finished_at").
		Where("kind = ?", model.DramaJobSegmentVideo).Find(&jobs).Error; err != nil {
		t.Fatal(err)
	}
	var tasks []model.Task
	if err := fake.db.Select("id", "project_id", "user_id", "type", "status").Find(&tasks).Error; err != nil {
		t.Fatal(err)
	}
	byID := make(map[string]model.Task, len(tasks))
	for _, task := range tasks {
		byID[task.ID] = task
	}
	seen := make(map[string]bool, want)
	var queued, applied []time.Duration
	for _, job := range jobs {
		task, ok := byID[job.TaskID]
		if !ok || owners[job.ProjectID] == "" || task.UserID != owners[job.ProjectID] || task.ProjectID != job.ProjectID || task.Type != "canvas_video" {
			t.Fatalf("unowned task: project=%q job=%q task=%q", job.ProjectID, job.ID, job.TaskID)
		}
		if task.Status != model.TaskStatusSucceeded || job.Status != model.DramaJobSucceeded || job.StartedAt == nil || job.FinishedAt == nil || job.CreatedAt.IsZero() {
			t.Fatalf("unfinished job %s: job=%s task=%s", job.ID, job.Status, task.Status)
		}
		delete(byID, task.ID)
		queued = append(queued, job.StartedAt.Sub(job.CreatedAt))
		applied = append(applied, job.FinishedAt.Sub(*job.StartedAt))
	}
	duplicates, unauthorized := 0, 0
	for _, req := range fake.requests {
		meta, _ := req.Input["metadata"].(map[string]any)
		segment := stringValue(meta["shotId"])
		if owners[req.ProjectID] == "" || req.Type != "canvas_video" || meta["domainProjectId"] != req.ProjectID || segment == "" {
			unauthorized++
		}
		if seen[segment] {
			duplicates++
		}
		seen[segment] = true
	}
	if len(byID) != 0 || len(jobs) != want || len(seen) != want || duplicates != 0 || unauthorized != 0 {
		t.Fatalf("orphan=%d jobs=%d requests=%d unique=%d want=%d duplicate=%d unauthorized=%d", len(byID), len(jobs), len(fake.requests), len(seen), want, duplicates, unauthorized)
	}
	p95 := func(samples []time.Duration) time.Duration {
		slices.Sort(samples)
		return samples[(95*len(samples)-1)/100]
	}
	t.Logf("scheduler requests=%d duplicate=%d unauthorized=%d queue_p95=%s dispatch_to_apply_p95=%s", len(seen), duplicates, unauthorized, p95(queued), p95(applied))
}

func TestDramaProductionStressThirteenthEpisodeAfterScriptFailures(t *testing.T) {
	s, fake := newDramaTestService(t)
	chapters := make([]DramaChapterInput, 13)
	for i := range chapters {
		// 普通表格导入（非保真模式）会在自动排产时报告同一行双声冲突。
		chapters[i] = DramaChapterInput{Title: fmt.Sprintf("第 %d 集", i+1), Text: "动作\t对白\t旁白\n推门\t甲：开门\t窗外下雨"}
	}
	chapters[12].Text = "动作\t对白\t旁白\n推门\t甲：开门\t—"
	summary, err := s.CreateDrama("usr-drama", CreateDramaRequest{Name: "失败窗口", SourceFormat: "storyboard", Start: true,
		Chapters: chapters, Settings: DramaSettings{Models: fakeDramaModels, MediaMode: DramaMediaManual, Concurrency: 8}})
	if err != nil || len(summary.Episodes) != 13 {
		t.Fatalf("13 episodes: %d, %v", len(summary.Episodes), err)
	}
	runDramaTicks(t, s, summary.Project.ID, 12)
	episodes, err := s.repo.DramaEpisodes(summary.Project.ID)
	if err != nil || len(episodes) != 13 {
		t.Fatalf("read episodes: got %d, %v", len(episodes), err)
	}
	for _, e := range episodes[:12] {
		if e.Stage != model.DramaEpisodeScript || !strings.Contains(e.Error, "第 2 行") {
			t.Fatalf("expected source errors on first twelve scripts, got episode %d %s: %q", e.Number, e.Stage, e.Error)
		}
	}
	shots, err := s.repo.DramaShots(episodes[12].ID)
	if err != nil || len(shots) != 1 || shots[0].Action != "推门" || episodes[12].Error != "" {
		t.Fatalf("independent episode starved: shots=%d, error=%q, err=%v", len(shots), episodes[12].Error, err)
	}
	if fake.byKind["script"] != 0 || fake.byKind["video"] != 0 || fake.byKind["bible"] != 1 {
		t.Fatalf("unexpected calls: %v", fake.byKind)
	}
}

func TestDramaProductionThreeEpisodeCancellationAndOwnership(t *testing.T) {
	s, fake := newDramaTestService(t)
	const first, second = "usr-drama", "second-drama"
	if err := fake.db.Create(&model.User{ID: second, Username: second, Email: "second-drama@example.com", Status: model.UserStatusActive}).Error; err != nil {
		t.Fatal(err)
	}
	left := createProductionStressBoard(t, s, fake, first, 3, 2, DramaMediaManual)
	right := createProductionStressBoard(t, s, fake, second, 3, 2, DramaMediaManual)
	for _, project := range []DramaSummary{left, right} {
		runDramaTicks(t, s, project.Project.ID, 4)
	}
	request := GenerateDramaSegmentsRequest{Segments: []int{0}, OnlySelected: true}
	if _, err := s.GenerateDramaSegments(second, left.Project.ID, left.Episodes[0].ID, request); err == nil {
		t.Fatal("cross-user generation accepted")
	}
	if _, err := s.GenerateDramaSegments(first, left.Project.ID, right.Episodes[0].ID, request); err == nil {
		t.Fatal("foreign episode accepted in own project")
	}
	if _, err := s.GenerateDramaSegments(first, left.Project.ID, left.Episodes[0].ID, request); err != nil {
		t.Fatal(err)
	}
	jobs, err := s.repo.ActiveDramaEpisodeJobs(left.Project.ID, left.Episodes[0].ID, 10)
	if err != nil || len(jobs) != 1 {
		t.Fatalf("selected jobs: %d, %v", len(jobs), err)
	}
	if _, err := s.CancelDramaJob(second, left.Project.ID, jobs[0].ID); err == nil {
		t.Fatal("foreign cancellation accepted")
	}
	if _, err := s.CancelDramaJob(first, left.Project.ID, jobs[0].ID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.GenerateDramaSegments(second, right.Project.ID, right.Episodes[2].ID, request); err != nil {
		t.Fatal(err)
	}
	for range 6 {
		runDramaTicks(t, s, left.Project.ID, 1)
		runDramaTicks(t, s, right.Project.ID, 1)
	}
	if len(fake.requests) != 1 || fake.requests[0].ProjectID != right.Project.ID || fake.byKind["video"] != 1 {
		t.Fatalf("cancelled or unrequested work submitted: %v", fake.byKind)
	}
	for _, e := range left.Episodes {
		segments, err := s.repo.DramaSegments(e.ID)
		if err != nil || len(segments) != 2 {
			t.Fatalf("read episode %d: %v", e.Number, err)
		}
		for i, seg := range segments {
			if seg.VideoResourceID != "" || (e.ID == left.Episodes[0].ID && i == 0 && seg.VideoStatus != model.DramaMediaSkipped) {
				t.Fatalf("unexpected output on cancelled project: episode %d segment %d", e.Number, i)
			}
		}
	}
	segments, err := s.repo.DramaSegments(right.Episodes[2].ID)
	if err != nil || len(segments) != 2 || !dramaSegmentVideoDone(segments[0]) || segments[1].VideoResourceID != "" {
		t.Fatalf("selection escaped original scope: %v, %v", segments, err)
	}
	if _, err := s.repo.ResourceForUser(first, segments[0].VideoResourceID); err == nil {
		t.Fatal("cross-user resource returned")
	}
}
