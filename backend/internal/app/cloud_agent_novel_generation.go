package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type CloudAgentNovelSettings struct {
	Model              NovelModelChoice `json:"model"`
	Config             map[string]any   `json:"config,omitempty"`
	BudgetMicrocredits int64            `json:"budgetMicrocredits"`
}

type CloudAgentNovelDecision struct {
	PreparedHash string `json:"preparedHash"`
}

type CloudAgentNovelPreviewResponse struct {
	Approval *cloudAgentApproval    `json:"approval"`
	Preview  cloudAgentNovelPreview `json:"preview"`
}

type CloudAgentNovelContext struct {
	View            string                       `json:"view,omitempty"`
	ChapterID       string                       `json:"chapterId,omitempty"`
	ChapterRevision int64                        `json:"chapterRevision,omitempty"`
	PlanNodeID      string                       `json:"planNodeId,omitempty"`
	PlanRevision    int64                        `json:"planRevision,omitempty"`
	Selection       *model.NovelWritingSelection `json:"selection,omitempty"`
	WritingContext  model.NovelWritingContext    `json:"writingContext"`
}

type cloudAgentNovelPreview struct {
	NovelWritingPreview
	Coverage    []model.NovelAuditCoverage `json:"coverage,omitempty"`
	SourcesHash string                     `json:"sourcesHash,omitempty"`
}

func isCloudAgentNovelGenerationTool(name string) bool {
	switch name {
	case agenttool.GenerateNovelChapterCandidate, "generate_novel_plan_candidate", "revise_novel_chapter_candidate", "audit_novel_chapter", "extract_novel_story_state":
		return true
	}
	return false
}

func cloudAgentNovelToolTitle(name string) string {
	switch name {
	case "generate_novel_plan_candidate":
		return "生成规划候选"
	case "revise_novel_chapter_candidate":
		return "生成局部修改候选"
	case "audit_novel_chapter":
		return "审校章节"
	case "extract_novel_story_state":
		return "提取故事记录"
	default:
		return "生成章节候选"
	}
}

func cloudAgentNovelHasTarget(req CloudAgentRequest) bool {
	return req.NovelChapterID != "" || req.NovelContext != nil && req.NovelContext.PlanNodeID != ""
}

func validateCloudAgentNovelContext(req CloudAgentRequest) error {
	c := req.NovelContext
	if c == nil {
		return nil
	}
	if req.NovelProjectID == "" || c.ChapterID != req.NovelChapterID || c.ChapterRevision < 0 || c.PlanRevision < 0 {
		return BadAuthRequest("小说上下文与当前作品或章节不一致")
	}
	if c.View != "" && !slices.Contains([]string{"body", "planning", "story", "references", "review"}, c.View) {
		return BadAuthRequest("小说上下文页面无效")
	}
	if c.PlanNodeID != "" {
		if err := validateCloudAgentID(c.PlanNodeID, "规划节点 ID", 80); err != nil {
			return err
		}
		if c.PlanRevision < 1 {
			return BadAuthRequest("请先保存当前规划节点")
		}
	}
	if c.Selection != nil && (c.ChapterID == "" || c.ChapterRevision < 1 || c.Selection.From < 0 || c.Selection.To <= c.Selection.From || c.Selection.Text == "") {
		return BadAuthRequest("局部修改需要已保存正文及非空选区")
	}
	encoded, err := json.Marshal(c)
	if err != nil {
		return err
	}
	if len(encoded) > 500000 {
		return BadAuthRequest("本轮小说引用过多，请缩小范围")
	}
	return nil
}

type cloudAgentNovelGenerationArgs struct {
	ChapterID       string               `json:"chapterId"`
	NodeID          string               `json:"nodeId,omitempty"`
	Revision        int64                `json:"revision"`
	Kind            string               `json:"kind,omitempty"`
	Instruction     string               `json:"instruction"`
	MaxOutputTokens int                  `json:"maxOutputTokens,omitempty"`
	Scope           []string             `json:"scope,omitempty"`
	Checks          []string             `json:"checks,omitempty"`
	AuditRef        *model.NovelAuditRef `json:"auditRef,omitempty"`
}

type cloudAgentPreparedNovel struct {
	Version            int                          `json:"version"`
	ToolName           string                       `json:"toolName"`
	Hash               string                       `json:"hash"`
	GenerationID       string                       `json:"generationId"`
	ProjectID          string                       `json:"projectId"`
	ChapterID          string                       `json:"chapterId"`
	ChapterTitle       string                       `json:"chapterTitle"`
	NodeID             string                       `json:"nodeId,omitempty"`
	NodeTitle          string                       `json:"nodeTitle,omitempty"`
	Selection          *model.NovelWritingSelection `json:"selection,omitempty"`
	Scope              []string                     `json:"scope,omitempty"`
	Checks             []string                     `json:"checks,omitempty"`
	Coverage           []model.NovelAuditCoverage   `json:"coverage,omitempty"`
	SourcesHash        string                       `json:"sourcesHash,omitempty"`
	Revision           int64                        `json:"revision"`
	Instruction        string                       `json:"instruction"`
	MaxOutputTokens    int                          `json:"maxOutputTokens"`
	Model              NovelModelChoice             `json:"model"`
	BudgetMicrocredits int64                        `json:"budgetMicrocredits"`
	InputCharacters    int                          `json:"inputCharacters"`
	References         []NovelWritingReference      `json:"references"`
	BudgetSupported    bool                         `json:"budgetSupported"`
	Quote              cloudAgentMediaQuote         `json:"quote"`
	// Only encrypted configuration is durable. Public views omit every internal field.
	EncryptedConfig string `json:"encryptedConfig,omitempty"`
	DependencyHash  string `json:"dependencyHash,omitempty"`
	MaterialHash    string `json:"materialHash,omitempty"`
	ResolvedHash    string `json:"resolvedHash,omitempty"`
	CatalogHash     string `json:"catalogHash,omitempty"`
	QuoteHash       string `json:"quoteHash,omitempty"`
}

