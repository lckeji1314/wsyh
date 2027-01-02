package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/model"
)

// requireFFmpegTools 跳过依赖本机 ffmpeg/ffprobe 的用例；纯逻辑用例不经过这里。
func requireFFmpegTools(t *testing.T) {
	t.Helper()
	for _, name := range []string{"ffmpeg", "ffprobe"} {
		if _, err := exec.LookPath(name); err != nil {
			t.Skipf("%s 未安装，跳过真实媒体探测用例", name)
		}
	}
}

// writeTestVideo 生成一段 1 秒、带音轨的 H.264 测试视频；tags 写入容器元数据。
func writeTestVideo(t *testing.T, path string, width int, height int, tags map[string]string) {
	t.Helper()
	args := []string{"-v", "error", "-y",
		"-f", "lavfi", "-i", "color=c=red:s=" + strconv.Itoa(width) + "x" + strconv.Itoa(height) + ":r=30",
		"-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo",
		"-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest"}
	for key, value := range tags {
		args = append(args, "-metadata", key+"="+value)
	}
	args = append(args, "-movflags", "+faststart+use_metadata_tags", path)
	if output, err := exec.Command("ffmpeg", args...).CombinedOutput(); err != nil {
		t.Fatalf("generate test video: %v %s", err, output)
	}
}

func TestParseMediaProbeOutput(t *testing.T) {
	cases := []struct {
		name          string
		raw           string
		width, height int
		durationMs    int64
		aigc          string
	}{
		{"video with tags", `{"streams":[{"width":768,"height":1344}],"format":{"duration":"5.041000","tags":{"AIGC":"{\"Label\":\"1\"}"}}}`, 768, 1344, 5041, `{"Label":"1"}`},
		{"rotated display swaps dimensions", `{"streams":[{"width":1920,"height":1080,"side_data_list":[{"rotation":-90}]}],"format":{"duration":"1.0"}}`, 1080, 1920, 1000, ""},
		{"audio only keeps unknown dimensions", `{"streams":[],"format":{"duration":"1.500000","tags":{"aigc":"x"}}}`, 0, 0, 1500, "x"},
		{"unknown duration and absurd size", `{"streams":[{"width":99999,"height":2}],"format":{"duration":"N/A"}}`, 0, 0, 0, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			info, err := parseMediaProbeOutput([]byte(tc.raw))
			if err != nil {
				t.Fatal(err)
			}
			if info.Width != tc.width || info.Height != tc.height || info.DurationMs != tc.durationMs {
				t.Fatalf("info = %dx%d %dms, want %dx%d %dms", info.Width, info.Height, info.DurationMs, tc.width, tc.height, tc.durationMs)
			}
			if got := mediaProbeTag(info.Tags, "AIGC"); got != tc.aigc {
				t.Fatalf("AIGC tag = %q, want %q", got, tc.aigc)
			}
		})
	}
	if _, err := parseMediaProbeOutput([]byte("not json")); err == nil {
		t.Fatal("invalid probe output: want error")
	}
}

func TestProbeMediaFileReadsAudioDuration(t *testing.T) {
	requireFFmpegTools(t)
	path := filepath.Join(t.TempDir(), "audio.wav")
	if output, err := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-t", "2", path).CombinedOutput(); err != nil {
		t.Fatalf("generate test audio: %v %s", err, output)
	}
	info, err := probeMediaFile(context.Background(), path)
	if err != nil || info.DurationMs != 2000 || info.Width != 0 || info.Height != 0 {
		t.Fatalf("audio probe = %+v, error = %v", info, err)
	}
}

func TestProbeMediaFileReadsVideoRotation(t *testing.T) {
	requireFFmpegTools(t)
	// A generated red 320x240 frame with a 90-degree display matrix. Keep the
	// fixture fixed because FFmpeg versions differ in writing rotate metadata.
	info, err := probeMediaFile(context.Background(), filepath.Join("testdata", "rotation-90.mp4"))
	if err != nil || info.Width != 240 || info.Height != 320 || info.DurationMs < 900 {
		t.Fatalf("rotated video probe = %+v, error = %v", info, err)
	}
}

