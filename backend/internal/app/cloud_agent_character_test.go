package app

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
)

func seedCloudAgentCharacter(t *testing.T, db *gorm.DB, canvasID string) map[string]any {
	t.Helper()
	node := map[string]any{
		"id": "character-card", "type": "text", "title": "扶颦",
		"metadata": map[string]any{
			"workflowKind": "character", "characterAssetId": "character-asset",
			"characterVersionPolicy": "current", "characterDefinition": map[string]any{"appearance": "UNTRUSTED_METADATA"},
		},
	}
	for _, item := range []any{
		&model.Project{ID: "character-project", UserID: "user", Name: "短剧"},
		&model.Asset{ID: "character-asset", UserID: "user", Category: model.AssetCategoryCharacter, Kind: "entity", Title: "扶颦", Status: model.AssetVersionStatusConfirmed, PrimaryVersionID: "character-v2"},
		&model.ProjectAssetLink{ID: "character-link", ProjectID: "character-project", AssetID: "character-asset"},
		&model.AssetVersion{ID: "character-v1", AssetID: "character-asset", Version: 1, Status: model.AssetVersionStatusConfirmed, DefinitionJSON: `{"appearance":"第一版红衣"}`},
		&model.AssetVersion{ID: "character-v2", AssetID: "character-asset", Version: 2, Status: model.AssetVersionStatusConfirmed, DefinitionJSON: `{"role":"女主角","appearance":"三岁幼童，乌黑大眼睛","clothing":"黑红小裙","voiceTimbre":"稚嫩童声"}`},
		&model.AssetRepresentation{ID: "character-representation", AssetVersionID: "character-v2", ResourceID: "character-image", MediaType: "image", Role: "turnaround_sheet"},
		&model.Resource{ID: "character-image", UserID: "user", Kind: "image", Status: model.ResourceStatusReady, MimeType: "image/png", Size: 123, Width: 720, Height: 720},
		&model.VoiceProfile{ID: "character-voice", UserID: "user", Name: "扶颦声音", Provider: "openai_compatible", VoiceKey: "test-voice", Status: "active", Timbre: "稚嫩童声", CompatibleModelsJSON: `[]`},
		&model.CharacterVoiceBinding{ID: "character-voice-binding", AssetVersionID: "character-v2", VoiceProfileID: "character-voice", Instructions: "轻声说话"},
	} {
		if err := db.Create(item).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Model(&model.CanvasProject{}).Where("id = ?", canvasID).Update("project_id", "character-project").Error; err != nil {
		t.Fatal(err)
	}
	return node
}

func TestCloudAgentAudioCharacterUsesTextWithoutImage(t *testing.T) {
	service, db, _, _ := creationTestService(t)
	if err := db.Create(&model.CanvasProject{ID: "audio-canvas", UserID: "user", PayloadJSON: `{}`}).Error; err != nil {
		t.Fatal(err)
	}
	node := seedCloudAgentCharacter(t, db, "audio-canvas")
	ref, field, err := cloudAgentMediaReference(service.repo, "user", node, "audio")
	if err != nil {
		t.Fatal(err)
	}
	if field != "referenceCharacters" || stringValue(ref["storageKey"]) != "" {
		t.Fatalf("audio character leaked image: %s %#v", field, ref)
	}
	refs := map[string]any{field: []any{ref}, "referenceAudios": []any{map[string]any{"id": "voice"}}}
	if err := validateCloudAgentMediaReferences("audio", refs, "unified_edit", nil); err != nil {
		t.Fatal(err)
	}
	bindings := []cloudAgentAudioVoiceBinding{{CharacterNodeID: "character-card", AudioNodeID: "voice"}}
	if _, err := compileCloudAgentAudioVoiceBindings("台词", bindings, refs); err != nil {
		t.Fatal(err)
	}
	spec, err := cloudAgentGenerationSpec(cloudAgentMediaArgs{Mode: "audio", AudioMode: "unified_edit", ChannelID: "ch", ChannelModelKey: "audio", ReferenceNodeIDs: []string{"character-card", "voice"}}, refs, nil)
	if err != nil {
		t.Fatal(err)
	}
	if spec.ReferenceBindings[0].MediaType != "text" {
		t.Fatal("character must remain a text binding")
	}
}

func TestCloudAgentCharacterReadUsesAuthorizedAssetNotEmptyTextContent(t *testing.T) {
	service, db, _, _ := creationTestService(t)
	if err := db.Create(&model.CanvasProject{ID: "agent-canvas", UserID: "user", PayloadJSON: `{}`}).Error; err != nil {
		t.Fatal(err)
	}
	node := seedCloudAgentCharacter(t, db, "agent-canvas")
	doc := map[string]any{"nodes": []any{node}, "connections": []any{}}
	view, err := cloudAgentCanvasState(service.repo, "user", "agent-canvas", doc, 0, []string{"character-card"}, 0)
	if err != nil {
		t.Fatal(err)
	}
	character := view.(map[string]any)["nodes"].([]any)[0].(map[string]any)["character"].(map[string]any)
	definition := character["definition"].(map[string]any)
	if character["versionId"] != "character-v2" || character["visualStatus"] != "ready" || character["voiceStatus"] != "ready" || definition["appearance"] != "三岁幼童，乌黑大眼睛" {
		t.Fatalf("character read missed project asset: %#v", character)
	}
	if character["imageReference"].(map[string]any)["ready"] != true || character["audioReference"].(map[string]any)["ready"] != true {
		t.Fatalf("character media references are not ready: %#v", character)
	}
	representations := character["representations"].([]map[string]any)
	if len(representations) != 1 || representations[0]["resourceId"] != "character-image" {
		t.Fatalf("character representation details missing: %#v", representations)
	}
	encoded, _ := json.Marshal(view)
	if strings.Contains(string(encoded), "UNTRUSTED_METADATA") {
		t.Fatal("read exposed untrusted canvas metadata")
	}
	meta := node["metadata"].(map[string]any)
	meta["characterVersionPolicy"], meta["characterVersionId"] = "pinned", "character-v1"
	pinned, err := cloudAgentResolveCharacter(service.repo, "user", node)
	if err != nil || pinned.Card.VersionID != "character-v1" || pinned.Card.Definition["appearance"] != "第一版红衣" {
		t.Fatalf("pinned read = %#v, %v", pinned, err)
	}
	meta["characterVersionId"] = "foreign-v1"
	if err := db.Create(&model.AssetVersion{ID: "foreign-v1", AssetID: "other-asset", Version: 1, DefinitionJSON: `{}`}).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := cloudAgentResolveCharacter(service.repo, "user", node); err == nil {
		t.Fatal("cross-asset pinned version accepted")
	}
	meta["characterVersionPolicy"] = "current"
	if _, err := cloudAgentResolveCharacter(service.repo, "other-user", node); err == nil {
		t.Fatal("cross-user read accepted")
	}
}

func TestCloudAgentCharacterDraftUsesCanvasRolesAndProviderImageSlots(t *testing.T) {
	service, db, args := agentMediaFixture(t)
	node := seedCloudAgentCharacter(t, db, "agent-canvas")
	canvas, err := service.repo.CanvasProjectForUser("user", "agent-canvas")
	if err != nil {
		t.Fatal(err)
	}
	doc, err := creationDocument(canvas.PayloadJSON)
	if err != nil {
		t.Fatal(err)
	}
	doc["nodes"] = append(doc["nodes"].([]any), node)
	raw, _ := json.Marshal(doc)
	if err := db.Model(&model.CanvasProject{}).Where("id = ?", canvas.ID).Update("payload_json", string(raw)).Error; err != nil {
		t.Fatal(err)
	}
	args.ReferenceNodeIDs = []string{"character-card"}
	args.Prompt = "Keep the face and clothing consistent with @图片1."
	args.SnapshotHash = cloudAgentCanvasHash(doc)
	run, state := agentMediaRun(t, service, args, "request_approval")
	request, _, err := service.prepareCloudAgentMedia(run, &state, agentMediaCall(args))
	if err != nil {
		t.Fatal(err)
	}
	if err := service.advanceCloudAgentByID("user", run.ID); err != nil {
		t.Fatal(err)
	}
	stored, err := service.repo.CanvasProjectForUser("user", canvas.ID)
	if err != nil {
		t.Fatal(err)
	}
	storedDoc, _ := creationDocument(stored.PayloadJSON)
	nodes, _ := creationObjects(storedDoc["nodes"])
	metadata := nodes[args.NodeID]["metadata"].(map[string]any)
	if !strings.Contains(stringValue(metadata["composerContent"]), "@角色1") || strings.Contains(stringValue(metadata["composerContent"]), "@图片1") {
		t.Fatalf("character draft kept provider slot labels: %#v", metadata["composerContent"])
	}
	if !strings.Contains(request.Prompt, "@图片1") || strings.Contains(request.Prompt, "@角色1") {
		t.Fatalf("provider slot labels changed: %q", request.Prompt)
	}
	approveAgentMediaDraft(t, service, run.ID)
	storedRun, err := service.repo.CloudAgent("user", run.ID)
	if err != nil {
		t.Fatal(err)
	}
	approvedState, err := cloudAgentDecode(storedRun)
	if err != nil {
		t.Fatal(err)
	}
	task, err := service.repo.TaskForUser("user", approvedState.MediaTaskID)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(task.Prompt, "@图片1") || strings.Contains(task.Prompt, "@角色1") {
		t.Fatalf("approved task lost provider image slots: %q", task.Prompt)
	}
}

func TestCloudAgentCharacterReferenceUsesDefinitionAndTurnaround(t *testing.T) {
	service, db, args := agentMediaFixture(t)
	node := seedCloudAgentCharacter(t, db, "agent-canvas")
	canvas, err := service.repo.CanvasProjectForUser("user", "agent-canvas")
	if err != nil {
		t.Fatal(err)
	}
	doc, err := creationDocument(canvas.PayloadJSON)
	if err != nil {
		t.Fatal(err)
	}
	doc["nodes"] = append(doc["nodes"].([]any), node)
	raw, _ := json.Marshal(doc)
	if err := db.Model(&model.CanvasProject{}).Where("id = ?", canvas.ID).Update("payload_json", string(raw)).Error; err != nil {
		t.Fatal(err)
	}
	args.ReferenceNodeIDs = []string{"character-card"}
	args.SnapshotHash = cloudAgentCanvasHash(doc)
	run, state := agentMediaRun(t, service, args, "request_approval")
	request, plan, err := service.prepareCloudAgentMedia(run, &state, agentMediaCall(args))
	if err != nil {
		t.Fatal(err)
	}
	images := creationMaps(request.Input["referenceImages"])
	if len(images) != 1 || images[0]["storageKey"] != "resource:character-image" || images[0]["id"] != "character-card" {
		t.Fatalf("missing real image reference: %#v", images)
	}
	if !strings.Contains(request.Prompt, "三岁幼童，乌黑大眼睛") || strings.Contains(request.Prompt, "UNTRUSTED_METADATA") || plan.Args.CharacterVersions["character-card"] != "character-v2" {
		t.Fatalf("missing real character definition or version: %q %#v", request.Prompt, plan.Args.CharacterVersions)
	}
	if intent, err := service.cloudAgentModelIntent("user", canvas.ID, `{"mode":"video","referenceNodeIds":["character-card"]}`); err != nil || intent == nil {
		t.Fatalf("model list did not recognize character image: %#v, %v", intent, err)
	}
	textOnly := args
	textOnly.ReferenceNodeIDs = nil
	textOnly.SourceNodeID = "character-card"
	textRequest, _, err := service.prepareCloudAgentMedia(run, &state, agentMediaCall(textOnly))
	if err != nil || !strings.Contains(textRequest.Prompt, "三岁幼童，乌黑大眼睛") || len(creationMaps(textRequest.Input["referenceImages"])) != 0 {
		t.Fatalf("text-only character reference = %q, %v", textRequest.Prompt, err)
	}
	prepared := &cloudAgentPreparedMedia{Version: 1, Hash: "test", DependencyHash: "", CharacterVersions: plan.Args.CharacterVersions, Quote: cloudAgentMediaQuote{ExpiresAt: time.Now().Add(time.Minute)}}
	prepared.DependencyHash, err = cloudAgentMediaDependencyHash(doc, plan.Args)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Asset{}).Where("id = ?", "character-asset").Update("primary_version_id", "character-v1").Error; err != nil {
		t.Fatal(err)
	}
	if err := validateCloudAgentPreparedAdmission(service.repo, "user", prepared, &model.Task{ProjectID: canvas.ID}, nil, doc, plan.Args); err == nil || !strings.Contains(err.Error(), "角色卡版本已变化") {
		t.Fatalf("approved character version drift not rejected: %v", err)
	}
}

