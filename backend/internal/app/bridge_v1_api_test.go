package app

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/url"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/bridge"
	"yingce/backend/internal/model"
)

func pairTestBridgeDevice(t *testing.T, svc *Service, userID string) *model.BridgeDevice {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pubB64 := base64.RawStdEncoding.EncodeToString(pub)
	authRes, err := svc.CreateBridgeDeviceAuth(BridgeDeviceAuthRequest{
		DeviceInstanceID: "inst-v1-test-" + time.Now().Format("150405.000"),
		DeviceName:       "CLI Workstation",
		Platform:         "darwin",
		Arch:             "arm64",
		ClientVersion:    "2.1.0",
		PublicKey:        pubB64,
		ServerInstance:   "https://yingce.example",
	}, "127.0.0.1", "https://yingce.example")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.DecideBridgePairing(userID, authRes.UserCode, "approve", "CLI Workstation"); err != nil {
		t.Fatal(err)
	}
	ts := time.Now().UTC().Unix()
	sig := base64.RawStdEncoding.EncodeToString(ed25519.Sign(priv, bridge.PairingExchangeMessage(authRes.DeviceCode, "https://yingce.example", ts)))
	tok, err := svc.ExchangeBridgeDeviceToken(BridgeTokenExchangeRequest{
		DeviceCode: authRes.DeviceCode,
		PublicKey:  pubB64,
		Timestamp:  ts,
		Signature:  sig,
	})
	if err != nil {
		t.Fatal(err)
	}
	dev, err := svc.AuthenticateBridgeDevice(tok.AccessToken)
	if err != nil {
		t.Fatal(err)
	}
	return dev
}

func TestBridgeV1WhoAmIAndWalletBalance(t *testing.T) {
	svc, userID := newBridgeTestService(t, true)
	dev := pairTestBridgeDevice(t, svc, userID)

	whoami, err := svc.GetBridgeDeviceWhoAmI(dev)
	if err != nil {
		t.Fatalf("whoami failed: %v", err)
	}
	if whoami.UserID != userID || whoami.Username != "alice" || whoami.Role != string(model.UserRoleUser) {
		t.Fatalf("unexpected whoami: %#v", whoami)
	}
	if whoami.Wallet == nil {
		t.Fatalf("expected wallet in whoami response")
	}
	if !whoami.Features["localBridge"] {
		t.Fatalf("expected localBridge feature true, got %#v", whoami.Features)
	}

	bal, err := svc.GetBridgeWalletBalance(dev)
	if err != nil {
		t.Fatalf("wallet balance failed: %v", err)
	}
	if bal == nil || bal.BalanceCredits < 0 {
		t.Fatalf("unexpected wallet balance: %#v", bal)
	}
}