func (p *cloudAgentPreparedNovel) publicView() *cloudAgentPreparedNovel {
	if p == nil {
		return nil
	}
	copy := *p
	copy.EncryptedConfig, copy.DependencyHash, copy.MaterialHash, copy.ResolvedHash, copy.QuoteHash = "", "", "", "", ""
	copy.CatalogHash = ""
	return &copy
}

func cloudAgentNovelArgs(state *cloudAgentRuntime, call cloudAgentCall) (cloudAgentNovelGenerationArgs, error) {
	var args cloudAgentNovelGenerationArgs
	if state == nil || !cloudAgentNovelContextEnabled(state.Request) || state.Request.PermissionMode != "request_approval" || !isCloudAgentNovelGenerationTool(call.Function.Name) {
		return args, BadAuthRequest("当前会话未授权小说业务操作")
	}
	if err := decodeCloudAgentJSONObject(call.Function.Arguments, &args); err != nil {
		return args, err
	}
	if err := validateCloudAgentNovelContext(state.Request); err != nil {
		return args, err
	}
	c := state.Request.NovelContext
	if args.Revision < 1 || utf8.RuneCountInString(args.Instruction) > 4000 {
		return args, BadAuthRequest("请提供已保存版本和不超过 4000 字的创作要求")
	}
	if call.Function.Name == "generate_novel_plan_candidate" {
		if c == nil || args.NodeID == "" || args.NodeID != c.PlanNodeID || args.Revision != c.PlanRevision || args.ChapterID != "" {
			return args, BadAuthRequest("请在当前已保存规划节点上发起创作")
		}
	} else if args.ChapterID == "" || args.ChapterID != state.Request.NovelChapterID || args.NodeID != "" || c != nil && c.ChapterRevision > 0 && args.Revision != c.ChapterRevision {
		return args, BadAuthRequest("请使用本轮绑定的章节和正文版本")
	}
	needsInstruction := call.Function.Name == agenttool.GenerateNovelChapterCandidate || call.Function.Name == "generate_novel_plan_candidate" || call.Function.Name == "revise_novel_chapter_candidate"
	if needsInstruction && strings.TrimSpace(args.Instruction) == "" || !needsInstruction && args.Instruction != "" {
		return args, BadAuthRequest("本次工具的创作要求无效")
	}
	if call.Function.Name == "revise_novel_chapter_candidate" {
		if !slices.Contains([]string{"rewrite", "expand", "shorten"}, args.Kind) || c == nil || c.Selection == nil {
			return args, BadAuthRequest("请先选择要修改的正文，再发送改写、扩写或缩写要求")
		}
	} else if args.Kind != "" || args.AuditRef != nil {
		return args, BadAuthRequest("本次工具不接受局部修订参数")
	}
	if call.Function.Name != "generate_novel_plan_candidate" && len(args.Scope) > 0 || call.Function.Name != "audit_novel_chapter" && len(args.Checks) > 0 {
		return args, BadAuthRequest("本次工具的操作范围无效")
	}
	if call.Function.Name == "audit_novel_chapter" && len(args.Checks) == 0 {
		args.Checks = []string{"outline", "character", "knowledge", "timeline", "foreshadow", "repetition", "style"}
	}
	if args.MaxOutputTokens != 0 && (args.MaxOutputTokens < 64 || args.MaxOutputTokens > 1000000) {
		return args, BadAuthRequest("输出上限必须为模型支持的有效 Token 数，或使用模型默认值")
	}
	return args, nil
}

// The project lock covers all manuscript and planning writes. A content fingerprint
// also covers versioned skill files and settings, whose changes do not bump chapter revision.
func cloudAgentNovelDependencyHash(repo *repository.Repository, userID, projectID string) (string, error) {
	project, err := repo.GetNovelProject(userID, projectID)
	if err != nil {
		return "", err
	}
	chapters, err := repo.ListNovelChapters(projectID)
	if err != nil {
		return "", err
	}
	plans, err := repo.ListNovelPlanNodes(projectID)
	if err != nil {
		return "", err
	}
	var settings NovelSettings
	if err := json.Unmarshal([]byte(project.SettingsJSON), &settings); err != nil {
		return "", err
	}
	var skillSource any
	if settings.WritingSkill != nil {
		skill, err := repo.Skill(settings.WritingSkill.SkillID)
		if err != nil {
			return "", err
		}
		installed, err := repo.UserSkillState(userID, skill.ID)
		if err != nil {
			return "", err
		}
		if installed == nil || !installed.Added || skill.Status != 1 {
			return "", BadAuthRequest("已预览的写作技能不再可用")
		}
		files, err := repo.SkillFiles(skill.CurrentVersionID)
		if err != nil {
			return "", err
		}
		skillSource = map[string]any{"id": skill.ID, "ownerId": skill.OwnerID, "private": skill.IsPrivate, "status": skill.Status, "name": skill.Name, "instruction": skill.Instruction, "version": skill.CurrentVersionID, "contentHash": skill.ContentHash, "installedVersion": installed.InstalledVersionID, "files": files}
	}
	return creationHash(map[string]any{"name": project.Name, "genre": project.Genre, "synopsis": project.Synopsis, "settings": project.SettingsJSON, "chapters": chapters, "plans": plans, "skill": skillSource}), nil
}

