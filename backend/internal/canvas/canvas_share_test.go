package canvas

import (
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"yingce/backend/internal/assets"
	"yingce/backend/internal/repository"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	_ "modernc.org/sqlite"
	"yingce/backend/internal/model"
)

func TestPublicCanvasExcludesPrivateVoiceReference(t *testing.T) {
	for _, voice := range []string{"profile:mine", "alloy"} {
		node := map[string]any{"id": "node", "type": "audio", "metadata": map[string]any{"audioVoice": voice}}
		result, ok := publicCanvasNodeWithBuilder(node, nil, map[string]bool{})
		if !ok {
			t.Fatal("missing audio node")
		}
		_, kept := result["metadata"].(map[string]any)["audioVoice"]
		if kept != (voice == "alloy") {
			t.Fatal("unexpected voice visibility", voice)
		}
	}
}

func TestShareOfficialResourceRequiresCanvasReferenceAndOfficialAccess(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "share.db")), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err = db.AutoMigrate(&model.CanvasShare{}, &model.CanvasProject{}, &model.Resource{}, &model.OfficialAsset{}); err != nil {
		t.Fatal(err)
	}
	token := strings.Repeat("t", 40)
	now := time.Now()
	for _, value := range []any{
		&model.CanvasShare{ID: "share", UserID: "viewer", ProjectID: "canvas", TokenHash: canvasShareTokenHash(token), Enabled: true},
		&model.CanvasProject{ID: "canvas", UserID: "viewer", PayloadJSON: `{"nodes":[{"id":"a","type":"image","metadata":{"storageKey":"resource:shared"}},{"id":"b","type":"image","metadata":{"storageKey":"resource:private"}}]}`},
		&model.Resource{ID: "shared", UserID: "admin", Status: model.ResourceStatusReady},
		&model.Resource{ID: "private", UserID: "other", Status: model.ResourceStatusReady},
		&model.Resource{ID: "unreferenced", UserID: "admin", Status: model.ResourceStatusReady},
		&model.OfficialAsset{ID: "official", ResourceID: "shared", Status: model.OfficialAssetStatusPublished, PublishedAt: &now},
		&model.OfficialAsset{ID: "other-official", ResourceID: "unreferenced", Status: model.OfficialAssetStatusPublished},
	} {
		if err := db.Create(value).Error; err != nil {
			t.Fatal(err)
		}
	}
	svc := New(repository.New(db), nil)
	if _, _, _, err := svc.sharedCanvasResource(token, "shared"); err != nil {
		t.Fatalf("official resource rejected: %v", err)
	}
	for _, id := range []string{"private", "unreferenced"} {
		if _, _, _, err := svc.sharedCanvasResource(token, id); !errors.Is(err, gorm.ErrRecordNotFound) {
			t.Fatalf("unauthorized resource %s: %v", id, err)
		}
	}
	if err := db.Model(&model.OfficialAsset{}).Where("id = ?", "official").Update("status", model.OfficialAssetStatusUnpublished).Error; err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := svc.sharedCanvasResource(token, "shared"); err != nil {
		t.Fatalf("retained official resource rejected: %v", err)
	}
}

func TestCanvasShareTokenHashDoesNotExposeToken(t *testing.T) {
	token := "example-share-token"
	first := canvasShareTokenHash(token)
	if first == token || first != canvasShareTokenHash(token) || len(first) != 64 {
		t.Fatalf("unexpected token hash: %q", first)
	}
}

