package app

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image"
	"image/jpeg"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"gorm.io/gorm"
	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/model"
	"yingce/backend/internal/platform"
	"yingce/backend/internal/repository"
)

// Exercises the real project, admission, quota and order paths without starting
// a worker. The final text result is a deterministic provider substitute.
func qualityServiceFixture(t *testing.T) (*Service, *gorm.DB, *model.EcommerceProject, EcommerceQualityRequest) {
	t.Helper()
	s, db, admin := stageModelFixture(t)
	project, req := setupQualityProject(t, s, db, admin)
	return s, db, project, req
}

func setupQualityProject(t *testing.T, s *Service, db *gorm.DB, admin *model.User) (*model.EcommerceProject, EcommerceQualityRequest) {
	t.Helper()
	if s.coordinator == nil {
		s.coordinator = platform.NewCoordinatorWithRedis(nil, t.Name())
		s.platformDomain().Coordinator = s.coordinator
	}
	features := defaultFeatureAvailability()
	features.EcommerceEnabled, features.CreditsEnabled = true, true
	saveAdmissionFeatures(t, s, features)
	if _, err := s.UpdateEcommerceOrchestrationSetting(admin, stageModelSetting()); err != nil {
		t.Fatal(err)
	}
	project, err := s.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	inputs, _ := qualityReportFixture(t)
	for index, ref := range inputs {
		textModelTestResource(t, s, db, ref.ResourceID, textModelTestNoisyPNG(t, 32+index, 24, false))
	}
	image := model.EcommercePlanTask{ID: "slot", TaskID: "source-task", ImageType: "main", SkuID: "blue", Ratio: "1:1"}
	task := model.Task{ID: image.TaskID, Type: "canvas_image", Status: model.TaskStatusSucceeded, UserID: "user", ProjectID: project.ID,
		ResultJSON: `{"images":[{"resourceId":"finished","assetId":"asset-not-resource"}]}`}
	if err = db.Create(&task).Error; err != nil {
		t.Fatal(err)
	}
	draft := EcommerceDraft{ProductName: "水壶", Brand: "测试品牌", References: []EcommerceReference{{ResourceID: "photo", Role: "primary"}, {ResourceID: "variant", Role: "sku"}},
		Skus:          []EcommerceSku{{ID: image.SkuID, Name: "蓝色", ResourceID: "variant", Color: "蓝色", Spec: "1L"}},
		ReferenceMode: "style", LayoutReferences: []EcommerceReference{{ResourceID: "borrowed", Role: "style"}}}
	draftJSON, _ := json.Marshal(draft)
	planJSON, _ := json.Marshal(model.EcommercePlan{Images: []model.EcommercePlanTask{image}})
	project.DraftJSON, project.PlanJSON = string(draftJSON), string(planJSON)
	if err = db.Save(project).Error; err != nil {
		t.Fatal(err)
	}
	return project, EcommerceQualityRequest{RoundID: project.ActiveRoundID, TaskID: image.TaskID, ImageID: image.ID}
}

// Only the provider is local. Exercise the same protocol, resource hydration,
// Worker, billing and delivery recheck used for a real approved inspection.
func professionalQualityUpstream(t *testing.T, db *gorm.DB, firstMismatch bool) *atomic.Int32 {
	t.Helper()
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	t.Setenv("REDIS_URL", "")
	refs, report := qualityReportFixture(t)
	expected := make([]string, len(refs))
	for i := range expected {
		expected[i] = "data:image/png;base64," + base64.StdEncoding.EncodeToString(textModelTestNoisyPNG(t, 32+i, 24, false))
	}
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		verdict := report
		if calls.Add(1) == 1 && firstMismatch {
			verdict = strings.Replace(report, `"code":"color","verdict":"pass"`, `"code":"color","verdict":"mismatch"`, 1)
		}
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		var images []string
		var prompt strings.Builder
		for _, msg := range creationMaps(body["messages"]) {
			for _, part := range creationMaps(msg["content"]) {
				switch stringField(part, "type") {
				case "text":
					prompt.WriteString(stringField(part, "text"))
				case "image_url":
					media, _ := part["image_url"].(map[string]any)
					images = append(images, stringField(media, "url"))
				}
			}
		}
		if body["model"] != "vision-a" || len(images) != 4 || len(images) != len(expected) ||
			!strings.Contains(prompt.String(), "蓝色") || !strings.Contains(prompt.String(), "1L") {
			t.Errorf("unexpected quality payload: model=%v pictures=%d", body["model"], len(images))
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		for i, image := range images {
			if image != expected[i] {
				t.Errorf("wrong pixels for %s image %d (%s)", refs[i].Role, i+1, refs[i].ResourceID)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
		}
		w.Header().Set("Content-Type", "application/json")
		if err := json.NewEncoder(w).Encode(map[string]any{
			"choices": []any{map[string]any{"message": map[string]string{"role": "assistant", "content": verdict}, "finish_reason": "stop"}},
			"usage":   map[string]int{"prompt_tokens": 467, "completion_tokens": 113, "total_tokens": 580},
		}); err != nil {
			t.Error(err)
		}
	}))
	t.Cleanup(server.Close)
	q := db.Model(&model.ModelChannel{}).Where("id = ?", "stage-channel").Updates(map[string]any{"base_url": server.URL, "api_key": "test-only"})
	if q.Error != nil || q.RowsAffected != 1 {
		t.Fatalf("failed to bind the isolated quality channel: %v", q.Error)
	}
	return &calls
}