func TestBridgeV1CanvasLifecycleAndAutoLayoutOps(t *testing.T) {
	svc, userID := newBridgeTestService(t, true)
	dev := pairTestBridgeDevice(t, svc, userID)

	created, err := svc.BridgeCreateCanvas(dev, BridgeCreateCanvasRequest{
		Title:       "测试分镜画布",
		Description: "CLI 创建的画布",
	})
	if err != nil {
		t.Fatalf("create canvas failed: %v", err)
	}
	canvasID := stringValue(created["id"])
	if canvasID == "" {
		t.Fatalf("expected non-empty canvas id: %#v", created)
	}

	listRes, err := svc.BridgeListCanvasesWithQuery(dev, 1, 10, "分镜")
	if err != nil {
		t.Fatalf("list canvases failed: %v", err)
	}
	items, _ := listRes["canvases"].([]BridgeMCPCanvasSummary)
	if len(items) != 1 || items[0].ID != canvasID {
		t.Fatalf("expected created canvas in search result, got %#v", listRes)
	}

	longContent := strings.Repeat("暴雨夜退婚分镜描述。", 40)
	applied, err := svc.BridgeMCPApplyCanvasOps(dev, canvasID, BridgeMCPCanvasOpRequest{
		ExpectedRevision: 1,
		Ops: []map[string]any{
			{
				"type":     "add_node",
				"nodeId":   "n_script",
				"nodeType": "text",
				"title":    "第1集剧本",
				"content":  longContent,
			},
			{
				"type":        "add_node",
				"nodeId":      "n_shot_1",
				"nodeType":    "image",
				"title":       "镜头01起幅",
				"afterNodeId": "n_script",
				"connectFrom": "n_script",
				"metadata":    map[string]any{"shotNumber": 1},
			},
		},
	})
	if err != nil {
		t.Fatalf("apply canvas ops failed: %v", err)
	}
	if rev, _ := applied["revision"].(int64); rev != 2 {
		t.Fatalf("expected revision 2, got %#v", applied)
	}

	canvases, err := svc.BridgeMCPListCanvases(dev, 10)
	if err != nil || len(canvases) != 1 || canvases[0].ConnectionCount != 1 {
		t.Fatalf("unexpected bridge summary: %#v, %v", canvases, err)
	}
	listRes, err = svc.BridgeListCanvasesWithQuery(dev, 1, 10, "分镜")
	if err != nil {
		t.Fatal(err)
	}
	items, _ = listRes["canvases"].([]BridgeMCPCanvasSummary)
	if len(items) != 1 || items[0].ConnectionCount != 1 {
		t.Fatalf("unexpected connection count: %#v", listRes)
	}

	// Summary mode truncates long content.
	summaryRes, err := svc.BridgeGetCanvasWithOptions(dev, canvasID, BridgeGetCanvasOptions{Mode: "summary"})
	if err != nil {
		t.Fatalf("get canvas summary failed: %v", err)
	}
	if connCount, _ := summaryRes["connectionCount"].(int); connCount != 1 {
		t.Fatalf("expected 1 auto-created connection from connectFrom, got %#v", summaryRes)
	}

	preview := cloudAgentNodeByID(creationMaps(summaryRes["nodes"]), "n_script")
	if preview["content"] != truncateRunes(longContent, 240) || preview["contentTruncated"] != true {
		t.Fatalf("invalid text preview: %#v", preview)
	}
	row, err := svc.repo.CanvasProjectForUser(userID, canvasID)
	if err != nil {
		t.Fatal(err)
	}
	doc, err := creationDocument(row.PayloadJSON)
	if err != nil {
		t.Fatal(err)
	}
	nodes, edges := creationMaps(doc["nodes"]), creationMaps(doc["connections"])
	script, shot := cloudAgentNodeByID(nodes, "n_script"), cloudAgentNodeByID(nodes, "n_shot_1")
	if script["content"] != nil || script["metadata"].(map[string]any)["content"] != longContent ||
		shot["metadata"].(map[string]any)["shotNumber"] != 1.0 || shot["width"].(float64) <= 0 || shot["height"].(float64) <= 0 ||
		shot["position"].(map[string]any)["x"].(float64) < script["position"].(map[string]any)["x"].(float64)+script["width"].(float64) {
		t.Fatalf("invalid persisted editor nodes: %#v", nodes)
	}
	if len(edges) != 1 || edges[0]["fromNodeId"] != "n_script" || edges[0]["toNodeId"] != "n_shot_1" || edges[0]["from"] != nil || edges[0]["source"] != nil ||
		edges[0]["fromAnchorRatio"] != 0.5 || edges[0]["toAnchorRatio"] != 0.5 {
		t.Fatalf("invalid persisted connections: %#v", edges)
	}

	// Single node mode returns full untruncated content.
	nodeRes, err := svc.BridgeGetCanvasWithOptions(dev, canvasID, BridgeGetCanvasOptions{NodeID: "n_script"})
	if err != nil {
		t.Fatalf("get single node failed: %v", err)
	}
	nodeObj, _ := nodeRes["node"].(map[string]any)
	if stringValue(nodeObj["content"]) != longContent {
		t.Fatalf("expected full untruncated node content")
	}

	// Full mode returns nodes and connections.
	fullRes, err := svc.BridgeGetCanvasWithOptions(dev, canvasID, BridgeGetCanvasOptions{Mode: "full"})
	if err != nil {
		t.Fatalf("get canvas full failed: %v", err)
	}
	if stringValue(fullRes["mode"]) != "full" {
		t.Fatalf("expected full mode, got %#v", fullRes["mode"])
	}
}