type cloudAgentNovelPreparation struct {
	Prepared     *cloudAgentPreparedNovel
	Preview      cloudAgentNovelPreview
	Request      GenerateNovelChapterRequest
	Material     *novelChapterWritingMaterial
	Chapter      *model.NovelChapter
	Task         *model.Task
	Order        *model.BillingOrder
	PlanRequest  GenerateNovelPlanRequest
	Plan         *model.NovelPlanNode
	PlanMaterial *novelPlanPreparation
	StoryRequest GenerateNovelStoryRequest
	AuditRequest GenerateNovelAuditRequest
	Report       *model.NovelAuditReport
}

// Catalog rows are checked again in the commit transaction, so an administrator
// changing the model or pricing between dry admission and commit invalidates approval.
func cloudAgentNovelCatalogHash(repo *repository.Repository, choice NovelModelChoice, input map[string]any) (string, error) {
	config, _ := input["config"].(map[string]any)
	channelID := stringValue(config["channelId"])
	var channel, channelModel, logical any
	if channelID != "" {
		row, err := repo.SystemChannel(channelID)
		if err != nil {
			return "", err
		}
		item, err := repo.ChannelModelByKey(channelID, stringValue(config["model"]))
		if err != nil {
			return "", err
		}
		channel, channelModel = row, item
	}
	if choice.LogicalModelID != "" {
		graph, err := repo.LogicalModelGraph(choice.LogicalModelID, false)
		if err != nil {
			return "", err
		}
		logical = graph
	}
	return creationHash(map[string]any{"channel": channel, "channelModel": channelModel, "logical": logical}), nil
}