func TestStoreTaskMediaFileRecordsVideoDimensions(t *testing.T) {
	requireFFmpegTools(t)
	s, db := newMediaRecoveryTestService(t)
	task := seedMediaTask(t, db, providerConfig{})
	path := filepath.Join(t.TempDir(), "generated.mp4")
	writeTestVideo(t, path, 768, 1344, nil)
	resource, fallback, err := s.storeTaskMediaFile(task, 0, path, "video/mp4", "video", nil)
	if err != nil || fallback != nil {
		t.Fatalf("store: %v fallback=%v", err, fallback)
	}
	if resource.Width != 768 || resource.Height != 1344 || resource.DurationMs < 900 {
		t.Fatalf("resource = %dx%d %dms, want 768x1344 ~1000ms", resource.Width, resource.Height, resource.DurationMs)
	}
	stored, err := s.repo.ResourceForUser(task.UserID, resource.ID)
	if err != nil || stored.Width != 768 || stored.Height != 1344 {
		t.Fatalf("persisted resource = %+v %v", stored, err)
	}
}

// seedLocalVideoResource 在服务数据目录写入一段真实视频，并登记为尺寸未知（旧版本入库）的本地资源。
func seedLocalVideoResource(t *testing.T, s *Service, userID string, width int, height int, tags map[string]string) *model.Resource {
	t.Helper()
	resource := &model.Resource{ID: newID(), UserID: userID, Kind: "video", Status: model.ResourceStatusReady, Provider: "local", MimeType: "video/mp4", CreatedAt: time.Now()}
	resource.ObjectKey = userID + "/" + resource.ID + ".mp4"
	path := filepath.Join(s.dataDir, "resources", filepath.FromSlash(resource.ObjectKey))
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	writeTestVideo(t, path, width, height, tags)
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	resource.Size = info.Size()
	if err := s.repo.CreateResource(resource); err != nil {
		t.Fatal(err)
	}
	return resource
}

