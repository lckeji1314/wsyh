package app

import (
	"encoding/json"
	"testing"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// The only synthetic boundary is the assistant's tool declaration. Reload the
// journal after every step so an in-memory result cannot satisfy this test.
func productionIntegrationStep(t *testing.T, s *Service, id, callID, tool, args string) cloudAgentRuntime {
	t.Helper()
	run, state := agentInterjectionState(t, s, id)
	if run.Status != "running" || state.Approval != nil || !cloudAgentToolAllowed(state.Request, tool) {
		t.Fatalf("%s is not available in %s", tool, run.Status)
	}
	call := cloudAgentCall{ID: callID}
	call.Function.Name, call.Function.Arguments = tool, args
	state.Calls, state.CallIndex = []cloudAgentCall{call}, 0
	state.Step++
	state.Canonical.Messages = append(state.Canonical.Messages, map[string]any{"role": "assistant", "tool_calls": state.Calls})
	if err := s.repo.MutateCloudAgent(run.UserID, id, run.Revision, func(current *model.CloudAgentExecution, _ *repository.Repository) error {
		return cloudAgentSave(current, &state)
	}); err != nil {
		t.Fatal(err)
	}
	run, state = agentInterjectionState(t, s, id)
	if err := s.advanceCloudAgentTool(run, &state); err != nil {
		t.Fatalf("%s: %v", tool, err)
	}
	_, state = agentInterjectionState(t, s, id)
	return state
}

func productionIntegrationReceipt(t *testing.T, state cloudAgentRuntime, callID string) map[string]any {
	t.Helper()
	body, found := cloudAgentToolMessage(&state, callID)
	var receipt map[string]any
	if !found || json.Unmarshal([]byte(body), &receipt) != nil || receipt["error"] != nil {
		t.Fatalf("missing successful %s receipt: %s", callID, truncateRunes(body, 350))
	}
	return receipt
}

func TestCloudAgentProductionIntegrationCrossDomain(t *testing.T) {
	s, source := productionRemakeFixture(t)
	s.legacyCloudAgentRootTask = false
	s.disablePiRuntime = true
	features := defaultFeatureAvailability()
	features.EcommerceEnabled = true
	saveAdmissionFeatures(t, s, features)
	shop := model.EcommerceProject{ID: "wash", UserID: "user", Revision: 1, DraftJSON: `{"productName":"洗发水","references":[{"resourceId":"product","role":"sku"}],"skus":[{"id":"blue","name":"蓝瓶","resourceId":"product"}]}`}
	if err := s.repo.CreateEcommerceProject(&shop); err != nil {
		t.Fatal(err)
	}
	actor, err := s.SaveCreativeRecord("user", "", CreativeRecordInput{Kind: "persona", Name: "小美", Data: json.RawMessage(`{"source":"authorized","consent":true,"identityLocked":true,"imageResourceId":"actor","outfits":[{"id":"office","name":"通勤","imageResourceId":"actor"}]}`)})
	if err != nil {
		t.Fatal(err)
	}
	req := source.State.Request
	req.Production = &AgentProductionIntent{Kind: "ad", Goal: "选取第二镜，使用蓝瓶与小美制作可编辑的30秒广告草稿", MaxCredits: 100}
	req.IdempotencyKey, req.Prompt = "production-integrated", req.Production.Goal
	req.ProfessionalSources = []AgentMemorySource{{Type: "ecommerce", ID: shop.ID, SubID: "blue"}, {Type: "persona", ID: actor.ID, SubID: "office"}}
	root, err := s.CreateCloudAgentRun("user", req, "")
	if err != nil || root.Production == nil || root.Production.ID == source.ProductionID {
		t.Fatalf("new production: %v", err)
	}
	second, err := s.CreateCloudAgentRun("user", req, "")
	if err != nil || second.ID != root.ID || second.Production == nil || second.Production.ID != root.Production.ID {
		t.Fatalf("repeated creation lost the original production: %v", err)
	}
	step := func(callID, tool, args string) cloudAgentRuntime {
		t.Helper()
		return productionIntegrationStep(t, s, root.ID, callID, tool, args)
	}
	read := step("cuts", "production_read", `{"domain":"remake","action":"timeline","objectId":"video-node","params":{"limit":2}}`)
	timeline, ok := productionIntegrationReceipt(t, read, "cuts")["data"].(map[string]any)
	if !ok || timeline["mediaId"] != "cut-list" || timeline["visualInspected"] != false || timeline["total"] != float64(2) {
		t.Fatalf("wrong source evidence: %+v", timeline)
	}
	plan := step("plan", "plan_update", `{"items":[{"id":"edit","title":"保存单镜改编草稿","status":"doing","toolName":"production_control","domain":"remake","action":"adapt"}]}`)
	if len(plan.Plan) != 1 || plan.Plan[0].Status != "doing" {
		t.Fatalf("failed to register the professional step: %+v", plan.Plan)
	}
	const prepare = `{"domain":"remake","action":"adapt","stepId":"edit","objectId":"video-node","params":{"name":"第二镜","seconds":30,"mediaId":"cut-list","shotIds":["cut-2"],"changes":{"scene":"厨房"},"productSourceIndex":0,"personaSourceIndex":1}}`
	quote := productionIntegrationReceipt(t, step("draft", "production_prepare", prepare), "draft")
	key := stringField(quote, "operationKey")
	if key == "" || quote["submitted"] != false || quote["approvalRequired"] != true {
		t.Fatal("preparation did not return an unsubmitted quote")
	}
	if records, err := s.ListCreativeRecords("user", "remake", ""); err != nil || len(records) != 0 {
		t.Fatalf("draft written before approval: %v", err)
	}
	replay := productionIntegrationReceipt(t, step("quote-again", "production_prepare", prepare), "quote-again")
	if stringField(replay, "operationKey") != key || replay["bindingId"] != quote["bindingId"] {
		t.Fatal("preparation replay created another authorization")
	}
	command, _ := json.Marshal(map[string]string{"operationKey": key})
	waiting := step("execute", "production_control", string(command))
	if waiting.Approval == nil || waiting.Approval.Preview.Kind != "production" || waiting.Plan[0].Status != "doing" {
		t.Fatal("professional operation did not wait for approval")
	}
	approvalID := waiting.Approval.ID
	for range 2 {
		if err = s.DecideCloudAgentApproval("user", root.ID, approvalID, "approve", "仅该镜"); err != nil {
			t.Fatal(err)
		}
	}
	run, done := agentInterjectionState(t, s, root.ID)
	result := productionIntegrationReceipt(t, done, "execute")
	rows, err := s.ListCreativeRecords("user", "remake", "")
	if err != nil || len(rows) != 1 || rows[0].ID != result["receiptRef"] {
		t.Fatalf("expected one approved downstream draft, got %d: %v", len(rows), err)
	}
	var draft mcpRemakeData
	if err = json.Unmarshal(rows[0].Data, &draft); err != nil {
		t.Fatal(err)
	}
	d := draft.Draft
	if len(d.Original.Shots) != 2 || len(d.Plan.Shots) != 1 || d.Plan.Shots[0].ID != "cut-2" || d.Plan.Shots[0].duration() != 30000 ||
		d.Persona["id"] != actor.ID || d.Replacements["productResourceId"] != "product" || d.Plan.Shots[0].Scene != "厨房" {
		t.Fatal("selected shot, SKU or persona was not persisted in the original business record")
	}
	if len(done.Plan) != 1 || done.Plan[0].Status != "done" || done.Plan[0].Verification != "verified" || done.Plan[0].ApprovalID != approvalID ||
		len(done.Plan[0].ResultRefs) != 2 || done.Plan[0].ResultRefs[1] != rows[0].ID {
		t.Fatalf("missing verified plan receipt: %+v", done.Plan)
	}
	detail, err := s.AgentProductionDetail("user", root.Production.ID, "", 10)
	if err != nil || len(detail.Items) != 1 || !detail.Items[0].Approved || detail.Items[0].ReceiptRef != rows[0].ID || detail.Items[0].TaskID != "" {
		t.Fatalf("unexpected cross-domain detail: %+v %v", detail, err)
	}
	if err = s.checkProductionSpend("user", root.Production.ID, 100*CreditScale); err != nil {
		t.Fatalf("free draft spent a paid order: %v", err)
	}

	// Close the model side of the first round and continue through the same
	// admission path used by POST /agent/runs/:id/messages.
	done.Canonical.Messages = append(done.Canonical.Messages, map[string]any{"role": "assistant", "content": "草稿已保存"})
	done.event(run.ID, "assistant_message", map[string]any{"messageId": "summary", "text": "草稿已保存"})
	done.PiAssistantResponses++
	done.PiResumePrompt = ""
	approvalPauseSaveState(t, s, nil, run, &done)
	if err = s.completeCloudAgentPiRunContext(t.Context(), "user", root.ID); err != nil {
		t.Fatal(err)
	}
	req.IdempotencyKey, req.Prompt = "production-integrated-next", "继续核对草稿"
	req.Production.ID, req.Production.Revision = root.Production.ID, detail.Production.Revision
	next, err := s.CreateCloudAgentRun("user", req, root.ID)
	if err != nil || next.Production == nil || next.Production.ID != root.Production.ID || next.ID == root.ID {
		t.Fatalf("failed to resume same work: %v", err)
	}
	stale := productionIntegrationStep(t, s, next.ID, "stale", "production_control", string(command))
	if stale.Approval != nil || len(stale.Decisions) != 0 {
		t.Fatal("a previous turn's operation or approval was inherited")
	}
	if records, err := s.ListCreativeRecords("user", "remake", ""); err != nil || len(records) != 1 {
		t.Fatalf("stale action altered native draft history: %v", err)
	}
}

func TestCloudAgentProductionQuoteValidityAndScope(t *testing.T) {
	now := time.Now()
	b := model.AgentProductionBinding{Domain: "ecommerce", CreatedAt: now.Add(-11 * time.Minute), PayloadJSON: "{}"}
	if !productionQuoteExpired(&b) {
		t.Fatal("expired domain quote still eligible")
	}
	b.Domain = "drama"
	if productionQuoteExpired(&b) {
		t.Fatal("fresh production quote rejected")
	}
	payload, _ := json.Marshal(productionPayload{Prepared: productionResult{ExpiresAtUnix: now.Add(-time.Minute).Unix()}})
	b.PayloadJSON = string(payload)
	if !productionQuoteExpired(&b) {
		t.Fatal("native deadline did not override the general deadline")
	}
	a := CloudAgentRequest{CanvasID: "A", BranchID: "one", MemoryScope: "page-1", Production: &AgentProductionIntent{ProjectID: "P"}}
	c := a
	c.MemoryScope = "page-2"
	if productionScope(a) != productionScope(c) {
		t.Fatal("navigation detached production")
	}
	c.BranchID = "two"
	if productionScope(a) == productionScope(c) {
		t.Fatal("branch inherited a production scope")
	}
	c = a
	c.CanvasID = "B"
	if productionScope(a) == productionScope(c) {
		t.Fatal("canvas changed without rebinding")
	}
}