func TestCloudAgentCharacterCardIsRegisteredCapability(t *testing.T) {
	node := map[string]any{"id": "hero", "type": "text", "title": "扶颦", "metadata": map[string]any{"workflowKind": "character", "characterAssetId": "character-asset"}}
	descriptor, ok := cloudAgentNodeCapabilityForNode(node)
	if !ok || descriptor.Type != "character" || descriptor.InputKind != "character" || !descriptor.Connection.CanReference {
		t.Fatalf("character node did not resolve to character capability: %#v, %v", descriptor, ok)
	}
	if plain, _ := cloudAgentNodeCapabilityForNode(map[string]any{"id": "note", "type": "text"}); plain.Type != "text" {
		t.Fatalf("plain text node resolved to %q", plain.Type)
	}
	if _, creatable := cloudAgentNodeCapabilityForType("character"); creatable {
		t.Fatal("character variant must not be resolvable as a creatable node type")
	}
	if err := validateCreationOps([]CreationCanvasOp{{Type: "add_node", ID: "new", NodeType: "character"}}); err == nil {
		t.Fatal("agent must not create character cards from nothing")
	}

	nodes := []map[string]any{node, {"id": "video", "type": "video"}, {"id": "image", "type": "image"}, {"id": "audio", "type": "audio"}, {"id": "note", "type": "text"}}
	for _, target := range []string{"video", "image", "audio"} {
		if err := validateCloudAgentConnection(nodes, "hero", target); err != nil {
			t.Fatalf("character card cannot feed %s: %v", target, err)
		}
	}
	if err := validateCloudAgentConnection(nodes, "hero", "note"); err == nil {
		t.Fatal("character card connected to a non-generation text node")
	}
	// 角色卡设定只随角色资产版本变化，Agent 不能把节点正文或标题当成角色设定改写。
	if err := descriptor.ValidatePatch(map[string]any{"content": "改写设定"}); err == nil {
		t.Fatal("character card accepted content patch")
	}
	if err := descriptor.ValidatePatch(map[string]any{"x": 10.0, "y": 20.0}); err != nil {
		t.Fatalf("character card cannot move: %v", err)
	}

	guide := cloudAgentCapabilityGuide()
	if !strings.Contains(guide, "角色卡（character）") || !strings.Contains(guide, "workflowKind=character") {
		t.Fatalf("capability guide does not introduce character cards: %s", guide)
	}
	view, err := cloudAgentCanvasState(nil, "user", "agent-canvas", map[string]any{"nodes": []any{node}, "connections": []any{}}, 0, nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	item := view.(map[string]any)["nodes"].([]any)[0].(map[string]any)
	if item["kind"] != "character" || item["agentSupported"] == false {
		t.Fatalf("canvas read does not expose character kind: %#v", item)
	}
}

func TestCloudAgentProjectCreativePersona(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	for _, id := range []string{"look", "angle", "candidate"} {
		if err := db.Create(&model.Resource{ID: id, UserID: "user", Kind: "image", Status: model.ResourceStatusReady, MimeType: "image/png"}).Error; err != nil {
			t.Fatal(err)
		}
	}
	record, err := s.SaveCreativeRecord("user", "", CreativeRecordInput{Kind: "persona", Name: "阿云", Data: json.RawMessage(`{
		"source":"authorized","consent":true,"identityLocked":true,"voiceInstructions":"语调轻柔",
		"appearance":"左眉尾有痣","imageResourceId":"look","outfits":[
			{"id":"one","name":"常服","imageResourceId":"look","clothing":"蓝衫","hairstyle":"盘发","useAngles":true,"sideResourceId":"angle"},
			{"id":"two","name":"夜行","imageResourceId":"candidate","clothing":"黑衣"}]}`)})
	if err != nil {
		t.Fatal(err)
	}
	scope := model.AgentProjectMemoryScope{UserID: "user", OwnerKey: "user", ProjectKind: "project", ProjectID: "film"}
	src := AgentMemorySource{Type: "persona", ID: record.ID}
	resolve := func(facet string, input AgentMemorySource) (agentMemoryResolution, error) {
		return s.resolveCreativeMemory(scope, "character", "hero", facet, input)
	}
	first, err := resolve("hair", src)
	if err != nil || !first.Adopted || first.Value != "盘发" || first.ResourceID != "look" {
		t.Fatalf("primary outfit %+v %v", first, err)
	}
	memory := &model.AgentProjectMemory{AgentProjectMemoryScope: scope, SubjectKind: "character", SubjectID: "hero", Facet: "hair"}
	evidence, text, err := s.resolveProjectMemory(memory, src)
	if err != nil || evidence.Signature == "" || text != first.Value || evidence.Source.Version != first.Version {
		t.Fatalf("missing binding to owned image %+v %q %v", evidence, text, err)
	}
	voice, err := resolve("voice", src)
	if err != nil || voice.ResourceID != "" || !strings.Contains(voice.Value, "语调轻柔") || voice.Adopted {
		t.Fatalf("voice metadata %+v %v", voice, err)
	}
	src.SubID, src.VariantID = "one", "side"
	if angle, err := resolve("reference", src); err != nil || angle.ResourceID != "angle" {
		t.Fatalf("bound side angle %+v %v", angle, err)
	}
	src.SubID, src.VariantID = "two", ""
	if alt, err := resolve("clothing", src); err != nil || alt.Value != "黑衣" || alt.Adopted {
		t.Fatalf("candidate outfit %+v %v", alt, err)
	}
	src.ResourceID = "look"
	if _, err := resolve("clothing", src); err == nil {
		t.Fatal("accepted another outfit's image")
	}
	src.SubID, src.ResourceID = "", ""
	for _, forbidden := range []model.AgentProjectMemoryScope{
		{UserID: "user", OwnerKey: "t:team", ProjectID: "film"},
		{UserID: "other", OwnerKey: "other", ProjectID: "film"},
	} {
		if _, err := s.resolveCreativeMemory(forbidden, "character", "hero", "appearance", src); err == nil {
			t.Fatal("private record exposed outside its owner")
		}
	}
	record.Data = json.RawMessage(strings.Replace(string(record.Data), "盘发", "短发", 1))
	if _, err := s.SaveCreativeRecord("user", record.ID, record.CreativeRecordInput); err != nil {
		t.Fatal(err)
	}
	current, err := resolve("hair", src)
	if err != nil || first.Version == current.Version || current.Value != "短发" {
		t.Fatalf("profile update did not invalidate previous data %+v %v", current, err)
	}
	if _, _, err := s.resolveProjectMemory(memory, evidence.Source); err == nil {
		t.Fatal("accepted a retained historical profile as current")
	}
	if err := db.Model(&model.Resource{}).Where("id = ?", "look").Update("status", model.ResourceStatusFailed).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := resolve("hair", src); err == nil {
		t.Fatal("accepted unavailable primary image")
	}
}

func TestCloudAgentProjectCreativeEcommerce(t *testing.T) {
	s, db, project, _ := qualityServiceFixture(t)
	if err := db.AutoMigrate(&model.EcommerceRound{}, &model.EcommerceDeliverable{}, &model.EcommerceDeliverySelection{}); err != nil {
		t.Fatal(err)
	}
	scope := model.AgentProjectMemoryScope{UserID: "user", OwnerKey: "user", ProjectKind: "project", ProjectID: "film"}
	src := AgentMemorySource{Type: "ecommerce", ID: project.ID, SubID: "blue"}
	resolve := func() (agentMemoryResolution, error) {
		return s.resolveCreativeMemory(scope, "product", "hero-product", "appearance", src)
	}
	info, err := resolve()
	if err != nil || info.ResourceID != "variant" || !strings.Contains(info.Value, "蓝色") || !strings.Contains(info.Value, "1L") {
		t.Fatalf("SKU details %+v %v", info, err)
	}
	src.ResourceID = "borrowed"
	if _, err := resolve(); err == nil {
		t.Fatal("accepted style photo as SKU identity")
	}
	src.ResourceID, src.VariantID = "", "slot"
	image, err := resolve()
	if err != nil || image.ResourceID != "finished" || image.Adopted {
		t.Fatalf("unreviewed output %+v %v", image, err)
	}
	src.SubID = "wrong"
	if _, err := resolve(); err == nil {
		t.Fatal("accepted a different SKU's output")
	}
	src.SubID = "blue"
	task, err := s.repo.TaskForUser("user", "source-task")
	if err != nil {
		t.Fatal(err)
	}
	head := model.EcommerceDeliverySelection{
		ID:     ecommerceDeliveryKey("user", project.ID, project.ActiveRoundID, "slot", task.ID, 0, "finished", task.RouteRun),
		UserID: "user", ProjectID: project.ID, RoundID: project.ActiveRoundID, ImageID: "slot", TaskID: task.ID,
		RouteRun: task.RouteRun, SourceResourceID: "finished", Revision: 1, SelectedID: "chosen",
	}
	for _, item := range []any{
		&head,
		&model.Resource{ID: "composed", UserID: "user", Kind: "image", Status: model.ResourceStatusReady, MimeType: "image/png"},
		&model.EcommerceDeliverable{
			ID: "chosen", SelectionID: head.ID, Adopted: true, UserID: "user", ProjectID: project.ID, TaskID: task.ID,
			SourceResourceID: "finished", ResourceID: "composed", AssetID: "asset", Version: 1,
			LayoutJSON: `{"copy":"水壶","position":"top","font":"sans","size":48}`,
		},
	} {
		if err := db.Create(item).Error; err != nil {
			t.Fatal(err)
		}
	}
	adopted, err := resolve()
	if err != nil || !adopted.Adopted || adopted.ResourceID != "composed" || adopted.Version == image.Version {
		t.Fatalf("adopted layout %+v %v", adopted, err)
	}
	src.ResourceID = "finished"
	if _, err := resolve(); err == nil {
		t.Fatal("superseded image replaced selected layout")
	}
	original, version := "", int64(1)
	_, err = s.AdoptEcommerceDeliverable("user", project.ID, AdoptEcommerceDeliverableRequest{
		SourceResourceID: "finished", DeliverableID: &original,
		EcommerceDeliverySelection: EcommerceDeliverySelection{
			RoundID: head.RoundID, ImageID: head.ImageID, TaskID: task.ID,
			ExpectedSelectionRevision: &head.Revision, ExpectedVersion: &version, PreviousDeliverableID: &head.SelectedID,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if back, err := resolve(); err != nil || !back.Adopted || back.ResourceID != "finished" || back.Version == image.Version {
		t.Fatalf("explicitly reselected original %+v %v", back, err)
	}
	src.ResourceID = ""
	if err := db.Model(project).Update("draft_json", strings.Replace(project.DraftJSON, "水壶", "https://example.invalid/temporary", 1)).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := s.resolveCreativeMemory(scope, "product", "hero-product", "description", src); err == nil {
		t.Fatal("included external link from merchant-provided metadata")
	}
}

func TestCloudAgentProjectEcommerceOutputIdentity(t *testing.T) {
	s, db, project, _ := qualityServiceFixture(t)
	if err := db.AutoMigrate(&model.EcommerceRound{}, &model.EcommerceDeliverable{}, &model.EcommerceDeliverySelection{}); err != nil {
		t.Fatal(err)
	}
	m := &model.AgentProjectMemory{AgentProjectMemoryScope: model.AgentProjectMemoryScope{UserID: "user", OwnerKey: "user", ProjectKind: "project", ProjectID: "film"}, SubjectKind: "product", SubjectID: "hero-product", Facet: "reference"}
	src := AgentMemorySource{Type: "ecommerce", ID: project.ID, SubID: "blue", VariantID: "slot"}
	task, err := s.repo.TaskForUser("user", "source-task")
	if err != nil {
		t.Fatal(err)
	}
	legacy := src
	legacy.ResourceID = "finished"
	legacy.Version = creationHash([]any{project.Revision, project.ActiveRoundID, "slot", task.ID, task.RouteRun, "finished", "", int64(0)})
	if got, _, err := s.resolveProjectMemory(m, legacy); err != nil || got.Source.Version != legacy.Version {
		t.Fatalf("legacy single output: %+v %v", got, err)
	}
	if err := db.Model(task).Update("result_json", `{"images":[{"resourceId":"finished"},{"resourceId":"second"}]}`).Error; err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"second", "second-layout"} {
		if err := db.Create(&model.Resource{ID: id, UserID: "user", Kind: "image", Status: model.ResourceStatusReady, MimeType: "image/png"}).Error; err != nil {
			t.Fatal(err)
		}
	}
	head := model.EcommerceDeliverySelection{ID: ecommerceDeliveryKey("user", project.ID, project.ActiveRoundID, "slot", task.ID, 1, "second", task.RouteRun), UserID: "user", ProjectID: project.ID, RoundID: project.ActiveRoundID, ImageID: "slot", TaskID: task.ID, OutputIndex: 1, RouteRun: task.RouteRun, SourceResourceID: "second", SelectedID: "delivery", Revision: 2}
	if err := db.Create(&head).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.EcommerceDeliverable{ID: "delivery", SelectionID: head.ID, Adopted: true, UserID: "user", ProjectID: project.ID, TaskID: task.ID, OutputIndex: 1, SourceResourceID: "second", ResourceID: "second-layout", AssetID: "second-asset", Version: 3, LayoutJSON: `{"copy":"水壶","position":"top","font":"sans","size":48}`}).Error; err != nil {
		t.Fatal(err)
	}
	for _, bad := range []AgentMemorySource{src, legacy} {
		if _, _, err := s.resolveProjectMemory(m, bad); err == nil {
			t.Fatal("ambiguous output accepted")
		}
	}
	first, second := 0, 1
	src.OutputIndex = &first
	original, _, err := s.resolveProjectMemory(m, src)
	if err != nil || original.Source.ResourceID != "finished" {
		t.Fatalf("first output: %+v %v", original, err)
	}
	src.OutputIndex = &second
	got, _, err := s.resolveProjectMemory(m, src)
	if err != nil || got.Source.ResourceID != "second-layout" || got.Source.SourceResourceID != "second" || got.Source.DeliverableID != "delivery" || got.Source.DeliverableVersion != 3 || !got.Adopted || got.Source.SelectionRevision == nil || *got.Source.SelectionRevision != 2 || got.Source.OutputIndex == nil || *got.Source.OutputIndex != 1 || got.Source.Version == original.Source.Version {
		t.Fatalf("second layout identity lost: %+v %v", got, err)
	}
	raw, _ := json.Marshal(got)
	row := model.AgentProjectMemoryRevision{Action: "propose", SourceType: "ecommerce", EvidenceKind: "metadata", EvidenceJSON: string(raw), Value: "第二张图"}
	if !s.projectMemoryView(m, row, nil).Valid {
		t.Fatal("deserialized output selection invalidated despite identical values")
	}
	for _, change := range []func(*AgentMemorySource){
		func(v *AgentMemorySource) { v.SubID = "red" }, func(v *AgentMemorySource) { v.RoundID = "round-other" }, func(v *AgentMemorySource) { v.TaskID = "task-other" },
		func(v *AgentMemorySource) { v.OutputIndex = &first }, func(v *AgentMemorySource) { v.SourceResourceID = "finished" }, func(v *AgentMemorySource) { v.RouteRun++ },
		func(v *AgentMemorySource) { v.DeliverableVersion++ }, func(v *AgentMemorySource) { v.DeliverableID = "" }, func(v *AgentMemorySource) { v.ResourceID = "finished" },
	} {
		bad := got.Source
		change(&bad)
		if _, _, err := s.resolveProjectMemory(m, bad); err == nil {
			t.Fatalf("stale identity accepted: %+v", bad)
		}
	}
	if err := db.Model(&head).Update("revision", 3).Error; err != nil {
		t.Fatal(err)
	}
	if s.projectMemoryView(m, row, nil).Valid {
		t.Fatal("revised selection reused old evidence")
	}
}

func TestCloudAgentProjectCreativeRemake(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	for _, id := range []string{"movie", "start", "middle", "end"} {
		r := &model.Resource{ID: id, UserID: "user", Kind: "image", Status: model.ResourceStatusReady, MimeType: "image/png", Size: 128}
		if id == "movie" {
			r.Kind, r.MimeType = "video", "video/mp4"
		}
		if err := db.Create(r).Error; err != nil {
			t.Fatal(err)
		}
	}
	manifest := &model.RemakeMediaJob{
		ID: "split", UserID: "user", ResourceID: "movie", Variant: remakeVariant, Status: "completed",
		ResultJSON: `{"resourceId":"movie","durationMs":1000,"shots":[{"index":1,"startMs":0,"endMs":1000,
			"first":{"resourceId":"start","timeMs":20},"middle":{"resourceId":"middle","timeMs":500},"last":{"resourceId":"end","timeMs":970}}]}`,
	}
	if err := db.Create(manifest).Error; err != nil {
		t.Fatal(err)
	}
	record, err := s.SaveCreativeRecord("user", "", CreativeRecordInput{Kind: "remake", Name: "开场", Data: json.RawMessage(`{
		"type":"draft","draft":{"source":{"kind":"video","resourceId":"movie"},"plan":{"kind":"video","continuity":"保持雨势",
			"shots":[{"id":"a","startMs":0,"endMs":1000,"firstResourceId":"start","middleResourceId":"middle","lastResourceId":"end"}]}}}`)})
	if err != nil {
		t.Fatal(err)
	}
	scope := model.AgentProjectMemoryScope{UserID: "user", OwnerKey: "user", ProjectKind: "project", ProjectID: "film"}
	src := AgentMemorySource{Type: "remake", ID: record.ID, SubID: "a", VariantID: "middle"}
	resolve := func() (agentMemoryResolution, error) {
		return s.resolveCreativeMemory(scope, "shot", "opening", "reference", src)
	}
	ref, err := resolve()
	if err != nil || ref.ResourceID != "middle" || ref.TimeMS != 500 || ref.Adopted {
		t.Fatalf("frame reference %+v %v", ref, err)
	}
	src.TimeMS = 970
	if _, err := resolve(); err == nil {
		t.Fatal("accepted the wrong timestamp")
	}
	src.TimeMS = 0
	if err := db.Model(manifest).Update("result_json", strings.Replace(manifest.ResultJSON, `"resourceId":"middle"`, `"resourceId":"end"`, 1)).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := resolve(); err == nil {
		t.Fatal("trusted stale editable frame despite source change")
	}
	task := &model.Task{UserID: "user", ID: "still", Type: "canvas_image", Status: model.TaskStatusSucceeded, ResultJSON: `{"images":[{"resourceId":"end"}]}`}
	if err := db.Create(task).Error; err != nil {
		t.Fatal(err)
	}
	production, err := s.SaveCreativeRecord("user", "", CreativeRecordInput{Kind: "remake", Name: "制作", Data: json.RawMessage(`{
		"type":"production","draft":{"source":{"kind":"image","resourceId":"start"},"plan":{"kind":"image","shots":[]}},
		"rows":[{"id":"1","title":"试做","state":"done","taskId":"still","resourceId":"end"}]}`)})
	if err != nil {
		t.Fatal(err)
	}
	src.ID, src.SubID, src.VariantID = production.ID, "", "1"
	if result, err := resolve(); err != nil || result.ResourceID != "end" || result.Adopted {
		t.Fatalf("completed remake does not imply adoption %+v %v", result, err)
	}
	if err := db.Model(task).Update("result_json", `{"images":[{"resourceId":"start"}]}`).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := resolve(); err == nil {
		t.Fatal("remake row no longer matches its task output")
	}
}