func legacyVideoAssetPayload(t *testing.T, assetID string, resourceID string, metadata map[string]any) string {
	t.Helper()
	payload := map[string]any{
		"id": assetID, "kind": "video", "title": "旧视频", "coverUrl": "", "tags": []string{},
		"createdAt": "2026-09-01T00:00:00Z", "updatedAt": "2026-09-01T00:00:00Z",
		"data": map[string]any{"url": "/api/resources/" + resourceID + "/file", "storageKey": "resource:" + resourceID, "mimeType": "video/mp4", "bytes": 10, "width": 1, "height": 1},
	}
	if metadata != nil {
		payload["metadata"] = metadata
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	return string(encoded)
}

func assetPayloadData(t *testing.T, s *Service, userID string, assetID string) (map[string]any, map[string]any) {
	t.Helper()
	asset, err := s.repo.AssetForUser(userID, assetID)
	if err != nil {
		t.Fatalf("load asset %s: %v", assetID, err)
	}
	var payload map[string]any
	if err := json.Unmarshal([]byte(asset.PayloadJSON), &payload); err != nil {
		t.Fatal(err)
	}
	data, _ := payload["data"].(map[string]any)
	metadata, _ := payload["metadata"].(map[string]any)
	return data, metadata
}

func TestBackfillVideoResourceDimensionsRepairsResourceAndAssets(t *testing.T) {
	requireFFmpegTools(t)
	s, db := newMediaRecoveryTestService(t)
	resource := seedLocalVideoResource(t, s, "media-user", 768, 1344, nil)
	asset := model.Asset{ID: "generation_legacy", UserID: "media-user", Kind: "video", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed, Title: "旧视频", PayloadJSON: legacyVideoAssetPayload(t, "generation_legacy", resource.ID, nil), CreatedAt: time.Now(), UpdatedAt: time.Now()}
	if err := db.Create(&asset).Error; err != nil {
		t.Fatal(err)
	}
	if repaired := s.BackfillVideoResourceDimensions(context.Background()); repaired != 1 {
		t.Fatalf("repaired = %d, want 1", repaired)
	}
	stored, err := s.repo.ResourceForUser("media-user", resource.ID)
	if err != nil || stored.Width != 768 || stored.Height != 1344 {
		t.Fatalf("resource = %+v %v", stored, err)
	}
	data, _ := assetPayloadData(t, s, "media-user", asset.ID)
	if data["width"] != float64(768) || data["height"] != float64(1344) {
		t.Fatalf("asset dimensions = %v x %v", data["width"], data["height"])
	}
	// 幂等：已补齐的资源不再被选中，素材文档不再改写。
	before, _ := s.repo.AssetForUser("media-user", asset.ID)
	if repaired := s.BackfillVideoResourceDimensions(context.Background()); repaired != 0 {
		t.Fatalf("second run repaired = %d, want 0", repaired)
	}
	after, _ := s.repo.AssetForUser("media-user", asset.ID)
	if before.PayloadJSON != after.PayloadJSON {
		t.Fatal("second run rewrote the asset document")
	}
}

func TestBackfillVideoResourceDimensionsRepairsObjectBoundResource(t *testing.T) {
	requireFFmpegTools(t)
	s, _ := newMediaRecoveryTestService(t)
	resource := seedLocalVideoResource(t, s, "media-user", 768, 1344, nil)
	if _, err := s.repo.EnsureResourceObject(resource); err != nil {
		t.Fatal(err)
	}
	if resource.ObjectID == "" {
		t.Fatal("fixture did not bind resource object")
	}
	if repaired := s.BackfillVideoResourceDimensions(context.Background()); repaired != 1 {
		t.Fatalf("repaired = %d, want 1", repaired)
	}
	stored, err := s.repo.ResourceForUser("media-user", resource.ID)
	if err != nil || stored.Width != 768 || stored.Height != 1344 {
		t.Fatalf("resolved resource = %dx%d err=%v", stored.Width, stored.Height, err)
	}
	object, err := s.repo.ResourceObject(resource.ObjectID)
	if err != nil || object.Width != 768 || object.Height != 1344 {
		t.Fatalf("canonical object = %dx%d err=%v", object.Width, object.Height, err)
	}
	if repaired := s.BackfillVideoResourceDimensions(context.Background()); repaired != 0 {
		t.Fatalf("second run repaired = %d, want 0", repaired)
	}
}

func TestDramaCanvasAssetsLinksProjectAndRepairsLegacyAssets(t *testing.T) {
	svc, fake := newDramaTestService(t)
	svc.dataDir = t.TempDir()
	drama := createTestDrama(t, svc, DramaReviewAuto)
	userID, projectID := "usr-drama", drama.Project.ID
	imageID := fake.resourceSized(userID, "image", "image/png", 1080, 1920)
	videoID := fake.resource(userID, "video", "video/mp4")
	// 旧版本登记的素材：只有短剧来源、没有项目归属与项目链接。
	legacy := model.Asset{ID: dramaCanvasAssetID(videoID), UserID: userID, Kind: "video", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed, Title: "旧视频",
		PayloadJSON: legacyVideoAssetPayload(t, dramaCanvasAssetID(videoID), videoID, map[string]any{"source": "short-drama", "dramaProjectId": projectID, "resourceKey": "resource:" + videoID}), CreatedAt: time.Now(), UpdatedAt: time.Now()}
	if err := fake.db.Create(&legacy).Error; err != nil {
		t.Fatal(err)
	}
	request := DramaCanvasAssetsRequest{Resources: []DramaCanvasAssetInput{{ResourceID: imageID, Title: "设定图"}, {ResourceID: videoID}}}
	result, err := svc.DramaCanvasAssets(userID, projectID, request)
	if err != nil {
		t.Fatal(err)
	}
	if items := result["assets"].([]map[string]string); len(items) != 2 {
		t.Fatalf("assets = %+v", items)
	}
	for _, assetID := range []string{dramaCanvasAssetID(imageID), dramaCanvasAssetID(videoID)} {
		linked, err := svc.repo.ProjectAssetLinked(projectID, assetID)
		if err != nil || !linked {
			t.Fatalf("asset %s not linked to project: %v", assetID, err)
		}
		_, metadata := assetPayloadData(t, svc, userID, assetID)
		ids, _ := metadata["projectIds"].([]any)
		if len(ids) != 1 || ids[0] != projectID || metadata["projectName"] != drama.Project.Name || metadata["source"] != "short-drama" {
			t.Fatalf("asset %s metadata = %#v", assetID, metadata)
		}
	}
	imageData, _ := assetPayloadData(t, svc, userID, dramaCanvasAssetID(imageID))
	if imageData["width"] != float64(1080) || imageData["height"] != float64(1920) {
		t.Fatalf("new asset dimensions = %#v", imageData)
	}
	// 资源记录已有真实尺寸时，旧素材的 1×1 占位按资源改写。
	videoData, _ := assetPayloadData(t, svc, userID, dramaCanvasAssetID(videoID))
	if videoData["width"] != float64(1080) || videoData["height"] != float64(1920) {
		t.Fatalf("legacy asset dimensions = %#v", videoData)
	}

	// 重复登记幂等：不新增链接，不改写文档。
	links, _ := svc.repo.ProjectAssetLinks(projectID)
	before, _ := svc.repo.AssetForUser(userID, dramaCanvasAssetID(videoID))
	if _, err := svc.DramaCanvasAssets(userID, projectID, request); err != nil {
		t.Fatal(err)
	}
	again, _ := svc.repo.ProjectAssetLinks(projectID)
	after, _ := svc.repo.AssetForUser(userID, dramaCanvasAssetID(videoID))
	if len(again) != len(links) || before.PayloadJSON != after.PayloadJSON {
		t.Fatalf("re-registration not idempotent: links %d -> %d", len(links), len(again))
	}
}

func TestDramaCanvasAssetsProbesUnknownVideoDimensions(t *testing.T) {
	requireFFmpegTools(t)
	svc, _ := newDramaTestService(t)
	svc.dataDir = t.TempDir()
	drama := createTestDrama(t, svc, DramaReviewAuto)
	resource := seedLocalVideoResource(t, svc, "usr-drama", 768, 1344, nil)
	if _, err := svc.DramaCanvasAssets("usr-drama", drama.Project.ID, DramaCanvasAssetsRequest{Resources: []DramaCanvasAssetInput{{ResourceID: resource.ID}}}); err != nil {
		t.Fatal(err)
	}
	stored, err := svc.repo.ResourceForUser("usr-drama", resource.ID)
	if err != nil || stored.Width != 768 || stored.Height != 1344 {
		t.Fatalf("resource not repaired: %+v %v", stored, err)
	}
	data, _ := assetPayloadData(t, svc, "usr-drama", dramaCanvasAssetID(resource.ID))
	if data["width"] != float64(768) || data["height"] != float64(1344) {
		t.Fatalf("asset dimensions = %#v", data)
	}
}

func TestDramaCanvasAssetKeepsUnknownDimensionsAsZero(t *testing.T) {
	project := &model.Project{ID: "prj-1", Name: "短剧"}
	asset, err := dramaCanvasAsset("usr", project, model.Resource{ID: "res-1", MimeType: "video/mp4", Size: 10}, "video", DramaCanvasAssetInput{})
	if err != nil {
		t.Fatal(err)
	}
	var payload map[string]any
	if err := json.Unmarshal([]byte(asset.PayloadJSON), &payload); err != nil {
		t.Fatal(err)
	}
	data := payload["data"].(map[string]any)
	if data["width"] != float64(0) || data["height"] != float64(0) {
		t.Fatalf("unknown dimensions were invented: %#v", data)
	}
	metadata := payload["metadata"].(map[string]any)
	if ids := metadata["projectIds"].([]any); len(ids) != 1 || ids[0] != "prj-1" || metadata["projectName"] != "短剧" {
		t.Fatalf("metadata = %#v", metadata)
	}
}

func TestRemakeMediaEvidenceLifecycle(t *testing.T) {
	requireFFmpegTools(t)
	python := "python3"
	if runtime.GOOS == "windows" {
		python = "python"
	}
	if _, err := exec.LookPath(python); err != nil {
		t.Skip("Python is required for shot detection")
	}
	s, db := newMediaRecoveryTestService(t)
	const owner = "remake-owner"
	if err := db.Create(&model.User{ID: owner, Username: owner, Role: model.UserRoleUser, Status: model.UserStatusActive}).Error; err != nil {
		t.Fatal(err)
	}
	video := seedLocalVideoResource(t, s, owner, 320, 240, nil)
	s.backgroundWorkers().Start()
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := s.StopWorker(ctx); err != nil {
			t.Error(err)
		}
	}()
	if _, err := s.AnalyzeRemakeMedia("other", video.ID, true); err == nil {
		t.Fatal("accepted a video from another account")
	}
	state, err := s.AnalyzeRemakeMedia(owner, video.ID, true)
	if err != nil {
		t.Fatal(err)
	}
	first := state.ID
	if _, err := s.RemakeMediaStatus("other", first, true); err == nil {
		t.Fatal("unrelated user could cancel a job")
	}
	deadline := time.Now().Add(time.Minute)
	for state.Status == "running" && time.Now().Before(deadline) {
		time.Sleep(100 * time.Millisecond)
		state, err = s.RemakeMediaStatus(owner, first, false)
		if err != nil {
			t.Fatal(err)
		}
	}
	result := state.Result
	if state.Status != "completed" || result == nil || len(result.Shots) != 1 || !result.HasAudio || result.AudioResourceID == "" || result.Width != 320 || result.Height != 240 {
		t.Fatalf("remake state %+v, result %+v", state, result)
	}
	shot := result.Shots[0]
	if shot.StartMs != 0 || shot.EndMs != result.DurationMs || shot.First.TimeMs >= shot.Middle.TimeMs || shot.Middle.TimeMs >= shot.Last.TimeMs {
		t.Fatalf("bad frame timing: %+v", shot)
	}
	for _, id := range []string{shot.First.ResourceID, shot.Middle.ResourceID, shot.Last.ResourceID, result.AudioResourceID} {
		stored, err := s.repo.ResourceForUser(owner, id)
		if err != nil || stored.Status != model.ResourceStatusReady {
			t.Fatalf("missing output %s: %v", id, err)
		}
	}
	repeated, err := s.AnalyzeRemakeMedia(owner, video.ID, true)
	if err != nil || repeated.ID != first || repeated.Status != "completed" {
		t.Fatalf("cached result %+v, %v", repeated, err)
	}
}