func (s *Service) prepareCloudAgentNovel(run *model.CloudAgentExecution, state *cloudAgentRuntime, call cloudAgentCall, requested CloudAgentNovelSettings) (*cloudAgentNovelPreparation, error) {
	args, err := cloudAgentNovelArgs(state, call)
	if err != nil {
		return nil, err
	}
	if state.Generations >= 1 || state.Request.Budget.MaxGenerationTasks != 1 {
		return nil, BadAuthRequest("本轮仅允许执行一个小说生成任务")
	}
	project, err := s.ownedNovelProject(run.UserID, state.Request.NovelProjectID)
	if err != nil {
		return nil, err
	}
	before, err := cloudAgentNovelDependencyHash(s.repo, run.UserID, project.ID)
	if err != nil {
		return nil, err
	}
	preparation := &cloudAgentNovelPreparation{}
	var chapter *model.NovelChapter
	if args.ChapterID != "" {
		chapter, err = s.repo.GetNovelChapterByID(project.ID, args.ChapterID)
		if err != nil {
			return nil, novelWorkspaceError(err)
		}
		if chapter.Revision != args.Revision {
			return nil, novelRevisionConflict()
		}
		preparation.Chapter = chapter
	}
	var settings NovelSettings
	if err := json.Unmarshal([]byte(project.SettingsJSON), &settings); err != nil {
		return nil, err
	}
	settings.Model = requested.Model
	if err := s.validateNovelModel(run.UserID, settings.Model, requested.Config); err != nil {
		return nil, err
	}
	context := model.NovelWritingContext{CurrentChapter: true}
	if state.Request.NovelContext != nil {
		context = state.Request.NovelContext.WritingContext
	}
	switch call.Function.Name {
	case "generate_novel_plan_candidate":
		node, readErr := s.repo.NovelPlanNode(project.ID, args.NodeID)
		if readErr != nil {
			return nil, novelWorkspaceError(readErr)
		}
		if node.Revision != args.Revision {
			return nil, novelRevisionConflict()
		}
		req := GenerateNovelPlanRequest{Revision: args.Revision, Instruction: args.Instruction, Scope: args.Scope, UseDraftRefs: context.UseDraftRefs, Model: &requested.Model, Config: requested.Config, BudgetMicrocredits: requested.BudgetMicrocredits, MaxOutputTokens: args.MaxOutputTokens}
		if state.Request.NovelContext != nil {
			req.ReferenceRefs = &context.ReferenceRefs
		}
		material, prepareErr := s.prepareNovelPlan(project, node, req)
		if prepareErr != nil {
			return nil, prepareErr
		}
		preparation.Plan, preparation.PlanRequest, preparation.PlanMaterial = node, req, material
		preparation.Task, preparation.Order = material.Task, material.Order
		preparation.Preview.NovelWritingPreview = *novelPlanMaterialPreview(material.novelPlanMaterial)
	case "audit_novel_chapter":
		req := GenerateNovelAuditRequest{Revision: args.Revision, Checks: args.Checks, PlanNodeIDs: context.PlanNodeIDs, StoryRefs: context.StoryRefs, Model: &requested.Model, Config: requested.Config, BudgetMicrocredits: requested.BudgetMicrocredits, MaxOutputTokens: args.MaxOutputTokens}
		report, task, order, prepareErr := s.prepareNovelAudit(project, chapter, req)
		if prepareErr != nil {
			return nil, prepareErr
		}
		req.SourcesHash = novelAuditSourcesHash(report)
		preparation.Report, preparation.AuditRequest, preparation.Task, preparation.Order = report, req, task, order
		preview := novelAuditMaterialPreview(report, task, chapter)
		preparation.Preview = cloudAgentNovelPreview{NovelWritingPreview: preview.NovelWritingPreview, Coverage: preview.Coverage, SourcesHash: preview.SourcesHash}
	case "extract_novel_story_state":
		req := GenerateNovelStoryRequest{Revision: args.Revision, Model: &requested.Model, Config: requested.Config, BudgetMicrocredits: requested.BudgetMicrocredits, MaxOutputTokens: args.MaxOutputTokens}
		task, order, prepareErr := s.prepareNovelStoryAnalysis(project, chapter, req)
		if prepareErr != nil {
			return nil, prepareErr
		}
		preparation.StoryRequest, preparation.Task, preparation.Order = req, task, order
		preparation.Preview.References = []NovelWritingReference{{Kind: "current", ID: chapter.ID, Title: chapter.Title, Revision: chapter.Revision, Characters: utf8.RuneCountInString(chapter.Content)}}
	default:
		operation := &model.NovelWritingOperation{Kind: "generate", ApplicationMode: "replace_chapter", Instruction: args.Instruction, MaxOutputTokens: args.MaxOutputTokens, Context: context}
		if call.Function.Name == "revise_novel_chapter_candidate" {
			operation.Kind, operation.ApplicationMode, operation.Selection, operation.AuditRef = args.Kind, "replace_selection", state.Request.NovelContext.Selection, args.AuditRef
		}
		req := GenerateNovelChapterRequest{Revision: args.Revision, Model: &requested.Model, Config: requested.Config, BudgetMicrocredits: requested.BudgetMicrocredits, Operation: operation}
		material, prepareErr := s.prepareNovelChapterWritingMaterial(project, chapter, settings, req)
		if prepareErr != nil {
			return nil, prepareErr
		}
		task, order, prepareErr := s.prepareNovelWritingTask(project, chapter, settings, requested.Config, material.Prompt, material.Operation, requested.BudgetMicrocredits)
		if prepareErr != nil {
			return nil, prepareErr
		}
		preparation.Request, preparation.Material, preparation.Task, preparation.Order = req, material, task, order
		preparation.Preview.References = material.References
	}
	task, order := preparation.Task, preparation.Order
	after, err := cloudAgentNovelDependencyHash(s.repo, run.UserID, project.ID)
	if err != nil {
		return nil, err
	}
	if before != after {
		return nil, creationConflict("小说资料已变化，请重新预览")
	}
	rawInput, err := s.decryptTaskInputJSON(task.InputJSON)
	if err != nil {
		return nil, err
	}
	var input map[string]any
	if err := json.Unmarshal([]byte(rawInput), &input); err != nil {
		return nil, err
	}
	catalogHash, err := cloudAgentNovelCatalogHash(s.repo, requested.Model, input)
	if err != nil {
		return nil, err
	}
	config, err := json.Marshal(requested.Config)
	if err != nil {
		return nil, err
	}
	encryptedConfig, err := s.encryptSettingSecret(string(config))
	if err != nil {
		return nil, err
	}
	preview := preparation.Preview
	preview.Prompt, preview.InputCharacters, preview.BudgetSupported, preview.BillingMode = task.Prompt, utf8.RuneCountInString(task.Prompt), order != nil, "none"
	p := &cloudAgentPreparedNovel{Version: 2, ToolName: call.Function.Name, GenerationID: newID(), ProjectID: project.ID, Revision: args.Revision, Instruction: args.Instruction, Scope: args.Scope, Checks: args.Checks, Coverage: preview.Coverage, SourcesHash: preview.SourcesHash, MaxOutputTokens: args.MaxOutputTokens, Model: requested.Model, BudgetMicrocredits: requested.BudgetMicrocredits, InputCharacters: preview.InputCharacters, References: preview.References, BudgetSupported: order != nil, EncryptedConfig: encryptedConfig, DependencyHash: before, MaterialHash: creationHash(map[string]any{"preview": preview, "args": args, "context": state.Request.NovelContext}), ResolvedHash: creationHash(map[string]any{"input": input, "logicalModelId": task.LogicalModelID, "logicalModelRevisionId": task.LogicalModelRevisionID, "channelModelId": task.ChannelModelID}), QuoteHash: cloudAgentQuoteHash(order), Quote: cloudAgentMediaQuote{ID: newID(), ExpiresAt: time.Now().UTC().Add(cloudAgentMediaQuoteLifetime)}}
	if chapter != nil {
		p.ChapterID, p.ChapterTitle = chapter.ID, chapter.Title
	}
	p.MaxOutputTokens = intFromAny(input["maxOutputTokens"])
	if preparation.Plan != nil {
		p.NodeID, p.NodeTitle = preparation.Plan.ID, preparation.Plan.Draft.Title
	}
	if preparation.Material != nil {
		p.Selection = preparation.Material.Operation.Selection
	}
	if order != nil {
		p.Quote.AmountMicrocredits, p.Quote.BillingMode = order.AmountMicrocredits, order.BillingMode
		p.Quote.PriceVersion, p.Quote.PriceTierID, p.Quote.PriceTierVersion = order.PriceVersion, order.PriceTierID, order.PriceTierVersion
		amount := order.AmountMicrocredits
		preview.EstimatedMicrocredits, preview.BillingMode = &amount, order.BillingMode
	}
	p.CatalogHash = catalogHash
	p.Hash = cloudAgentPreparedNovelHash(p)
	preparation.Prepared, preparation.Preview = p, preview
	return preparation, nil
}

func cloudAgentPreparedNovelHash(p *cloudAgentPreparedNovel) string {
	copy := *p
	copy.Hash, copy.EncryptedConfig = "", ""
	return creationHash(copy)
}

