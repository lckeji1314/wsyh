package app

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/database"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// approvalFollowUpFixture 准备一轮停在审批上的画布写入：模型请求把节点改名，等待用户批准。
// 数据只写临时数据库，不启动 Pi、不调用收费模型。
func approvalFollowUpFixture(t *testing.T) (*Service, string, string) {
	t.Helper()
	db := agentPermissionsDB(t)
	if err := db.AutoMigrate(database.Models()...); err != nil {
		t.Fatal(err)
	}
	s := &Service{repo: repository.New(db), dataDir: t.TempDir(), disablePiRuntime: true}
	t.Cleanup(s.closeCloudAgentApprovalFollowUps)
	if err := os.WriteFile(filepath.Join(s.dataDir, ".settings-key"), make([]byte, 32), 0o600); err != nil {
		t.Fatal(err)
	}
	doc := map[string]any{"nodes": []any{map[string]any{"id": "story", "type": "text", "title": "原标题", "content": "正文"}}, "connections": []any{}}
	raw, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	profile := mustEncodeModelCapabilityConfig(t, DefaultModelCapabilityConfigForModel("chat-completion", "text-test"))
	for _, row := range []any{
		&model.User{ID: "user", Username: "user", Role: model.UserRoleUser, Status: model.UserStatusActive},
		&model.CanvasProject{ID: "agent-canvas", UserID: "user", PayloadJSON: string(raw)},
		&model.ModelChannel{ID: "channel", Scope: model.ChannelScopeSystem, Name: "测试", Enabled: true},
		&model.ChannelModel{ID: "cm", ChannelID: "channel", ModelKey: "text-test", Capability: "text", Protocol: model.ChannelInterfaceChatCompletion, CapabilityConfigJSON: profile, BillingMode: "fixed_request", UnitPriceMicrocredits: 100, PriceConfigured: true, Enabled: true},
		&model.ChannelModelPriceTier{ID: "tier", ChannelModelID: "cm", SelectorKey: "{}", SelectorJSON: "{}", BillingMode: "fixed_request", UnitPriceMicrocredits: 100, PriceConfigured: true, Enabled: true},
		&model.CreditAccount{UserID: "user", AvailableMicrocredits: 10000},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	req := agentTestRequest()
	req.PermissionMode = "request_approval"
	root, err := s.CreateCloudAgentRun("user", req, "")
	if err != nil {
		t.Fatal(err)
	}
	run, state := agentInterjectionState(t, s, root.ID)
	call := cloudAgentCall{ID: "rename-story"}
	call.Function.Name = "canvas_apply_ops"
	args, err := json.Marshal(map[string]any{"snapshotHash": cloudAgentCanvasHash(doc), "ops": []any{map[string]any{"type": "update_node", "id": "story", "patch": map[string]any{"title": "新标题"}}}})
	if err != nil {
		t.Fatal(err)
	}
	call.Function.Arguments = string(args)
	state.Calls = []cloudAgentCall{call}
	state.CallIndex = 0
	run.Status = "running"
	approvalPauseSaveState(t, s, db, run, &state)
	run, state = agentInterjectionState(t, s, root.ID)
	if err := s.advanceCloudAgentTool(run, &state); err != nil {
		t.Fatal(err)
	}
	run, state = agentInterjectionState(t, s, root.ID)
	if run.Status != "waiting_approval" || state.Approval == nil {
		t.Fatalf("fixture did not pause for approval: status=%s", run.Status)
	}
	return s, root.ID, state.Approval.ID
}

func approvalFollowUpCanvas(t *testing.T, s *Service) (string, int64) {
	t.Helper()
	canvas, err := s.repo.CanvasProjectForUser("user", "agent-canvas")
	if err != nil {
		t.Fatal(err)
	}
	doc, err := creationDocument(canvas.PayloadJSON)
	if err != nil {
		t.Fatal(err)
	}
	title, _ := creationMaps(doc["nodes"])[0]["title"].(string)
	return title, canvas.Revision
}

// 决定落库后、被批准的调用执行前，运行已经是 running。这段间隙里启动的 Pi 会话
// （恢复扫描、幂等重放）不能开一轮模型；决定请求还在收尾时只让出，请求在落库后
// 失败时由会话接手收尾，调用只执行一次并把结果交回 Pi。
func TestCloudAgentPiSessionYieldsApprovedCallToApprovalFollowUp(t *testing.T) {
	s, runID, approvalID := approvalFollowUpFixture(t)
	key := cloudAgentApprovalFollowUpKey(runID, approvalID)

	// 测试先占住收尾登记，模拟另一个决定请求正在收尾：本次决定只落库、不执行。
	if !s.claimCloudAgentApprovalFollowUp(key) {
		t.Fatal("follow-up claim was not available")
	}
	if err := s.DecideCloudAgentApproval("user", runID, approvalID, "approve", ""); err != nil {
		t.Fatal(err)
	}
	run, state := agentInterjectionState(t, s, runID)
	if !cloudAgentApprovedCallPending(run, &state, approvalID) {
		t.Fatalf("decision without the follow-up claim executed the call: status=%s approval=%+v", run.Status, state.Approval)
	}

	if err := s.runCloudAgentPiSession(context.Background(), "user", runID); err != nil {
		t.Fatal(err)
	}
	s.approvalFollowUpWg.Wait()
	run, state = agentInterjectionState(t, s, runID)
	if !cloudAgentApprovedCallPending(run, &state, approvalID) || state.ActiveTaskID != "" {
		t.Fatalf("Pi session ran while the decision request owned the approval: status=%s activeTask=%q", run.Status, state.ActiveTaskID)
	}
	if title, revision := approvalFollowUpCanvas(t, s); title != "原标题" || revision != 1 {
		t.Fatalf("canvas changed before the approved call was executed: title=%q revision=%d", title, revision)
	}

	// 决定请求在落库后退出（收尾失败或进程重启）：下一个 Pi 会话接手收尾。
	s.releaseCloudAgentApprovalFollowUp(key)
	if err := s.runCloudAgentPiSession(context.Background(), "user", runID); err != nil {
		t.Fatal(err)
	}
	s.approvalFollowUpWg.Wait()
	run, state = agentInterjectionState(t, s, runID)
	if run.Status != "running" || state.Approval != nil || state.CallIndex != 1 || state.ActiveTaskID != "" {
		t.Fatalf("follow-up did not execute the approved call once: status=%s approval=%+v callIndex=%d activeTask=%q", run.Status, state.Approval, state.CallIndex, state.ActiveTaskID)
	}
	if state.PiResumePrompt == "" {
		t.Fatal("follow-up did not hand the approved result back to Pi")
	}
	if title, revision := approvalFollowUpCanvas(t, s); title != "新标题" || revision != 2 {
		t.Fatalf("approved canvas write missing: title=%q revision=%d", title, revision)
	}

	// 调用已执行：再次收尾与重送同一决定都不能再写画布。
	if err := s.continueApprovedCloudAgentCall("user", runID, approvalID); err != nil {
		t.Fatal(err)
	}
	if err := s.DecideCloudAgentApproval("user", runID, approvalID, "approve", ""); err != nil {
		t.Fatal(err)
	}
	if _, revision := approvalFollowUpCanvas(t, s); revision != 2 {
		t.Fatalf("approved call executed twice: canvas revision=%d", revision)
	}
}

// 关闭后不再接手新的收尾，未执行的审批留给下次启动。
func TestCloudAgentApprovalFollowUpStopsAfterClose(t *testing.T) {
	s, runID, approvalID := approvalFollowUpFixture(t)
	key := cloudAgentApprovalFollowUpKey(runID, approvalID)
	if !s.claimCloudAgentApprovalFollowUp(key) {
		t.Fatal("follow-up claim was not available")
	}
	if err := s.DecideCloudAgentApproval("user", runID, approvalID, "approve", ""); err != nil {
		t.Fatal(err)
	}
	s.releaseCloudAgentApprovalFollowUp(key)
	s.closeCloudAgentApprovalFollowUps()

	s.startCloudAgentApprovalFollowUp("user", runID, approvalID)
	s.approvalFollowUpWg.Wait()
	run, state := agentInterjectionState(t, s, runID)
	if !cloudAgentApprovedCallPending(run, &state, approvalID) {
		t.Fatalf("closed service still executed the approved call: status=%s", run.Status)
	}
}

type novelApprovalFixture struct {
	service    *Service
	db         *gorm.DB
	runID      string
	approvalID string
	projectID  string
	chapterID  string
	planID     string
	toolName   string
}

func novelCandidateApprovalFixture(t *testing.T, setup ...func(*Service, *gorm.DB, *CloudAgentRequest, *cloudAgentCall)) novelApprovalFixture {
	t.Helper()
	s, db, _, _ := creationTestService(t)
	s.legacyCloudAgentRootTask = false
	if err := os.WriteFile(filepath.Join(s.dataDir, ".settings-key"), make([]byte, 32), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.ModelChannel{}).Where("id = ?", "channel").Updates(map[string]any{"base_url": "https://example.com", "api_key": "novel-agent-test-secret", "api_format": "openai"}).Error; err != nil {
		t.Fatal(err)
	}
	settings, err := json.Marshal(NovelSettings{Language: "zh-CN", ChapterCount: 2, WordsPerChapter: 1000, GenerationMode: "manual", Model: NovelModelChoice{ChannelID: "channel", ModelKey: "text-test", Label: "章节测试模型"}, WorldBible: NovelWorldBible{CoreWorldview: "作者确认的世界观"}})
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{
		&model.SystemSetting{Key: featureAvailabilitySettingKey, ValueJSON: `{"novelEnabled":true,"creditsEnabled":true}`},
		&model.NovelProject{ID: "novel-approval-project", UserID: "user", Name: "审批作品", Synopsis: "已保存的作品简介", SettingsJSON: string(settings), Status: "writing"},
		&model.NovelChapter{ID: "novel-approval-chapter", ProjectID: "novel-approval-project", Number: 1, Title: "当前章节", Outline: "已保存的章节要点", Content: "作者已有正文", Revision: 1},
		&model.NovelProject{ID: "novel-other-project", UserID: "user", Name: "另一作品", SettingsJSON: string(settings)},
		&model.NovelChapter{ID: "novel-other-chapter", ProjectID: "novel-other-project", Number: 1, Revision: 1},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	req := agentTestRequest()
	req.CanvasID, req.NovelProjectID, req.NovelChapterID = "", "novel-approval-project", "novel-approval-chapter"
	req.PermissionMode, req.ContextScope = "request_approval", []string{"novel"}
	req.Budget.MaxGenerationTasks = 1
	req.Budget.MaxVideoSeconds = 0
	call := cloudAgentCall{ID: "novel-candidate-call"}
	call.Function.Name = "generate_novel_chapter_candidate"
	call.Function.Arguments = `{"chapterId":"novel-approval-chapter","revision":1,"instruction":"生成独立候选，保留作者正式稿","maxOutputTokens":1024}`
	for _, configure := range setup {
		configure(s, db, &req, &call)
	}
	root, err := s.CreateCloudAgentRun("user", req, "")
	if err != nil {
		t.Fatal(err)
	}
	run, state := agentInterjectionState(t, s, root.ID)
	state.Calls, state.CallIndex, run.Status = []cloudAgentCall{call}, 0, "running"
	approvalPauseSaveState(t, s, db, run, &state)
	run, state = agentInterjectionState(t, s, root.ID)
	if err := s.advanceCloudAgentTool(run, &state); err != nil {
		t.Fatal(err)
	}
	run, state = agentInterjectionState(t, s, root.ID)
	if run.Status != "waiting_approval" || state.Approval == nil {
		t.Fatalf("novel tool did not await approval: status=%s", run.Status)
	}
	fixture := novelApprovalFixture{service: s, db: db, runID: root.ID, approvalID: state.Approval.ID, projectID: req.NovelProjectID, chapterID: "novel-approval-chapter", toolName: call.Function.Name}
	if req.NovelContext != nil {
		fixture.planID = req.NovelContext.PlanNodeID
	}
	return fixture
}

func novelBusinessApprovalFixture(t *testing.T, toolName string) novelApprovalFixture {
	t.Helper()
	if toolName == "generate_novel_chapter_candidate" {
		return novelCandidateApprovalFixture(t)
	}
	return novelCandidateApprovalFixture(t, func(s *Service, db *gorm.DB, req *CloudAgentRequest, call *cloudAgentCall) {
		c := &CloudAgentNovelContext{View: "body", ChapterID: req.NovelChapterID, ChapterRevision: 1, WritingContext: model.NovelWritingContext{CurrentChapter: true}}
		args := map[string]any{"chapterId": req.NovelChapterID, "revision": 1, "maxOutputTokens": 1024}
		switch toolName {
		case "generate_novel_plan_candidate":
			node, err := s.CreateNovelPlanNode("user", req.NovelProjectID, CreateNovelPlanNodeRequest{Kind: "direction", Draft: model.NovelPlanDraft{Title: "作者的方向", Instruction: "保留已保存指导", Fields: map[string]string{"premise": "作者原始设定", "theme": "保留主题"}}})
			if err != nil {
				t.Fatal(err)
			}
			req.NovelChapterID = ""
			c = &CloudAgentNovelContext{View: "planning", PlanNodeID: node.ID, PlanRevision: node.Revision}
			args = map[string]any{"nodeId": node.ID, "revision": node.Revision, "scope": []string{"premise"}, "instruction": "只完善本次设定", "maxOutputTokens": 1024}
		case "revise_novel_chapter_candidate":
			if err := db.Model(&model.NovelChapter{}).Where("id = ?", req.NovelChapterID).UpdateColumn("content", "开头🙂需要修改的段落结尾").Error; err != nil {
				t.Fatal(err)
			}
			c.Selection = &model.NovelWritingSelection{From: 2, To: 8, Text: "🙂需要修改"}
			args["kind"], args["instruction"] = "rewrite", "改写所选句子并保留前后正文"
		case "audit_novel_chapter":
			args["checks"] = []string{"style"}
		case "extract_novel_story_state":
		default:
			t.Fatal("unknown novel fixture tool", toolName)
		}
		req.NovelContext = c
		encoded, err := json.Marshal(args)
		if err != nil {
			t.Fatal(err)
		}
		call.Function.Name, call.Function.Arguments = toolName, string(encoded)
	})
}

func (f novelApprovalFixture) preview(t *testing.T) *CloudAgentNovelPreviewResponse {
	t.Helper()
	preview, err := f.service.PreviewCloudAgentNovelApproval("user", f.runID, f.approvalID, CloudAgentNovelSettings{Model: NovelModelChoice{ChannelID: "channel", ModelKey: "text-test", Label: "章节测试模型"}, Config: map[string]any{"channelId": "channel", "model": "text-test"}})
	if err != nil {
		t.Fatal(err)
	}
	if preview.Approval == nil || preview.Approval.PreparedNovel == nil || preview.Approval.PreparedNovel.Hash == "" || preview.Preview.Prompt == "" {
		t.Fatalf("preview lacks approved material identity: %+v", preview)
	}
	return preview
}

// Hold the ordinary follow-up claim so tests advance the real executor directly,
// without starting a waiter or an upstream model process.
func (f novelApprovalFixture) decide(t *testing.T, hash string) error {
	t.Helper()
	key := cloudAgentApprovalFollowUpKey(f.runID, f.approvalID)
	if !f.service.claimCloudAgentApprovalFollowUp(key) {
		t.Fatal("novel approval follow-up claim was unavailable")
	}
	defer f.service.releaseCloudAgentApprovalFollowUp(key)
	return f.service.DecideCloudAgentNovelApproval("user", f.runID, f.approvalID, "approve", "", &CloudAgentNovelDecision{PreparedHash: hash})
}

func (f novelApprovalFixture) assertNoCandidate(t *testing.T) {
	t.Helper()
	for _, row := range []any{&model.NovelChapterCandidate{}, &model.NovelPlanCandidate{}, &model.NovelAuditReport{}, &model.NovelStoryAnalysis{}, &model.Task{}} {
		var count int64
		if err := f.db.Model(row).Where("project_id = ?", f.projectID).Count(&count).Error; err != nil || count != 0 {
			t.Fatalf("unexpected novel side effect %T: count=%d error=%v", row, count, err)
		}
	}
	var count int64
	if err := f.db.Model(&model.BillingOrder{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("unsubmitted approval created billing orders: %d %v", count, err)
	}
	chapter, err := f.service.repo.GetNovelChapterByID(f.projectID, f.chapterID)
	if err != nil || chapter.TaskID != "" {
		t.Fatalf("unsubmitted approval bound a task: %+v %v", chapter, err)
	}
}

func (f novelApprovalFixture) assertSingleBusinessTask(t *testing.T) {
	t.Helper()
	for name, row := range map[string]any{"chapter": &model.NovelChapterCandidate{}, "plan": &model.NovelPlanCandidate{}, "audit": &model.NovelAuditReport{}, "story": &model.NovelStoryAnalysis{}, "task": &model.Task{}} {
		want := int64(0)
		if name == "task" || name == "chapter" && (f.toolName == "generate_novel_chapter_candidate" || f.toolName == "revise_novel_chapter_candidate") || name == "plan" && f.toolName == "generate_novel_plan_candidate" || name == "audit" && f.toolName == "audit_novel_chapter" || name == "story" && f.toolName == "extract_novel_story_state" {
			want = 1
		}
		var count int64
		if err := f.db.Model(row).Where("project_id = ?", f.projectID).Count(&count).Error; err != nil || count != want {
			t.Fatalf("unexpected %s record count: got=%d want=%d error=%v", name, count, want, err)
		}
	}
	var count int64
	if err := f.db.Model(&model.BillingOrder{}).Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("novel operation must create one billing order: %d %v", count, err)
	}
}

func TestCloudAgentNovelApprovalPreviewIsReadOnlyAndPrivate(t *testing.T) {
	f := novelCandidateApprovalFixture(t)
	f.assertNoCandidate(t)
	preview := f.preview(t)
	f.assertNoCandidate(t)
	if _, err := f.service.PreviewCloudAgentNovelApproval("other", f.runID, f.approvalID, CloudAgentNovelSettings{}); err == nil {
		t.Fatal("foreign user previewed novel material")
	}
	run, err := f.service.CloudAgentRun("user", f.runID)
	if err != nil {
		t.Fatal(err)
	}
	for _, output := range []any{preview, run} {
		raw, err := json.Marshal(output)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(raw), "novel-agent-test-secret") || strings.Contains(string(raw), `"apiKey"`) || strings.Contains(string(raw), `"encryptedApiKey"`) || strings.Contains(string(raw), `"inputJSON"`) {
			t.Fatal("novel approval output exposed provider credentials or task input")
		}
	}
	if err := f.decide(t, "different-prepared-hash"); err == nil {
		t.Fatal("approval accepted a different preview identity")
	}
	f.assertNoCandidate(t)
}

func TestCloudAgentNovelApprovalRejectsChangedMaterial(t *testing.T) {
	for _, change := range []string{"chapter revision", "chapter text", "project synopsis", "project settings", "foreign chapter"} {
		t.Run(change, func(t *testing.T) {
			f := novelCandidateApprovalFixture(t)
			preview := f.preview(t)
			var err error
			switch change {
			case "chapter revision":
				err = f.db.Model(&model.NovelChapter{}).Where("id = ?", f.chapterID).UpdateColumn("revision", 2).Error
			case "chapter text":
				err = f.db.Model(&model.NovelChapter{}).Where("id = ?", f.chapterID).UpdateColumn("content", "审批后手改的正文").Error
			case "project synopsis":
				err = f.db.Model(&model.NovelProject{}).Where("id = ?", f.projectID).UpdateColumn("synopsis", "审批后修改的故事方向").Error
			case "project settings":
				project, readErr := f.service.repo.GetNovelProject("user", f.projectID)
				if readErr != nil {
					t.Fatal(readErr)
				}
				var settings NovelSettings
				if err := json.Unmarshal([]byte(project.SettingsJSON), &settings); err != nil {
					t.Fatal(err)
				}
				settings.WorldBible.CoreWorldview = "审批后修改的世界观"
				raw, marshalErr := json.Marshal(settings)
				if marshalErr != nil {
					t.Fatal(marshalErr)
				}
				err = f.db.Model(&model.NovelProject{}).Where("id = ?", f.projectID).UpdateColumn("settings_json", string(raw)).Error
			case "foreign chapter":
				err = f.db.Model(&model.NovelChapter{}).Where("id = ?", f.chapterID).UpdateColumn("project_id", "novel-other-project").Error
			}
			if err != nil {
				t.Fatal(err)
			}
			if err := f.decide(t, preview.Approval.PreparedNovel.Hash); err == nil {
				run, state := agentInterjectionState(t, f.service, f.runID)
				_ = f.service.advanceCloudAgentTool(run, &state)
			}
			if change == "foreign chapter" {
				if err := f.db.Model(&model.NovelChapter{}).Where("id = ?", f.chapterID).UpdateColumn("project_id", f.projectID).Error; err != nil {
					t.Fatal(err)
				}
			}
			f.assertNoCandidate(t)
		})
	}
}

func TestCloudAgentNovelApprovalCheckpointRollbackAndReplay(t *testing.T) {
	for _, toolName := range []string{"generate_novel_chapter_candidate", "generate_novel_plan_candidate", "revise_novel_chapter_candidate", "audit_novel_chapter", "extract_novel_story_state"} {
		t.Run(toolName, func(t *testing.T) {
			f := novelBusinessApprovalFixture(t, toolName)
			original, err := f.service.repo.GetNovelChapterByID(f.projectID, f.chapterID)
			if err != nil {
				t.Fatal(err)
			}
			preview := f.preview(t)
			if err := f.decide(t, preview.Approval.PreparedNovel.Hash); err != nil {
				t.Fatal(err)
			}
			callback := "novel_approval_checkpoint_failure"
			injected := false
			if err := f.db.Callback().Update().Before("gorm:update").Register(callback, func(tx *gorm.DB) {
				if execution, ok := tx.Statement.Dest.(*model.CloudAgentExecution); ok && execution.ID == f.runID && execution.MediaTaskID != "" {
					injected = true
					_ = tx.AddError(errors.New("injected novel checkpoint write failure"))
				}
			}); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = f.db.Callback().Update().Remove(callback) })
			run, state := agentInterjectionState(t, f.service, f.runID)
			if err := f.service.advanceCloudAgentTool(run, &state); err == nil || !injected {
				t.Fatalf("checkpoint failure was not exercised: injected=%v error=%v", injected, err)
			}
			f.assertNoCandidate(t)
			if err := f.db.Callback().Update().Remove(callback); err != nil {
				t.Fatal(err)
			}
			run, state = agentInterjectionState(t, f.service, f.runID)
			if !cloudAgentApprovedCallPending(run, &state, f.approvalID) {
				t.Fatal("rollback consumed the durable approved call")
			}
			if err := f.service.advanceCloudAgentTool(run, &state); err != nil {
				t.Fatal(err)
			}
			run, state = agentInterjectionState(t, f.service, f.runID)
			if state.MediaTaskID == "" || !cloudAgentContainsString(state.TaskIDs, state.MediaTaskID) || run.MediaTaskID != state.MediaTaskID {
				t.Fatal("submitted novel task was not durably attached to the Agent")
			}
			if err := f.decide(t, preview.Approval.PreparedNovel.Hash); err != nil {
				t.Fatal(err)
			}
			if err := f.service.advanceCloudAgentTool(run, &state); err != nil {
				t.Fatal(err)
			}
			f.assertSingleBusinessTask(t)
			chapter, err := f.service.repo.GetNovelChapterByID(f.projectID, f.chapterID)
			if err != nil || chapter.Content != original.Content || chapter.Revision != original.Revision {
				t.Fatalf("candidate submission changed the manuscript: %+v %v", chapter, err)
			}
		})
	}
}