func TestBridgeV1CanvasProtectedNodesAndResourceBindings(t *testing.T) {
	svc, userID := newBridgeTestService(t, true)
	dev := pairTestBridgeDevice(t, svc, userID)
	const canvasID = "bridge-editor"
	_, err := svc.UpsertUserCanvasProject(userID, json.RawMessage(`{
		"id":"bridge-editor","title":"剪辑","revision":0,
		"nodes":[
			{"id":"script","type":"text","title":"剧本","width":340,"height":240,"position":{"x":30,"y":45},"metadata":{"content":"第一稿","textFormat":"plain","richText":{"type":"doc"}}},
			{"id":"locked","type":"image","metadata":{"locked":true}},
			{"id":"config","type":"config","metadata":{"generationMode":"image"}}
		],"connections":[]}`))
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range []model.Resource{
		{ID: "portrait", UserID: userID, Status: model.ResourceStatusReady, Kind: "image", MimeType: "image/png", Width: 900, Height: 1600, Size: 1800},
		{ID: "processing", UserID: userID, Status: model.ResourceStatusPending, Kind: "image", MimeType: "image/png"},
		{ID: "foreign", UserID: "admin-bridge", Status: model.ResourceStatusReady, Kind: "image", MimeType: "image/png"},
	} {
		if err := svc.repo.Create(&file); err != nil {
			t.Fatal(err)
		}
	}
	apply := func(ops ...map[string]any) (map[string]any, error) {
		return svc.BridgeMCPApplyCanvasOps(dev, canvasID, BridgeMCPCanvasOpRequest{ExpectedRevision: 1, Ops: ops})
	}
	change := map[string]any{"type": "update_node", "nodeId": "script", "patch": map[string]any{"content": "  第二稿\n", "position": map[string]any{"x": 77}}}
	image := map[string]any{"type": "add_node", "nodeId": "still", "nodeType": "image", "content": "雨夜", "resourceId": "portrait", "connectFrom": "script"}
	for _, denied := range []map[string]any{
		{"type": "delete_node", "nodeId": "locked"},
		{"type": "update_node", "nodeId": "locked", "patch": map[string]any{"title": "改名"}},
		{"type": "delete_node", "nodeId": "config"},
		{"type": "connect_nodes", "fromNodeId": "script", "toNodeId": "locked"},
		{"type": "add_node", "nodeId": "script"},
		{"type": "add_node", "nodeType": "config"},
		{"type": "add_node", "nodeType": "image", "content": strings.Repeat("字", 16001)},
		{"type": "add_node", "nodeType": "image", "resourceId": "foreign"},
		{"type": "add_node", "resourceId": "foreign"},
		{"type": "add_node", "resourceId": "processing"},
		{"type": "add_node", "nodeType": "image", "resourceId": "processing"},
		{"type": "add_node", "nodeType": "audio", "resourceId": "portrait"},
		{"type": "add_node", "nodeType": "image", "metadata": map[string]any{"storageKey": "resource:foreign"}},
		{"type": "update_node", "nodeId": "script", "patch": map[string]any{"metadata": map[string]any{"locked": false}}},
		{"type": "add_node", "nodeType": "image", "connectFrom": "absent"},
		{"type": "add_node", "position": map[string]any{"x": "bad", "y": 0}},
	} {
		if _, err := apply(change, denied); err == nil {
			t.Fatalf("accepted invalid operation %s on %s", denied["type"], denied["nodeId"])
		}
	}
	// A browser lease must also roll back the new asset in the same batch.
	proof := model.CanvasEditProof{NodeID: "script", SessionID: "editor"}
	lease, err := svc.ChangeUserCanvasEditLease(userID, canvasID, CanvasEditLeaseRequest{Action: "acquire", CanvasEditProof: proof})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := apply(image, change); err == nil {
		t.Fatal("overwrote a live editor lease")
	}
	if assets, err := svc.repo.Assets(userID); err != nil || len(assets) != 0 {
		t.Fatalf("failed batch persisted an asset: %d, %v", len(assets), err)
	}
	proof.Token = stringValue(lease["token"])
	if _, err := svc.ChangeUserCanvasEditLease(userID, canvasID, CanvasEditLeaseRequest{Action: "release", CanvasEditProof: proof}); err != nil {
		t.Fatal(err)
	}
	mediaPatch := map[string]any{"type": "update_node", "nodeId": "still", "patch": map[string]any{"content": "清晨"}}
	if _, err := apply(change, image, mediaPatch); err != nil {
		t.Fatal(err)
	}
	full, err := svc.BridgeGetCanvasWithOptions(dev, canvasID, BridgeGetCanvasOptions{Mode: "full"})
	if err != nil {
		t.Fatal(err)
	}
	nodes := creationMaps(full["nodes"])
	script := cloudAgentNodeByID(nodes, "script")
	meta := script["metadata"].(map[string]any)
	pos := script["position"].(map[string]any)
	if meta["content"] != "  第二稿\n" || meta["textFormat"] != "plain" || meta["richText"] != nil || pos["y"] != 45.0 || pos["x"] != 77.0 {
		t.Fatalf("unexpected text patch: %#v", script)
	}
	still := cloudAgentNodeByID(nodes, "still")
	meta = still["metadata"].(map[string]any)
	if still["resourceId"] != "portrait" || meta["storageKey"] != "resource:portrait" || meta["content"] != resourceFileURL("portrait") ||
		meta["generationSpec"].(map[string]any)["prompt"] != "清晨" || meta["prompt"] != "清晨" || meta["composerContent"] != "清晨" ||
		still["height"].(float64)*900 != still["width"].(float64)*1600 || meta["naturalWidth"] != 900.0 {
		t.Fatalf("invalid editor media: %#v", still)
	}
	if _, err := svc.repo.AssetForUser(userID, stringValue(meta["assetId"])); err != nil {
		t.Fatal(err)
	}
	edge := map[string]any{"type": "connect_nodes", "fromNodeId": "still", "toNodeId": "another"}
	changeSet, err := svc.BridgeMCPApplyCanvasOps(dev, canvasID, BridgeMCPCanvasOpRequest{Ops: []map[string]any{
		{"type": "add_node", "nodeId": "another", "resourceId": "portrait", "afterNodeId": "script"},
		edge, edge,
	}})
	if err != nil || changeSet["applied"] != 2 || changeSet["revision"] != int64(3) {
		t.Fatalf("unexpected duplicate in batch: %#v, %v", changeSet, err)
	}
	if assets, err := svc.repo.Assets(userID); err != nil || len(assets) != 1 {
		t.Fatalf("expected one reused asset, got %d, %v", len(assets), err)
	}
	summary, err := svc.BridgeMCPGetCanvas(dev, canvasID)
	if err != nil {
		t.Fatal(err)
	}
	another := cloudAgentNodeByID(creationMaps(summary["nodes"]), "another")
	if another["type"] != "image" || another["resourceId"] != "portrait" || summary["connectionCount"] != 2 || jsonValuesEqual(another["position"], still["position"]) {
		t.Fatalf("overlapping nodes or missing resource: %#v", another)
	}
	for _, req := range []BridgeMCPCanvasOpRequest{
		{ExpectedRevision: 1, Ops: []map[string]any{change}},
		{ExpectedRevision: -1, Ops: []map[string]any{change}},
		{Ops: []map[string]any{{"type": "connect_nodes", "fromNodeId": "another", "toNodeId": "still"}}},
		{ExpectedRevision: 2, Ops: []map[string]any{edge}},
	} {
		if _, err := svc.BridgeMCPApplyCanvasOps(dev, canvasID, req); err == nil {
			t.Fatal("accepted stale revision or cycle")
		}
	}
	repeated, err := svc.BridgeMCPApplyCanvasOps(dev, canvasID, BridgeMCPCanvasOpRequest{ExpectedRevision: 3, Ops: []map[string]any{edge}})
	if err != nil || repeated["applied"] != 0 || repeated["revision"] != int64(3) {
		t.Fatalf("repeated edge should not save a new revision: %#v, %v", repeated, err)
	}
	if _, err := svc.BridgeMCPApplyCanvasOps(dev, canvasID, BridgeMCPCanvasOpRequest{ExpectedRevision: 3, Ops: []map[string]any{{"type": "delete_node", "nodeId": "still"}}}); err != nil {
		t.Fatal(err)
	}
	if result, err := svc.BridgeMCPGetCanvas(dev, canvasID); err != nil || result["connectionCount"] != 0 || result["nodeCount"] != 4 {
		t.Fatalf("dangling connections: %#v, %v", result, err)
	}
}

