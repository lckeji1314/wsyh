package app

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	_ "modernc.org/sqlite"

	"yingce/backend/internal/canvas"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func TestUserInspirationsVisibilityOwnershipAndImport(t *testing.T) {
	db := newInspirationReferenceTestDB(t)
	if err := db.AutoMigrate(&model.UserInspiration{}, &model.SystemSetting{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.SystemSetting{Key: "inspiration_feed", ValueJSON: `{"hallEnabled":false,"enabled":false}`}).Error; err != nil {
		t.Fatal(err)
	}
	svc := &Service{repo: repository.New(db)}
	input := UserInspirationInput{Title: "灵感", Mode: "image", Image: "https://example.com/cover.png", Prompt: "正文", ClientID: "custom:imported"}
	entry, err := svc.CreateUserInspiration("owner", input)
	if err != nil || entry.Visibility != "private" || entry.OwnerID != "owner" {
		t.Fatalf("default private create: entry=%#v err=%v", entry, err)
	}
	wantStatus := func(err error, status int) {
		t.Helper()
		var appErr *kernel.AppError
		if !errors.As(err, &appErr) || appErr.Status != status {
			t.Fatalf("status = %v, want %d", err, status)
		}
	}
	if err := db.Create(&model.UserInspiration{ID: "orphan-private", OwnerID: "", Visibility: "private", Mode: "image", Title: "孤立私有内容", Image: "https://example.com/private.png", Prompt: "不得公开"}).Error; err != nil {
		t.Fatal(err)
	}
	guestEntries, err := svc.UserInspirations("")
	if err != nil || len(guestEntries) != 0 {
		t.Fatalf("guest received private entries: %#v %v", guestEntries, err)
	}
	_, err = svc.UserInspiration("", entry.ID)
	wantStatus(err, 404)
	_, err = svc.UserInspiration("", "orphan-private")
	wantStatus(err, 404)
	_, err = svc.CreateUserInspiration("", input)
	wantStatus(err, 401)
	_, err = svc.UserInspiration("other", entry.ID)
	wantStatus(err, 404)
	_, err = svc.UpdateUserInspiration("other", entry.ID, input)
	wantStatus(err, 404)
	wantStatus(svc.DeleteUserInspiration("other", entry.ID), 404)
	input.Title, input.Visibility = "不应覆盖", "public"
	retried, err := svc.CreateUserInspiration("owner", input)
	if err != nil || retried.ID != entry.ID || retried.Visibility != "private" || retried.Title != "灵感" {
		t.Fatalf("retry changed private import: entry=%#v err=%v", retried, err)
	}
	other, err := svc.CreateUserInspiration("other", input)
	if err != nil || other.ID == entry.ID {
		t.Fatalf("import identities crossed owners: entry=%#v err=%v", other, err)
	}
	visible, err := svc.UserInspirations("owner")
	if err != nil || len(visible) != 2 {
		t.Fatalf("hall disabled should retain own and public entries: %#v %v", visible, err)
	}
	visible, err = svc.UserInspirations("reader")
	if err != nil || len(visible) != 1 || visible[0].ID != other.ID {
		t.Fatalf("private entry leaked into list: %#v %v", visible, err)
	}
	guestEntries, err = svc.UserInspirations("")
	if err != nil || len(guestEntries) != 1 || guestEntries[0].ID != other.ID {
		t.Fatalf("guest list must include only public entries: %#v %v", guestEntries, err)
	}
	guestEntry, err := svc.UserInspiration("", other.ID)
	if err != nil || guestEntry.ID != other.ID {
		t.Fatalf("guest could not read public entry: %#v %v", guestEntry, err)
	}
	_, err = svc.UpdateUserInspiration("", other.ID, input)
	wantStatus(err, 401)
	wantStatus(svc.DeleteUserInspiration("", other.ID), 401)
	_, err = svc.UpdateUserInspiration("reader", other.ID, input)
	wantStatus(err, 403)
	wantStatus(svc.DeleteUserInspiration("reader", other.ID), 403)
	input.Visibility, input.Description, input.Category, input.Tags = "private", "", "", nil
	if _, err := svc.UpdateUserInspiration("other", other.ID, input); err != nil {
		t.Fatal(err)
	}
	visible, err = svc.UserInspirations("reader")
	if err != nil || len(visible) != 0 {
		t.Fatalf("private transition left public entry visible: %#v %v", visible, err)
	}
	_, err = svc.UserInspiration("reader", other.ID)
	wantStatus(err, 404)
	guestEntries, err = svc.UserInspirations("")
	if err != nil || len(guestEntries) != 0 {
		t.Fatalf("private transition left public entry visible to guests: %#v %v", guestEntries, err)
	}
	_, err = svc.UserInspiration("", other.ID)
	wantStatus(err, 404)
	if err := svc.DeleteUserInspiration("owner", entry.ID); err != nil {
		t.Fatal(err)
	}
	_, err = svc.UserInspiration("owner", entry.ID)
	wantStatus(err, 404)
	input.ClientID = ""
	first, err := svc.CreateUserInspiration("owner", input)
	if err != nil {
		t.Fatal(err)
	}
	second, err := svc.CreateUserInspiration("owner", input)
	if err != nil || first.ID == second.ID {
		t.Fatalf("ordinary creates must not deduplicate empty client IDs: %#v %v", second, err)
	}
}

func TestUserInspirationsRejectPrivateOrEphemeralCovers(t *testing.T) {
	db := newInspirationReferenceTestDB(t)
	if err := db.AutoMigrate(&model.UserInspiration{}); err != nil {
		t.Fatal(err)
	}
	svc := &Service{repo: repository.New(db)}
	for _, image := range []string{
		"data:image/png;base64,aaaa", "blob:https://example.com/id", "/api/resources/private/file",
		"https://example.com/api/resources/private/file", "https://user:pass@example.com/a.png",
		"https://example.com/a.png?X-Amz-Signature=secret", "https://example.com/a.png?accessToken=secret",
		"https://example.com/a.png?sig=secret", "/inspirations/../api/resources/private/file",
		"//example.com/a.png", "http://localhost/a.png", "http://127.0.0.1/a.png", "http://192.168.1.2/a.png",
	} {
		_, err := svc.CreateUserInspiration("owner", UserInspirationInput{Title: "灵感", Mode: "image", Image: image, Prompt: "正文"})
		var appErr *kernel.AppError
		if !errors.As(err, &appErr) || appErr.Status != 400 {
			t.Fatalf("unsafe cover accepted: %q, error=%v", image, err)
		}
	}
	for _, image := range []string{"https://example.com/a.png?width=400", "/inspirations/cover.webp"} {
		if _, err := svc.CreateUserInspiration("owner", UserInspirationInput{Title: "灵感", Mode: "image", Image: image, Prompt: "正文"}); err != nil {
			t.Fatalf("public cover rejected: %q, error=%v", image, err)
		}
	}
}

func TestUserInspirationReferenceLinksPersistAndValidate(t *testing.T) {
	db := newInspirationReferenceTestDB(t)
	if err := db.AutoMigrate(&model.UserInspiration{}, &model.Resource{}); err != nil {
		t.Fatal(err)
	}
	svc := &Service{repo: repository.New(db)}
	resource := model.Resource{ID: "inspiration-image", UserID: "owner", Kind: "image", Status: model.ResourceStatusReady}
	if err := db.Create(&resource).Error; err != nil {
		t.Fatal(err)
	}
	input := UserInspirationInput{Title: "多参考素材", Mode: "video", Image: "https://example.com/cover.png", Prompt: "正文", References: []model.InspirationReference{
		{Kind: "image", URL: "https://example.com/one.png"},
		{Kind: "video", URL: "https://example.com/clip.mp4"},
		{Kind: "image", URL: "/api/resources/inspiration-image/file"},
		{Kind: "audio", URL: "https://example.com/music.mp3"},
	}}
	entry, err := svc.CreateUserInspiration("owner", input)
	if err != nil {
		t.Fatal(err)
	}
	stored, err := svc.UserInspiration("owner", entry.ID)
	if err != nil || len(stored.References) != 4 || stored.References[2].URL != input.References[2].URL {
		t.Fatalf("references lost: %#v %v", stored, err)
	}
	if _, err := svc.UserInspiration("reader", entry.ID); err == nil {
		t.Fatal("private reference leaked")
	}
	for _, invalid := range []struct{ kind, url, visibility string }{
		{"video", resourceFileURL(resource.ID), "private"},
		{"image", "/api/resources/not-owned/file", "private"},
		{"image", resourceFileURL(resource.ID), "public"},
		{"file", "https://example.com/a.pdf", "private"},
		{"image", "javascript:alert(1)", "private"},
		{"image", "https://example.com/a?signature=temporary", "private"},
	} {
		bad := input
		bad.Visibility = invalid.visibility
		bad.References = []model.InspirationReference{{Kind: invalid.kind, URL: invalid.url}}
		if _, err := svc.UpdateUserInspiration("owner", entry.ID, bad); err == nil {
			t.Fatalf("invalid reference accepted: %s", invalid.kind)
		}
	}
	input.References = input.References[:2]
	input.Visibility = "public"
	if _, err := svc.UpdateUserInspiration("owner", entry.ID, input); err != nil {
		t.Fatal(err)
	}
	stored, err = svc.UserInspiration("reader", entry.ID)
	if err != nil || len(stored.References) != 2 {
		t.Fatalf("public links lost: %#v %v", stored, err)
	}
	input.References = []model.InspirationReference{}
	if _, err := svc.UpdateUserInspiration("owner", entry.ID, input); err != nil {
		t.Fatal(err)
	}
	stored, err = svc.UserInspiration("owner", entry.ID)
	if err != nil || len(stored.References) != 0 {
		t.Fatalf("references not cleared: %#v %v", stored, err)
	}
}

func newInspirationReferenceTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	db, err := gorm.Open(sqlite.Dialector{DriverName: "sqlite", DSN: "file:" + t.Name() + "?mode=memory&cache=shared"}, &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	return db
}

func testUserAssetPayload(kind string, extra map[string]any) map[string]any {
	payload := map[string]any{
		"id":       "asset-1",
		"kind":     kind,
		"title":    "测试资产",
		"coverUrl": "",
		"tags":     []string{},
	}
	switch kind {
	case "image":
		payload["data"] = map[string]any{"dataUrl": "https://example.com/a.png", "width": 1, "height": 1, "bytes": 1, "mimeType": "image/png"}
	case "video":
		payload["data"] = map[string]any{"url": "https://example.com/a.mp4", "width": 1, "height": 1, "bytes": 1, "mimeType": "video/mp4"}
	case "audio":
		payload["data"] = map[string]any{"url": "https://example.com/a.mp3", "bytes": 1, "mimeType": "audio/mpeg"}
	case "model":
		payload["data"] = map[string]any{"url": "https://example.com/a.glb", "bytes": 1, "mimeType": "model/gltf-binary", "fileName": "a.glb"}
	case "text":
		payload["data"] = map[string]any{"content": "正文"}
	default:
		payload["data"] = map[string]any{"definition": map[string]any{}}
	}
	for key, value := range extra {
		payload[key] = value
	}
	return payload
}

func TestAssetFromJSONAcceptsDeterministicGenerationID(t *testing.T) {
	id := "generation_" + strings.Repeat("a", 64)
	raw, err := json.Marshal(testUserAssetPayload("image", map[string]any{"id": id, "title": "生成图片"}))
	if err != nil {
		t.Fatalf("marshal asset: %v", err)
	}

	asset, err := assetFromJSON("user-1", raw)
	if err != nil {
		t.Fatalf("assetFromJSON: %v", err)
	}
	if asset.ID != id {
		t.Fatalf("asset ID = %q, want %q", asset.ID, id)
	}
	if len([]rune(asset.ID)) > model.AssetIDMaxLength {
		t.Fatalf("generation asset ID length = %d, limit %d", len([]rune(asset.ID)), model.AssetIDMaxLength)
	}
}

func TestAssetFromJSONNormalizesLegacyAndUnclassifiedMediaCategories(t *testing.T) {
	tests := []struct {
		name     string
		kind     string
		category string
		want     model.AssetCategory
	}{
		{name: "legacy accessory", kind: "image", category: "accessory", want: model.AssetCategoryProp},
		{name: "legacy style", kind: "image", category: "style", want: model.AssetCategoryMaterial},
		{name: "unclassified video", kind: "video", want: model.AssetCategoryMaterial},
		{name: "unclassified entity", kind: "entity", want: model.AssetCategoryCharacter},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			raw, err := json.Marshal(testUserAssetPayload(test.kind, map[string]any{"category": test.category}))
			if err != nil {
				t.Fatal(err)
			}
			asset, err := assetFromJSON("user-1", raw)
			if err != nil {
				t.Fatal(err)
			}
			if asset.Category != test.want {
				t.Fatalf("category = %q, want %q", asset.Category, test.want)
			}
		})
	}
}

