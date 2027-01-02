package app

import (
	"strings"
	"testing"
	"unicode/utf8"

	"yingce/backend/internal/model"
)

func TestProjectPrevisSceneReturnsSafeSemanticProjection(t *testing.T) {
	scene := map[string]any{
		"id":           "scene-1",
		"title":        "客厅",
		"activeShotId": "shot-1",
		"shots": []any{map[string]any{
			"id":         "shot-1",
			"name":       "对话",
			"cameraId":   "camera-1",
			"duration":   4.5,
			"fps":        24,
			"shotSize":   "medium",
			"cameraMove": "push_in",
		}},
		"objects": []any{map[string]any{
			"id":         "actor-1",
			"name":       "演员 A",
			"kind":       "actor",
			"primitive":  "character",
			"color":      "#fff",
			"pose":       "stand",
			"visible":    true,
			"url":        "https://example.invalid/private.glb",
			"storageKey": "secret-storage-key",
			"transform": map[string]any{
				"position": []any{1.0, 0.0, -2.0},
				"rotation": []any{0.0, 0.5, 0.0},
				"scale":    []any{1.0, 1.0, 1.0},
			},
		}},
		"cameras": []any{map[string]any{
			"id":          "camera-1",
			"name":        "主机位",
			"focalLength": 50,
			"target":      []any{0.0, 1.0, 0.0},
			"transform": map[string]any{
				"position": []any{0.0, 2.0, 5.0},
				"rotation": []any{0.0, 0.0, 0.0},
				"scale":    []any{1.0, 1.0, 1.0},
			},
		}},
		"lights": []any{map[string]any{"id": "light-1"}},
	}

	projected := projectPrevisScene(scene, "shot-1", map[string]bool{})
	shots, ok := projected["shots"].([]map[string]any)
	if !ok || len(shots) != 1 {
		t.Fatalf("shots projection = %#v", projected["shots"])
	}
	if shots[0]["shotSize"] != "medium" || shots[0]["cameraMove"] != "push_in" {
		t.Fatalf("shot semantics lost: %#v", shots[0])
	}
	objects, ok := projected["objects"].([]map[string]any)
	if !ok || len(objects) != 1 {
		t.Fatalf("objects projection = %#v", projected["objects"])
	}
	if _, exists := objects[0]["url"]; exists {
		t.Fatal("projection must not expose model URL")
	}
	if _, exists := objects[0]["storageKey"]; exists {
		t.Fatal("projection must not expose storage key")
	}
	transform, ok := objects[0]["transform"].(map[string]any)
	if !ok || len(transform["position"].([]any)) != 3 {
		t.Fatalf("transform projection = %#v", objects[0]["transform"])
	}
}

