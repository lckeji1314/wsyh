package app

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"

	"yingce/backend/internal/model"
)

func TestDramaQCFrameBoundariesAndCreativeIntent(t *testing.T) {
	plan := dramaQCIntentFor(model.DramaSegment{SegmentIndex: 2}, 2, `{"config":{"videoGenerateAudio":"true"}}`, []model.DramaShot{
		{SegmentIndex: 1, DurationMs: 5000},
		{SegmentIndex: 2, DurationMs: 500},
		{SegmentIndex: 2, DurationMs: 1500, Transition: "fadewhite", Action: "人物画面定格"},
	})
	signals := make([]dramaQCFrame, 20)
	for i := range signals {
		signals[i] = dramaQCFrame{at: int64(i * 100), luma: 112, diff: 3, bridged: 5}
		if i > 6 {
			signals[i].diff = 0
		}
	}
	signals[5].white = true
	signals[5].luma = 255
	signals[5].diff = 143
	signals[6].diff = 143
	streams := dramaQCStreams{durationMs: 2000, hasAudio: true, audioEndMs: 2000}
	if status, issues := evaluateDramaQC(signals, streams, plan); status != "passed" || len(issues) != 0 {
		t.Fatalf("declared transition and freeze must be scoped: %s %+v", status, issues)
	}
	plan.shots = nil
	streams.audioEndMs = 1200
	status, issues := evaluateDramaQC(signals, streams, plan)
	if status != "warning" || len(issues) != 3 {
		t.Fatalf("expected white, freeze and audio warnings: %s %+v", status, issues)
	}
	i := slices.IndexFunc(issues, func(q DramaQualityIssue) bool { return q.Code == "white" })
	if i < 0 || issues[i].StartMs != 500 || issues[i].EndMs != 600 || !slices.Equal(issues[i].EvidenceMs, []int64{400, 500, 600}) {
		t.Fatalf("timestamp evidence: %+v", issues)
	}
	plan.cutMs = 500
	if status, _ = evaluateDramaQC(signals, streams, plan); status != "passed" {
		t.Fatalf("out-of-cut anomaly was not removed: %s", status)
	}
	if status, _ = evaluateDramaQC(signals[:1], streams, plan); status != "unavailable" {
		t.Fatal("missing samples must not pass")
	}
}

func TestDramaQCTemporalAndAudioSignals(t *testing.T) {
	frames := make([]dramaQCFrame, 30)
	for i := range frames {
		frames[i] = dramaQCFrame{at: int64(i * 50), luma: 100, diff: 8, bridged: 12}
	}
	frames[7].diff, frames[8].diff, frames[7].luma = 75, 75, 175
	frames[16].diff = 84
	status, issues := evaluateDramaQC(frames, dramaQCStreams{durationMs: 1500}, dramaQCPlan{sound: true, targetMs: 5000})
	if status != "failed" {
		t.Fatalf("too short: %s %+v", status, issues)
	}
	for _, code := range []string{"short", "flicker", "jump", "audio_missing"} {
		if !slices.ContainsFunc(issues, func(issue DramaQualityIssue) bool { return issue.Code == code }) {
			t.Fatalf("missing %s: %+v", code, issues)
		}
	}
	var parser dramaQCPTS
	_, _ = parser.Write([]byte("[Parsed_showinfo_0 @ foo] n: 0 pts_time:0 size: \n[Parsed_showinfo_0 @ foo] n: 1 pts_t"))
	_, _ = parser.Write([]byte("ime:0.067777 comment\n[Parsed_showinfo_0 @ foo] n: 2 pts_time:0.143 comment\n"))
	if parser.invalid || !slices.Equal(parser.stamps, []int64{0, 68, 143}) {
		t.Fatalf("split PTS: %+v", parser)
	}
}

func TestDramaQCReplayAndSecondFailureCannotBuyAgain(t *testing.T) {
	for _, payload := range []dramaRevisionPayload{{QCRetries: 1}, {ReplayOnly: true}} {
		run := &dramaRun{}
		err := run.handleSegmentTailFailure(&model.DramaJob{}, &model.Task{}, &model.DramaSegment{}, payload, &dramaVideoQCIssue{message: "黑屏"})
		var resultIssue *dramaResultIssue
		if !errors.As(err, &resultIssue) {
			t.Fatalf("expected manual review for %+v: %v", payload, err)
		}
	}
}

func TestDramaQCSlowMotionAndTitlesDoNotTriggerPaidRetry(t *testing.T) {
	frames := make([]dramaQCFrame, 40)
	for i := range frames {
		frames[i] = dramaQCFrame{at: int64(i * 50), diff: 0.3, fromFirst: float64(i) / 4}
	}
	if status, _ := evaluateDramaQC(frames, dramaQCStreams{durationMs: 2000}, dramaQCPlan{}); status == "failed" {
		t.Fatal("a slow camera move must not trigger automatic regeneration")
	}
	for i := range frames {
		frames[i] = dramaQCFrame{at: int64(i * 50), black: true, contrast: 20}
	}
	if status, _ := evaluateDramaQC(frames, dramaQCStreams{durationMs: 2000}, dramaQCPlan{}); status != "warning" {
		t.Fatal("a title on black must be reviewed without an automatic purchase")
	}
}