func TestCloudAgentNovelApprovalCancellationBlocksPendingAndQueuedWork(t *testing.T) {
	for _, toolName := range []string{"generate_novel_chapter_candidate", "generate_novel_plan_candidate", "revise_novel_chapter_candidate", "audit_novel_chapter", "extract_novel_story_state"} {
		t.Run(toolName, func(t *testing.T) {
			for _, submitted := range []bool{false, true} {
				t.Run(map[bool]string{false: "pending approval", true: "queued candidate"}[submitted], func(t *testing.T) {
					f := novelBusinessApprovalFixture(t, toolName)
					preview := f.preview(t)
					taskID := ""
					if submitted {
						if err := f.decide(t, preview.Approval.PreparedNovel.Hash); err != nil {
							t.Fatal(err)
						}
						run, state := agentInterjectionState(t, f.service, f.runID)
						if err := f.service.advanceCloudAgentTool(run, &state); err != nil {
							t.Fatal(err)
						}
						taskID = state.MediaTaskID
						if taskID == "" {
							t.Fatal("candidate was not submitted")
						}
					}
					if err := f.service.CancelCloudAgent(context.Background(), "user", f.runID); err != nil {
						t.Fatal(err)
					}
					if err := f.service.saveCloudAgentPiResumePrompt("user", f.runID, "late business completion"); err != nil {
						t.Fatal(err)
					}
					_, cancelled := agentInterjectionState(t, f.service, f.runID)
					if cancelled.PiResumePrompt != "" {
						t.Fatal("late receipt rearmed a terminal Agent")
					}
					if !submitted {
						if err := f.decide(t, preview.Approval.PreparedNovel.Hash); err == nil {
							t.Fatal("cancelled approval was accepted")
						}
						f.assertNoCandidate(t)
					} else {
						task, err := f.service.repo.TaskForUser("user", taskID)
						if err != nil || task.Status != model.TaskStatusCancelled {
							t.Fatalf("queued novel child survived Agent cancellation: %+v %v", task, err)
						}
						if err := f.service.finishApprovedCloudAgentMedia(context.Background(), "user", f.runID, taskID); err != nil {
							t.Fatal(err)
						}
						_, state := agentInterjectionState(t, f.service, f.runID)
						if state.PiResumePrompt != "" {
							t.Fatal("late completion rearmed a cancelled Agent")
						}
					}
					run, err := f.service.CloudAgentRun("user", f.runID)
					if err != nil || run.Status != "cancelled" {
						t.Fatalf("cancellation did not remain durable: %+v %v", run, err)
					}
				})
			}
		})
	}
}