func TestBridgeV1TaskResultProjection(t *testing.T) {
	svc, userID := newBridgeTestService(t, true)
	dev := pairTestBridgeDevice(t, svc, userID)
	for _, file := range []model.Resource{
		{ID: "photo", UserID: userID, Kind: "image", MimeType: "image/png", Status: model.ResourceStatusReady, ObjectKey: "private-key", PublicURL: "https://private.test/file"},
		{ID: "audio", UserID: userID, Kind: "audio", MimeType: "audio/mpeg", Status: model.ResourceStatusReady},
		{ID: "pending-id", UserID: userID, Kind: "image", Status: model.ResourceStatusPending},
		{ID: "foreign-id", UserID: "admin-bridge", Kind: "image", Status: model.ResourceStatusReady},
	} {
		if err := svc.repo.Create(&file); err != nil {
			t.Fatal(err)
		}
	}
	query := func(status model.TaskStatus, raw string) map[string]any {
		t.Helper()
		task := &model.Task{ID: newID(), UserID: userID, Type: "canvas_image", Status: status, Stage: "完成", Progress: 100,
			Error: "Authorization: Bearer hidden-value", InputJSON: `{"prompt":"hidden-value"}`, ResultJSON: raw}
		if err := svc.repo.Create(task); err != nil {
			t.Fatal(err)
		}
		view, err := svc.BridgeMCPGetTask(dev, task.ID)
		if err != nil {
			t.Fatal(err)
		}
		encoded, err := json.Marshal(view)
		if err != nil {
			t.Fatal(err)
		}
		for _, denied := range []string{"hidden-value", "private-key", "foreign-id", "pending-id", "https://", "resultJson", "inputJson", "reasoning"} {
			if strings.Contains(string(encoded), denied) {
				t.Fatalf("task response disclosed %q", denied)
			}
		}
		return view
	}
	const raw = `{"text":"雨夜\nAuthorization: Bearer hidden-value\n{\"apiKey\":\"hidden-value\"}\nhttps://private.test/?sig=hidden-value",
		"images":[{"resourceId":"photo","mimeType":"audio/mpeg"},{"storageKey":"resource:photo"},{"resourceId":"foreign-id"},{"resourceId":"pending-id"}],
		"audios":[{"url":"/api/resources/audio/file"}],"audio":{"resourceId":"audio"},
		"reasoning":"hidden-value","raw":{"resourceId":"photo","response":"hidden-value"}}`
	view := query(model.TaskStatusSucceeded, raw)
	resources := creationMaps(view["resources"])
	if view["resultStatus"] != "partial" || !strings.Contains(stringValue(view["text"]), "雨夜") || len(resources) != 2 ||
		resources[0]["resourceId"] != "photo" || resources[0]["mediaType"] != "image" || resources[0]["mimeType"] != "image/png" ||
		resources[1]["resourceId"] != "audio" || view["resourcesTruncated"] != false {
		t.Fatalf("unexpected results: %#v", view)
	}
	if ready := query(model.TaskStatusSucceeded, `{"text":"最终剧本","metadata":{"resourceId":"photo"}}`); ready["resultStatus"] != "ready" || ready["text"] != "最终剧本" || len(creationMaps(ready["resources"])) != 0 {
		t.Fatalf("unexpected text projection: %#v", ready)
	}
	for status, expected := range map[model.TaskStatus]string{
		model.TaskStatusQueued: "pending", model.TaskStatusRunning: "pending", model.TaskStatusCancelled: "cancelled", model.TaskStatusFailed: "failed",
	} {
		got := query(status, raw)
		if got["resultStatus"] != expected || got["text"] != "" || len(creationMaps(got["resources"])) != 0 {
			t.Fatalf("returned stale results for %s: %#v", status, got)
		}
	}
	if value := query(model.TaskStatusSucceeded, `{"video":{"storageKey":"resource:foreign-id"}}`); value["resultStatus"] != "unavailable" {
		t.Fatalf("expected unavailable result, got %#v", value)
	}
	var images []map[string]string
	for i := 0; i <= bridgeTaskResourceLimit; i++ {
		images = append(images, map[string]string{"resourceId": newID()})
	}
	payload, err := json.Marshal(map[string]any{"text": strings.Repeat("字", bridgeTaskTextLimit+1), "images": images})
	if err != nil {
		t.Fatal(err)
	}
	truncated := query(model.TaskStatusSucceeded, string(payload))
	if truncated["textTruncated"] != true || truncated["resourcesTruncated"] != true || truncated["text"] != strings.Repeat("字", bridgeTaskTextLimit) {
		t.Fatal("missing truncation flags or invalid text boundary")
	}
	foreign := &model.Task{ID: newID(), UserID: "admin-bridge", Type: "canvas_image", Status: model.TaskStatusSucceeded, ResultJSON: raw}
	if err := svc.repo.Create(foreign); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.BridgeMCPGetTask(dev, foreign.ID); err == nil {
		t.Fatal("read task belonging to another account")
	}
}

