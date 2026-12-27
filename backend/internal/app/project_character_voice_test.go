package app

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
)

func TestIsSupportedVoiceSampleMimeType(t *testing.T) {
	for _, mime := range []string{
		"audio/mpeg", "audio/mp3", "audio/x-mpeg", " AUDIO/MPEG ",
		"audio/wav", "audio/x-wav", "audio/wave", "audio/vnd.wave", "audio/x-pn-wav",
		"audio/mp4", "audio/x-m4a", "audio/m4a", "audio/aac", "audio/aacp",
		"audio/flac", "audio/x-flac", "audio/ogg", "application/ogg", "audio/opus", "audio/webm",
		"audio/ogg; codecs=opus", "audio/webm;codecs=opus",
	} {
		if !isSupportedVoiceSampleMimeType(mime) {
			t.Fatalf("isSupportedVoiceSampleMimeType(%q) = false, want true", mime)
		}
	}
	for _, mime := range []string{"audio/aiff", "audio/amr", "audio/x-ms-wma", "video/mp4", "application/octet-stream", ""} {
		if isSupportedVoiceSampleMimeType(mime) {
			t.Fatalf("isSupportedVoiceSampleMimeType(%q) = true, want false", mime)
		}
	}
}

func TestBindProjectCharacterVoiceWithSampleResource(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:"+newID()+"?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(
		&model.Project{}, &model.Asset{}, &model.AssetVersion{}, &model.AssetRepresentation{}, &model.ProjectAssetLink{},
		&model.CharacterVoiceBinding{}, &model.VoiceProfile{}, &model.Resource{}, &model.Shot{}, &model.ShotAssetReference{},
	); err != nil {
		t.Fatal(err)
	}

	now := time.Now()
	project := model.Project{ID: "project-voice", UserID: "user-voice", Name: "声音绑定测试", Status: model.ProjectStatusActive, Revision: 1, CreatedAt: now, UpdatedAt: now}
	asset := model.Asset{ID: "character-voice", UserID: project.UserID, Kind: "entity", Category: model.AssetCategoryCharacter, Status: model.AssetVersionStatusConfirmed, PrimaryVersionID: "character-voice-v1", Title: "张振天"}
	asset.PayloadJSON = `{"id":"character-voice","kind":"entity","category":"character","status":"confirmed","primaryVersionId":"character-voice-v1","title":"张振天","data":{"definition":{}}}`
	version := model.AssetVersion{ID: asset.PrimaryVersionID, AssetID: asset.ID, Version: 1, Status: model.AssetVersionStatusConfirmed, DefinitionJSON: `{}`,
		CreatedAt: now, UpdatedAt: now}
	link := model.ProjectAssetLink{ID: "project-character-voice-link", ProjectID: project.ID, AssetID: asset.ID, CreatedAt: now}
	resource := model.Resource{ID: "voice-sample", UserID: project.UserID, Kind: "audio", Status: model.ResourceStatusReady, MimeType: "audio/wav", ObjectKey: "voice-sample.wav", CreatedAt: now, UpdatedAt: now}
	for _, value := range []any{&project, &asset, &version, &link, &resource} {
		if err := db.Create(value).Error; err != nil {
			t.Fatal(err)
		}
	}

	result, err := (&Service{repo: repository.New(db)}).BindProjectCharacterVoice(project.UserID, project.ID, asset.ID, BindCharacterVoiceRequest{SampleResourceID: resource.ID, VoiceName: "张振天原声"})
	if err != nil {
		t.Fatal(err)
	}
	if result.Character.Voice == nil || result.Character.Voice.Profile.SampleResourceID != resource.ID {
		t.Fatalf("voice binding = %+v, want sample resource %q", result.Character, resource.ID)
	}
}