func TestCloudAgentNovelApprovalCompletionPreservesAuthorEditsAndSource(t *testing.T) {
	f := novelCandidateApprovalFixture(t)
	preview := f.preview(t)
	if err := f.decide(t, preview.Approval.PreparedNovel.Hash); err != nil {
		t.Fatal(err)
	}
	run, state := agentInterjectionState(t, f.service, f.runID)
	if err := f.service.advanceCloudAgentTool(run, &state); err != nil {
		t.Fatal(err)
	}
	task, err := f.service.repo.TaskForUser("user", state.MediaTaskID)
	if err != nil {
		t.Fatal(err)
	}
	authored, err := f.service.SaveNovelChapter("user", f.projectID, f.chapterID, SaveNovelChapterRequest{Revision: 1, Title: "当前章节", Outline: "新的章节要点", Content: "生成期间作者继续修改的正文"})
	if err != nil {
		t.Fatal(err)
	}
	if err := f.service.saveTaskCompletionWithinStorageQuota(task, []byte(`{"text":"Agent 生成的独立候选"}`), nil, false); err != nil {
		t.Fatal(err)
	}
	// Rehydrate through the same durable settle entry used by restarted waiters.
	if err := f.service.settleCloudAgentMedia("user", f.runID); err != nil {
		t.Fatal(err)
	}
	run, state = agentInterjectionState(t, f.service, f.runID)
	if state.MediaTaskID != "" || run.MediaTaskID != "" || state.CallIndex != 1 || state.Approval != nil || state.Generations != 1 {
		t.Fatal("completion did not settle the approved call exactly once")
	}
	workspace, err := f.service.NovelChapterWorkspace("user", f.projectID, f.chapterID)
	if err != nil || len(workspace.Candidates) != 1 || workspace.Chapter.Content != authored.Content || workspace.Chapter.Revision != authored.Revision {
		t.Fatalf("completion changed the author manuscript: %+v %v", workspace, err)
	}
	candidate := workspace.Candidates[0]
	if candidate.Status != "ready" || candidate.Content != "Agent 生成的独立候选" || candidate.BaseRevision != 1 {
		t.Fatalf("candidate output or provenance missing: %+v", candidate)
	}
	var receipt struct {
		TaskID      string                    `json:"taskId"`
		CandidateID string                    `json:"candidateId"`
		Sources     []cloudAgentNovelCitation `json:"sources"`
	}
	last := state.Canonical.Messages[len(state.Canonical.Messages)-1]
	if err := json.Unmarshal([]byte(stringField(last, "content")), &receipt); err != nil {
		t.Fatal(err)
	}
	if receipt.TaskID != task.ID || receipt.CandidateID != candidate.ID || len(receipt.Sources) != 1 {
		t.Fatalf("completion receipt lost the candidate identity: %+v", receipt)
	}
	source := receipt.Sources[0]
	if source.Source.ProjectID != f.projectID || source.Source.Kind != "chapter_candidate" || source.Source.ID != candidate.ID || source.Source.Target.ChapterID != f.chapterID || source.Source.Target.CandidateID != candidate.ID || source.Source.Target.View != "body" || !strings.HasPrefix(source.SourceURL, "#novel-source:") {
		t.Fatalf("completion source does not open the generated candidate: %+v", source)
	}
	edited, err := f.service.SaveNovelCandidate("user", f.projectID, f.chapterID, candidate.ID, SaveNovelCandidateRequest{Revision: candidate.Revision, Content: "作者修改过的候选"})
	if err != nil {
		t.Fatal(err)
	}
	if err := f.service.HandleTaskCompletion(*task); err != nil {
		t.Fatal(err)
	}
	if err := f.service.settleCloudAgentMedia("user", f.runID); err != nil {
		t.Fatal(err)
	}
	_, replay := agentInterjectionState(t, f.service, f.runID)
	current, err := f.service.repo.NovelCandidate(f.projectID, f.chapterID, candidate.ID)
	if err != nil || current.Content != edited.Content || current.Revision != edited.Revision || replay.CallIndex != state.CallIndex || len(replay.Canonical.Messages) != len(state.Canonical.Messages) {
		t.Fatalf("completion replay rewrote edited candidate or repeated receipt: %+v %v", current, err)
	}
}