func TestRemakeFrameSelectionVFR(t *testing.T) {
	times := []int64{114, 240, 275, 275, 401, 550, 607}
	cut := int64(275)
	req := RemakeFrameSelectionRequest{StartMs: 120, EndMs: 607, CutMs: &cut}
	for step, want := range map[int]int64{-1: 240, 0: 275, 1: 401} {
		req.Step = step
		if got, ok := req.locate(times); !ok || got != want {
			t.Fatalf("step %d located %d, want %d", step, got, want)
		}
	}
	cut = 550
	if _, ok := req.locate(times); ok {
		t.Fatal("stepped past the exclusive end")
	}
	shot, err := remakeFrameInterval(times, 275, 550)
	if err != nil || shot.Frames[0] != [2]int64{2, 275} || shot.Frames[1] != [2]int64{4, 401} || shot.Frames[2] != [2]int64{4, 401} {
		t.Fatalf("wrong VFR selection: %+v, %v", shot, err)
	}
	if _, err := remakeFrameInterval(times, 0, 114); err == nil {
		t.Fatal("invented a frame before the video track starts")
	}
}

func TestRemakeFrameSelection(t *testing.T) {
	requireFFmpegTools(t)
	s, db := newMediaRecoveryTestService(t)
	const owner = "frame-owner"
	if err := db.Create(&model.User{ID: owner, Username: owner, Role: model.UserRoleUser, Status: model.UserStatusActive}).Error; err != nil {
		t.Fatal(err)
	}
	video := seedLocalVideoResource(t, s, owner, 320, 240, nil)
	cut := int64(483)
	req := RemakeFrameSelectionRequest{ResourceID: video.ID, StartMs: 267, EndMs: 800, CutMs: &cut, PreviewOnly: true}
	if _, err := s.SelectRemakeFrames(t.Context(), "other", req); err == nil {
		t.Fatal("permitted frame lookup on another account")
	}
	preview, err := s.SelectRemakeFrames(t.Context(), owner, req)
	if err != nil || preview.CutMs == nil || *preview.CutMs != 500 || len(preview.Shots) != 0 {
		t.Fatalf("wrong preview: %+v, %v", preview, err)
	}
	req.PreviewOnly = false
	result, err := s.SelectRemakeFrames(t.Context(), owner, req)
	if err != nil || result.CutMs == nil || *result.CutMs != 500 || len(result.Shots) != 2 {
		t.Fatalf("wrong selection: %+v, %v", result, err)
	}
	a, b := result.Shots[0], result.Shots[1]
	if a.First.TimeMs != 267 || a.Last.TimeMs != 467 || b.First.TimeMs != 500 || b.Last.TimeMs != 767 ||
		a.EndMs != b.StartMs || a.EndMs != 500 || a.First.ResourceID == "" || b.Last.ResourceID == "" {
		t.Fatalf("unexpected split boundaries: %+v, %+v", a, b)
	}
	req.CutMs = nil
	whole, err := s.SelectRemakeFrames(t.Context(), owner, req)
	if err != nil || len(whole.Shots) != 1 || whole.Shots[0].First != a.First || whole.Shots[0].Last != b.Last {
		t.Fatalf("single interval disagrees with split: %+v, %v", whole, err)
	}
}