func TestPublicCharacterShareRewritesOnlyExplicitMediaAndSafeDefinition(t *testing.T) {
	payload := `{"nodes":[{"id":"role","type":"text","metadata":{"workflowKind":"character","officialAssetId":"official","characterName":"林初","characterCoverUrl":"/api/resources/cover/file","characterVoiceSampleResourceId":"voice","characterVoiceName":"声音","characterDefinition":{"appearance":"青年","apiKey":"secret","unknown":"private"}}}]}`
	public, allowed, err := publicCanvasProject(&model.CanvasProject{ID: "canvas", PayloadJSON: payload}, "share-token")
	if err != nil {
		t.Fatal(err)
	}
	encoded, _ := json.Marshal(public)
	value := string(encoded)
	for _, expected := range []string{`"sharedCharacter":true`, "青年", "/api/public/canvas-shares/share-token/resources/cover/file", "/api/public/canvas-shares/share-token/resources/voice/file"} {
		if !strings.Contains(value, expected) {
			t.Fatalf("missing %s: %s", expected, value)
		}
	}
	for _, forbidden := range []string{"secret", "private", "officialAssetId", "characterVoiceSampleResourceId"} {
		if strings.Contains(value, forbidden) {
			t.Fatalf("leaked %s: %s", forbidden, value)
		}
	}
	if !allowed["cover"] || !allowed["voice"] || allowed["unrelated"] {
		t.Fatalf("unexpected allowed resources: %v", allowed)
	}
}

func TestPublicCanvasProjectScrubsSecretsAndRewritesResources(t *testing.T) {
	payload := map[string]any{
		"id": "project-1", "title": "公开画布", "chatSessions": []any{map[string]any{"secret": "chat"}},
		"nodes": []any{map[string]any{
			"id": "node-1", "type": "image", "title": "镜头", "position": map[string]any{"x": 1, "y": 2}, "width": 320, "height": 240,
			"metadata": map[string]any{
				"content": "data:image/png;base64,secret", "storageKey": "resource:resource_123", "prompt": "保留提示词",
				"apiKey": "secret", "taskId": "task-1", "skillSnapshot": map[string]any{"apiKey": "nested-secret", "name": "技能"},
			},
		}},
		"connections": []any{},
	}
	raw, _ := json.Marshal(payload)
	project := &model.CanvasProject{ID: "project-1", Title: "公开画布", PayloadJSON: string(raw)}
	public, resources, err := publicCanvasProject(project, "share-token")
	if err != nil {
		t.Fatal(err)
	}
	encoded, _ := json.Marshal(public)
	text := string(encoded)
	for _, forbidden := range []string{"data:image", "secret", "task-1", `"secret":"chat"`} {
		if strings.Contains(text, forbidden) {
			t.Fatalf("public payload leaked %q: %s", forbidden, text)
		}
	}
	if !strings.Contains(text, "保留提示词") || !strings.Contains(text, "/api/public/canvas-shares/share-token/resources/resource_123/file") {
		t.Fatalf("public payload lost expected data: %s", text)
	}
	if !resources["resource_123"] {
		t.Fatal("referenced resource was not authorized")
	}
}

func TestCanvasResourceIDRejectsInvalidValues(t *testing.T) {
	for _, value := range []string{"resource:", "resource:../secret", "/api/resources/a%2Fb/file", "resource:" + strings.Repeat("a", 81)} {
		if got := assets.ResourceID(value); got != "" {
			t.Fatalf("expected invalid resource id for %q, got %q", value, got)
		}
	}
	if got := assets.ResourceID("/api/resources/abc_123/file"); got != "abc_123" {
		t.Fatalf("unexpected resource id: %q", got)
	}
}

func TestInspirationCanvasSnapshotIsFixedAndScrubbed(t *testing.T) {
	source := &model.CanvasProject{ID: "original", Title: "待审画布", PayloadJSON: `{"id":"original","title":"待审画布","nodes":[{"id":"image","type":"image","metadata":{"storageKey":"resource:reviewed-image","apiKey":"private-secret","prompt":"原提示词"}}],"connections":[],"chatSessions":[{"secret":"private-chat"}]}`}
	snapshot, ids, err := CaptureInspirationCanvas(source)
	if err != nil || len(ids) != 1 || ids[0] != "reviewed-image" {
		t.Fatalf("snapshot resources=%v error=%v", ids, err)
	}
	source.PayloadJSON = `{"title":"作者后来修改的内容","nodes":[]}`
	view, err := RenderInspirationCanvas(snapshot, func(id string) string { return "/reviewed/7/" + id })
	if err != nil {
		t.Fatal(err)
	}
	encoded, _ := json.Marshal(view)
	text := string(encoded)
	if !strings.Contains(text, "原提示词") || !strings.Contains(text, "/reviewed/7/reviewed-image") || strings.Contains(text, "后来修改") || strings.Contains(text, "private-secret") || strings.Contains(text, "private-chat") {
		t.Fatalf("snapshot changed or leaked: %s", text)
	}
}

