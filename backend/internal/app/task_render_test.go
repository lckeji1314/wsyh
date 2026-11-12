package app

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"

	"yingce/backend/internal/model"
)

// renderTestProject 构造一个可渲染的 v2 快照：一条可见视频轨 + 一个
// 经 directMedia.storageKey（resource:<id>）引用后端资源的片段。
func renderTestProject(storageKey string) renderProject {
	visible := true
	return renderProject{
		Version:    2,
		DurationMs: 2000,
		Tracks:     []renderTrack{{ID: "track-v1", Kind: "video", Visible: &visible}},
		Clips: []renderClip{{
			ID:            "clip-v1",
			Kind:          "video",
			TrackID:       "track-v1",
			StartMs:       0,
			DurationMs:    2000,
			SourceStartMs: 0,
			Volume:        1,
			DirectMedia: &struct {
				ID         string `json:"id"`
				Kind       string `json:"kind"`
				StorageKey string `json:"storageKey"`
			}{ID: "asset-v1", Kind: "video", StorageKey: storageKey},
		}},
	}
}

func renderInputJSON(t *testing.T, project renderProject) string {
	t.Helper()
	raw, err := json.Marshal(timelineRenderInput{ProjectID: "prj-render", Timeline: project})
	if err != nil {
		t.Fatalf("marshal render input: %v", err)
	}
	return string(raw)
}

func seedRunningRenderTask(t *testing.T, db *gorm.DB, inputJSON string) *model.Task {
	t.Helper()
	task := &model.Task{
		ID:        fmt.Sprintf("tsk-render-%d", time.Now().UnixNano()),
		UserID:    "usr-render-test",
		Type:      model.TaskTypeTimelineRender,
		Status:    model.TaskStatusRunning,
		Stage:     "已领取",
		InputJSON: inputJSON,
	}
	if err := db.Create(task).Error; err != nil {
		t.Fatalf("seed task: %v", err)
	}
	return task
}

func TestCreateTimelineRenderTaskQueues(t *testing.T) {
	svc, db := newTimelineTaskTestService(t)

	task, err := svc.CreateTimelineRenderTask("usr-render-test", TimelineRenderCreateRequest{
		ProjectID: "prj-render",
		Timeline:  renderTestProject("resource:res-1"),
	})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if task.Type != model.TaskTypeTimelineRender || task.Status != model.TaskStatusQueued {
		t.Fatalf("task = %s/%s, want %s/queued", task.Type, task.Status, model.TaskTypeTimelineRender)
	}
	if task.Provider != "local" || task.Model != "ffmpeg" {
		t.Fatalf("provider/model = %s/%s, want local/ffmpeg", task.Provider, task.Model)
	}

	var stored model.Task
	if err := db.First(&stored, "id = ?", task.ID).Error; err != nil {
		t.Fatalf("load task: %v", err)
	}
	if stored.ProjectID != "prj-render" || stored.UserID != "usr-render-test" {
		t.Fatalf("stored owner/project mismatch: %s/%s", stored.UserID, stored.ProjectID)
	}
}

func TestCreateTimelineRenderTaskRejectsNoMedia(t *testing.T) {
	svc, _ := newTimelineTaskTestService(t)

	visible := true
	textOnly := renderProject{
		Version:    2,
		DurationMs: 1000,
		Tracks:     []renderTrack{{ID: "track-t1", Kind: "text", Visible: &visible}},
		Clips: []renderClip{{
			ID: "clip-t1", Kind: "text", TrackID: "track-t1", StartMs: 0,
			DurationMs: 1000, Text: "字幕",
		}},
	}
	_, err := svc.CreateTimelineRenderTask("usr-render-test", TimelineRenderCreateRequest{Timeline: textOnly})
	if err == nil || !strings.Contains(err.Error(), "可渲染") {
		t.Fatalf("err = %v, want mention of 没有可渲染的媒体片段", err)
	}
}

