package workbench

import (
	"encoding/json"
	"errors"
	"testing"

	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
)

func TestWorkbenchFourMediaContractsAndSurfaceAdmission(t *testing.T) {
	s, db, _ := newWorkbenchTest(t)
	for _, record := range []any{
		&model.Resource{ID: "front-image", UserID: "user", Kind: "image", Status: model.ResourceStatusReady},
		&model.Resource{ID: "back-image", UserID: "user", Kind: "image", Status: model.ResourceStatusReady},
		&model.Resource{ID: "voice-audio", UserID: "user", Kind: "audio", Status: model.ResourceStatusReady, DurationMs: 1000},
		&model.WorkbenchTool{ID: "model-tool", Kind: KindModel, Enabled: true, Version: 1, CapabilityJSON: `{"surfaces":["workbench"],"capabilityRequirements":{"operation":"multiview_to_model"},"inputContract":{"promptRequired":false,"slots":[{"key":"front","name":"正面","mediaTypes":["image"],"role":"front","maxCount":1,"required":true,"minCount":1},{"key":"back","name":"背面","mediaTypes":["image"],"role":"back","maxCount":1,"required":true,"minCount":1}]}}`},
		&model.WorkbenchTool{ID: "video-general", Kind: KindVideo, Enabled: true, Version: 1, CapabilityJSON: `{"surfaces":["workbench"]}`},
		&model.WorkbenchTool{ID: "video-commerce", Kind: KindVideo, Enabled: true, Version: 1, CapabilityJSON: `{"surfaces":["ecommerce_video"]}`},
	} {
		if err := db.Create(record).Error; err != nil {
			t.Fatal(err)
		}
	}
	request := TaskInput{Kind: KindModel, ToolID: "model-tool", Parameters: map[string]any{"modelOperation": "multiview_to_model", "modelParameters": map[string]any{"texture": true}}, References: []TaskReference{{ResourceID: "front-image", Kind: "image", SlotKey: "front"}, {ResourceID: "back-image", Kind: "image", SlotKey: "back"}}}
	resolved, err := s.ResolveInput("user", request)
	if err != nil {
		t.Fatal(err)
	}
	if resolved.TaskType != "canvas_model" || resolved.Input["operation"] != "multiview_to_model" {
		t.Fatalf("model projection=%+v", resolved)
	}
	refs := resolved.Input["referenceImages"].([]map[string]any)
	if refs[0]["role"] != "front" || refs[1]["role"] != "back" {
		t.Fatalf("roles=%+v", refs)
	}
	request.References[0].Role = "left"
	if _, err := s.ResolveInput("user", request); err == nil {
		t.Fatal("mismatched slot role admitted")
	}
	for _, test := range []TaskInput{
		{Kind: KindVideo, ToolID: "video-general", EcommerceProjectID: "commerce", Prompt: "test"},
		{Kind: KindVideo, ToolID: "video-commerce", Prompt: "test"},
	} {
		if _, err := s.ResolveInput("user", test); err == nil {
			t.Fatal("cross-surface submission admitted")
		}
	}
	for _, test := range []TaskInput{
		{Kind: KindVideo, ToolID: "video-general", Prompt: "test"},
		{Kind: KindVideo, ToolID: "video-commerce", EcommerceProjectID: "commerce", Prompt: "test"},
		{Kind: KindAudio, Prompt: "hello", Parameters: map[string]any{"audioMode": "unified_edit", "audioParameters": map[string]any{"voice_id": "voice-1"}}, References: []TaskReference{{ResourceID: "voice-audio", Kind: "audio"}}},
	} {
		if _, err := s.ResolveInput("user", test); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := normalizeTaskParameters(KindModel, map[string]any{"modelOperation": "unknown"}); err == nil {
		t.Fatal("invalid model operation admitted")
	}
	if _, err := normalizeTaskParameters(KindAudio, map[string]any{"audioParameters": map[string]any{"apiKey": "forbidden"}}); err == nil {
		t.Fatal("sensitive audio parameters admitted")
	}
}

func TestWorkbenchTemplatePureContract(t *testing.T) {
	fields := []TemplateField{{Key: "台词", Label: "台词", Type: "text", Required: true}, {Key: "计数", Label: "计数", Type: "number", Required: true}, {Key: "配乐", Label: "配乐", Type: "boolean", Required: true}, {Key: "人物", Label: "人物", Type: "media", SlotKey: "person", Required: true}, {Key: "备注", Label: "备注", Type: "text", Prefix: "备注：", Suffix: "。"}}
	preset := &model.WorkbenchPreset{PromptTemplate: "{{台词}}|{{计数}}|{{配乐}}|{{人物}}|{{备注}}"}
	checked, err := normalizeTemplateFields(fields, preset.PromptTemplate)
	if err != nil {
		t.Fatal(err)
	}
	refs := []TaskReference{{Kind: "image", SlotKey: "other"}, {Kind: "image", SlotKey: "person"}, {Kind: "audio", SlotKey: "person"}}
	values := map[string]any{"台词": "保留{{计数}}", "计数": 0, "配乐": false}
	compiled, normalized, err := compileTemplate(preset, checked, "template", values, refs, "untrusted")
	if err != nil || compiled != "保留{{计数}}|0|否|@图片2、@音频1|" || normalized["配乐"] != false {
		t.Fatalf("compiled=%q values=%+v err=%v", compiled, normalized, err)
	}
	compiled, _, err = compileTemplate(preset, checked, "free", nil, refs, "自由正文")
	if err != nil || compiled != "自由正文" {
		t.Fatalf("free mode=%q err=%v", compiled, err)
	}
	for _, content := range []string{"{{台词}} {{未知}}", "{{ 台词 }}", "{{台词}} {{"} {
		if _, err := normalizeTemplateFields(fields[:1], content); err == nil {
			t.Fatalf("invalid template accepted: %q", content)
		}
	}
	if _, _, err := compileTemplate(preset, checked, "template", values, nil, ""); err == nil {
		t.Fatal("required media missing")
	}
	if _, _, err := compileTemplate(preset, checked, "free", map[string]any{"unknown": "x"}, refs, "free"); err == nil {
		t.Fatal("unknown values accepted")
	}
}

func TestWorkbenchTemplateCompilationAndSnapshots(t *testing.T) {
	s, db, _ := newWorkbenchTest(t)
	tool := model.WorkbenchTool{ID: "tool", Kind: KindVideo, Name: "口播", Enabled: true, Version: 3, CapabilityJSON: `{"inputContract":{"slots":[{"key":"person","name":"人物","mediaTypes":["image","audio"],"maxCount":3}]}}`}
	fields := []TemplateField{
		{Key: "台词", Label: "台词", Type: "textarea", Required: true},
		{Key: "数量", Label: "数量", Type: "number", Required: true},
		{Key: "配乐", Label: "配乐", Type: "boolean", Required: true, TrueText: "有配乐", FalseText: "无配乐"},
		{Key: "情绪", Label: "情绪", Type: "multiselect", Options: []TemplateOption{{Label: "开心", Value: "happy"}, {Label: "平静", Value: "calm"}}},
		{Key: "人物", Label: "人物", Type: "media", SlotKey: "person", Required: true},
		{Key: "补充", Label: "补充", Type: "text", Prefix: "补充：", Suffix: "。"},
	}
	encoded, _ := json.Marshal(fields)
	preset := model.WorkbenchPreset{ID: "preset", ToolID: "tool", Name: "模板", Enabled: true, Version: 5, PromptTemplate: "{{台词}}|{{数量}}|{{配乐}}|{{情绪}}|{{人物}}|{{补充}}", FieldsJSON: string(encoded)}
	for _, record := range []any{&tool, &preset, &model.Resource{ID: "image", UserID: "user", Kind: "image", Status: model.ResourceStatusReady}, &model.Resource{ID: "audio", UserID: "user", Kind: "audio", Status: model.ResourceStatusReady}} {
		if err := db.Create(record).Error; err != nil {
			t.Fatal(err)
		}
	}
	request := TaskInput{Kind: KindVideo, ToolID: "tool", PresetID: "preset", ToolVersion: 3, PresetVersion: 5, TemplateMode: "template", Prompt: "forged client prompt", Model: "video", ChannelID: "channel", TemplateValues: map[string]any{"台词": "{{数量}}原样台词", "数量": 0, "配乐": false, "情绪": []string{"calm", "happy"}}, References: []TaskReference{{ResourceID: "image", Kind: "image", SlotKey: "person"}, {ResourceID: "audio", Kind: "audio", SlotKey: "person"}}}
	resolved, err := s.ResolveTask("user", request)
	if err != nil {
		t.Fatal(err)
	}
	want := "{{数量}}原样台词|0|无配乐|calm、happy|@图片1、@音频1|"
	if resolved.Prompt != want {
		t.Fatalf("prompt=%q want=%q", resolved.Prompt, want)
	}
	snapshot := resolved.Input["metadata"].(map[string]any)["workbench"].(map[string]any)
	if snapshot["renderedPrompt"] != want || snapshot["templatePrompt"] != preset.PromptTemplate || len(snapshot["templateFields"].([]TemplateField)) != len(fields) {
		t.Fatalf("snapshot=%+v", snapshot)
	}
	for _, tc := range []struct {
		name     string
		change   func(*TaskInput)
		conflict bool
	}{
		{"old version", func(req *TaskInput) { req.PresetVersion = 4 }, true},
		{"missing version", func(req *TaskInput) { req.ToolVersion = 0 }, true},
		{"unknown mode", func(req *TaskInput) { req.TemplateMode = "script" }, false},
		{"missing required", func(req *TaskInput) { req.TemplateValues = map[string]any{} }, false},
		{"unknown value", func(req *TaskInput) { req.TemplateValues = map[string]any{"unknown": "x"} }, false},
		{"invalid number", func(req *TaskInput) { req.TemplateValues = map[string]any{"数量": "0"} }, false},
		{"missing media", func(req *TaskInput) { req.References = nil }, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			changed := request
			tc.change(&changed)
			_, err := s.ResolveTask("user", changed)
			if err == nil {
				t.Fatal("invalid request accepted")
			}
			if tc.conflict {
				var appErr *kernel.AppError
				if !errors.As(err, &appErr) || appErr.Status != 409 {
					t.Fatalf("expected 409, got %v", err)
				}
			}
		})
	}
	request.TemplateMode, request.Prompt, request.TemplateValues = "free", "自由修改后的正文", nil
	resolved, err = s.ResolveTask("user", request)
	if err != nil || resolved.Prompt != request.Prompt {
		t.Fatalf("free mode=%+v error=%v", resolved, err)
	}
	if err := db.Model(&model.WorkbenchTool{}).Where("id = ?", tool.ID).Update("capability_json", `{"inputContract":{"slots":[]}}`).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := s.ResolveTask("user", request); err == nil {
		t.Fatal("stale media slot must be rejected even in free mode")
	}
}