func TestRemakeProductOfflineOCR(t *testing.T) {
	path := os.Getenv("WSYH_TEST_OCR_IMAGE")
	if path == "" {
		t.Skip("set WSYH_TEST_OCR_IMAGE to run the offline OCR integration test")
	}
	before, after := os.Getenv("WSYH_TEST_OCR_BEFORE"), os.Getenv("WSYH_TEST_OCR_AFTER")
	if before == "" || after == "" || before == after {
		t.Fatal("set distinct WSYH_TEST_OCR_BEFORE and WSYH_TEST_OCR_AFTER lines")
	}
	original, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	s := newResourceTestService(t)
	const owner = "ocr-owner"
	upload := func(data []byte) *model.Resource {
		t.Helper()
		res, err := s.UploadResourceFile(owner, "sample.png", int64(len(data)), "image", 0, 0, 0, bytes.NewReader(data))
		if err != nil {
			t.Fatal(err)
		}
		return res
	}
	read := func(id, expected string) (string, string) {
		t.Helper()
		result, err := s.RemakeProductEvidence(t.Context(), owner, RemakeProductRequest{Context: "remake", Kind: "image", ResourceID: id})
		if err != nil {
			t.Fatal(err)
		}
		if result.Status != "review" || len(result.Revision) != 64 || result.Preview != nil {
			t.Fatalf("invalid OCR result: %s %s", result.Status, result.Reason)
		}
		for _, line := range result.Lines {
			if line.Text == expected && line.Editable && line.LayerID != "" {
				return result.Revision, line.LayerID
			}
		}
		t.Fatalf("expected editable line missing from %d lines: %s", len(result.Lines), result.Reason)
		return "", ""
	}
	source := upload(original)
	req := RemakeProductRequest{Context: "remake", Kind: "image", ResourceID: source.ID}
	if _, err := s.RemakeProductEvidence(t.Context(), "other", req); err == nil {
		t.Fatal("accepted another user's image")
	}
	revision, layer := read(source.ID, before)
	req.Edit = &productEdit{Revision: revision, LayerID: layer, Text: after}
	result, err := s.RemakeProductEvidence(t.Context(), owner, req)
	if err != nil {
		t.Fatal(err)
	}
	preview := result.Preview
	if preview == nil || preview.Readback != after || len(preview.PNG) == 0 || bytes.Equal(preview.PNG, original) {
		t.Fatalf("missing or unverified OCR preview: %s %s", result.Status, result.Reason)
	}
	assertStoredResourceBytes(t, s, source, original)
	// Reopen the preview as a separate resource without supplying the edit text.
	read(upload(preview.PNG).ID, after)
	req.Edit.Revision = strings.Repeat("0", 64)
	stale, err := s.RemakeProductEvidence(t.Context(), owner, req)
	if err != nil {
		var appErr *AppError
		if !errors.As(err, &appErr) || appErr.Status != 409 {
			t.Fatalf("unexpected stale image error: %v", err)
		}
	} else if stale.Status != "unavailable" || stale.Preview != nil {
		t.Fatal("accepted a stale OCR revision")
	}
	assertStoredResourceBytes(t, s, source, original)
}