func TestTimelineRenderFailsFastWhenSourceUnreadable(t *testing.T) {
	svc, db := newTimelineTaskTestService(t)
	// 指向不存在的资源；ffmpeg 路径设为无效值不影响断言——本测试在
	// 素材落盘（materialize）阶段即失败，且该失败早于任何外部命令执行。
	task := seedRunningRenderTask(t, db, renderInputJSON(t, renderTestProject("resource:res-missing")))

	t.Setenv(renderFfmpegEnv, "/no/such/ffmpeg")
	w := newTaskWorkerCoordinator(svc)
	if err := w.processTimelineRender(task, context.Background()); err != nil {
		t.Fatalf("process: want nil (task terminal handled internally), got %v", err)
	}

	var stored model.Task
	if err := db.First(&stored, "id = ?", task.ID).Error; err != nil {
		t.Fatalf("load task: %v", err)
	}
	if stored.Status != model.TaskStatusFailed {
		t.Fatalf("status = %q, want failed", stored.Status)
	}
	if stored.Stage != "准备合成素材失败" {
		t.Fatalf("stage = %q, want source preparation failure", stored.Stage)
	}
	if !strings.Contains(stored.Error, "时间线引用的媒体") {
		t.Fatalf("error = %q, want mention of 无法读取时间线引用的媒体", stored.Error)
	}
}

// 真实 ffmpeg 端到端：近似画幅的来源裁切铺满，成片写入 AIGC 隐式标识，结果记录尺寸、适配方式与来源标识。
func TestTimelineRenderCropsNearAspectAndWritesProvenance(t *testing.T) {
	requireFFmpegTools(t)
	svc, db := newTimelineTaskTestService(t)
	svc.dataDir = t.TempDir()
	sourceTag := `{"Label":"1","ContentProducer":"upstream-co","ProduceID":"p-1"}`
	source := seedLocalVideoResource(t, svc, "usr-render-test", 768, 1344, map[string]string{"AIGC": sourceTag, "comment": "upstream comment"})
	project := renderTestProject("resource:" + source.ID)
	project.Width, project.Height, project.DurationMs = 1080, 1920, 1000
	project.Clips[0].DurationMs = 1000
	task := seedRunningRenderTask(t, db, renderInputJSON(t, project))

	if err := newTaskWorkerCoordinator(svc).processTimelineRender(task, context.Background()); err != nil {
		t.Fatalf("process: %v", err)
	}
	var stored model.Task
	if err := db.First(&stored, "id = ?", task.ID).Error; err != nil {
		t.Fatal(err)
	}
	if stored.Status != model.TaskStatusSucceeded {
		t.Fatalf("status = %s, error = %s", stored.Status, stored.Error)
	}
	var result timelineRenderOutput
	if err := json.Unmarshal([]byte(stored.ResultJSON), &result); err != nil {
		t.Fatal(err)
	}
	if result.Width != 1080 || result.Height != 1920 || result.Fit != renderFitAuto || len(result.Sources) != 1 {
		t.Fatalf("result = %+v", result)
	}
	if record := result.Sources[0]; record.ResourceID != source.ID || record.Fit != renderFitCrop || record.Width != 768 || record.Height != 1344 || record.AIGC != sourceTag {
		t.Fatalf("source record = %+v", record)
	}
	var label aigcImplicitLabel
	if err := json.Unmarshal([]byte(result.AIGC), &label); err != nil {
		t.Fatalf("result aigc: %v", err)
	}
	if label.Label != "1" || label.ContentProducer != "upstream-co" || label.ProduceID != "p-1" || label.PropagateID != task.ID || label.ContentPropagator != AIGCPlatformPropagator {
		t.Fatalf("label = %+v", label)
	}

	output, err := svc.repo.ResourceForUser("usr-render-test", result.ResourceID)
	if err != nil {
		t.Fatal(err)
	}
	info, err := probeMediaFile(context.Background(), filepath.Join(svc.dataDir, "resources", filepath.FromSlash(output.ObjectKey)))
	if err != nil {
		t.Fatal(err)
	}
	if info.Width != 1080 || info.Height != 1920 {
		t.Fatalf("output size = %dx%d", info.Width, info.Height)
	}
	if got := mediaProbeTag(info.Tags, "AIGC"); got != result.AIGC {
		t.Fatalf("output AIGC tag = %q, want %q", got, result.AIGC)
	}
	if got := mediaProbeTag(info.Tags, "comment"); got != renderAIGCComment {
		t.Fatalf("output comment = %q: source metadata leaked or label missing", got)
	}
}