func TestEcommerceQualityIssueWithoutPolling(t *testing.T) {
	s, db, project, req := qualityServiceFixture(t)
	calls := professionalQualityUpstream(t, db, true)
	worker := New(s.repo, s.dataDir)
	defer worker.Close()
	run := func(mode string) string {
		t.Helper()
		request := req
		request.Mode = mode
		quote, err := s.QuoteEcommerceQuality("user", project.ID, request)
		if err != nil || quote.Status != "quoted" {
			t.Fatalf("quote %s: %+v %v", mode, quote, err)
		}
		request.QuoteKey = quote.QuoteKey
		review, err := s.SubmitEcommerceQuality("user", project.ID, request)
		if err != nil || review.TaskID == "" {
			t.Fatalf("submit %s: %+v %v", mode, review, err)
		}
		if err := worker.ProcessNextTask(); err != nil {
			t.Fatal(err)
		}
		return review.TaskID
	}
	first := run("standard")
	actor := &model.User{ID: "admin", Role: model.UserRoleAdmin, Status: model.UserStatusActive}
	issues, err := s.AdminQualityIssues(t.Context(), actor, AdminQualityIssueQuery{Source: "ecommerce", ProjectID: project.ID})
	if err != nil || len(issues.Items) != 1 || calls.Load() != 1 {
		t.Fatalf("quality signal after worker: %+v %v calls=%d", issues, err, calls.Load())
	}
	row := issues.Items[0]
	if row.Code != "mismatch" || row.EvidenceRefJSON == nil || row.EvidenceRefJSON.ID != first || strings.Contains(row.SafeSummary, "蓝色") {
		t.Fatalf("wrong evidence or leaked report: %+v", row)
	}
	fix, err := s.AdminChangeQualityIssue(t.Context(), actor, row.ID, "fix", AdminQualityIssueAction{Revision: row.Revision, FixAction: "manual", FixNote: "已核对商品图色差"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.AdminChangeQualityIssue(t.Context(), actor, row.ID, "verify", AdminQualityIssueAction{Revision: fix.Revision}); err != nil {
		t.Fatal(err)
	}
	run("deep")
	resolved, err := s.AdminQualityIssue(t.Context(), actor, row.ID)
	if err != nil || resolved.Status != model.QualityIssueResolved || calls.Load() != 2 {
		t.Fatalf("second authorized inspection: %+v %v calls=%d", resolved, err, calls.Load())
	}
}

func TestCloudAgentProfessionalQualityApprovalAndReplay(t *testing.T) {
	for _, action := range []string{"approve", "reject", "changed", "budget", "queued-change", "queued-cancel", "worker"} {
		t.Run(action, func(t *testing.T) {
			s, db, project, qualityReq := qualityServiceFixture(t)
			var calls *atomic.Int32
			if action == "worker" {
				calls = professionalQualityUpstream(t, db, false)
			}
			s.legacyCloudAgentRootTask = false
			req := unboundAgentTestRequest("professional-check-" + action)
			req.PermissionMode = "auto"
			req.ProfessionalSources = []AgentMemorySource{{Type: "ecommerce", ID: project.ID, SubID: "blue", VariantID: "slot"}}
			if action == "budget" {
				req.Budget.MaxCredits = 0.000001
			}
			root, err := s.CreateCloudAgentRun("user", req, "")
			if err != nil {
				t.Fatal(err)
			}
			replay, err := s.CreateCloudAgentRun("user", req, "")
			if err != nil || replay.ID != root.ID {
				t.Fatalf("identity mismatch: %v", err)
			}
			run, state := agentInterjectionState(t, s, root.ID)
			product, err := s.professionalSourceResult("user", state.Request, 0, agenttool.EcommerceGetProduct, "")
			if err != nil || product["skuId"] != "blue" || product["outputIndex"] != 0 || product["resourceId"] != "finished" {
				t.Fatalf("wrong sku: %+v %v", product, err)
			}
			if _, err := s.professionalSourceResult("user", state.Request, 1, agenttool.EcommerceGetProduct, ""); err == nil {
				t.Fatal("unbound source allowed")
			}
			call := cloudAgentCall{ID: "check"}
			call.Function.Name, call.Function.Arguments = agenttool.EcommerceQualityCheck, `{"sourceIndex":0}`
			state.Calls = []cloudAgentCall{call}
			interjectionSaveState(t, s, db, run, &state)
			run, state = agentInterjectionState(t, s, root.ID)
			if _, err := cloudAgentReadProfessional(s.repo, "user", &state, call, s); err == nil {
				t.Fatal("quality started without an approval")
			}
			if err := s.advanceCloudAgentTool(run, &state); err != nil {
				t.Fatal(err)
			}
			run, state = agentInterjectionState(t, s, root.ID)
			count := func(want int64) {
				t.Helper()
				var tasks, orders int64
				if err := db.Model(&model.Task{}).Where("agent_run_id = ? AND operation = ?", root.ID, "text").Count(&tasks).Error; err != nil {
					t.Fatal(err)
				}
				if err := db.Model(&model.BillingOrder{}).Where("user_id = ?", "user").Count(&orders).Error; err != nil {
					t.Fatal(err)
				}
				if tasks != want || orders != want {
					t.Fatalf("tasks=%d orders=%d want=%d", tasks, orders, want)
				}
			}
			count(0)
			if action == "budget" {
				if state.Approval != nil {
					t.Fatal("quoted amount exceeded budget")
				}
				return
			}
			if run.Status != "waiting_approval" || state.Approval == nil || state.Approval.ProfessionalQuality == nil || state.Approval.ProfessionalQuality.AmountMicrocredits != 100 {
				raw, _ := json.Marshal(state.Events)
				t.Fatalf("missing binding or quote: %s %s", run.Status, raw)
			}
			approvalID := state.Approval.ID
			public, err := s.CloudAgentRun("user", root.ID)
			if err != nil {
				t.Fatal(err)
			}
			raw, _ := json.Marshal(public)
			if strings.Contains(string(raw), state.Approval.ProfessionalQuality.Key) {
				t.Fatal("private quote exposed to model or browser")
			}
			if action == "changed" {
				if err := db.Model(&model.EcommerceProject{}).Where("id = ?", project.ID).Update("revision", gorm.Expr("revision + 1")).Error; err != nil {
					t.Fatal(err)
				}
			}
			decision := "approve"
			if action == "reject" {
				decision = "reject"
			}
			for range 2 {
				if err := s.DecideCloudAgentApproval("user", root.ID, approvalID, decision, ""); err != nil {
					t.Fatal(err)
				}
			}
			if action == "reject" || action == "changed" {
				count(0)
				return
			}
			count(1)
			view, err := s.EcommerceQualityStatus("user", project.ID, qualityReq)
			if err != nil || view.Status != "queued" || view.TaskID == "" {
				t.Fatalf("missing business receipt %+v %v", view, err)
			}
			task, err := s.repo.TaskForUser("user", view.TaskID)
			if err != nil || task.AgentRunID != root.ID || task.ApprovalID != approvalID {
				t.Fatalf("lost budget attribution: %v", err)
			}
			if err := s.checkProfessionalQualityDispatch(task); err != nil {
				t.Fatalf("live order was blocked: %v", err)
			}
			if action == "worker" {
				if calls.Load() != 0 {
					t.Fatal("the approval path started the provider without a worker")
				}
				worker := New(s.repo, s.dataDir)
				defer worker.Close()
				if err := worker.ProcessNextTask(); err != nil {
					t.Fatal(err)
				}
				processed, order, err := s.repo.TaskWithBillingForUser("user", task.ID)
				if err != nil || processed == nil || processed.Status != model.TaskStatusSucceeded || order == nil ||
					order.ID != task.BillingOrderID || order.Status != model.BillingStatusSettled || order.ActualAmountMicrocredits != 100 {
					t.Fatalf("quality worker did not settle the original task and order: %v", err)
				}
				current, checkpoint := agentInterjectionState(t, s, root.ID)
				delivery, err := s.recheckCloudAgentDelivery(t.Context(), current, &checkpoint, "", call.ID, task.ID)
				if err != nil || delivery == nil || len(delivery.Items) != 1 || delivery.Items[0].Status != "verified" ||
					delivery.Items[0].TaskID != task.ID || delivery.Items[0].ReviewID != view.ReviewID {
					t.Fatalf("business receipt did not verify the submitted review: %+v %v", delivery, err)
				}
				reused, err := s.QuoteEcommerceQuality("user", project.ID, qualityReq)
				if err != nil || reused == nil || reused.TaskID != task.ID || reused.ReviewID != view.ReviewID ||
					reused.Status != "succeeded" || reused.Report == nil || reused.Report.Verdict != "pass" || reused.Decision != "pending" {
					t.Fatalf("completed inspection was not reused: %+v %v", reused, err)
				}
				result, err := s.professionalSourceResult("user", checkpoint.Request, 0, agenttool.EcommerceGetDelivery, "standard")
				if err != nil || result["qualityTaskId"] != task.ID || result["qualityVerified"] != true ||
					result["skuId"] != "blue" || result["qualityActualMicrocredits"] != int64(100) || calls.Load() != 1 {
					t.Fatalf("unexpected final quality receipt: %+v calls=%d err=%v", result, calls.Load(), err)
				}
				count(1)
				return
			}
			if action == "queued-cancel" {
				before, err := s.professionalQualityCleanup(run)
				if err != nil || before[task.ID] != approvalID {
					t.Fatalf("unsubmitted quality not tracked: %v %v", before, err)
				}
				if err := s.CancelCloudAgent(t.Context(), "user", root.ID); err != nil {
					t.Fatal(err)
				}
				finished, order, err := s.repo.TaskWithBillingForUser("user", task.ID)
				if err != nil || finished.Status != model.TaskStatusCancelled || order == nil || order.Status != model.BillingStatusRefunded {
					t.Fatalf("cancelled quality did not release its order: %v", err)
				}
				return
			}
			if action == "queued-change" {
				if err := db.Model(&model.EcommerceProject{}).Where("id = ?", project.ID).Update("revision", gorm.Expr("revision + 1")).Error; err != nil {
					t.Fatal(err)
				}
				if err := s.checkProfessionalQualityDispatch(task); err == nil {
					t.Fatal("queued review did not recheck the original version")
				}
				// The quote fixture has no worker registry. Exercise the real
				// worker lifecycle against the same project and order.
				t.Setenv("REDIS_URL", "")
				worker := New(s.repo, s.dataDir)
				defer worker.Close()
				if err := worker.ProcessNextTask(); err == nil {
					t.Fatal("stale review dispatched")
				}
				finished, order, err := s.repo.TaskWithBillingForUser("user", task.ID)
				if err != nil || finished.Status != model.TaskStatusFailed || finished.Stage != "商品检查授权不可用" || order == nil || order.Status != model.BillingStatusRefunded {
					t.Fatalf("queued review did not release its order: %v", err)
				}
				return
			}
			_, report := qualityReportFixture(t)
			raw, _ = json.Marshal(map[string]string{"text": report})
			if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": string(raw)}).Error; err != nil {
				t.Fatal(err)
			}
			if err := db.Model(&model.BillingOrder{}).Where("id = ?", task.BillingOrderID).Updates(map[string]any{"status": model.BillingStatusSettled, "actual_amount_microcredits": int64(73)}).Error; err != nil {
				t.Fatal(err)
			}
			result, err := s.professionalSourceResult("user", state.Request, 0, agenttool.EcommerceGetDelivery, "standard")
			if err != nil || result["qualityTaskId"] != task.ID || result["qualityVerdict"] != "pass" || result["humanDecision"] != "pending" || result["qualityActualMicrocredits"] != int64(73) {
				t.Fatalf("wrong quality receipt: %+v %v", result, err)
			}
			count(1)
		})
	}
}

func TestCloudAgentProfessionalBoundCreativeRecords(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	for _, id := range []string{"look", "shot"} {
		if err := db.Create(&model.Resource{ID: id, UserID: "user", Kind: "image", Status: model.ResourceStatusReady, MimeType: "image/png"}).Error; err != nil {
			t.Fatal(err)
		}
	}
	persona, err := s.SaveCreativeRecord("user", "", CreativeRecordInput{Kind: "persona", Name: "阿云", Data: json.RawMessage(`{"source":"authorized","consent":true,"identityLocked":true,"appearance":"左眉尾有痣","imageResourceId":"look","outfits":[{"id":"one","name":"常服","imageResourceId":"look","clothing":"蓝衫","hairstyle":"盘发"}]}`)})
	if err != nil {
		t.Fatal(err)
	}
	remake, err := s.SaveCreativeRecord("user", "", CreativeRecordInput{Kind: "remake", Name: "开场", Data: json.RawMessage(`{"type":"draft","draft":{"source":{"kind":"image","resourceId":"shot"},"plan":{"kind":"image","summary":"开场雨幕","continuity":"保持雨势","shots":[{"id":"a","startMs":0,"endMs":1000,"action":"推门"}]}}}`)})
	if err != nil {
		t.Fatal(err)
	}
	req := CloudAgentRequest{ProfessionalSources: []AgentMemorySource{{Type: "persona", ID: persona.ID, SubID: "one"}, {Type: "remake", ID: remake.ID, SubID: "a"}}}
	if err := s.validateAgentProfessionalSources("user", &req); err != nil {
		t.Fatal(err)
	}
	for index, name := range []string{agenttool.PersonaGetProfile, agenttool.RemakeGetAnalysis} {
		if _, err := s.professionalSourceResult("other", req, index, name, ""); err == nil {
			t.Fatal("cross-user read")
		}
		if _, err := s.professionalSourceResult("user", req, 1-index, name, ""); err == nil {
			t.Fatal("wrong source kind")
		}
		result, err := s.professionalSourceResult("user", req, index, name, "")
		if err != nil || result["evidence"] != "metadata" || index == 0 && result["clothing"] != "蓝衫" || index == 1 && !strings.Contains(stringField(result, "continuity"), "保持雨势") {
			t.Fatalf("wrong profile or analysis: %+v %v", result, err)
		}
	}
	if err := db.Model(&model.Resource{}).Where("id = ?", "look").Update("ETag", "changed").Error; err != nil {
		t.Fatal(err)
	}
	if _, err := s.professionalSourceResult("user", req, 0, agenttool.PersonaGetProfile, ""); err == nil {
		t.Fatal("changed reference accepted")
	}
}

func TestEcommerceQualityAdmissionAndResult(t *testing.T) {
	s, db, project, req := qualityServiceFixture(t)
	if _, err := s.QuoteEcommerceQuality("other", project.ID, req); err == nil {
		t.Fatal("foreign project accepted")
	}
	spoof := creationTextRequest()
	spoof.ProjectID = project.ID
	spoof.Input["metadata"] = map[string]any{"source": "ecommerce-agent", "stage": ecommerceQualityStage, "ecommerceProjectId": project.ID}
	if _, err := s.CreateTask("user", spoof); err == nil {
		t.Fatal("public task bypassed quality quote")
	}
	quote, err := s.QuoteEcommerceQuality("user", project.ID, req)
	if err != nil || quote.Status != "quoted" || quote.QuoteKey == "" || quote.AmountMicrocredits == nil || *quote.AmountMicrocredits <= 0 || quote.Estimated || len(quote.Inputs) != 4 {
		t.Fatalf("quote %+v %v", quote, err)
	}
	again, err := s.QuoteEcommerceQuality("user", project.ID, req)
	if err != nil || again.QuoteKey != quote.QuoteKey {
		t.Fatalf("unstable quote %+v %v", again, err)
	}
	var count int64
	if err = db.Model(&model.BillingOrder{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("quote charged %v: %d", err, count)
	}
	req.QuoteKey = quote.QuoteKey
	submitted, err := s.SubmitEcommerceQuality("user", project.ID, req)
	if err != nil || submitted.Status != "queued" || submitted.TaskID == "" {
		t.Fatalf("submit %+v %v", submitted, err)
	}
	repeated, err := s.SubmitEcommerceQuality("user", project.ID, req)
	if err != nil || repeated.TaskID != submitted.TaskID {
		t.Fatalf("duplicate task %+v %v", repeated, err)
	}
	saved, err := s.repo.TaskForUser("user", submitted.TaskID)
	if err != nil {
		t.Fatal(err)
	}
	var input canvasGenerationInput
	if err := json.Unmarshal([]byte(saved.InputJSON), &input); err != nil {
		t.Fatal(err)
	}
	if err := s.hydrateGenerationMedia("user", &input, providerMediaHydrationPolicy{forceBase64: true}); err != nil {
		t.Fatal(err)
	}
	content, err := textChatContent(input)
	parts, ok := content.([]map[string]any)
	if err != nil || !ok || len(parts) != 5 {
		t.Fatalf("missing real picture input: %v", err)
	}
	for index, part := range parts[1:] {
		image, _ := part["image_url"].(map[string]any)
		want := "data:image/png;base64," + base64.StdEncoding.EncodeToString(textModelTestNoisyPNG(t, 32+index, 24, false))
		if image["url"] != want {
			t.Fatalf("image %d differed from the selected resource", index+1)
		}
	}
	var orders []model.BillingOrder
	if err = db.Find(&orders).Error; err != nil || len(orders) != 1 || !orders[0].ChargeLimitSet || orders[0].ChargeLimitMicrocredits != *quote.AmountMicrocredits {
		t.Fatalf("order count or authorized amount invalid %v", err)
	}
	_, report := qualityReportFixture(t)
	result, _ := json.Marshal(map[string]string{"text": report})
	if err = db.Model(&model.Task{}).Where("id = ?", submitted.TaskID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": string(result)}).Error; err != nil {
		t.Fatal(err)
	}
	view, err := s.EcommerceQualityStatus("user", project.ID, req)
	if err != nil || view.Report == nil || view.Report.Verdict != "pass" || view.Decision != "pending" {
		t.Fatalf("result %+v %v", view, err)
	}
	req.ReviewID, req.Decision, req.Note = view.ReviewID, "rejected", "确认原图标签后退回"
	req.ExpectedDecisionRevision = &view.DecisionRevision
	view, err = s.DecideEcommerceQuality("user", project.ID, req)
	if err != nil || view.DecisionRevision != 1 || view.Decision != "rejected" || view.Report.Verdict != "pass" {
		t.Fatalf("manual decision rewrote verdict %+v %v", view, err)
	}
	repeat, err := s.DecideEcommerceQuality("user", project.ID, req)
	if err != nil || repeat.DecisionRevision != 1 || repeat.Note != req.Note {
		t.Fatalf("same request created another decision: %+v %v", repeat, err)
	}
	other := req
	other.Decision, other.Note = "approved", "另一台设备旧页面"
	var conflict *AppError
	if _, err := s.DecideEcommerceQuality("user", project.ID, other); !errors.As(err, &conflict) || conflict.Status != 409 {
		t.Fatalf("outdated decision not rejected: %v", err)
	}
	other.ExpectedDecisionRevision = nil
	if _, err := s.DecideEcommerceQuality("user", project.ID, other); err == nil {
		t.Fatal("accepted an unversioned decision")
	}
	other.ExpectedDecisionRevision = &view.DecisionRevision
	other.Note = "核对实物后通过"
	accepted, err := s.DecideEcommerceQuality("user", project.ID, other)
	if err != nil || accepted.DecisionRevision != 2 || accepted.Decision != "approved" {
		t.Fatalf("could not after refresh approve an item: %+v %v", accepted, err)
	}
	var history []model.EcommerceQualityDecision
	if err := db.Where("user_id = ? AND project_id = ? AND review_id = ?", "user", project.ID, view.ReviewID).Order("revision").Find(&history).Error; err != nil || len(history) != 2 || history[0].Decision != "rejected" || history[0].Note != req.Note || history[1].Decision != "approved" || history[1].Revision != 2 {
		t.Fatalf("decision history lost or duplicated %+v %v", history, err)
	}
	var draft EcommerceDraft
	if err = json.Unmarshal([]byte(project.DraftJSON), &draft); err != nil {
		t.Fatal(err)
	}
	draft.Skus[0].Color = "绿色"
	changed, _ := json.Marshal(draft)
	if err = db.Model(project).Update("draft_json", string(changed)).Error; err != nil {
		t.Fatal(err)
	}
	stale, err := s.EcommerceQualityStatus("user", project.ID, req)
	if err != nil || stale.Status != "idle" || stale.Report != nil || stale.Decision != "" {
		t.Fatalf("stale result %+v %v", stale, err)
	}
	if _, err = s.SubmitEcommerceQuality("user", project.ID, req); err == nil {
		t.Fatal("accepted an obsolete quote")
	}
	if _, err = s.DecideEcommerceQuality("user", project.ID, req); err == nil {
		t.Fatal("approved an obsolete inspection")
	}
}

func TestEcommerceQualityLocalPNGPreflight(t *testing.T) {
	s, db, project, req := qualityServiceFixture(t)
	path := s.resourceObjectPath("finished.png")
	encode := func(alpha byte) []byte {
		t.Helper()
		pixels := image.NewNRGBA(image.Rect(0, 0, 24, 24))
		pixels.Pix[len(pixels.Pix)-1] = alpha
		encoder := png.Encoder{CompressionLevel: png.NoCompression}
		var out bytes.Buffer
		if err := encoder.Encode(&out, pixels); err != nil {
			t.Fatal(err)
		}
		return out.Bytes()
	}
	save := func(data []byte) {
		t.Helper()
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	visible := encode(255)
	var jpegData bytes.Buffer
	if err := jpeg.Encode(&jpegData, image.NewRGBA(image.Rect(0, 0, 16, 16)), nil); err != nil {
		t.Fatal(err)
	}
	save(jpegData.Bytes())
	if _, problem := s.inspectEcommerceLocalPNG(model.Resource{Provider: "local", MimeType: "image/png", ObjectKey: "finished.png", Size: int64(jpegData.Len())}); problem != "" {
		t.Fatalf("a legacy JPEG labelled as PNG must remain usable: %s", problem)
	}
	if err := db.Model(&model.Resource{}).Where("id = ?", "finished").Update("size", len(visible)).Error; err != nil {
		t.Fatal(err)
	}
	save(visible)
	view, err := s.QuoteEcommerceQuality("user", project.ID, req)
	if err != nil || view.QuoteKey == "" {
		t.Fatalf("partly transparent PNG rejected: %+v %v", view, err)
	}
	req.QuoteKey = view.QuoteKey
	save(encode(128))
	if _, err := s.SubmitEcommerceQuality("user", project.ID, req); err == nil {
		t.Fatal("accepted a different PNG of the same size after quoting")
	}
	visible[len(visible)-1] ^= 1
	for issue, data := range map[string][]byte{"完全透明": encode(0), "数据损坏": visible} {
		save(data)
		view, err = s.QuoteEcommerceQuality("user", project.ID, req)
		if err != nil || view.Status != "unavailable" || view.QuoteKey != "" || !strings.Contains(view.Message, issue) {
			t.Fatalf("missing %s: %+v %v", issue, view, err)
		}
	}
	var orders int64
	if err := db.Model(&model.BillingOrder{}).Count(&orders).Error; err != nil || orders != 0 {
		t.Fatalf("preflight created orders: %d %v", orders, err)
	}
}

func TestEcommerceQualityRunIsolation(t *testing.T) {
	s, db, project, req := qualityServiceFixture(t)
	quoted, err := s.QuoteEcommerceQuality("user", project.ID, req)
	if err != nil || quoted.QuoteKey == "" {
		t.Fatalf("initial quote %v: %v", quoted, err)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", req.TaskID).Update("route_run", gorm.Expr("route_run + 1")).Error; err != nil {
		t.Fatal(err)
	}
	req.QuoteKey = quoted.QuoteKey
	if _, err := s.SubmitEcommerceQuality("user", project.ID, req); err == nil {
		t.Fatal("a new run must not spend an earlier run's quote")
	}
}

func TestEcommerceQualityRejectsExpiredOrIncompleteEvidence(t *testing.T) {
	s, db, project, req := qualityServiceFixture(t)
	quote, err := s.QuoteEcommerceQuality("user", project.ID, req)
	if err != nil {
		t.Fatal(err)
	}
	req.QuoteKey = quote.QuoteKey
	if err = db.Model(&model.EcommerceQualityReview{}).Where("id = ?", quote.ReviewID).Update("expires_at", time.Now().Add(-time.Minute)).Error; err != nil {
		t.Fatal(err)
	}
	if _, err = s.SubmitEcommerceQuality("user", project.ID, req); err == nil {
		t.Fatal("expired quote accepted")
	}
	profile := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceChatCompletion), "vision-a")
	profile.Text.References.MaxImages = 1
	if err = db.Model(&model.ChannelModel{}).Where("id = ?", "vision-a").Update("capability_config_json", mustEncodeModelCapabilityConfig(t, profile)).Error; err != nil {
		t.Fatal(err)
	}
	view, err := s.QuoteEcommerceQuality("user", project.ID, req)
	if err != nil || view.Status != "unavailable" || view.Report == nil || view.Report.Verdict != "unknown" || view.QuoteKey != "" {
		t.Fatalf("unsupported model %+v %v", view, err)
	}
	var count int64
	if err = db.Model(&model.BillingOrder{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("charged without supported evidence %v: %d", err, count)
	}
}

func TestEcommerceQualityRetryRequiresVerifiedReleaseAndNewQuote(t *testing.T) {
	s, db, project, req := qualityServiceFixture(t)
	first, err := s.QuoteEcommerceQuality("user", project.ID, req)
	if err != nil {
		t.Fatal(err)
	}
	req.QuoteKey = first.QuoteKey
	view, err := s.SubmitEcommerceQuality("user", project.ID, req)
	if err != nil {
		t.Fatal(err)
	}
	task, err := s.repo.TaskForUser("user", view.TaskID)
	if err != nil {
		t.Fatal(err)
	}
	if err = db.Model(task).Update("status", model.TaskStatusCancelled).Error; err != nil {
		t.Fatal(err)
	}
	blocked, err := s.QuoteEcommerceQuality("user", project.ID, req)
	if err != nil || blocked.Status != "cancelled" || blocked.QuoteKey != "" {
		t.Fatalf("replayed while reservation was unresolved: %+v %v", blocked, err)
	}
	if err = s.repo.RefundBillingOrder(task.BillingOrderID, "cancelled before the worker ran"); err != nil {
		t.Fatal(err)
	}
	fresh, err := s.QuoteEcommerceQuality("user", project.ID, req)
	if err != nil || fresh.Status != "quoted" || fresh.QuoteKey == first.QuoteKey || fresh.ReviewID == first.ReviewID {
		t.Fatalf("retry must issue a new quote: %+v %v", fresh, err)
	}
	if _, err = s.SubmitEcommerceQuality("user", project.ID, req); err == nil {
		t.Fatal("old approval authorized a second task")
	}
	var count int64
	if err = db.Model(&model.BillingOrder{}).Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("re-quoting automatically submitted a retry: %d %v", count, err)
	}
}

func TestEcommerceQualityTaskLimitAndQueueAtomicity(t *testing.T) {
	s, db, project, req := qualityServiceFixture(t)
	quote, err := s.QuoteEcommerceQuality("user", project.ID, req)
	if err != nil {
		t.Fatal(err)
	}
	req.QuoteKey = quote.QuoteKey
	policy, err := s.RuntimePolicy()
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < policy.Request.TaskCreatePerMinute; i++ {
		allowed, err := s.AllowRequest(context.Background(), "tasks:user", policy.Request.TaskCreatePerMinute, time.Minute)
		if err != nil || !allowed {
			t.Fatalf("setup quota: %v", err)
		}
	}
	var rejected *AppError
	if _, err = s.SubmitEcommerceQuality("user", project.ID, req); !errors.As(err, &rejected) || rejected.Status != 429 {
		t.Fatalf("expected task rate limit: %v", err)
	}
	// The scheduler admitted this item separately. A failed transaction callback
	// must not leave behind a paid task or prevent the same quote being reused.
	queue := req
	queue.queueAdmission = func(*repository.Repository, string) error { return repository.ErrEcommerceRoundConflict }
	if _, err = s.SubmitEcommerceQuality("user", project.ID, queue); err == nil {
		t.Fatal("accepted untracked task")
	}
	var count int64
	if err = db.Model(&model.BillingOrder{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("billed despite rejection: %v %d", err, count)
	}
	var admitted string
	queue.queueAdmission = func(tx *repository.Repository, id string) error {
		admitted = id
		_, err := tx.TaskForUser("user", id)
		return err
	}
	saved, err := s.SubmitEcommerceQuality("user", project.ID, queue)
	if err != nil || admitted == "" || saved.TaskID != admitted {
		t.Fatalf("queue receipt mismatch: %+v %v", saved, err)
	}
	repeated, err := s.SubmitEcommerceQuality("user", project.ID, req)
	if err != nil || repeated.TaskID != admitted {
		t.Fatalf("receipt replay consumed quota: %+v %v", repeated, err)
	}
	if err = db.Model(&model.BillingOrder{}).Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("expected one charge: %v %d", err, count)
	}
}