func (s *Service) requestCloudAgentNovelApproval(run *model.CloudAgentExecution, state *cloudAgentRuntime, call cloudAgentCall) error {
	args, err := cloudAgentNovelArgs(state, call)
	if err != nil {
		return s.cloudAgentNovelToolError(run, state, call, err)
	}
	if state.Generations >= 1 {
		return s.cloudAgentNovelToolError(run, state, call, BadAuthRequest("本轮已执行一个小说任务，请查看结果后再开启下一轮"))
	}
	if _, err := s.ownedNovelProject(run.UserID, state.Request.NovelProjectID); err != nil {
		return s.cloudAgentNovelToolError(run, state, call, err)
	}
	var targetTitle string
	var revision int64
	if args.NodeID != "" {
		node, readErr := s.repo.NovelPlanNode(state.Request.NovelProjectID, args.NodeID)
		if readErr != nil {
			return s.cloudAgentNovelToolError(run, state, call, novelWorkspaceError(readErr))
		}
		targetTitle, revision = node.Draft.Title, node.Revision
	} else {
		chapter, readErr := s.repo.GetNovelChapterByID(state.Request.NovelProjectID, args.ChapterID)
		if readErr != nil {
			return s.cloudAgentNovelToolError(run, state, call, novelWorkspaceError(readErr))
		}
		targetTitle, revision = chapter.Title, chapter.Revision
	}
	if revision != args.Revision {
		return s.cloudAgentNovelToolError(run, state, call, novelRevisionConflict())
	}
	return s.repo.MutateCloudAgent(run.UserID, run.ID, run.Revision, func(current *model.CloudAgentExecution, repo *repository.Repository) error {
		preview := cloudAgentApprovalPreview{Kind: "novel_generation", Title: cloudAgentNovelToolTitle(call.Function.Name), Description: "选择文本模型并预览本次内容，批准后执行一次，结果由作者查看处理。", Items: []cloudAgentApprovalPreviewItem{{Operation: call.Function.Name, NodeTitle: targetTitle, Summary: args.Instruction}}}
		state.Approval = &cloudAgentApproval{ID: fmt.Sprintf("%s-%d-%d", run.ID, state.Step, state.CallIndex), Call: call, CallHash: cloudAgentApprovalCallHash(call), Preview: preview}
		state.PiResumePrompt = ""
		current.Status = "waiting_approval"
		state.event(run.ID, "approval_requested", map[string]any{"approvalId": state.Approval.ID, "toolName": call.Function.Name, "arguments": json.RawMessage(call.Function.Arguments), "preview": preview, "text": preview.Description})
		return cloudAgentSave(current, state)
	})
}

func (s *Service) PreviewCloudAgentNovelApproval(userID, id, approvalID string, settings CloudAgentNovelSettings) (*CloudAgentNovelPreviewResponse, error) {
	if _, _, err := s.cloudAgentTask(userID, id); err != nil {
		return nil, err
	}
	run, err := s.repo.CloudAgent(userID, id)
	if err != nil {
		return nil, err
	}
	state, err := cloudAgentDecodeForExecution(run)
	if err != nil {
		return nil, err
	}
	if run.Status != "waiting_approval" || state.Approval == nil || state.Approval.ID != approvalID || state.Approval.Decision != "" {
		return nil, creationConflict("审批不存在或已过期")
	}
	preparation, err := s.prepareCloudAgentNovel(run, &state, state.Approval.Call, settings)
	if err != nil {
		return nil, err
	}
	p := preparation.Prepared
	s.storageMu.Lock()
	err = s.repo.MutateCloudAgent(userID, id, run.Revision, func(current *model.CloudAgentExecution, repo *repository.Repository) error {
		if err := repo.LockNovelProject(userID, p.ProjectID); err != nil {
			return err
		}
		dependency, err := cloudAgentNovelDependencyHash(repo, userID, p.ProjectID)
		if err != nil {
			return err
		}
		if dependency != p.DependencyHash {
			return creationConflict("小说资料已变化，请重新预览")
		}
		if err := preparation.validateSources(repo, userID); err != nil {
			return err
		}
		if err := cloudAgentNovelBudget(repo, userID, &state, preparation.Task, preparation.Order, p.BudgetMicrocredits); err != nil {
			return err
		}
		state.Approval.PreparedNovel = p
		state.Approval.ModelName = p.Model.Label
		state.event(id, "approval_updated", map[string]any{"approvalId": approvalID, "toolName": state.Approval.Call.Function.Name, "preparedNovel": p.publicView(), "text": "小说任务预览已更新，请核对后批准"})
		return cloudAgentSave(current, &state)
	})
	s.storageMu.Unlock()
	if err != nil {
		return nil, err
	}
	return &CloudAgentNovelPreviewResponse{Approval: cloudAgentApprovalOutput(state.Approval), Preview: preparation.Preview}, nil
}

func cloudAgentNovelBudget(repo *repository.Repository, userID string, state *cloudAgentRuntime, task *model.Task, order *model.BillingOrder, budget int64) error {
	if state.Generations >= 1 || state.Request.Budget.MaxGenerationTasks != 1 {
		return BadAuthRequest("本轮仅允许执行一个小说生成任务")
	}
	orders, err := repo.BillingOrdersByTaskIDs(userID, state.TaskIDs)
	if err != nil {
		return err
	}
	remaining := int64(math.Floor(state.Request.Budget.MaxCredits * float64(CreditScale)))
	for _, prior := range orders {
		remaining -= prior.AmountMicrocredits
	}
	if remaining < 0 {
		return BadAuthRequest("Agent 累计积分预算已耗尽")
	}
	if order == nil {
		return nil
	}
	if budget > 0 && budget < remaining {
		remaining = budget
	}
	if order.AmountMicrocredits > remaining {
		return &AppError{Status: 400, Code: 400, Reason: "novel_budget_exceeded", Message: "任务报价超过本轮剩余积分预算，尚未提交任务"}
	}
	order.ChargeLimitSet, order.ChargeLimitMicrocredits = true, remaining
	task.AuthorizedChargeMicrocredits = remaining
	return nil
}

