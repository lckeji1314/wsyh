package app

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	_ "modernc.org/sqlite"

	"yingce/backend/internal/database"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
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

func TestTimelineRenderConcatsMixedVideoSources(t *testing.T) {
	requireFFmpegTools(t)
	svc, db := newTimelineTaskTestService(t)
	svc.dataDir = t.TempDir()
	sources := []*model.Resource{
		seedLocalVideoResource(t, svc, "usr-render-test", 768, 1344, nil),
		seedLocalVideoResource(t, svc, "usr-render-test", 1920, 1080, nil),
		seedLocalVideoResource(t, svc, "usr-render-test", 1080, 1920, nil),
	}
	visible := true
	project := renderProject{
		Version:    2,
		Width:      1080,
		Height:     1920,
		DurationMs: 3000,
		Tracks:     []renderTrack{{ID: "track-v1", Kind: "video", Visible: &visible}},
	}
	for index, source := range sources {
		project.Clips = append(project.Clips, renderClip{
			ID: fmt.Sprintf("clip-v%d", index), Kind: "video", TrackID: "track-v1", StartMs: int64(index) * 1000, DurationMs: 1000, Volume: 1,
			DirectMedia: &struct {
				ID         string `json:"id"`
				Kind       string `json:"kind"`
				StorageKey string `json:"storageKey"`
			}{ID: source.ID, Kind: "video", StorageKey: "resource:" + source.ID},
		})
	}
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
	if result.DurationMs != 3000 || result.Width != 1080 || result.Height != 1920 || len(result.Sources) != len(sources) {
		t.Fatalf("result = %+v", result)
	}
	output, err := svc.repo.ResourceForUser("usr-render-test", result.ResourceID)
	if err != nil {
		t.Fatal(err)
	}
	info, err := probeMediaFile(context.Background(), filepath.Join(svc.dataDir, "resources", filepath.FromSlash(output.ObjectKey)))
	if err != nil {
		t.Fatal(err)
	}
	if info.Width != 1080 || info.Height != 1920 || info.DurationMs < 2800 {
		t.Fatalf("output = %dx%d %dms", info.Width, info.Height, info.DurationMs)
	}
}

func newNarrationTestService(t *testing.T) (*Service, *gorm.DB) {
	t.Helper()
	db, err := gorm.Open(sqlite.Dialector{DriverName: "sqlite", DSN: ":memory:"}, &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	conn, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	conn.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = conn.Close() })
	if err := db.AutoMigrate(database.Models()...); err != nil {
		t.Fatal(err)
	}
	return &Service{repo: repository.New(db), dataDir: t.TempDir()}, db
}

func TestNarrationAACEndEvidence(t *testing.T) {
	const packets = "packet|pts=-1024|duration=1024|\npacket|pts=0|duration=1024\npacket|pts=1024|duration=944\nstream|codec_name=aac|profile=LC|codec_tag_string=mp4a|sample_rate=44100|time_base=1/44100|start_pts=0|duration_ts=1968|nb_frames=3\n"
	tail := readNarrationAACTail(strings.NewReader(packets))
	if tail.rate != 44100 || tail.samples != 1968 || tail.padding != 80 {
		t.Fatalf("invalid tail: %+v", tail)
	}
	for _, change := range [][2]string{{"nb_frames=3", "nb_frames=2"}, {"pts=1024", "pts=1025"}, {"duration_ts=1968", "duration_ts=1967"}, {"profile=LC", "profile=HE-AAC"}} {
		if readNarrationAACTail(strings.NewReader(strings.Replace(packets, change[0], change[1], 1))).padding != 0 {
			t.Fatal("trimmed without evidence", change)
		}
	}
	for _, count := range []int{1967, 1968, 1969, 2047, 2048, 2049} {
		pcm := append(narrationWaveHeader(44100, 1, int64(count*2)), make([]byte, count*2)...)
		a := &NarrationAnalysis{}
		_, err := readNarrationPCM(bytes.NewReader(pcm), nil, a, tail)
		if count == 1968 || count == 2048 {
			if err != nil || a.TotalSamples != 1968 {
				t.Fatalf("samples=%d: %v, got %d", count, err, a.TotalSamples)
			}
		} else if err == nil {
			t.Fatalf("accepted conflicting sample count %d", count)
		}
	}
}