func TestCloudAgentNovelBusinessApprovalCompletionPreservesAuthorControl(t *testing.T) {
	for _, toolName := range []string{"generate_novel_plan_candidate", "revise_novel_chapter_candidate", "audit_novel_chapter", "extract_novel_story_state"} {
		t.Run(toolName, func(t *testing.T) {
			f := novelBusinessApprovalFixture(t, toolName)
			preview := f.preview(t)
			f.assertNoCandidate(t)
			if preview.Approval.PreparedNovel.ToolName != toolName {
				t.Fatal("approval lost operation identity")
			}
			if toolName == "generate_novel_plan_candidate" && (preview.Approval.PreparedNovel.NodeID != f.planID || preview.Approval.PreparedNovel.ChapterID != "") {
				t.Fatal("planning operation lost its current node binding")
			}
			if toolName == "revise_novel_chapter_candidate" {
				selection := preview.Approval.PreparedNovel.Selection
				if selection == nil || selection.From != 2 || selection.To != 8 || selection.Text != "🙂需要修改" {
					t.Fatal("UTF-16 author selection was not frozen", selection)
				}
			}
			if err := f.decide(t, preview.Approval.PreparedNovel.Hash); err != nil {
				t.Fatal(err)
			}
			run, state := agentInterjectionState(t, f.service, f.runID)
			if err := f.service.advanceCloudAgentTool(run, &state); err != nil {
				t.Fatal(err)
			}
			run, state = agentInterjectionState(t, f.service, f.runID)
			task, err := f.service.repo.TaskForUser("user", state.MediaTaskID)
			if err != nil || task.AgentRunID != f.runID || task.ApprovalID != f.approvalID || task.GenerationID == "" {
				t.Fatal("business task lost its durable approval identity", err)
			}
			if err := f.decide(t, preview.Approval.PreparedNovel.Hash); err != nil {
				t.Fatal(err)
			}
			if err := f.service.advanceCloudAgentTool(run, &state); err != nil {
				t.Fatal(err)
			}
			f.assertSingleBusinessTask(t)
			original, err := f.service.repo.GetNovelChapterByID(f.projectID, f.chapterID)
			if err != nil {
				t.Fatal(err)
			}
			authored, err := f.service.SaveNovelChapter("user", f.projectID, f.chapterID, SaveNovelChapterRequest{Revision: original.Revision, Title: original.Title, Outline: original.Outline, Content: "作者在生成期间继续修改🙂"})
			if err != nil {
				t.Fatal(err)
			}
			var authoredPlan *model.NovelPlanNode
			if f.planID != "" {
				node, err := f.service.repo.NovelPlanNode(f.projectID, f.planID)
				if err != nil {
					t.Fatal(err)
				}
				node.Draft.Fields["premise"] = "作者在生成期间修改的设定"
				authoredPlan, err = f.service.SaveNovelPlanNode("user", f.projectID, f.planID, SaveNovelPlanNodeRequest{Revision: node.Revision, Draft: node.Draft})
				if err != nil {
					t.Fatal(err)
				}
			}
			text, sourceKind := "新的句子🙂", "chapter_candidate"
			switch toolName {
			case "generate_novel_plan_candidate":
				text, sourceKind = `{"title":"候选标题","fields":{"premise":"Agent 候选设定"}}`, "plan_candidate"
			case "audit_novel_chapter":
				output, _ := json.Marshal(map[string]any{"issues": []any{map[string]any{"check": "style", "severity": "low", "title": "文风建议", "description": "待作者判断", "suggestion": "可以调整表达", "evidence": []any{map[string]any{"source": "current", "sourceId": f.chapterID, "quote": original.Content}}}}})
				text, sourceKind = string(output), "audit"
			case "extract_novel_story_state":
				output, _ := json.Marshal(map[string]any{"items": []any{map[string]any{"category": "event", "title": "已发生事件", "content": "原文记载的事件", "basis": "fact", "evidence": []any{map[string]any{"quote": original.Content}}}}})
				text, sourceKind = string(output), "story"
			}
			result, _ := json.Marshal(map[string]string{"text": text})
			if err := f.service.saveTaskCompletionWithinStorageQuota(task, result, nil, false); err != nil {
				t.Fatal(err)
			}
			if err := f.service.settleCloudAgentMedia("user", f.runID); err != nil {
				t.Fatal(err)
			}
			run, state = agentInterjectionState(t, f.service, f.runID)
			if state.MediaTaskID != "" || run.MediaTaskID != "" || state.CallIndex != 1 || state.Approval != nil || state.Generations != 1 {
				t.Fatal("business completion did not settle once")
			}
			var receipt struct {
				TaskID  string                    `json:"taskId"`
				Status  string                    `json:"status"`
				Sources []cloudAgentNovelCitation `json:"sources"`
			}
			last := state.Canonical.Messages[len(state.Canonical.Messages)-1]
			if err := json.Unmarshal([]byte(stringField(last, "content")), &receipt); err != nil {
				t.Fatal(err)
			}
			if receipt.TaskID != task.ID || receipt.Status != "ready" || len(receipt.Sources) != 1 || receipt.Sources[0].Source.Kind != sourceKind || receipt.Sources[0].Source.ProjectID != f.projectID {
				t.Fatalf("business completion receipt mismatch: %+v", receipt)
			}
			source := receipt.Sources[0].Source
			switch toolName {
			case "generate_novel_plan_candidate":
				candidate, err := f.service.repo.NovelPlanCandidateByTask(task.ID)
				if err != nil || candidate.Status != "ready" || candidate.Fields["premise"] != "Agent 候选设定" || candidate.Fields["theme"] != "保留主题" || source.ID != candidate.ID || source.Target.NodeID != f.planID || source.Target.CandidateID != candidate.ID || source.Target.View != "planning" {
					t.Fatal("planning result lost candidate/scope/source", candidate, err)
				}
				node, err := f.service.repo.NovelPlanNode(f.projectID, f.planID)
				if err != nil || node.Revision != authoredPlan.Revision || node.Draft.Fields["premise"] != authoredPlan.Draft.Fields["premise"] || node.Confirmed != nil {
					t.Fatal("Agent completion adopted or confirmed planning", node, err)
				}
			case "revise_novel_chapter_candidate":
				candidate, err := f.service.repo.NovelCandidateByTask(task.ID)
				if err != nil || candidate.Status != "ready" || candidate.Content != text || candidate.Operation == nil || candidate.Operation.Selection == nil || candidate.Operation.Selection.Text != "🙂需要修改" || candidate.Operation.ApplicationMode != "replace_selection" || source.Target.CandidateID != candidate.ID || source.Target.View != "body" {
					t.Fatal("local candidate lost its frozen selection", candidate, err)
				}
			case "audit_novel_chapter":
				report, err := f.service.repo.NovelAuditReportByTask(task.ID)
				if err != nil || report.Status != "ready" || len(report.Issues) != 1 || report.Issues[0].Status != "open" || source.Target.ReportID != report.ID || source.Target.View != "body" {
					t.Fatal("audit was not left for author review", report, err)
				}
			case "extract_novel_story_state":
				analysis, err := f.service.repo.NovelStoryAnalysisByTask(task.ID)
				if err != nil || analysis.Status != "ready" || analysis.ReviewedRevision != 0 || len(analysis.Items) != 1 || analysis.Items[0].Evidence[0].Quote != original.Content || source.Target.AnalysisID != analysis.ID || source.Target.View != "story" {
					t.Fatal("story result auto-reviewed or lost its original source", analysis, err)
				}
			}
			current, err := f.service.repo.GetNovelChapterByID(f.projectID, f.chapterID)
			if err != nil || current.Content != authored.Content || current.Revision != authored.Revision {
				t.Fatal("business completion overwrote the author's manuscript", current, err)
			}
			if err := f.service.settleCloudAgentMedia("user", f.runID); err != nil {
				t.Fatal(err)
			}
			_, replay := agentInterjectionState(t, f.service, f.runID)
			if replay.CallIndex != state.CallIndex || len(replay.Canonical.Messages) != len(state.Canonical.Messages) {
				t.Fatal("completion replay duplicated the receipt")
			}
			f.assertSingleBusinessTask(t)
		})
	}
}