func TestMCPRemakeAnalysisEvidence(t *testing.T) {
	evidence := RemakeMediaAnalysis{ResourceID: "movie", DurationMs: 2300, HasAudio: true}
	for i, start := range []int64{100, 1200} {
		frame := func(role string, delta int64) RemakeMediaFrame {
			return RemakeMediaFrame{ResourceID: role + strconv.Itoa(i), TimeMs: start + delta}
		}
		evidence.Shots = append(evidence.Shots, RemakeMediaShot{Index: i + 1, StartMs: start, EndMs: start + 1100, First: frame("first", 0), Middle: frame("middle", 500), Last: frame("last", 1099)})
	}
	draft := mcpRemakeDraft{Source: mcpRemakeSource{Kind: "video", Name: "参考片", ResourceID: "movie"}, Evidence: &evidence}
	var tasks []model.Task
	for i := 1; i <= 2; i++ {
		batch := mcpRemakeAnalysisBatch{Options: mcpRemakeAnalysisOptions{Mode: "full", Model: "visual"}, From: i, To: i, FrameLimit: 1}
		prompt, ids := batch.prompt(&draft)
		if len(ids) != 1 || ids[0] != evidence.Shots[i-1].Middle.ResourceID || !strings.Contains(prompt, "声音") {
			t.Fatalf("wrong frame input %v", ids)
		}
		body, err := json.Marshal(map[string]any{"metadata": map[string]any{"source": "remake", "stage": "analysis", "batchIndex": i - 1, "batchCount": 2, "remakeAnalysis": batch}})
		if err != nil {
			t.Fatal(err)
		}
		tasks = append(tasks, model.Task{InputJSON: string(body)})
	}
	raw, err := json.Marshal(mcpRemakeData{Type: "draft", Draft: draft})
	if err != nil {
		t.Fatal(err)
	}
	var data map[string]any
	if err = json.Unmarshal(raw, &data); err != nil {
		t.Fatal(err)
	}
	first := `{"视频总览":{"摘要":"开场"},"镜头拆解":[{"序号":"01","标题":"开场","结构化描述":"红伞","首帧Prompt":"猜测","画内文字":"瓶身","后期字幕":"瓶身\n雨季","startMs":999,"middleResourceId":"injected","核心参数":{"动作轨迹":"猜测动作","台词":"猜测台词","单镜头Prompt":"静帧红伞"}}]}`
	last := `{"视频总览":{"摘要":"尾镜"},"镜头拆解":[{"序号":2,"结构化描述":"站台","核心参数":{"单镜头Prompt":"远处站台"}}]}`
	before := mcpWorkFingerprint(data)
	if err = mcpApplyRemakeAnalysis(data, []string{first, first}, tasks); err == nil || before != mcpWorkFingerprint(data) {
		t.Fatal("accepted wrong serial or partially overwrote original")
	}
	if err = mcpApplyRemakeAnalysis(data, []string{first, last}, tasks); err != nil {
		t.Fatal(err)
	}
	raw, err = json.Marshal(data["draft"])
	if err != nil {
		t.Fatal(err)
	}
	var saved mcpRemakeDraft
	if err = json.Unmarshal(raw, &saved); err != nil {
		t.Fatal(err)
	}
	if !mcpRemakeCanMerge(&saved) || saved.Plan.Prompt != "静帧红伞\n远处站台" {
		t.Fatalf("merged plan %+v", saved.Plan)
	}
	shot := saved.Plan.Shots[0]
	if shot.StartMs != 100 || shot.MiddleResourceID != "middle0" || shot.Action != "" || shot.Sound != "" || shot.FirstPrompt != "" || shot.Copy != "雨季" {
		t.Fatalf("unverified evidence %+v", shot)
	}
	// 只重新分析尾镜时保留先前已编辑的开场和全局提示。
	saved.Plan.Prompt = "固定色调\n" + saved.Plan.Prompt
	saved.Plan.Shots[0].Title = "改编开场"
	current, err := json.Marshal(mcpRemakeData{Type: "draft", Draft: saved})
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(current, &data); err != nil {
		t.Fatal(err)
	}
	var job map[string]any
	if err = json.Unmarshal([]byte(tasks[1].InputJSON), &job); err != nil {
		t.Fatal(err)
	}
	metadata := job["metadata"].(map[string]any)
	metadata["batchIndex"], metadata["batchCount"] = 0, 1
	raw, err = json.Marshal(job)
	if err != nil {
		t.Fatal(err)
	}
	if err = mcpApplyRemakeAnalysis(data, []string{last}, []model.Task{{InputJSON: string(raw)}}); err != nil {
		t.Fatal(err)
	}
	raw, err = json.Marshal(data["draft"])
	if err != nil {
		t.Fatal(err)
	}
	var merged mcpRemakeDraft
	if err = json.Unmarshal(raw, &merged); err != nil {
		t.Fatal(err)
	}
	if merged.Plan.Shots[0].Title != "改编开场" || !strings.HasPrefix(merged.Plan.Prompt, "固定色调\n") || merged.Original.Shots[0].Title != "开场" {
		t.Fatalf("lost unselected edits %+v", merged)
	}
}