func TestCloudAgentProjectProductionCanvasSources(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	canvas := model.CanvasProject{ID: "production", UserID: "user", PayloadJSON: `{
		"nodes":[
			{"id":"photo","type":"image","title":"普通构图","metadata":{"storageKey":"resource:still"}},
			{"id":"clip","type":"video","title":"预演","metadata":{"storageKey":"resource:movie"}},
			{"id":"depth","type":"image","metadata":{"storageKey":"resource:control"}},
			{"id":"script","type":"script","metadata":{"storyboard":{"rows":[{"id":"row","plotDescription":"门打开","continuityOut":"手握门把","imageNodeId":"photo"}]}}},
			{"id":"private","type":"text","title":"https://example.invalid/private"},
			{"id":"note","type":"text","metadata":{"content":"LONG_TEXT"}}
		],
		"previsScenes":[{
			"id":"room","title":"客厅","objects":[{"id":"actor","kind":"actor","name":"主演","url":"https://example.invalid/hidden","transform":{"position":[1,0,3]}}],
			"shots":[{"id":"take","name":"开门","duration":4.5,"fps":24,"cameraId":"cam","composition":{"imageNodeId":"photo","videoNodeId":"clip"},"depthNodeId":"depth"}],
			"cameras":[{"id":"cam","name":"主机位","transform":{"position":[4,2,1]}}]
		}]
	}`}
	canvas.PayloadJSON = strings.ReplaceAll(canvas.PayloadJSON, "LONG_TEXT", strings.Repeat("布景", 230))
	for _, row := range []any{
		&canvas,
		&model.Resource{ID: "still", UserID: "user", Status: model.ResourceStatusReady, MimeType: "image/png"},
		&model.Resource{ID: "movie", UserID: "user", Status: model.ResourceStatusReady, MimeType: "video/mp4"},
		&model.Resource{ID: "control", UserID: "user", Status: model.ResourceStatusReady, MimeType: "image/png"},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	scope := model.AgentProjectMemoryScope{UserID: canvas.UserID, OwnerKey: canvas.UserID, ProjectKind: "canvas", ProjectID: canvas.ID, CanvasID: canvas.ID}
	read := func(kind, id, facet string, src AgentMemorySource) agentMemoryResolution {
		t.Helper()
		res, err := s.resolveProductionMemory(scope, kind, id, facet, src)
		if err != nil || res.Version == "" || res.Adopted || strings.Contains(res.Value, "hidden") || utf8.RuneCountInString(res.Value) > agentMemoryEntryMaxRunes {
			t.Fatalf("read %s/%s: %+v %v", kind, id, res, err)
		}
		return res
	}
	shot := AgentMemorySource{Type: "previs", ID: "room", SubID: "take"}
	before := read("shot", "take", "reference", shot)
	if before.ResourceID != "still" || !strings.Contains(read("shot", "take", "continuity", shot).Value, "4.5") {
		t.Fatal("missing actual shot timing or composition")
	}
	shot.ResourceID = "movie"
	if read("shot", "take", "reference", shot).ResourceID != "movie" {
		t.Fatal("bound movie was not selected")
	}
	shot.ResourceID = "control"
	if _, err := s.resolveProductionMemory(scope, "shot", "take", "reference", shot); err == nil {
		t.Fatal("depth channel was used as ordinary composition")
	}
	shot.ResourceID = ""
	if !strings.Contains(read("character", "actor", "layout", AgentMemorySource{Type: "previs", ID: "room", VariantID: "actor"}).Value, "(1,0,3)") {
		t.Fatal("actor layout lost")
	}
	row := AgentMemorySource{Type: "canvas", ID: "script", SubID: "row"}
	if !strings.Contains(read("shot", "row", "continuity", row).Value, "手握门把") || read("shot", "row", "reference", row).ResourceID != "still" {
		t.Fatal("storyboard binding lost")
	}
	read("project", "note", "description", AgentMemorySource{Type: "canvas", ID: "note"})
	if _, err := s.resolveProductionMemory(scope, "project", "private", "description", AgentMemorySource{Type: "canvas", ID: "private"}); err == nil {
		t.Fatal("link entered memory")
	}
	batch := &productionMemoryCache{}
	cached := func(current model.AgentProjectMemoryScope) agentMemoryResolution {
		t.Helper()
		item, err := s.resolveProductionMemoryCached(current, "project", canvas.ID, "description", AgentMemorySource{Type: "canvas", ID: "photo"}, batch)
		if err != nil {
			t.Fatal(err)
		}
		return item
	}
	old := cached(scope)
	if err := db.Model(&canvas).Update("payload_json", strings.ReplaceAll(canvas.PayloadJSON, "普通构图", "新构图")).Error; err != nil {
		t.Fatal(err)
	}
	if old.Value != "普通构图" || cached(scope).Version != old.Version {
		t.Fatal("one read batch mixed two canvas snapshots")
	}
	branch := scope
	branch.BranchID = "new-branch"
	if cached(branch).Value != "新构图" || read("project", canvas.ID, "description", AgentMemorySource{Type: "canvas", ID: "photo"}).Value != "新构图" {
		t.Fatal("snapshot reused across branches or requests")
	}
	if read("shot", "take", "reference", shot).Version == before.Version {
		t.Fatal("a change on the same output node did not invalidate its binding")
	}
	for _, other := range []model.AgentProjectMemoryScope{
		{UserID: "other", OwnerKey: "other", ProjectKind: "canvas", ProjectID: canvas.ID, CanvasID: canvas.ID},
		{UserID: "user", OwnerKey: "t:one", ProjectKind: "canvas", ProjectID: canvas.ID, CanvasID: canvas.ID},
		{UserID: "user", OwnerKey: "user", ProjectKind: "project", ProjectID: "foreign", CanvasID: canvas.ID},
	} {
		if _, err := s.resolveProductionMemory(other, "shot", "take", "reference", shot); err == nil {
			t.Fatal("mismatched ownership accepted")
		}
	}
}

func TestCloudAgentProjectProductionDramaEvidence(t *testing.T) {
	s, db, page := cloudAgentDramaPageFixture(t)
	scope := model.AgentProjectMemoryScope{UserID: "user", OwnerKey: "user", ProjectKind: "drama", ProjectID: page.ProjectID}
	rev := int64(7)
	add := func(shot, topic, status string) string {
		t.Helper()
		f, err := s.WriteDramaStoryFact("user", page.ProjectID, "", DramaStoryFactRequest{
			EpisodeID: page.EpisodeID, ShotID: shot, Predicate: "audience", Topic: topic, Value: "已得知",
			StoryOrder: 1, Status: status, ExpectedEpisodeRevision: &rev,
		})
		if err != nil {
			t.Fatal(err)
		}
		return f.ID
	}
	first := add(page.ShotID, "钟声", "confirmed")
	later := add("next-shot", "门外来客", "confirmed")
	possible := add(page.ShotID, "尚待核对", "candidate")
	source := AgentMemorySource{Type: "drama", ID: page.EpisodeID, SubID: page.ShotID}
	read := func(fact string) (agentMemoryResolution, error) {
		source.VariantID = fact
		return s.resolveProductionMemory(scope, "shot", page.ShotID, "continuity", source)
	}
	if got, err := read(""); err != nil || !strings.Contains(got.Value, "钟声") || strings.Contains(got.Value, "门外来客") || strings.Contains(got.Value, "尚待核对") {
		t.Fatalf("unscoped summary: %+v %v", got, err)
	}
	if got, err := read(first); err != nil || !got.Adopted || got.Version == "" {
		t.Fatalf("confirmed fact: %+v %v", got, err)
	}
	for _, id := range []string{later, possible} {
		if _, err := read(id); err == nil {
			t.Fatal("candidate or future fact accepted")
		}
	}
	if err := db.Model(&model.DramaShot{}).Where("id = ?", page.ShotID).Update("dialogue", "新台词").Error; err != nil {
		t.Fatal(err)
	}
	if _, err := read(first); err == nil {
		t.Fatal("source change did not invalidate the confirmed fact")
	}
	cast := model.DramaCast{ID: "cast", ProjectID: page.ProjectID, Kind: "character", Name: "主演", ImageResourceID: "face", ImageStatus: model.DramaMediaReady}
	if err := db.Create(&cast).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.Resource{ID: "face", UserID: "user", Status: model.ResourceStatusReady, MimeType: "image/png"}).Error; err != nil {
		t.Fatal(err)
	}
	image := AgentMemorySource{Type: "drama", ID: cast.ID}
	candidate, err := s.resolveProductionMemory(scope, "character", cast.ID, "reference", image)
	if err != nil || candidate.Adopted || candidate.ResourceID != "face" {
		t.Fatalf("generated picture wrongly marked adopted: %+v %v", candidate, err)
	}
	if err := db.Model(&cast).Update("locked", true).Error; err != nil {
		t.Fatal(err)
	}
	locked, err := s.resolveProductionMemory(scope, "character", cast.ID, "reference", image)
	if err != nil || !locked.Adopted || locked.Version == candidate.Version {
		t.Fatalf("adoption not re-read: %+v %v", locked, err)
	}
}