func (s *Service) cloudAgentNovelToolError(run *model.CloudAgentExecution, state *cloudAgentRuntime, call cloudAgentCall, cause error) error {
	return s.repo.MutateCloudAgent(run.UserID, run.ID, run.Revision, func(current *model.CloudAgentExecution, _ *repository.Repository) error {
		cloudAgentRecordToolResult(current, state, call, map[string]any{"phase": "admission", "taskSubmitted": false, "summary": "小说任务未提交，请按错误说明重新预览"}, cause)
		return cloudAgentSave(current, state)
	})
}

func (s *Service) advanceCloudAgentNovelTool(run *model.CloudAgentExecution, state *cloudAgentRuntime, call cloudAgentCall) error {
	if state.MediaTaskID != "" {
		return s.completeCloudAgentNovel(run, state, call)
	}
	if state.Approval == nil {
		return s.requestCloudAgentNovelApproval(run, state, call)
	}
	if state.Approval.Decision != "approve" {
		return nil
	}
	p := state.Approval.PreparedNovel
	if p == nil || p.Hash != state.DecisionPreparedHashes[state.Approval.ID] || p.Hash != cloudAgentPreparedNovelHash(p) || !time.Now().Before(p.Quote.ExpiresAt) {
		return s.cloudAgentNovelToolError(run, state, call, creationConflict("小说任务预览已失效，请重新预览并审批"))
	}
	rawConfig, err := s.decryptSettingSecret(p.EncryptedConfig)
	if err != nil {
		return err
	}
	var config map[string]any
	if err = json.Unmarshal([]byte(rawConfig), &config); err != nil {
		return err
	}
	preparation, err := s.prepareCloudAgentNovel(run, state, call, CloudAgentNovelSettings{Model: p.Model, Config: config, BudgetMicrocredits: p.BudgetMicrocredits})
	if err != nil {
		return s.cloudAgentNovelToolError(run, state, call, err)
	}
	fresh := preparation.Prepared
	if fresh.DependencyHash != p.DependencyHash || fresh.MaterialHash != p.MaterialHash || fresh.ResolvedHash != p.ResolvedHash || fresh.CatalogHash != p.CatalogHash || fresh.QuoteHash != p.QuoteHash {
		return s.cloudAgentNovelToolError(run, state, call, creationConflict("小说资料、模型或报价已变化，请重新预览并审批；未提交任务"))
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		return err
	}
	task, order := preparation.Task, preparation.Order
	var resolvedInput map[string]any
	if err := json.Unmarshal([]byte(task.InputJSON), &resolvedInput); err != nil {
		return err
	}
	task.ID = cloudAgentID(run.UserID, run.ID+":novel:"+p.GenerationID)
	task.AgentRunID, task.GenerationID, task.ApprovalID = run.ID, p.GenerationID, state.Approval.ID
	if order != nil {
		order.TaskID = task.ID
	}
	s.storageMu.Lock()
	err = s.repo.MutateCloudAgent(run.UserID, run.ID, run.Revision, func(current *model.CloudAgentExecution, repo *repository.Repository) error {
		if current.Status != "running" || state.MediaTaskID != "" {
			return creationConflict("Agent 状态已变化，尚未提交任务")
		}
		if err := repo.LockNovelProject(run.UserID, p.ProjectID); err != nil {
			return err
		}
		dependency, err := cloudAgentNovelDependencyHash(repo, run.UserID, p.ProjectID)
		if err != nil {
			return err
		}
		if dependency != p.DependencyHash || !time.Now().Before(p.Quote.ExpiresAt) {
			return creationConflict("小说资料或报价已过期，请重新预览")
		}
		catalogHash, err := cloudAgentNovelCatalogHash(repo, p.Model, resolvedInput)
		if err != nil {
			return err
		}
		if catalogHash != p.CatalogHash {
			return creationConflict("模型配置或价格已变化，请重新预览")
		}
		if err := cloudAgentNovelBudget(repo, run.UserID, state, task, order, p.BudgetMicrocredits); err != nil {
			return err
		}
		result, err := preparation.commit(repo, run.UserID, p, policy)
		if err != nil {
			return err
		}
		state.TaskIDs = append(state.TaskIDs, task.ID)
		state.MediaTaskID = task.ID
		state.Generations++
		result["toolName"], result["mode"], result["taskId"], result["novelProjectId"] = call.Function.Name, "text", task.ID, p.ProjectID
		result["baseRevision"], result["text"] = p.Revision, cloudAgentNovelToolTitle(call.Function.Name)+"任务已提交"
		state.event(run.ID, "generation_task_created", result)
		return cloudAgentSave(current, state)
	})
	s.storageMu.Unlock()
	if err != nil {
		if errors.Is(err, repository.ErrCreationConflict) {
			return err
		}
		var appErr *AppError
		if !errors.As(err, &appErr) {
			return err
		}
		latest, readErr := s.repo.CloudAgent(run.UserID, run.ID)
		if readErr != nil || latest.Revision != run.Revision {
			return err
		}
		freshState, decodeErr := cloudAgentDecode(latest)
		if decodeErr != nil {
			return decodeErr
		}
		return s.cloudAgentNovelToolError(latest, &freshState, call, err)
	}
	s.recordActivity(run.UserID, "task", 1)
	s.wakeTaskDispatcher()
	return nil
}