func TestDramaQCReviewBelongsToCurrentVideo(t *testing.T) {
	svc, fake := newDramaTestService(t)
	projectID := createTestDrama(t, svc, DramaReviewAuto).Project.ID
	const user = "usr-drama"
	asset := fake.resource(user, "video", "video/mp4")
	seg := model.DramaSegment{ID: "qc-segment", EpisodeID: "qc-episode", ProjectID: projectID, Revision: 2, VideoResourceID: asset, VideoContentDurationMs: 2800, VideoStatus: model.DramaMediaReady}
	if err := fake.db.Create(&seg).Error; err != nil {
		t.Fatal(err)
	}
	row := model.DramaQualityReport{ID: "qc-report", ProjectID: projectID, EpisodeID: seg.EpisodeID, SegmentID: seg.ID, Revision: seg.Revision, ContentDurationMs: seg.VideoContentDurationMs, UserID: user, ResourceID: asset, RuleVersion: dramaQCRuleVersion, ReviewVersion: 1, Status: "unavailable", IssuesJSON: "[]"}
	if err := svc.repo.StoreDramaQuality(&row); err != nil {
		t.Fatal(err)
	}
	if err := ensureDramaRenderQuality(svc.repo, user, projectID, seg.EpisodeID); err == nil {
		t.Fatal("unfinished scan was accepted for render without review")
	}
	if _, err := svc.DramaQualityIssues("someone-else", projectID, "", 0, 50); err == nil {
		t.Fatal("viewer crossed owner boundary")
	}
	page, err := svc.DramaQualityIssues(user, projectID, "", 0, 50)
	if err != nil || page.Total != 1 || len(page.Items) != 1 || page.Items[0].ID != row.ID {
		t.Fatalf("current report: %+v %v", page, err)
	}
	req := DramaQualityReviewRequest{Revision: &seg.Revision, ResourceID: asset, RuleVersion: row.RuleVersion, ReviewVersion: 1, Decision: "accept", Note: "已检查"}
	if _, err := svc.ReviewDramaQuality("someone-else", projectID, row.ID, req); err == nil {
		t.Fatal("review crossed owner boundary")
	}
	newer := row
	newer.ID = "new-scan"
	newer.Status = "warning"
	if err := svc.repo.StoreDramaQuality(&newer); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ReviewDramaQuality(user, projectID, row.ID, req); err == nil {
		t.Fatal("old review accepted after rescan")
	}
	req.ReviewVersion = 2
	result, err := svc.ReviewDramaQuality(user, projectID, row.ID, req)
	if err != nil || result.Decision != "accept" || result.Status != "warning" || result.ReviewVersion != 3 {
		t.Fatalf("review: %+v %v", result, err)
	}
	if err := ensureDramaRenderQuality(svc.repo, user, projectID, seg.EpisodeID); err != nil {
		t.Fatalf("reviewed warning still blocks render: %v", err)
	}
	if _, err := svc.ReviewDramaQuality(user, projectID, row.ID, req); err == nil {
		t.Fatal("stale review accepted")
	}
	if err := fake.db.Model(&seg).Update("video_content_duration_ms", 2400).Error; err != nil {
		t.Fatal(err)
	}
	req.ReviewVersion = result.ReviewVersion
	if _, err := svc.ReviewDramaQuality(user, projectID, row.ID, req); err == nil {
		t.Fatal("stale out point accepted")
	}
	page, err = svc.DramaQualityIssues(user, projectID, "", 0, 50)
	if err != nil || page.Total != 0 || len(page.Items) != 0 {
		t.Fatalf("stale report: %+v %v", page, err)
	}
	if len(fake.requests) > 0 {
		t.Fatal("review triggered a model invocation")
	}
}