func TestAssetFromJSONRejectsIncompleteLibraryPayload(t *testing.T) {
	tests := []struct {
		name    string
		payload map[string]any
		want    string
	}{
		{name: "missing tags", payload: testUserAssetPayload("image", map[string]any{"tags": nil}), want: "tags"},
		{name: "malformed tags", payload: testUserAssetPayload("image", map[string]any{"tags": []any{"角色", 1}}), want: "tags"},
		{name: "missing data", payload: testUserAssetPayload("image", map[string]any{"data": nil}), want: "data"},
		{name: "image missing locator", payload: testUserAssetPayload("image", map[string]any{"data": map[string]any{"dataUrl": "", "width": 1, "height": 1, "bytes": 1, "mimeType": "image/png"}}), want: "dataUrl 或 storageKey"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if test.name == "missing tags" {
				delete(test.payload, "tags")
			}
			if test.name == "missing data" {
				delete(test.payload, "data")
			}
			raw, err := json.Marshal(test.payload)
			if err != nil {
				t.Fatal(err)
			}
			_, err = assetFromJSON("user-1", raw)
			if err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("assetFromJSON error = %v, want %q", err, test.want)
			}
		})
	}
}

func TestAssetFromJSONRejectsIDOverLimit(t *testing.T) {
	raw, err := json.Marshal(map[string]any{"id": strings.Repeat("a", model.AssetIDMaxLength+1), "kind": "image"})
	if err != nil {
		t.Fatalf("marshal asset: %v", err)
	}

	_, err = assetFromJSON("user-1", raw)
	if err == nil || !strings.Contains(err.Error(), "素材 ID 不能超过 80 个字符") {
		t.Fatalf("assetFromJSON error = %v", err)
	}
}