func (p *cloudAgentNovelPreparation) validateSources(repo *repository.Repository, userID string) error {
	projectID := p.Prepared.ProjectID
	switch p.Prepared.ToolName {
	case "generate_novel_plan_candidate":
		candidate := newNovelPlanCandidate(projectID, p.Plan, p.PlanRequest, p.Prepared.Hash, p.PlanMaterial)
		return validateNovelPlanAdmission(repo, userID, projectID, p.Plan.ID, p.PlanRequest, candidate)
	case "audit_novel_chapter":
		return validateNovelAuditSources(repo, p.Report)
	case "extract_novel_story_state":
		chapter, err := repo.GetNovelChapterByID(projectID, p.Chapter.ID)
		if err != nil {
			return err
		}
		if chapter.Revision != p.Chapter.Revision || chapter.Content != p.Chapter.Content {
			return novelRevisionConflict()
		}
		return nil
	default:
		candidate, err := newNovelChapterCandidate(p.Chapter, p.Request, p.Prepared.Hash, p.Prepared.Model.Label, p.Task, p.Material)
		if err != nil {
			return err
		}
		return validateNovelChapterAdmission(repo, userID, projectID, p.Chapter.ID, p.Request, p.Material, candidate)
	}
}

// The business object and the Agent's task ownership are committed by the same
// repository transaction. Neither page nor Agent gets a second submit path.
func (p *cloudAgentNovelPreparation) commit(repo *repository.Repository, userID string, approved *cloudAgentPreparedNovel, policy RuntimePolicySetting) (map[string]any, error) {
	requestID := "agent:" + approved.GenerationID
	result := map[string]any{"revision": 1, "status": "generating"}
	var err error
	switch approved.ToolName {
	case "generate_novel_plan_candidate":
		req := p.PlanRequest
		req.RequestID = requestID
		candidate := newNovelPlanCandidate(approved.ProjectID, p.Plan, req, approved.Hash, p.PlanMaterial)
		err = commitNovelPlanGeneration(repo, userID, approved.ProjectID, approved.NodeID, req, candidate, p.Task, p.Order, policy)
		result["nodeId"], result["candidateId"], result["title"] = approved.NodeID, candidate.ID, approved.NodeTitle
	case "audit_novel_chapter":
		req := p.AuditRequest
		req.RequestID = requestID
		p.Report.TaskID, p.Report.RequestID, p.Report.RequestHash = p.Task.ID, requestID, approved.Hash
		err = commitNovelAudit(repo, userID, approved.ProjectID, approved.ChapterID, req, p.Report, p.Task, p.Order, policy)
		result["chapterId"], result["reportId"], result["title"] = approved.ChapterID, p.Report.ID, approved.ChapterTitle
	case "extract_novel_story_state":
		req := p.StoryRequest
		req.RequestID = requestID
		analysis := newNovelStoryAnalysis(approved.ProjectID, p.Chapter, req, approved.Hash, p.Task)
		err = commitNovelStoryAnalysis(repo, userID, approved.ProjectID, approved.ChapterID, req, analysis, p.Task, p.Order, policy)
		result["chapterId"], result["analysisId"], result["title"] = approved.ChapterID, analysis.ID, approved.ChapterTitle
	default:
		req := p.Request
		req.RequestID = requestID
		candidate, createErr := newNovelChapterCandidate(p.Chapter, req, approved.Hash, approved.Model.Label, p.Task, p.Material)
		if createErr != nil {
			return nil, createErr
		}
		err = commitNovelChapterGeneration(repo, userID, approved.ProjectID, approved.ChapterID, req, p.Material, candidate, p.Task, p.Order, policy)
		result["chapterId"], result["candidateId"], result["title"] = approved.ChapterID, candidate.ID, approved.ChapterTitle
	}
	return result, err
}