func TestBridgeV1ModelRefDisambiguatesChannels(t *testing.T) {
	svc, userID := newBridgeTestService(t, true)
	dev := pairTestBridgeDevice(t, svc, userID)
	const key, label = "vendor/bridge-text", "同名文本模型"
	config := mustEncodeModelCapabilityConfig(t, DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceChatCompletion), key))
	addChannel := func(id string) {
		t.Helper()
		for _, row := range []any{
			&model.ModelChannel{ID: id, Name: id, Scope: model.ChannelScopeSystem, Enabled: true},
			&model.ChannelModel{ID: "model-" + id, ChannelID: id, ModelKey: key, ChannelLabel: label, Capability: "text", Protocol: model.ChannelInterfaceChatCompletion, CapabilityConfigJSON: config, BillingMode: "fixed_request", UnitPriceMicrocredits: 100, PriceConfigured: true, Enabled: true},
			&model.ChannelModelPriceTier{ID: "tier-" + id, ChannelModelID: "model-" + id, SelectorKey: "{}", SelectorJSON: "{}", BillingMode: "fixed_request", UnitPriceMicrocredits: 100, PriceConfigured: true, Enabled: true},
		} {
			if err := svc.repo.Create(row); err != nil {
				t.Fatal(err)
			}
		}
	}
	addChannel("first")
	var original string
	for _, alias := range []string{key, label} {
		result, err := svc.BridgeGetModelSchema(dev, alias)
		if err != nil {
			t.Fatalf("unique alias %q: %v", alias, err)
		}
		original = result["model"].(bridgeModelOption).ModelRef
	}
	addChannel("second")
	for _, alias := range []string{key, label} {
		if _, err := svc.BridgeGetModelSchema(dev, alias); err == nil || !strings.Contains(err.Error(), "modelRef") {
			t.Fatalf("ambiguous alias %q must request modelRef, got %v", alias, err)
		}
	}
	list, err := svc.BridgeListModels(dev, "text", key)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(list)
	if err != nil {
		t.Fatal(err)
	}
	var wire struct{ Models []bridgeModelOption }
	if err := json.Unmarshal(encoded, &wire); err != nil || len(wire.Models) != 2 {
		t.Fatalf("expected both channels in list, got %s, %v", encoded, err)
	}
	seen := map[string]string{}
	for _, option := range wire.Models {
		ref := option.ModelRef
		if ref == "" || url.PathEscape(ref) != ref || seen[ref] != "" {
			t.Fatalf("expected unique path-safe reference, got %q", ref)
		}
		seen[ref] = option.Choice.ChannelID
		detail, err := svc.BridgeGetModelSchema(dev, ref)
		if err != nil || !jsonValuesEqual(detail["model"], option) {
			t.Fatalf("reference from list resolved to a different channel: %#v, %v", detail, err)
		}
	}
	if seen[original] != "first" {
		t.Fatal("adding a channel changed the first model's identity")
	}
}