func TestCloudAgentNovelBusinessFailedCompletionPreservesAuthorControl(t *testing.T) {
	for _, toolName := range []string{"audit_novel_chapter", "extract_novel_story_state"} {
		for _, terminal := range []string{string(model.TaskStatusFailed), string(model.TaskStatusCancelled)} {
			t.Run(toolName+"/"+terminal, func(t *testing.T) {
				f := novelBusinessApprovalFixture(t, toolName)
				preview := f.preview(t)
				if err := f.decide(t, preview.Approval.PreparedNovel.Hash); err != nil {
					t.Fatal(err)
				}
				run, state := agentInterjectionState(t, f.service, f.runID)
				if err := f.service.advanceCloudAgentTool(run, &state); err != nil {
					t.Fatal(err)
				}
				_, state = agentInterjectionState(t, f.service, f.runID)
				task, err := f.service.repo.TaskForUser("user", state.MediaTaskID)
				if err != nil {
					t.Fatal(err)
				}
				original, err := f.service.repo.GetNovelChapterByID(f.projectID, f.chapterID)
				if err != nil {
					t.Fatal(err)
				}
				authored, err := f.service.SaveNovelChapter("user", f.projectID, f.chapterID, SaveNovelChapterRequest{Revision: original.Revision, Title: original.Title, Outline: original.Outline, Content: "作者在任务结束前修改的正文🙂"})
				if err != nil {
					t.Fatal(err)
				}
				if err := f.db.Model(&model.Task{}).Where("id = ?", task.ID).Update("status", terminal).Error; err != nil {
					t.Fatal(err)
				}
				if err := f.service.settleCloudAgentMedia("user", f.runID); err != nil {
					t.Fatal(err)
				}
				run, state = agentInterjectionState(t, f.service, f.runID)
				if state.MediaTaskID != "" || run.MediaTaskID != "" || state.CallIndex != 1 || state.Approval != nil || state.Generations != 1 {
					t.Fatal("unsuccessful business task did not settle once")
				}
				var receipt struct {
					TaskID     string `json:"taskId"`
					Status     string `json:"status"`
					TaskStatus string `json:"taskStatus"`
					Error      string `json:"error"`
				}
				last := state.Canonical.Messages[len(state.Canonical.Messages)-1]
				if err := json.Unmarshal([]byte(stringField(last, "content")), &receipt); err != nil {
					t.Fatal(err)
				}
				if receipt.TaskID != task.ID || receipt.Status != terminal || receipt.TaskStatus != terminal || receipt.Error == "" {
					t.Fatalf("unsuccessful completion lost its business status: %+v", receipt)
				}
				switch toolName {
				case "audit_novel_chapter":
					report, err := f.service.repo.NovelAuditReportByTask(task.ID)
					if err != nil || report.Status != terminal || report.Error == "" || len(report.Issues) != 0 || report.SourceRevision != original.Revision {
						t.Fatal("unsuccessful audit was not persisted against its original source", report, err)
					}
				case "extract_novel_story_state":
					analysis, err := f.service.repo.NovelStoryAnalysisByTask(task.ID)
					if err != nil || analysis.Status != terminal || analysis.Error == "" || analysis.ReviewedRevision != 0 || len(analysis.Items) != 0 || analysis.SourceRevision != original.Revision {
						t.Fatal("unsuccessful story analysis changed its source or review state", analysis, err)
					}
				}
				if err := f.service.settleCloudAgentMedia("user", f.runID); err != nil {
					t.Fatal(err)
				}
				_, replay := agentInterjectionState(t, f.service, f.runID)
				if replay.CallIndex != state.CallIndex || len(replay.Canonical.Messages) != len(state.Canonical.Messages) {
					t.Fatal("unsuccessful completion replay duplicated the receipt")
				}
				current, err := f.service.repo.GetNovelChapterByID(f.projectID, f.chapterID)
				if err != nil || current.Content != authored.Content || current.Revision != authored.Revision {
					t.Fatal("unsuccessful business task overwrote the author's manuscript", current, err)
				}
				f.assertSingleBusinessTask(t)
			})
		}
	}
}