func TestMCPRemakeAdaptDraft(t *testing.T) {
	draft := mcpRemakeDraft{Plan: mcpRemakePlan{Kind: "video", Prompt: "甲和乙", Shots: []mcpRemakeShot{
		{ID: "shot-1", StartMs: 100, EndMs: 1100, Title: "甲", Facts: "甲和乙", Uncertainty: "甲", Prompt: "甲和乙", FirstResourceID: "first"},
		{ID: "shot-2", StartMs: 1100, EndMs: 4100, Title: "乙", Prompt: "乙"},
	}}}
	draft.Original = draft.Plan
	draft.Original.Shots = append([]mcpRemakeShot{}, draft.Plan.Shots...)
	before := mcpWorkFingerprint(draft.Original)
	args := map[string]any{"seconds": float64(8), "changes": map[string]any{"subject": map[string]any{"from": "甲", "to": "乙"}, "scene": map[string]any{"from": "乙", "to": "丙"}}}
	if err := (&Service{}).adaptRemakeDraft(context.Background(), "owner", &draft, args); err != nil {
		t.Fatal(err)
	}
	first, last := draft.Plan.Shots[0], draft.Plan.Shots[1]
	if first.Prompt != "乙和丙" || first.Facts != "甲和乙" || first.Uncertainty != "甲" || first.FirstResourceID != "first" || first.StartMs != 100 || first.duration() != 2000 || last.duration() != 6000 || mcpWorkFingerprint(draft.Original) != before {
		t.Fatalf("wrong substitutions or changed evidence %+v", draft)
	}
	draft.Plan.Shots[0].Copy = "过去的台词"
	draft.Plan.Shots[0].Prompt = "念出过去的台词"
	draft.Plan.Shots[0].Sound = "台词 · 过去的台词"
	update := map[string]any{"changes": map[string]any{"copy": map[string]any{"to": "新的台词\n无"}}}
	if err := (&Service{}).adaptRemakeDraft(context.Background(), "owner", &draft, update); err != nil {
		t.Fatal(err)
	}
	if revised := draft.Plan.Shots[0]; revised.Sound != "台词 · 新的台词" || strings.Contains(revised.Prompt, "过去的台词") {
		t.Fatalf("old copy retained %+v", revised)
	}
	spec := &VideoCapabilityConfig{Duration: VideoDurationConfig{Selection: "enum", Values: []int{4, 6}, Default: 4}}
	if _, err := remakeProductionSeconds(spec, 8000, "", false); err == nil {
		t.Fatal("accepted an incomplete full video")
	}
	if selected, err := remakeProductionSeconds(spec, 5300, "", true); err != nil || selected != "6" {
		t.Fatalf("selected %q: %v", selected, err)
	}
}