func TestBridgeV1DramasResourcesModelsAndSkillBundle(t *testing.T) {
	svc, userID := newBridgeTestService(t, true)
	dev := pairTestBridgeDevice(t, svc, userID)

	if _, err := svc.BridgeListDramas(dev, "", 1, 10); err != nil {
		t.Fatalf("list dramas failed: %v", err)
	}
	if _, err := svc.BridgeListResources(dev, "", 10); err != nil {
		t.Fatalf("list resources failed: %v", err)
	}
	if _, err := svc.BridgeListModels(dev, "", ""); err != nil {
		t.Fatalf("list models failed: %v", err)
	}

	if _, err := svc.BridgeGetModelSchema(dev, "  "); err == nil {
		t.Fatal("empty model reference matched a catalog entry")
	}

	bundle := BridgeSkillBundle("https://yingce.example")
	if bundle.Version == "" || len(bundle.Files) < 5 {
		t.Fatalf("expected modular skill bundle with >=5 files, got %#v", bundle)
	}
	foundMain := false
	foundCLI := false
	for _, f := range bundle.Files {
		if f.Path == "SKILL.md" && strings.Contains(f.Content, "https://yingce.example") {
			foundMain = true
		}
		if f.Path == "references/cli-reference.md" {
			foundCLI = true
		}
	}
	if !foundMain || !foundCLI {
		t.Fatalf("skill bundle missing expected files: %#v", bundle.Files)
	}
}