func TestCloudAgentNovelBusinessRejectsUnboundFocusAndSelection(t *testing.T) {
	for _, name := range []string{"missing selection", "wrong plan focus", "split emoji"} {
		t.Run(name, func(t *testing.T) {
			toolName := "revise_novel_chapter_candidate"
			if name == "wrong plan focus" {
				toolName = "generate_novel_plan_candidate"
			}
			f := novelBusinessApprovalFixture(t, toolName)
			run, state := agentInterjectionState(t, f.service, f.runID)
			switch name {
			case "missing selection":
				state.Request.NovelContext.Selection = nil
			case "wrong plan focus":
				state.Request.NovelContext.PlanNodeID = "unselected-plan-node"
			case "split emoji":
				state.Request.NovelContext.Selection.From = 3
			}
			if name == "split emoji" {
				approvalPauseSaveState(t, f.service, f.db, run, &state)
				_, err := f.service.PreviewCloudAgentNovelApproval("user", f.runID, f.approvalID, CloudAgentNovelSettings{Model: NovelModelChoice{ChannelID: "channel", ModelKey: "text-test"}, Config: map[string]any{"channelId": "channel", "model": "text-test"}})
				if err == nil {
					t.Fatal("UTF-16 selection split a surrogate pair")
				}
			} else {
				state.Approval, run.Status = nil, "running"
				approvalPauseSaveState(t, f.service, f.db, run, &state)
				run, state = agentInterjectionState(t, f.service, f.runID)
				if err := f.service.advanceCloudAgentTool(run, &state); err != nil {
					t.Fatal(err)
				}
				_, state = agentInterjectionState(t, f.service, f.runID)
				if state.Approval != nil || state.CallIndex != 1 {
					t.Fatal("unbound business operation was not rejected")
				}
			}
			f.assertNoCandidate(t)
		})
	}
}