func TestPublicCanvasProjectDropsUnmanagedMediaURL(t *testing.T) {
	payload := `{"id":"p","nodes":[{"id":"n","type":"image","title":"image","position":{"x":0,"y":0},"width":10,"height":10,"metadata":{"content":"https://tracker.example/image.png","prompt":"public prompt"}}],"connections":[]}`
	public, _, err := publicCanvasProject(&model.CanvasProject{ID: "p", PayloadJSON: payload}, "share-token")
	if err != nil {
		t.Fatal(err)
	}
	encoded, _ := json.Marshal(public)
	if strings.Contains(string(encoded), "tracker.example") || !strings.Contains(string(encoded), "public prompt") {
		t.Fatalf("unexpected public payload: %s", encoded)
	}
}

func TestLibTVMediaSurvivesCanvasShareAndInspirationSnapshot(t *testing.T) {
	const imageURL = "https://libtv-res.liblib.art/media/image.png"
	const imagePreview = imageURL + "?x-oss-process=image%2Fresize%2Cw_960"
	const videoURL = "https://libtv-res.liblib.art/media/video.mp4"
	const videoPreview = videoURL + "?x-oss-process=video%2Fsnapshot%2Ct_0%2Cf_jpg%2Cw_400"
	payload, err := json.Marshal(map[string]any{"nodes": []any{
		map[string]any{"id": "libtv-image", "type": "image", "metadata": map[string]any{"content": imageURL, "previewContent": imagePreview, "status": "success", "importSource": map[string]any{"provider": "libtv", "projectUUID": "private-project"}}},
		map[string]any{"id": "libtv-video", "type": "video", "metadata": map[string]any{"content": videoPreview, "previewContent": videoPreview, "status": "success"}},
		map[string]any{"id": "managed", "type": "image", "metadata": map[string]any{"content": imageURL, "storageKey": "resource:managed-image", "previewContent": "https://tracker.example/preview.png"}},
		map[string]any{"id": "empty", "type": "video", "metadata": map[string]any{"status": "idle"}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	source := &model.CanvasProject{ID: "imported", PayloadJSON: string(payload)}
	shared, resources, err := publicCanvasProject(source, "share-token")
	if err != nil || len(resources) != 1 || !resources["managed-image"] {
		t.Fatalf("share resources=%v error=%v", resources, err)
	}
	snapshot, ids, err := CaptureInspirationCanvas(source)
	if err != nil || len(ids) != 1 || ids[0] != "managed-image" {
		t.Fatalf("snapshot resources=%v error=%v", ids, err)
	}
	inspiration, err := RenderInspirationCanvas(snapshot, func(id string) string { return sharedCanvasResourceURL("share-token", id) })
	if err != nil {
		t.Fatal(err)
	}
	for name, project := range map[string]map[string]any{"share": shared, "inspiration": inspiration} {
		t.Run(name, func(t *testing.T) {
			nodes := project["nodes"].([]any)
			for index, expected := range []struct{ content, preview string }{{imageURL, imagePreview}, {videoURL, videoPreview}, {sharedCanvasResourceURL("share-token", "managed-image"), ""}, {"", ""}} {
				metadata := nodes[index].(map[string]any)["metadata"].(map[string]any)
				content, _ := metadata["content"].(string)
				preview, _ := metadata["previewContent"].(string)
				if content != expected.content || preview != expected.preview {
					t.Fatalf("node %d lost media or exposed a preview: %v", index, metadata)
				}
				if metadata["storageKey"] != nil || metadata["importSource"] != nil {
					t.Fatalf("node %d exposed private metadata: %v", index, metadata)
				}
			}
		})
	}
}

func TestPublicCanvasRejectsUnsafeLibTVMedia(t *testing.T) {
	for _, value := range []string{
		"http://libtv-res.liblib.art/media.png",
		"https://libtv-res.liblib.art.example/media.png",
		"https://user:password@libtv-res.liblib.art/media.png",
		"https://libtv-res.liblib.art:8443/media.png",
		"https://libtv-res.liblib.art/media.png?x-oss-process=image%2Fresize%2Cw_960&Signature=secret",
	} {
		t.Run(value, func(t *testing.T) {
			payload, err := json.Marshal(map[string]any{"nodes": []any{map[string]any{"id": "image", "type": "image", "metadata": map[string]any{"content": value, "previewContent": value, "importSource": map[string]any{"provider": "libtv"}}}}})
			if err != nil {
				t.Fatal(err)
			}
			project, resources, err := publicCanvasProject(&model.CanvasProject{ID: "canvas", PayloadJSON: string(payload)}, "share-token")
			if err != nil {
				t.Fatal(err)
			}
			metadata := project["nodes"].([]any)[0].(map[string]any)["metadata"].(map[string]any)
			if metadata["content"] != nil || metadata["previewContent"] != nil || len(resources) != 0 {
				t.Fatalf("untrusted media was shared: %v, resources=%v", metadata, resources)
			}
		})
	}
}

func TestCopySharedCanvasCreatesEditablePublicSnapshot(t *testing.T) {
	db, err := gorm.Open(sqlite.Dialector{DriverName: "sqlite", DSN: "file:" + t.Name() + "?mode=memory&cache=shared"}, &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.CanvasShare{}, &model.CanvasProject{}); err != nil {
		t.Fatal(err)
	}
	token := strings.Repeat("c", 40)
	payload := `{"id":"original","title":"公开画布","chatSessions":[{"secret":"chat"}],"nodes":[{"id":"n","type":"image","title":"镜头","position":{"x":0,"y":0},"width":320,"height":240,"metadata":{"storageKey":"resource:resource_123","prompt":"公开提示词","apiKey":"secret"}}],"connections":[]}`
	if err := db.Create(&model.CanvasShare{ID: "share", UserID: "owner", ProjectID: "original", TokenHash: canvasShareTokenHash(token), Enabled: true}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.CanvasProject{ID: "original", UserID: "owner", Title: "公开画布", PayloadJSON: payload}).Error; err != nil {
		t.Fatal(err)
	}
	svc := New(repository.New(db), nil)
	copied, err := svc.CopySharedCanvas("copier", token)
	if err != nil {
		t.Fatal(err)
	}
	if copied.ID == "original" || copied.UserID != "copier" || copied.ProjectID != "" || copied.Title != "公开画布（同款）" || copied.Revision != 1 {
		t.Fatalf("unexpected copied project: %#v", copied)
	}
	var stored model.CanvasProject
	if err := db.First(&stored, "id = ?", copied.ID).Error; err != nil {
		t.Fatal(err)
	}
	for _, expected := range []string{"/api/public/canvas-shares/" + token + "/resources/resource_123/file", "公开画布（同款）", "公开提示词"} {
		if !strings.Contains(stored.PayloadJSON, expected) {
			t.Fatalf("copied payload missing %s: %s", expected, stored.PayloadJSON)
		}
	}
	for _, forbidden := range []string{"resource:resource_123", "apiKey", "secret"} {
		if strings.Contains(stored.PayloadJSON, forbidden) {
			t.Fatalf("copied payload leaked %s: %s", forbidden, stored.PayloadJSON)
		}
	}
	if _, err := svc.CopySharedCanvas("copier", strings.Repeat("x", 40)); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("invalid share token: %v", err)
	}
}