func TestVideoTailFrameMeasuresSourceAndPreservesLastFrame(t *testing.T) {
	requireFFmpegTools(t)
	svc, fake := newDramaTestService(t)
	svc.dataDir = t.TempDir()
	svc.dramaTailFrameHook = nil
	source := seedLocalVideoResource(t, svc, "usr-drama", 64, 64, nil)
	path := filepath.Join(svc.dataDir, "resources", filepath.FromSlash(source.ObjectKey))
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	// 倒数一秒仍有红色画面，只有最后半秒为蓝色，验证确实取到了末帧。
	output, err := exec.CommandContext(ctx, "ffmpeg", "-v", "error", "-y",
		"-f", "lavfi", "-i", "color=c=red:s=64x64:r=10:d=1.5",
		"-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono",
		"-vf", "drawbox=x=0:y=0:w=iw:h=ih:color=blue:t=fill:enable='gte(t,1)'",
		"-t", "1.5", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", path).CombinedOutput()
	if err != nil {
		t.Fatalf("write tail fixture: %v %s", err, output)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := fake.db.Model(source).Updates(map[string]any{"size": info.Size(), "duration_ms": 99000}).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := svc.inspectVideoTailFrame("another-user", source.ID); err == nil {
		t.Fatal("video inspection must reject another user's resource")
	}
	facts, err := svc.inspectVideoTailFrame("usr-drama", source.ID)
	if err != nil {
		t.Fatal(err)
	}
	if facts.TailResourceID == "" || facts.DurationMs < 1450 || facts.DurationMs > 1550 || facts.HasAudio == nil || !*facts.HasAudio {
		t.Fatalf("inspection must report measured duration and audio, got %+v", facts)
	}
	tail, body, err := svc.OpenResource("usr-drama", facts.TailResourceID)
	if err != nil {
		t.Fatal(err)
	}
	frame, decodeErr := png.Decode(body)
	closeErr := body.Close()
	if decodeErr != nil || closeErr != nil {
		t.Fatalf("read tail: %v %v", decodeErr, closeErr)
	}
	if tail.Kind != "image" || frame.Bounds().Dx() != 64 || frame.Bounds().Dy() != 64 {
		t.Fatalf("tail dimensions/kind: %+v %v", tail, frame.Bounds())
	}
	red, _, blue, _ := frame.At(32, 32).RGBA()
	if blue < 50000 || red > 10000 {
		t.Fatalf("tail must be the blue final frame, red=%d blue=%d", red, blue)
	}
	retried, err := svc.extractDramaTailFrame("usr-drama", source.ID)
	if err != nil || retried != facts.TailResourceID {
		t.Fatalf("short drama must reuse the same extracted resource on retry: %q %v", retried, err)
	}
	if _, err := svc.inspectVideoTailFrame("usr-drama", facts.TailResourceID); err == nil {
		t.Fatal("video inspection must reject an image resource")
	}
}

func TestEcommerceVideoRenderPreservesOrderAndTrimsOnlyFinalSegment(t *testing.T) {
	requireFFmpegTools(t)
	svc, fake := newDramaTestService(t)
	svc.dataDir = t.TempDir()
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	segments := make([]EcommerceVideoSegment, 0, 2)
	for index, color := range []string{"red", "blue"} {
		source := seedLocalVideoResource(t, svc, "usr-drama", 64, 64, nil)
		path := filepath.Join(svc.dataDir, "resources", filepath.FromSlash(source.ObjectKey))
		output, err := exec.CommandContext(ctx, "ffmpeg", "-v", "error", "-y",
			"-f", "lavfi", "-i", "color=c="+color+":s=64x64:r=20:d=1.5",
			"-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo",
			"-t", "1.5", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", path).CombinedOutput()
		if err != nil {
			t.Fatalf("write segment %d: %v %s", index+1, err, output)
		}
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		duration := probeMediaDurationMs(path)
		if duration < 1450 || duration > 1550 {
			t.Fatalf("unexpected fixture duration: %d", duration)
		}
		if err := fake.db.Model(source).Updates(map[string]any{"size": info.Size(), "width": 64, "height": 64, "duration_ms": duration}).Error; err != nil {
			t.Fatal(err)
		}
		segments = append(segments, EcommerceVideoSegment{Index: index + 1, GenerateSeconds: 1, KeepSeconds: 1, ResourceID: source.ID, DurationMs: duration})
	}
	// Both sources are longer than their requested slots. Keep the first source
	// whole so its actual final frame remains the boundary for the next segment.
	facts, err := svc.inspectVideoTailFrame("usr-drama", segments[0].ResourceID)
	if err != nil {
		t.Fatal(err)
	}
	segments[0].TailFrameResourceID = facts.TailResourceID
	timeline, err := svc.ecommerceVideoTimeline("usr-drama", 2, segments)
	if err != nil {
		t.Fatal(err)
	}
	if len(timeline.Clips) != 2 || timeline.Clips[0].DurationMs != segments[0].DurationMs || timeline.Clips[1].DurationMs != 2000-segments[0].DurationMs {
		t.Fatalf("intermediate segment must remain complete: %+v", timeline.Clips)
	}
	task, err := svc.CreateTimelineRenderTask("usr-drama", TimelineRenderCreateRequest{Timeline: timeline, prepareOnly: true, posterResourceID: facts.TailResourceID})
	if err != nil {
		t.Fatal(err)
	}
	task.Status = model.TaskStatusRunning
	if err := fake.db.Create(task).Error; err != nil {
		t.Fatal(err)
	}
	if err := newTaskWorkerCoordinator(svc).processTimelineRender(task, ctx); err != nil {
		t.Fatal(err)
	}
	stored, err := svc.repo.TaskForUser("usr-drama", task.ID)
	if err != nil {
		t.Fatal(err)
	}
	if stored.Status != model.TaskStatusSucceeded {
		t.Fatalf("render failed: %s, %s", stored.Stage, stored.Error)
	}
	var result timelineRenderOutput
	if err := json.Unmarshal([]byte(stored.ResultJSON), &result); err != nil {
		t.Fatal(err)
	}
	if result.DurationMs != 2000 || result.PosterURL != resourceFileURL(facts.TailResourceID) {
		t.Fatalf("render duration/poster mismatch: %+v", result)
	}
	summary := taskSummaryForOutput(*stored)
	if summary.PreviewKind != "video" || summary.PreviewURL != resourceFileURL(result.ResourceID) || summary.PreviewPosterURL != result.PosterURL {
		t.Fatalf("render must expose the final video and saved poster: %+v", summary)
	}
	resource, err := svc.repo.ResourceForUser("usr-drama", result.ResourceID)
	if err != nil {
		t.Fatal(err)
	}
	outputPath := filepath.Join(svc.dataDir, "resources", filepath.FromSlash(resource.ObjectKey))
	measured, err := probeMediaFile(ctx, outputPath)
	if err != nil {
		t.Fatal(err)
	}
	if measured.DurationMs < 1950 || measured.DurationMs > 2050 || measured.Width != 64 || measured.Height != 64 {
		t.Fatalf("actual output must be 2 seconds at source size: %+v", measured)
	}
	if hasAudio, err := probeHasAudioStream(ctx, outputPath); err != nil || !hasAudio {
		t.Fatalf("source audio must remain in the final video: %v, %v", hasAudio, err)
	}
	for _, sample := range []struct {
		at  string
		red bool
	}{{"0.25", true}, {"1.25", true}, {"1.75", false}} {
		data, err := exec.CommandContext(ctx, "ffmpeg", "-v", "error", "-ss", sample.at, "-i", outputPath,
			"-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "pipe:1").Output()
		if err != nil {
			t.Fatalf("sample output at %s: %v", sample.at, err)
		}
		frame, err := png.Decode(bytes.NewReader(data))
		if err != nil {
			t.Fatal(err)
		}
		red, _, blue, _ := frame.At(32, 32).RGBA()
		if sample.red && (red < 50000 || blue > 10000) || !sample.red && (blue < 50000 || red > 10000) {
			t.Fatalf("segment order changed at %ss: red=%d blue=%d", sample.at, red, blue)
		}
	}
}