func TestResolveVideoTaskOperationUsesReferenceRoles(t *testing.T) {
	s, db, _ := newWorkbenchTest(t)
	for _, resource := range []model.Resource{
		{ID: "first", UserID: "user", Kind: "image", Status: model.ResourceStatusReady},
		{ID: "last", UserID: "user", Kind: "image", Status: model.ResourceStatusReady},
		{ID: "reference", UserID: "user", Kind: "image", Status: model.ResourceStatusReady},
		{ID: "video", UserID: "user", Kind: "video", Status: model.ResourceStatusReady},
		{ID: "audio", UserID: "user", Kind: "audio", Status: model.ResourceStatusReady},
	} {
		if err := db.Create(&resource).Error; err != nil {
			t.Fatal(err)
		}
	}
	first := TaskReference{ResourceID: "first", Kind: "image", Role: "first_frame"}
	last := TaskReference{ResourceID: "last", Kind: "image", Role: "last_frame"}
	reference := TaskReference{ResourceID: "reference", Kind: "image", Role: "reference"}
	video := TaskReference{ResourceID: "video", Kind: "video"}
	audio := TaskReference{ResourceID: "audio", Kind: "audio"}
	for _, tc := range []struct {
		name string
		refs []TaskReference
		want string
	}{
		{name: "text", want: "text_to_video"},
		{name: "first frame", refs: []TaskReference{first}, want: "image_to_video"},
		{name: "last frame", refs: []TaskReference{last}, want: "image_to_video"},
		{name: "frames in reverse order", refs: []TaskReference{last, first}, want: "image_to_video"},
		{name: "reference image", refs: []TaskReference{reference}, want: "reference_to_video"},
		{name: "unlabelled image", refs: []TaskReference{{ResourceID: "reference", Kind: "image"}}, want: "reference_to_video"},
		{name: "frame and reference", refs: []TaskReference{first, reference}, want: "reference_to_video"},
		{name: "video", refs: []TaskReference{video}, want: "reference_to_video"},
		{name: "audio", refs: []TaskReference{audio}, want: "audio_to_video"},
		{name: "frame with audio", refs: []TaskReference{first, audio}, want: "image_to_video"},
		{name: "reference with audio", refs: []TaskReference{reference, audio}, want: "reference_to_video"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			resolved, err := s.ResolveTask("user", TaskInput{Kind: KindVideo, Prompt: "Animate the subject", Model: "video-model", ChannelID: "channel", References: tc.refs})
			if err != nil {
				t.Fatal(err)
			}
			if resolved.Operation != tc.want {
				t.Fatalf("operation = %q, want %q", resolved.Operation, tc.want)
			}
			metadata := resolved.Input["metadata"].(map[string]any)
			if metadata["videoEditOperation"] != tc.want {
				t.Fatalf("provider operation = %v, want %q", metadata["videoEditOperation"], tc.want)
			}
			for _, ref := range tc.refs {
				key := map[string]string{"first_frame": "videoStartFrameNodeId", "last_frame": "videoEndFrameNodeId"}[ref.Role]
				if key != "" && metadata[key] != ref.ResourceID {
					t.Fatalf("%s = %v, want %q", key, metadata[key], ref.ResourceID)
				}
			}
		})
	}
}