func TestNarrationAACFiveMinuteBoundary(t *testing.T) {
	requireFFmpegTools(t)
	s, _ := newNarrationTestService(t)
	const rate = 44100
	const user = "narration-aac-test"
	const length = 300 * rate
	for _, samples := range []int64{length, length + 1} {
		path := filepath.Join(t.TempDir(), "voice.m4a")
		cmd := hideCommandWindow(exec.CommandContext(t.Context(), "ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=800:sample_rate=44100:duration=301",
			"-af", fmt.Sprintf("atrim=end_sample=%d", samples), "-c:a", "aac", "-threads", "1", "-movie_timescale", "44100", path))
		if log, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("AAC fixture: %v %s", err, log)
		}
		payload, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		r := narrationTestResource(t, s, user, "audio", "mp4", payload)
		a, err := s.AnalyzeNarrationAudio(t.Context(), user, r.ID)
		if samples > length {
			if err == nil || !strings.Contains(err.Error(), "300") {
				t.Fatalf("real extra sample: %v", err)
			}
			continue
		}
		if err != nil || a.TotalSamples != length || a.SampleRate != rate || len(a.Peaks) != 15000 || a.Peaks[len(a.Peaks)-1] < 0.04 {
			t.Fatalf("missing AAC tail or wrong duration: %v", err)
		}
		_, ids, err := s.sliceNarrationAudio(t.Context(), user, r.ID, a.Fingerprint, []int64{0, length - rate, length})
		if err != nil || len(ids) != 2 {
			t.Fatalf("slice AAC: %v", err)
		}
		end, err := s.AnalyzeNarrationAudio(t.Context(), user, ids[1])
		if err != nil || end.TotalSamples != rate || end.Silent || end.Peaks[len(end.Peaks)-1] < 0.04 {
			t.Fatalf("last second changed: %v", err)
		}
	}
}

func narrationTestPlan(seconds, tier int) VideoSeriesPlan {
	const rate = 44100
	n := &VideoSeriesNarration{
		ResourceID: "master", Fingerprint: "test", Consent: true, Mode: "overlay",
		SampleRate: rate, TotalSamples: int64(seconds * rate), Boundaries: []int64{0},
	}
	p := VideoSeriesPlan{
		Source: "digital-human", Title: "配音回归", Mode: "independent", Model: "seedance-test",
		ChannelID: "channel", Ratio: "16:9", TotalSeconds: seconds, Merge: true, Narration: n,
	}
	for start := 0; start < seconds; start += tier {
		end := min(start+tier, seconds)
		n.Boundaries = append(n.Boundaries, int64(end*rate))
		p.Parts = append(p.Parts, VideoSeriesPart{Prompt: "独立口播", Seconds: tier, UseMs: int64(end-start) * 1000})
	}
	return p
}