func (s *Service) completeCloudAgentNovel(run *model.CloudAgentExecution, state *cloudAgentRuntime, call cloudAgentCall) error {
	task, err := s.repo.TaskForUser(run.UserID, state.MediaTaskID)
	if err != nil {
		return err
	}
	if task.AgentRunID != run.ID || task.ProjectID != state.Request.NovelProjectID {
		return BadAuthRequest("小说任务与当前会话归属不一致")
	}
	if !cloudAgentTaskTerminal(task.Status) {
		return nil
	}
	if task.Status == model.TaskStatusSucceeded {
		if err := s.HandleTaskCompletion(*task); err != nil {
			return err
		}
	} else {
		switch call.Function.Name {
		case "audit_novel_chapter":
			err = s.syncNovelAuditTask(run.UserID, task.ID, false)
		case "extract_novel_story_state":
			err = s.syncNovelStoryTask(run.UserID, task.ID, false)
		}
		if err != nil {
			return err
		}
	}
	return s.repo.MutateCloudAgent(run.UserID, run.ID, run.Revision, func(current *model.CloudAgentExecution, repo *repository.Repository) error {
		args, err := cloudAgentNovelArgs(state, call)
		if err != nil {
			return err
		}
		if task.AgentRunID != run.ID || task.ID != state.MediaTaskID {
			return BadAuthRequest("小说任务与当前会话归属不一致")
		}
		projectID := state.Request.NovelProjectID
		result := map[string]any{"phase": "completion", "taskSubmitted": true, "taskId": task.ID, "novelProjectId": projectID, "taskStatus": task.Status, "providerCancelStatus": task.ProviderCancelStatus}
		var citation cloudAgentNovelCitation
		var status string
		switch call.Function.Name {
		case "generate_novel_plan_candidate":
			candidate, readErr := repo.NovelPlanCandidateByTask(task.ID)
			if readErr != nil {
				return readErr
			}
			if candidate.ProjectID != projectID || candidate.NodeID != args.NodeID {
				return BadAuthRequest("规划候选与当前会话归属不一致")
			}
			projectNovelPlanCandidate(candidate, task)
			status = candidate.Status
			result["nodeId"], result["candidateId"], result["revision"], result["baseRevision"] = candidate.NodeID, candidate.ID, candidate.Revision, candidate.BaseRevision
			citation = cloudAgentNovelCitationFor(projectID, "plan_candidate", candidate.ID, "打开规划候选", candidate.Revision, cloudAgentNovelTarget{View: "planning", NodeID: candidate.NodeID, CandidateID: candidate.ID})
		case "audit_novel_chapter":
			report, readErr := repo.NovelAuditReportByTask(task.ID)
			if readErr != nil {
				return readErr
			}
			if report.ProjectID != projectID || report.ChapterID != args.ChapterID {
				return BadAuthRequest("审校报告与当前会话归属不一致")
			}
			if err := projectNovelAuditReport(repo, report, task); err != nil {
				return err
			}
			status = report.Status
			result["chapterId"], result["reportId"], result["revision"], result["baseRevision"], result["stale"], result["coverage"] = report.ChapterID, report.ID, report.Revision, report.SourceRevision, report.Stale, report.Coverage
			citation = cloudAgentNovelCitationFor(projectID, "audit", report.ID, "打开审校报告", report.Revision, cloudAgentNovelTarget{View: "body", ChapterID: report.ChapterID, ReportID: report.ID})
		case "extract_novel_story_state":
			analysis, readErr := repo.NovelStoryAnalysisByTask(task.ID)
			if readErr != nil {
				return readErr
			}
			if analysis.ProjectID != projectID || analysis.ChapterID != args.ChapterID {
				return BadAuthRequest("故事记录与当前会话归属不一致")
			}
			chapter, readErr := repo.GetNovelChapterByID(projectID, analysis.ChapterID)
			if readErr != nil {
				return readErr
			}
			projectNovelStoryAnalysis(analysis, chapter, task)
			status = analysis.Status
			result["chapterId"], result["analysisId"], result["revision"], result["baseRevision"], result["stale"], result["reviewedRevision"] = analysis.ChapterID, analysis.ID, analysis.Revision, analysis.SourceRevision, analysis.Stale, analysis.ReviewedRevision
			citation = cloudAgentNovelCitationFor(projectID, "story", analysis.ID, "打开故事记录", analysis.Revision, cloudAgentNovelTarget{View: "story", ChapterID: analysis.ChapterID, AnalysisID: analysis.ID})
		default:
			candidate, readErr := repo.NovelCandidateByTask(task.ID)
			if readErr != nil {
				return readErr
			}
			if candidate.ProjectID != projectID || candidate.ChapterID != args.ChapterID {
				return BadAuthRequest("章节候选与当前会话归属不一致")
			}
			projectNovelCandidate(candidate, task)
			status = candidate.Status
			result["chapterId"], result["candidateId"], result["revision"], result["baseRevision"] = candidate.ChapterID, candidate.ID, candidate.Revision, candidate.BaseRevision
			citation = cloudAgentNovelCitationFor(projectID, "chapter_candidate", candidate.ID, "打开正文候选", candidate.Revision, cloudAgentNovelTarget{View: "body", ChapterID: candidate.ChapterID, CandidateID: candidate.ID})
		}
		result["status"] = status
		var toolErr error
		if task.Status == model.TaskStatusSucceeded && slices.Contains([]string{"ready", "adopted", "discarded"}, status) {
			result["sources"], result["summary"] = []cloudAgentNovelCitation{citation}, cloudAgentNovelToolTitle(call.Function.Name)+"已完成，请打开结果查看；采用、核对与问题处理由作者决定"
		} else {
			result["summary"] = "小说任务未完成，可查看任务详情；不会自动重试"
			toolErr = BadAuthRequest("小说任务未成功完成，请查看任务详情")
		}
		cloudAgentToolResult(run.ID, state, call, result, toolErr)
		state.MediaTaskID = ""
		return cloudAgentSave(current, state)
	})
}

func (s *Service) DecideCloudAgentNovelApproval(userID, id, approvalID, decision, reason string, settings *CloudAgentNovelDecision) error {
	return s.decideCloudAgentApproval(userID, id, approvalID, decision, reason, nil, settings)
}

func validateCloudAgentNovelDecision(state *cloudAgentRuntime, decision string, settings *CloudAgentNovelDecision) error {
	isNovel := state.Approval != nil && isCloudAgentNovelGenerationTool(state.Approval.Call.Function.Name)
	if !isNovel {
		if settings != nil {
			return BadAuthRequest("小说审批参数不能用于其他工具")
		}
		return nil
	}
	if decision == "reject" {
		if settings != nil {
			return BadAuthRequest("拒绝操作不接受生成参数")
		}
		return nil
	}
	p := state.Approval.PreparedNovel
	if settings == nil || p == nil || settings.PreparedHash != p.Hash || p.Hash != cloudAgentPreparedNovelHash(p) || !time.Now().Before(p.Quote.ExpiresAt) {
		return creationConflict("请先预览当前模型与预算，再批准本次小说任务")
	}
	return nil
}