func TestMCPPersonaConsentAndVersion(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:"+newID()+"?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sql, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sql.Close() })
	if err := db.AutoMigrate(&model.Resource{}, &model.CreativeRecord{}, &model.CreativeRevision{}); err != nil {
		t.Fatal(err)
	}
	svc := &Service{repo: repository.New(db)}
	const owner = "persona-owner"
	for _, r := range []model.Resource{
		{ID: "look", UserID: owner, Kind: "image", Status: model.ResourceStatusReady},
		{ID: "motion", UserID: owner, Kind: "video", Status: model.ResourceStatusReady},
		{ID: "voice", UserID: owner, Kind: "audio", DurationMs: 5001, Status: model.ResourceStatusReady},
		{ID: "foreign", UserID: "other", Kind: "audio", Status: model.ResourceStatusReady},
	} {
		if err := db.Create(&r).Error; err != nil {
			t.Fatal(err)
		}
	}
	profile := map[string]any{
		"outfits":         []any{map[string]any{"name": "雨衣", "imageResourceId": "look"}},
		"imageResourceId": "look", "motionResourceId": "motion", "sampleResourceId": "voice", "speed": 1.25,
	}
	args := map[string]any{"name": "林一", "profile": profile}
	spec, err := svc.describePersonaWork(t.Context(), owner, "persona_save", args)
	if err != nil || !spec.PersonConsent || spec.Direct {
		t.Fatalf("missing confirmation: %+v, %v", spec, err)
	}
	again, err := svc.describePersonaWork(t.Context(), owner, "persona_save", args)
	if err != nil || spec.Fingerprint == "" || spec.Fingerprint != again.Fingerprint {
		t.Fatalf("unstable approval: %v", err)
	}
	if err := db.Model(&model.Resource{}).Where("id = ?", "look").Update("size", 1024).Error; err != nil {
		t.Fatal(err)
	}
	changed, err := svc.describePersonaWork(t.Context(), owner, "persona_save", args)
	if err != nil || changed.Fingerprint == spec.Fingerprint {
		t.Fatalf("approval ignored changed image: %v", err)
	}
	pending := &model.MCPWorkAction{UserID: owner, ToolName: "persona_save", Status: "pending", Fingerprint: spec.Fingerprint}
	if _, err := svc.executePersonaWork(t.Context(), pending, args); err == nil {
		t.Fatal("pending work executed")
	}
	for key, value := range map[string]any{"consent": true, "audioConsent": true, "motionResourceId": "voice", "sampleResourceId": "foreign", "imageResourceId": "missing"} {
		old := profile[key]
		profile[key] = value
		if _, err := svc.describePersonaWork(t.Context(), owner, "persona_save", args); err == nil {
			t.Fatalf("invalid %s accepted", key)
		}
		if old == nil {
			delete(profile, key)
		} else {
			profile[key] = old
		}
	}
	person, err := svc.mcpPersonaDraft(t.Context(), owner, "persona_save", args)
	if err != nil || person.Consent || person.Speed != "1.25" {
		t.Fatalf("unexpected draft: %+v, %v", person, err)
	}
	// 模拟已在网页确认并保存的第二版，不能用旧版本或其他账号发起新制作。
	person.Consent = true
	raw, err := json.Marshal(person.mcpPersonaData)
	if err != nil {
		t.Fatal(err)
	}
	row := model.CreativeRecord{ID: "person", UserID: owner, Kind: "persona", Version: 2}
	revision := model.CreativeRevision{RecordID: row.ID, UserID: owner, Name: person.Name, Version: 2, DataJSON: string(raw)}
	if err := db.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&revision).Error; err != nil {
		t.Fatal(err)
	}
	ref := map[string]any{"personaId": row.ID, "version": float64(2)}
	got, err := svc.mcpPersonaCurrent(t.Context(), owner, ref)
	if err != nil || got.ImageID != "look" || got.Version != 2 {
		t.Fatalf("read persona: %+v, %v", got, err)
	}
	if _, err := svc.mcpPersonaCurrent(t.Context(), "other", ref); err == nil {
		t.Fatal("foreign persona visible")
	}
	ref["version"] = float64(1)
	if _, err := svc.mcpPersonaCurrent(t.Context(), owner, ref); err == nil {
		t.Fatal("stale version accepted")
	}

	plan := &mcpPersonaPlan{Person: got, Format: "drive", Model: "channel::video"}
	video := &VideoCapabilityConfig{References: VideoReferenceConfig{MaxAudios: 1}, Duration: VideoDurationConfig{Selection: "enum", Values: []int{10, 5, 8}}}
	drive := map[string]any{"tracks": []any{map[string]any{"audioResourceId": "voice"}}}
	if err := svc.mcpPersonaDrive(t.Context(), owner, plan, video, drive); err != nil {
		t.Fatal(err)
	}
	if len(plan.Segments) != 1 || plan.Segments[0].RequestedSeconds != "8" || plan.AudioConsent {
		t.Fatalf("incorrect drive preview: %+v", plan)
	}
	input, err := plan.record()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := creativeResourceIDs(input); err != nil {
		t.Fatal(err)
	}
	var snapshot mcpPersonaPlan
	if json.Unmarshal(input.Data, &snapshot) != nil || !snapshot.AudioConsent || snapshot.Person.Version != 2 || len(snapshot.Segments) != 1 || snapshot.Segments[0].AudioID != "voice" {
		t.Fatal("wrong performance snapshot")
	}
}