func TestNarrationBatchAndSampleClock(t *testing.T) {
	for _, tc := range []struct {
		duration, tier int
		ends           []int
	}{
		{120, 15, []int{8}}, {121, 15, []int{8, 9}}, {300, 15, []int{8, 16, 20}},
		{300, 1, []int{60, 120, 180, 240, 300}},
	} {
		p := narrationTestPlan(tc.duration, tc.tier)
		if err := validateVideoSeriesPlan(p); err != nil {
			t.Fatal(err)
		}
		if got := narrationBatchEnds(p.Parts); !slices.Equal(got, tc.ends) {
			t.Fatalf("%ds @ %ds: batch ends %v, want %v", tc.duration, tc.tier, got, tc.ends)
		}
		p.Source = "ecommerce"
		if validateVideoSeriesPlan(p) == nil {
			t.Fatal("ecommerce accepted a narration plan")
		}
		p.Narration = nil
		if (validateVideoSeriesPlan(p) == nil) != (tc.duration <= 120) {
			t.Fatal("ordinary series limit changed")
		}
	}
	p := narrationTestPlan(300, 15)
	n := p.Narration
	n.TotalSamples++
	n.Boundaries[len(n.Boundaries)-1]++
	if validateVideoSeriesPlan(p) == nil {
		t.Fatal("accepted a sample beyond 300 seconds")
	}
	// 按相邻绝对采样边界作差。两个区间单独向上取整会凭空多出 1 ms。
	p = narrationTestPlan(3, 2)
	n = p.Narration
	n.Boundaries[1] = 64891
	p.Parts[0].UseMs, p.Parts[1].UseMs = 1472, 1528
	if err := validateVideoSeriesPlan(p); err != nil {
		t.Fatal(err)
	}
	p.Parts[1].UseMs++
	if validateVideoSeriesPlan(p) == nil {
		t.Fatal("accepted an extra millisecond at the seam")
	}
	clock := narrationRenderClock{SampleRate: n.SampleRate, TotalSamples: n.TotalSamples, Boundaries: n.Boundaries, BaseMs: 297000}
	if counts, err := clock.frameCounts(); err != nil || !slices.Equal(counts, []int64{8910, 44, 46}) {
		t.Fatalf("base + fractional clips: %v, %v", counts, err)
	}
	clock.BaseMs++
	if _, err := clock.frameCounts(); err == nil {
		t.Fatal("continuation beyond 300 seconds accepted")
	}
	n.Cues = []NarrationCue{{StartSample: 1, EndSample: 2, Text: "尾音", Source: "manual"}}
	if validateNarrationText(n) == nil {
		t.Fatal("subtitles collapsing to zero milliseconds must fail before billing")
	}
}

func narrationTestResource(t *testing.T, s *Service, user, kind, ext string, content []byte) *model.Resource {
	t.Helper()
	r := &model.Resource{ID: newID(), UserID: user, Kind: kind, Provider: "local", Status: model.ResourceStatusReady, MimeType: kind + "/" + ext, Size: int64(len(content))}
	r.ObjectKey = user + "/" + r.ID + "." + ext
	path := s.resourceObjectPath(r.ObjectKey)
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, content, 0600); err != nil {
		t.Fatal(err)
	}
	if err := s.repo.CreateResource(r); err != nil {
		t.Fatal(err)
	}
	return r
}

func bindNarrationTestMaster(t *testing.T, s *Service, user string, p VideoSeriesPlan) {
	t.Helper()
	n := p.Narration
	rate := n.SampleRate
	wav := make([]byte, 44+2*n.TotalSamples)
	copy(wav, narrationWaveHeader(rate, 1, 2*n.TotalSamples))
	for i := 0; i < int(n.TotalSamples); i++ {
		value := int16(12000 * math.Sin(2*math.Pi*500*float64(i)/float64(rate)))
		binary.LittleEndian.PutUint16(wav[44+i*2:], uint16(value))
	}
	n.ResourceID = narrationTestResource(t, s, user, "audio", "wav", wav).ID
	var err error
	n.Fingerprint, err = s.narrationAudioFingerprint(user, n.ResourceID)
	if err != nil {
		t.Fatal(err)
	}
	n.Binding, err = s.narrationBinding(user, p)
	if err != nil {
		t.Fatal(err)
	}
}