func TestAssetFromJSONRejectsPrimaryVersionIDOverLimit(t *testing.T) {
	raw, err := json.Marshal(map[string]any{"id": "asset-1", "primaryVersionId": strings.Repeat("v", 37)})
	if err != nil {
		t.Fatalf("marshal asset: %v", err)
	}

	_, err = assetFromJSON("user-1", raw)
	if err == nil || !strings.Contains(err.Error(), "素材主版本 ID 不能超过 36 个字符") {
		t.Fatalf("assetFromJSON error = %v", err)
	}
}

func TestValidateSyncedPayloadAllowsDataURLMentionInErrorMessage(t *testing.T) {
	raw, err := json.Marshal(map[string]interface{}{
		"nodes": []interface{}{
			map[string]interface{}{
				"metadata": map[string]interface{}{
					"errorDetails": "Expected a base64 image such as data:image/png;base64,aW1n, but received application/octet-stream",
				},
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := validateSyncedPayload(raw, "画布"); err != nil {
		t.Fatalf("validateSyncedPayload() error = %v", err)
	}
}

func TestValidateSyncedPayloadRejectsNestedInlineMedia(t *testing.T) {
	for _, content := range []string{
		"data:image/png;base64,aW1n",
		"  DATA:VIDEO/mp4;base64,dmlkZW8=",
		"data:audio/mpeg;base64,YXVkaW8=",
	} {
		raw, err := json.Marshal(map[string]interface{}{
			"nodes": []interface{}{
				map[string]interface{}{"metadata": map[string]interface{}{"content": content}},
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := validateSyncedPayload(raw, "画布"); err == nil {
			t.Fatalf("validateSyncedPayload(%q) error = nil", content)
		}
	}
}

func TestCanvasMediaAssetReferencesCollectsNodesAndTimeline(t *testing.T) {
	raw := json.RawMessage(`{
		"nodes":[
			{"type":"image","metadata":{"assetId":"asset-image","storageKey":"resource:resource-image"}},
			{"type":"text","metadata":{"assetId":"asset-text","content":"/api/resources/not-media/file"}},
			{"type":"video","metadata":{"content":"https://cdn.example.com/external.mp4"}}
		],
		"timeline":{"clips":[
			{"directMedia":{"kind":"audio","assetId":"asset-audio","url":"/api/resources/resource-audio/file"}},
			{"directMedia":{"kind":"text","content":"/api/resources/not-timeline-media/file"}}
		]}
	}`)

	references, err := canvas.MediaAssetReferences(raw)
	if err != nil {
		t.Fatal(err)
	}
	if len(references) != 2 {
		t.Fatalf("references = %#v", references)
	}
	if references[0].AssetID != "asset-image" || references[0].ResourceID != "resource-image" {
		t.Fatalf("node reference = %#v", references[0])
	}
	if references[1].AssetID != "asset-audio" || references[1].ResourceID != "resource-audio" {
		t.Fatalf("timeline reference = %#v", references[1])
	}
}

func TestValidateCanvasMediaAssetsRejectsResourceWithoutAsset(t *testing.T) {
	svc, db, _ := newResourceDeletionTestService(t)
	resource := model.Resource{
		ID: "resource-canvas-orphan", UserID: "user-1", Status: model.ResourceStatusReady,
		Provider: "local", ObjectKey: "users/user-1/image/orphan.png",
	}
	if err := db.Create(&resource).Error; err != nil {
		t.Fatal(err)
	}
	raw := json.RawMessage(`{
		"id":"canvas-1",
		"nodes":[{"id":"node-1","type":"image","metadata":{"storageKey":"resource:resource-canvas-orphan","content":"/api/resources/resource-canvas-orphan/file"}}]
	}`)

	err := svc.validateCanvasMediaAssets("user-1", raw)
	if err == nil || !strings.Contains(err.Error(), "尚未进入素材库") {
		t.Fatalf("validateCanvasMediaAssets() error = %v", err)
	}
}

func TestValidateCanvasMediaAssetsAcceptsMatchingNodeAndTimelineAssets(t *testing.T) {
	svc, db, _ := newResourceDeletionTestService(t)
	resources := []model.Resource{
		{ID: "resource-node", UserID: "user-1", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "users/user-1/image/node.png"},
		{ID: "resource-timeline", UserID: "user-1", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "users/user-1/video/timeline.mp4"},
	}
	assets := []model.Asset{
		{ID: "asset-node", UserID: "user-1", PayloadJSON: `{"id":"asset-node","data":{"storageKey":"resource:resource-node"}}`},
		{ID: "asset-timeline", UserID: "user-1", PayloadJSON: `{"id":"asset-timeline","data":{"url":"/api/resources/resource-timeline/file"}}`},
	}
	for index := range resources {
		if err := db.Create(&resources[index]).Error; err != nil {
			t.Fatal(err)
		}
	}
	for index := range assets {
		if err := db.Create(&assets[index]).Error; err != nil {
			t.Fatal(err)
		}
	}
	raw := json.RawMessage(`{
		"id":"canvas-1",
		"nodes":[{"id":"node-1","type":"image","metadata":{"assetId":"asset-node","storageKey":"resource:resource-node"}}],
		"timeline":{"clips":[{"id":"clip-1","directMedia":{"kind":"video","assetId":"asset-timeline","storageKey":"resource:resource-timeline"}}]}
	}`)

	if err := svc.validateCanvasMediaAssets("user-1", raw); err != nil {
		t.Fatalf("validateCanvasMediaAssets() error = %v", err)
	}
}

func TestValidateCanvasMediaAssetsRejectsMismatchedAsset(t *testing.T) {
	svc, db, _ := newResourceDeletionTestService(t)
	resources := []model.Resource{
		{ID: "resource-canvas", UserID: "user-1", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "users/user-1/image/canvas.png"},
		{ID: "resource-other", UserID: "user-1", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "users/user-1/image/other.png"},
	}
	for index := range resources {
		if err := db.Create(&resources[index]).Error; err != nil {
			t.Fatal(err)
		}
	}
	asset := model.Asset{ID: "asset-wrong", UserID: "user-1", PayloadJSON: `{"data":{"storageKey":"resource:resource-other"}}`}
	if err := db.Create(&asset).Error; err != nil {
		t.Fatal(err)
	}
	raw := json.RawMessage(`{"nodes":[{"type":"image","metadata":{"assetId":"asset-wrong","storageKey":"resource:resource-canvas"}}]}`)

	err := svc.validateCanvasMediaAssets("user-1", raw)
	if appErr, ok := err.(*AppError); !ok || appErr.Reason != "canvas_media_assets_pending" {
		t.Fatalf("validateCanvasMediaAssets() error = %v", err)
	}
}