func TestMCPRemakeTemplateBatch(t *testing.T) {
	template := func(id, slot string) *mcpRemakeTemplate {
		p := mcpRemakePlan{Kind: "image", Prompt: "{{风格}}背景", Shots: []mcpRemakeShot{{ID: "original", Title: "展示", Prompt: "展示{{" + slot + "}}", Subject: "旧主体", MiddleResourceID: "case"}}}
		return &mcpRemakeTemplate{ref: mcpRemakeTemplateRef{ID: id, Version: 3}, name: "模板" + id, plan: p.reusable(), slots: map[string]bool{slot: true, "风格": true}}
	}
	settings := &mcpRemakeSettings{Model: "catalog::image", Range: "shots", Mode: "references"}
	templates := []*mcpRemakeTemplate{template("A", "商品"), template("B", "主体")}
	products := []mcpRemakeProduct{{id: "one", name: "商品甲"}, {id: "two", name: "商品乙"}}
	build := func(ts []*mcpRemakeTemplate, ps []mcpRemakeProduct, fields map[string]any) (*mcpRemakeData, error) {
		return mcpRemakeBatchRows(context.Background(), settings, &ModelCapabilityConfig{}, ts, ps, fields)
	}
	if _, err := build(templates[:1], products, nil); err == nil {
		t.Fatal("accepted missing template values")
	}
	for _, singleProduct := range []bool{false, true} {
		ts, ps := templates[:1], products
		if singleProduct {
			ts, ps = templates, products[:1]
		}
		data, err := build(ts, ps, map[string]any{"风格": "暖色"})
		if err != nil {
			t.Fatal(err)
		}
		if data.Type != "production" || len(data.Rows) != 2 || data.Draft.Plan.Prompt != "暖色背景" || data.Draft.Plan.Shots[0].Prompt != "展示{{商品}}" || data.Draft.Plan.Shots[0].MiddleResourceID != "" || data.Draft.Plan.Shots[0].Subject != "" {
			t.Fatalf("leaked source or invalid count %+v", data)
		}
		for i, row := range data.Rows {
			product, variant := ps[i%len(ps)], ts[i%len(ts)]
			if row.ID != strconv.Itoa(i+1) || row.State != "ready" || row.Template == nil || *row.Template != variant.ref || row.SourceResourceID != product.id || len(row.Job.Images) != 1 || row.Job.Images[0] != product.id || !strings.Contains(row.Job.Prompt, "展示"+product.name) || !strings.Contains(row.Job.Prompt, "暖色背景") || strings.Contains(row.Job.Prompt, "{{") {
				t.Fatalf("wrong product/template mapping %+v", row)
			}
		}
	}
	_, err := (&Service{}).buildRemakeBatch(context.Background(), "owner", map[string]any{"templates": []any{1, 2}, "products": []any{1, 2}})
	if err == nil {
		t.Fatal("accepted implicit many-to-many expansion")
	}
}