// 900 Hz 标记原片和每段模型音轨，500 Hz 标记唯一母轨。续拍只保留原片的 900 Hz。
func TestNarrationRenderKeepsMasterAndBase(t *testing.T) {
	requireFFmpegTools(t)
	s, db := newNarrationTestService(t)
	const user = "usr-render-test"
	p := narrationTestPlan(3, 2)
	n := p.Narration
	n.Boundaries[1] = 64891
	p.Parts[0].UseMs, p.Parts[1].UseMs = 1472, 1528
	n.Cues = []NarrationCue{{StartSample: 5513, EndSample: n.TotalSamples, Text: "尾音", Source: "manual"}}
	path := filepath.Join(t.TempDir(), "probe.mp4")
	cmd := hideCommandWindow(exec.CommandContext(t.Context(), "ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=c=red:s=160x90:r=24:d=2", "-f", "lavfi", "-i", "sine=frequency=900:sample_rate=44100:duration=2", "-threads", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", path))
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("generate video: %v %s", err, out)
	}
	content, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	p.BaseResourceID = narrationTestResource(t, s, user, "video", "mp4", content).ID
	bindNarrationTestMaster(t, s, user, p)
	analysis, err := s.AnalyzeNarrationAudio(t.Context(), user, n.ResourceID)
	if err != nil || analysis.TotalSamples != n.TotalSamples || analysis.SampleRate != n.SampleRate || analysis.Silent {
		t.Fatalf("invalid master analysis: %v", err)
	}
	state := VideoSeriesState{DurationLimitMs: 300000}
	for range p.Parts {
		video := narrationTestResource(t, s, user, "video", "mp4", content)
		state.Parts = append(state.Parts, VideoSeriesPartState{ResourceID: video.ID, Status: "done"})
	}
	project, err := s.narrationTimeline(user, p, state)
	if err != nil {
		t.Fatal(err)
	}
	task := seedRunningRenderTask(t, db, renderInputJSON(t, project))
	if err := newTaskWorkerCoordinator(s).processTimelineRender(task, t.Context()); err != nil {
		t.Fatal(err)
	}
	stored, err := s.repo.TaskForUser(user, task.ID)
	if err != nil {
		t.Fatal(err)
	}
	if stored.Status != model.TaskStatusSucceeded {
		t.Fatalf("render failed: %s %s", stored.Stage, stored.Error)
	}
	var result timelineRenderOutput
	if err := json.Unmarshal([]byte(stored.ResultJSON), &result); err != nil {
		t.Fatal(err)
	}
	if result.DurationMs != 5000 || !strings.Contains(result.SubtitleSRT, "00:00:02,125 --> 00:00:05,000") {
		t.Fatalf("base/voice clock: %dms, subtitle %q", result.DurationMs, result.SubtitleSRT)
	}
	out, err := s.repo.ResourceForUser(user, result.ResourceID)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := hideCommandWindow(exec.CommandContext(t.Context(), "ffmpeg", "-nostdin", "-v", "error", "-threads", "1", "-i", s.resourceObjectPath(out.ObjectKey), "-map", "0:a:0", "-ac", "1", "-ar", "44100", "-f", "s16le", "pipe:1")).Output()
	if err != nil {
		t.Fatal(err)
	}
	rate := n.SampleRate
	if extra := len(raw)/2 - 5*rate; extra < 0 || extra > 1024 {
		t.Fatalf("unexpected AAC padding: %d samples", extra)
	}
	amplitude := func(start, frequency int) float64 {
		const samples = 882 // 20ms 整周期，能直接比较不同频率的幅度。
		var x, y float64
		for j := 0; j < samples; j++ {
			value := float64(int16(binary.LittleEndian.Uint16(raw[2*(start+j):])))
			angle := 2 * math.Pi * float64(j*frequency) / float64(rate)
			x += value * math.Cos(angle)
			y += value * math.Sin(angle)
		}
		return math.Hypot(x, y) / samples
	}
	if amplitude(rate, 900) < 1000 {
		t.Fatal("base audio is missing")
	}
	for _, pos := range []int{2*rate + 2205, 2*rate + int(n.Boundaries[1]) - 441, 5*rate - 882} {
		if amplitude(pos, 500) < 2400 || amplitude(pos, 900) > 150 {
			t.Fatalf("missing master or leaked generated audio near sample %d", pos)
		}
	}
}