func TestValidateTaskCapabilitiesInputContract(t *testing.T) {
	capability := map[string]any{
		"referenceKinds": []any{"image", "video"},
		"inputContract": map[string]any{
			"promptRequired": false,
			"slots": []any{
				map[string]any{
					"key":        "subject",
					"name":       "Subject",
					"mediaTypes": []any{"image"},
					"minCount":   float64(1),
					"maxCount":   float64(2),
					"required":   true,
				},
			},
		},
	}

	tests := []struct {
		name string
		refs []TaskReference
		want bool
	}{
		{name: "valid slot reference", refs: []TaskReference{{ResourceID: "image-1", Kind: "image", SlotKey: "subject"}}, want: true},
		{name: "missing required slot", want: false},
		{name: "unknown slot", refs: []TaskReference{{ResourceID: "image-1", Kind: "image", SlotKey: "unknown"}}, want: false},
		{name: "media type mismatch", refs: []TaskReference{{ResourceID: "video-1", Kind: "video", SlotKey: "subject"}}, want: false},
		{name: "slot count exceeded", refs: []TaskReference{{ResourceID: "image-1", Kind: "image", SlotKey: "subject"}, {ResourceID: "image-2", Kind: "image", SlotKey: "subject"}, {ResourceID: "image-3", Kind: "image", SlotKey: "subject"}}, want: false},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			err := validateTaskCapabilities(KindVideo, capability, test.refs)
			if (err == nil) != test.want {
				t.Fatalf("validateTaskCapabilities() error = %v, want success = %t", err, test.want)
			}
		})
	}
}

func TestValidateTaskCapabilitiesLegacyWithoutSlots(t *testing.T) {
	capability := map[string]any{"referenceKinds": []any{"image"}}
	refs := []TaskReference{{ResourceID: "image-1", Kind: "image"}}
	if err := validateTaskCapabilities(KindImage, capability, refs); err != nil {
		t.Fatalf("legacy reference without slot was rejected: %v", err)
	}
}

func TestToolRequiresPromptDefaultsAndOverride(t *testing.T) {
	legacy := &model.WorkbenchTool{CapabilityJSON: `{}`}
	if !toolRequiresPrompt(legacy) {
		t.Fatal("legacy tool must keep requiring a prompt")
	}
	optionalPrompt := &model.WorkbenchTool{CapabilityJSON: `{"inputContract":{"promptRequired":false}}`}
	if toolRequiresPrompt(optionalPrompt) {
		t.Fatal("tool configured for optional prompts must allow an empty prompt")
	}
}
