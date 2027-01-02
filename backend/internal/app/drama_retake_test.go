package app

import (
	"context"
	"errors"
	"os/exec"
	"path/filepath"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func TestDramaRetakeTimelineAndSourceTime(t *testing.T) {
	media := retakeMedia{duration: 1000, points: []int64{0, 50, 105, 160, 215, 270, 320, 372, 427, 501, 560, 640, 709, 755, 840, 920}}
	from, to, length, last, err := media.cut(156, 497, 750)
	if err != nil || from != 160 || to != 501 || length != 750 || last != 427 {
		t.Fatalf("wrong PTS cut %d %d %d %d %v", from, to, length, last, err)
	}
	for _, bad := range [][2]int64{{-1, 300}, {501, 501}, {100, 751}, {0, 750}, {150, 157}} {
		if _, _, _, _, err := media.cut(bad[0], bad[1], 750); err == nil {
			t.Errorf("allowed invalid edit %v", bad)
		}
	}
	row := &model.DramaRetake{SourceResourceID: "old", PatchResourceID: "new", FromMs: from, ToMs: to, SourceDurationMs: length, PatchFromMs: 50, KeepAudio: true, Width: 720, Height: 1280}
	plan := buildRenderPlan(retakeTimeline(row))
	if len(plan.Segments) != 3 || planDurationMs(plan) != 750 || len(plan.AudioOverlays) != 1 || plan.AudioOverlays[0].DurationMs != 750 {
		t.Fatalf("incorrect plan %+v", plan)
	}
	if id, ok := mediaResourceID(plan.AudioOverlays[0].Clip); !ok || id != "old" {
		t.Fatal("original soundtrack missing")
	}
	for i, part := range plan.Segments {
		id, ok := mediaResourceID(part.Clip)
		if !ok || id != []string{"old", "new", "old"}[i] || part.Clip.Volume >= 0 || part.Clip.SourceStartMs != []int64{0, 50, to}[i] {
			t.Fatalf("incorrect clip %+v", part)
		}
	}
	row.KeepAudio = false
	row.FromMs = 0
	if plan := buildRenderPlan(retakeTimeline(row)); len(plan.Segments) != 2 || len(plan.AudioOverlays) != 0 || planDurationMs(plan) != 750 {
		t.Fatalf("silent start: %+v", plan)
	}
}

func TestDramaRetakeConditionalAdoption(t *testing.T) {
	s, fake := newDramaTestService(t)
	const user = "usr-drama"
	project := createTestDrama(t, s, DramaReviewAuto).Project.ID
	ep := model.DramaEpisode{ID: "ep", ProjectID: project, Number: 1, Stage: model.DramaEpisodeDone, FinalResourceID: "old-final", Revision: 5}
	if err := fake.db.Create(&ep).Error; err != nil {
		t.Fatal(err)
	}
	segment := model.DramaSegment{ProjectID: project, EpisodeID: ep.ID, ID: "seg", Revision: 12, VideoResourceID: fake.resource(user, "video", "video/mp4"), VideoStatus: model.DramaMediaReady, VideoSeconds: 4}
	other := model.DramaSegment{ProjectID: project, EpisodeID: ep.ID, ID: "seg2", SegmentIndex: 1, Revision: 4, VideoResourceID: fake.resource(user, "video", "video/mp4"), VideoStatus: model.DramaMediaReady}
	if err := fake.db.Create(&[]model.DramaSegment{segment, other}).Error; err != nil {
		t.Fatal(err)
	}
	row := model.DramaRetake{ID: "edit", ProjectID: project, UserID: user, EpisodeID: ep.ID, SegmentID: segment.ID, Revision: 12, SourceResourceID: segment.VideoResourceID, FromMs: 1000, ToMs: 2000, SourceDurationMs: 4000, PatchResourceID: fake.resource(user, "video", "video/mp4"), ResourceID: fake.resource(user, "video", "video/mp4"), RenderTaskID: "render", Status: "ready", OperationID: "operation-1", RequestHash: "a"}
	if ok, err := s.repo.InsertDramaRetake(&row); !ok || err != nil {
		t.Fatalf("insert %v", err)
	}
	otherRequest := row
	otherRequest.ID = "replay"
	if ok, err := s.repo.InsertDramaRetake(&otherRequest); ok || err != nil {
		t.Fatalf("operation already exists %v", err)
	}
	if _, err := s.previousDramaRetake(user, project, row.OperationID, "b"); err == nil {
		t.Fatal("different request accepted with same operation ID")
	}
	req := AdoptDramaRetakeRequest{ExpectedRevision: &segment.Revision, SourceResourceID: row.SourceResourceID, ResourceID: row.ResourceID}
	if _, err := s.AdoptDramaRetake("another", project, row.ID, req); err == nil {
		t.Fatal("cross user adoption allowed")
	}
	older := int64(11)
	stale := req
	stale.ExpectedRevision = &older
	if _, err := s.AdoptDramaRetake(user, project, row.ID, stale); err == nil {
		t.Fatal("stale adoption allowed")
	}
	for i := 0; i < 2; i++ {
		updated, err := s.AdoptDramaRetake(user, project, row.ID, req)
		if err != nil || updated.Status != "adopted" {
			t.Fatalf("adoption %d: %+v %v", i, updated, err)
		}
	}
	if err := s.repo.AdvanceDramaRetake(&row, "ready"); !errors.Is(err, repository.ErrDramaJobChanged) {
		t.Fatalf("stale transition allowed: %v", err)
	}
	check, err := s.repo.DramaSegment(project, segment.ID)
	if err != nil || check.VideoResourceID != row.ResourceID || check.Revision != 13 {
		t.Fatalf("updated segment %+v %v", check, err)
	}
	next, err := s.repo.DramaSegment(project, other.ID)
	if err != nil || next.VideoStatus != model.DramaMediaReady || next.Revision != 4 {
		t.Fatalf("interior change invalidated next segment %+v %v", next, err)
	}
	history, err := s.repo.DramaTakes(project, segment.ID, "video", 10)
	if err != nil || len(history) != 2 || len(fake.requests) != 0 {
		t.Fatalf("incorrect history or unexpected purchase: %+v %v", history, err)
	}
	episode, err := s.repo.DramaEpisode(project, ep.ID)
	if err != nil || !episode.FinalStale || episode.FinalResourceID != "old-final" {
		t.Fatalf("unexpected stale final %+v %v", episode, err)
	}
}

func TestDramaRetakeLostReceiptNoResubmit(t *testing.T) {
	s, fake := newDramaTestService(t)
	row := model.DramaRetake{ID: "lost", UserID: "owner", ProjectID: "project", Status: "generating", GenerateTaskID: "missing", OperationID: "operation-2"}
	if ok, err := s.repo.InsertDramaRetake(&row); !ok || err != nil {
		t.Fatalf("insert %v", err)
	}
	s.tickDramaRetakes(context.Background())
	s.tickDramaRetakes(context.Background())
	current, err := s.repo.DramaRetake(row.UserID, row.ProjectID, row.ID)
	if err != nil || current.Status != "failed" || len(fake.requests) != 0 || current.RenderTaskID != "" {
		t.Fatalf("receipt recovery: %+v %v", current, err)
	}
}

func TestDramaRetakeFFmpegOriginalSound(t *testing.T) {
	requireFFmpegTools(t)
	dir := t.TempDir()
	before, patch, out := filepath.Join(dir, "source.mp4"), filepath.Join(dir, "patch.mp4"), filepath.Join(dir, "out.mp4")
	writeTestVideo(t, before, 64, 48, nil)
	cmd := hideCommandWindow(exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=blue:s=64x48:r=30:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", patch))
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("patch: %v %s", err, output)
	}
	source, err := probeRetakeMedia(before)
	if err != nil || !source.audio || len(source.points) < 28 || source.width != 64 {
		t.Fatalf("source %+v %v", source, err)
	}
	row := &model.DramaRetake{SourceResourceID: "source", PatchResourceID: "patch", FromMs: 300, ToMs: 700, SourceDurationMs: 1000, PatchFromMs: 200, KeepAudio: true, Width: 64, Height: 48}
	plan := buildRenderPlan(retakeTimeline(row))
	for i := range plan.Segments {
		p := before
		if i == 1 {
			p = patch
		}
		plan.Segments[i].Source = &renderSource{Path: p, Width: 64, Height: 48, HasAudio: i != 1}
	}
	plan.AudioOverlays[0].Source = &renderSource{Path: before, HasAudio: true}
	args := buildRenderFFmpegArgs(plan, out)
	cmd = hideCommandWindow(exec.Command("ffmpeg", args...))
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("merge: %v %s", err, output)
	}
	merged, err := probeRetakeMedia(out)
	if err != nil || !merged.audio || merged.duration < 966 || merged.duration > 1034 {
		t.Fatalf("merged %+v %v", merged, err)
	}
	for _, tc := range []struct {
		ts   string
		blue bool
	}{{"0.1", false}, {"0.5", true}, {"0.9", false}} {
		b, err := hideCommandWindow(exec.Command("ffmpeg", "-v", "error", "-ss", tc.ts, "-i", out, "-frames:v", "1", "-vf", "scale=1:1,format=rgb24", "-f", "rawvideo", "-")).Output()
		if err != nil || len(b) != 3 || (b[2] > b[0]) != tc.blue {
			t.Fatalf("at %ss got %v %v", tc.ts, b, err)
		}
	}
}