func TestDramaQCLimitsMissingChecksToCurrentEpisode(t *testing.T) {
	svc, fake := newDramaTestService(t)
	const user = "usr-drama"
	projectID := createTestDrama(t, svc, DramaReviewAuto).Project.ID
	ep := model.DramaEpisode{ID: "qc-batch", ProjectID: projectID, Number: 10, Revision: 2}
	if err := fake.db.Create(&ep).Error; err != nil {
		t.Fatal(err)
	}
	svc.dataDir = t.TempDir()
	for i := range 3 {
		resourceID := fake.resource(user, "video", "video/mp4")
		if err := fake.db.Model(&model.Resource{}).Where("id = ?", resourceID).Updates(map[string]any{"provider": "local", "object_key": "absent.mp4"}).Error; err != nil {
			t.Fatal(err)
		}
		if err := fake.db.Create(&model.DramaSegment{ID: fmt.Sprintf("scan-%d", i), EpisodeID: ep.ID, ProjectID: projectID, SegmentIndex: i, Revision: 2, VideoResourceID: resourceID, VideoStatus: model.DramaMediaReady}).Error; err != nil {
			t.Fatal(err)
		}
	}
	var pending []func()
	svc.dramaBackgroundRunner = func(fn func()) bool {
		pending = append(pending, fn)
		return true
	}
	old := ep.Revision - 1
	req := DramaQualityScanRequest{EpisodeID: ep.ID, Revision: &old}
	if _, err := svc.ScanDramaQuality(user, projectID, req); err == nil || len(pending) > 0 {
		t.Fatal("scan allowed against stale episode")
	}
	req.Revision = &ep.Revision
	result, err := svc.ScanDramaQuality(user, projectID, req)
	if err != nil || result.Started != 2 || result.Remaining != 1 {
		t.Fatalf("batch must contain at most two scans: %+v %v", result, err)
	}
	again, err := svc.ScanDramaQuality(user, projectID, req)
	if err != nil || again.Started != 0 || len(pending) != 2 {
		t.Fatalf("duplicate manual scan: %+v %v", again, err)
	}
	if err := fake.db.Model(&model.DramaSegment{}).Where("id = ?", "scan-1").Update("revision", 3).Error; err != nil {
		t.Fatal(err)
	}
	for _, run := range pending {
		run()
	}
	page, err := svc.DramaQualityIssues(user, projectID, ep.ID, 0, 20)
	if err != nil || len(page.Items) != 1 || page.Items[0].Status != "unavailable" || page.Items[0].SegmentID != "scan-0" || len(fake.requests) != 0 {
		t.Fatalf("stale scan should be skipped and missing file reported: %+v %v", page, err)
	}
}

// 只替换供应商，走真实本地下载、FFmpeg、报告保存和二次质检，防止把重试上限当成检测开关。
func TestDramaQCRescansReplacementWithFFmpeg(t *testing.T) {
	requireFFmpegTools(t)
	svc, fake := newDramaTestService(t)
	t.Setenv(renderFfmpegEnv, "")
	svc.dataDir = t.TempDir()
	svc.dramaTailFrameHook = nil
	const key = "sample.mp4"
	path := svc.resourceObjectPath(key)
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=black:s=64x64:r=8:d=4", "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", path)
	hideCommandWindow(cmd)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("generate clip: %v %s", err, out)
	}
	svc.dramaTaskHook = func(userID string, req CreateTaskRequest, timeline *renderProject) (*model.Task, error) {
		task, err := fake.submit(userID, req, timeline)
		if err == nil && task.Type == "canvas_video" {
			resource, parseErr := dramaTaskResource(task)
			if parseErr != nil {
				t.Fatal(parseErr)
			}
			if saveErr := fake.db.Model(&model.Resource{}).Where("id = ?", resource).Updates(map[string]any{"provider": "local", "object_key": key}).Error; saveErr != nil {
				t.Fatal(saveErr)
			}
		}
		return task, err
	}
	summary, err := svc.CreateDrama("usr-drama", CreateDramaRequest{
		Name: "两版质检", Start: true, SourceFormat: model.DramaSourceStoryboard,
		Settings: DramaSettings{Models: fakeDramaModels, MediaMode: DramaMediaAuto, ReviewMode: DramaReviewAuto, VideoContinuity: DramaContinuityParallel, Passthrough: true},
		Chapters: []DramaChapterInput{{Title: "测试集", Text: "镜号,时长,动作\n01,4,街道亮灯"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, svc, summary.Project.ID, 16)
	var all []model.DramaQualityReport
	if err := fake.db.Where("project_id = ?", summary.Project.ID).Find(&all).Error; err != nil {
		t.Fatal(err)
	}
	if len(all) != 2 || all[0].Status != "failed" || all[1].Status != "failed" || all[0].ResourceID == all[1].ResourceID || fake.byKind["video"] != 2 {
		t.Fatalf("replacements need individual reports and no third purchase: %+v %+v", all, fake.byKind)
	}
	page, err := svc.DramaQualityIssues("usr-drama", summary.Project.ID, summary.Episodes[0].ID, 0, 10)
	if err != nil || len(page.Items) != 1 || !slices.ContainsFunc(page.Items[0].Issues, func(i DramaQualityIssue) bool {
		return i.Code == "black" && i.StartMs == 0 && i.EndMs == 4000 && len(i.EvidenceMs) >= 2
	}) {
		t.Fatalf("current clip evidence: %+v %v", page, err)
	}
}