func TestMCPPersonaCharacterAndVoiceSelection(t *testing.T) {
	person := mcpPersona{}
	person.importCharacter(CharacterAssetSummary{Asset: ProjectAssetSummary{ID: "actor", Title: "小晴"}, Character: CharacterCardSummary{
		VersionID: "v2", Definition: map[string]any{"role": "侦探", "outfits": []any{
			map[string]any{"resourceId": "not-in-version", "name": "旧版"},
			map[string]any{"resourceId": "portrait", "name": "外套", "clothing": "白色"},
		}},
		Representations: []CharacterRepresentationSummary{{ResourceID: "portrait", MediaType: "image", Role: "primary"}},
		Voice:           &CharacterVoiceSummary{Profile: VoiceProfileSummary{Language: "普通话", SampleResourceID: "sample"}, Instructions: "轻声"},
	}})
	if person.CharacterVersionID != "v2" || person.SampleID != "sample" || person.VoiceID != "" || person.Consent || !person.requiresConsent() || len(person.Outfits) != 1 || person.ImageID != "portrait" {
		t.Fatalf("wrong imported profile: %+v", person)
	}
	view := mcpPersonaVoiceView{Model: "speech", Managed: true, System: map[string]string{"preset": "预设"}, Profiles: []mcpPersonaVoice{{ID: "profile:mine"}}}
	person.VoiceModel, person.VoiceID = view.Model, "profile:mine"
	if err := view.check(person); err != nil {
		t.Fatal(err)
	}
	view.Profiles = nil
	person.PresetVoice = "preset"
	if err := view.check(person); err == nil {
		t.Fatal("missing profile silently replaced")
	}
	person.VoiceID, person.PresetVoice = "", "retired"
	if err := view.check(person); err == nil {
		t.Fatal("retired preset silently replaced")
	}
	person.PresetVoice, person.VoiceModel = "preset", "old-model"
	if err := view.check(person); err == nil {
		t.Fatal("stale voice model accepted")
	}
	person.VoiceModel, person.VoiceID, person.PresetVoice = view.Model, "manual-123", ""
	if err := view.check(person); err == nil {
		t.Fatal("managed channel accepted an arbitrary voice")
	}
	view.Managed = false
	if err := view.check(person); err != nil {
		t.Fatal(err)
	}
}

func TestMCPPersonaSegmentsAndFormats(t *testing.T) {
	p := mcpPersonaPlan{Format: "speak", Seconds: "2", Person: mcpPersona{Name: "小晴"}}
	if err := p.split("你好，今天出发。归来再会。\n\n第三段", true); err != nil {
		t.Fatal(err)
	}
	if len(p.Segments) != 3 || p.Segments[0].Text != "你好，今天出发。" || p.Segments[2].Text != "第三段" {
		t.Fatalf("unexpected speech segments: %+v", p.Segments)
	}
	for format, want := range map[string]string{"image": "单人定妆照", "act": "结束自然停稳", "silent": "无对白", "speak": "台词：原句", "drive": "不添加台词", "audio": "原句"} {
		p.Format = format
		prompt := p.brief("原句")
		if !strings.Contains(prompt, want) || (format == "audio" && prompt != "原句") || (format == "drive" && strings.Contains(prompt, "原句")) {
			t.Errorf("%s: %s", format, prompt)
		}
	}
	span := VideoDurationConfig{Selection: "range", Min: 3, Max: 10, Step: 2}
	for ms, want := range map[int64]int{1: 3, 3000: 3, 3001: 5, 9000: 9, 9001: 0} {
		if got := mcpPersonaDriveSeconds(span, ms); got != want {
			t.Errorf("%d ms got %d, want %d", ms, got, want)
		}
	}
}