func TestCloudAgentNovelApprovalRejectsExpiredOrChangedPrice(t *testing.T) {
	for _, change := range []string{"expired quote", "changed price", "reject"} {
		t.Run(change, func(t *testing.T) {
			f := novelCandidateApprovalFixture(t)
			preview := f.preview(t)
			hash := preview.Approval.PreparedNovel.Hash
			switch change {
			case "expired quote":
				run, state := agentInterjectionState(t, f.service, f.runID)
				state.Approval.PreparedNovel.Quote.ExpiresAt = time.Now().Add(-time.Minute)
				state.Approval.PreparedNovel.Hash = cloudAgentPreparedNovelHash(state.Approval.PreparedNovel)
				hash = state.Approval.PreparedNovel.Hash
				approvalPauseSaveState(t, f.service, f.db, run, &state)
			case "changed price":
				if err := f.db.Model(&model.ChannelModelPriceTier{}).Where("id = ?", "tier").Updates(map[string]any{"unit_price_microcredits": 200, "price_version": 2}).Error; err != nil {
					t.Fatal(err)
				}
			case "reject":
				if err := f.service.DecideCloudAgentNovelApproval("user", f.runID, f.approvalID, "reject", "继续手工修改", nil); err != nil {
					t.Fatal(err)
				}
				if err := f.decide(t, hash); err == nil {
					t.Fatal("rejected approval was approved again")
				}
				f.assertNoCandidate(t)
				return
			}
			if err := f.decide(t, hash); err == nil {
				if change == "expired quote" {
					t.Fatal("expired quote was approved")
				}
				run, state := agentInterjectionState(t, f.service, f.runID)
				if err := f.service.advanceCloudAgentTool(run, &state); err != nil {
					t.Fatal(err)
				}
			}
			f.assertNoCandidate(t)
		})
	}
}

func TestCloudAgentNovelApprovalRespectsRemainingRunBudget(t *testing.T) {
	f := novelCandidateApprovalFixture(t)
	preview := f.preview(t)
	prior := &model.BillingOrder{ID: "prior-agent-order", UserID: "user", TaskID: f.runID, IdempotencyKey: "prior-agent-order", AmountMicrocredits: CreditScale - 50, Status: model.BillingStatusSettled}
	if err := f.db.Create(prior).Error; err != nil {
		t.Fatal(err)
	}
	if err := f.decide(t, preview.Approval.PreparedNovel.Hash); err != nil {
		t.Fatal(err)
	}
	run, state := agentInterjectionState(t, f.service, f.runID)
	if err := f.service.advanceCloudAgentTool(run, &state); err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{&model.NovelChapterCandidate{}, &model.Task{}} {
		var count int64
		if err := f.db.Model(row).Where("project_id = ?", f.projectID).Count(&count).Error; err != nil || count != 0 {
			t.Fatalf("exhausted Agent budget admitted %T: count=%d error=%v", row, count, err)
		}
	}
	var count int64
	if err := f.db.Model(&model.BillingOrder{}).Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("exhausted Agent budget created a second order: count=%d error=%v", count, err)
	}
}
