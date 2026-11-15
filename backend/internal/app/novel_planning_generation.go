package app

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"slices"
	"strings"
	"unicode/utf8"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type GenerateNovelPlanRequest struct {
	Revision              int64                      `json:"revision"`
	RequestID             string                     `json:"requestId"`
	Model                 *NovelModelChoice          `json:"model,omitempty"`
	Config                map[string]any             `json:"config,omitempty"`
	BudgetMicrocredits    int64                      `json:"budgetMicrocredits"`
	MaxOutputTokens       int                        `json:"maxOutputTokens"`
	Instruction           string                     `json:"instruction,omitempty"`
	Scope                 []string                   `json:"scope"`
	UseDraftRefs          []model.NovelPlanDraftRef  `json:"useDraftRefs"`
	ReferenceRefs         *[]model.NovelReferenceRef `json:"referenceRefs,omitempty"`
	SourceCandidate       *NovelPlanCandidateRef     `json:"sourceCandidate,omitempty"`
	RefinementInstruction string                     `json:"refinementInstruction,omitempty"`
}
type NovelPlanCandidateRef struct {
	ID       string `json:"id"`
	Revision int64  `json:"revision"`
}
type NovelPlanGenerationResponse struct {
	Candidate *model.NovelPlanCandidate `json:"candidate"`
	Task      *model.Task               `json:"task"`
}
type SaveNovelPlanCandidateRequest struct {
	Revision int64             `json:"revision"`
	Title    string            `json:"title"`
	Fields   map[string]string `json:"fields"`
}
type AdoptNovelPlanCandidateRequest struct {
	Revision     int64 `json:"revision"`
	NodeRevision int64 `json:"nodeRevision"`
}
type NovelPlanAdoption struct {
	Node      *model.NovelPlanNode      `json:"node"`
	Candidate *model.NovelPlanCandidate `json:"candidate"`
}

func validateNovelPlanScope(kind string, scope []string) error {
	allowed := map[string]bool{}
	for _, field := range novelPlanSchema(kind).Fields {
		allowed[field.Key] = true
	}
	seen := map[string]bool{}
	for _, key := range scope {
		if !allowed[key] || seen[key] {
			return BadAuthRequest("请选择有效且不重复的重写字段")
		}
		seen[key] = true
	}
	return nil
}

func (s *Service) novelPlanPrompt(project *model.NovelProject, node *model.NovelPlanNode, settings NovelSettings, nodes map[string]*model.NovelPlanNode, req GenerateNovelPlanRequest) (string, []model.NovelPlanReference, error) {
	if req.MaxOutputTokens != 0 && (req.MaxOutputTokens < 64 || req.MaxOutputTokens > 1000000) {
		return "", nil, BadAuthRequest("输出上限必须为模型支持的有效 Token 数，或使用模型默认值")
	}
	if utf8.RuneCountInString(req.Instruction) > 4000 {
		return "", nil, BadAuthRequest("本次规划要求不能超过 4000 字")
	}
	if err := validateNovelPlanScope(node.Kind, req.Scope); err != nil {
		return "", nil, err
	}
	refs, material, err := resolveNovelPlanReferences(novelPlanDependencies(node.Draft), nodes, req.UseDraftRefs)
	if err != nil {
		return "", nil, err
	}
	skill, err := s.NovelSkillPrompt(project.UserID, settings.WritingSkill)
	if err != nil {
		return "", nil, err
	}
	schema := novelPlanSchema(node.Kind)
	expected := map[string]string{}
	for _, field := range schema.Fields {
		if len(req.Scope) == 0 || slices.Contains(req.Scope, field.Key) {
			expected[field.Key] = field.Label
		}
	}
	example, _ := json.Marshal(map[string]any{"title": node.Draft.Title, "fields": expected})
	currentDraft := node.Draft
	currentDraft.ReferenceRefs = nil
	current, _ := json.Marshal(currentDraft)
	strategy := ""
	for _, item := range novelPlanStrategies {
		if item.ID == node.Draft.Strategy {
			strategy = item.Label + "：" + item.Description
		}
	}
	instruction := ""
	if value := strings.TrimSpace(req.Instruction); value != "" {
		instruction = "\n本次规划要求：" + value
	}
	prompt := fmt.Sprintf("你是小说策划助手。本次只创作指定的%s，停止在候选阶段，不继续生成下级规划或正文。\n小说：%s\n题材：%s\n简介：%s\n输出内容语言：%s\n写作策略：%s\n作者指导：%s%s\n\n当前稿件：\n%s\n%s\n\n写作技能：\n%s\n\n返回一个JSON对象，严格遵循以下结构，fields只包含指定键，每个值为字符串。字段示例值是标签，请替换成实际创作内容。不能返回或修改ID、父级、引用、关联章节、策略和指导。仅生成指定字段，未选中内容由服务器原样保留。不要添加Markdown代码围栏或JSON之外的说明。\n%s", schema.Label, project.Name, project.Genre, project.Synopsis, novelLanguageName(settings.Language), strategy, node.Draft.Instruction, instruction, current, material, skill, example)
	if utf8.RuneCountInString(prompt) > 250000 {
		return "", nil, BadAuthRequest("本轮规划引用超过 25 万字，请减少引用")
	}
	return prompt, refs, nil
}

func novelPlanLearningRefs(node *model.NovelPlanNode, req GenerateNovelPlanRequest) []model.NovelReferenceRef {
	if req.ReferenceRefs != nil {
		return *req.ReferenceRefs
	}
	return node.Draft.ReferenceRefs
}

func resolveNovelPlanRefinement(repo *repository.Repository, node *model.NovelPlanNode, nodes map[string]*model.NovelPlanNode, req GenerateNovelPlanRequest) (*model.NovelPlanRefinement, error) {
	instruction := strings.TrimSpace(req.RefinementInstruction)
	if req.SourceCandidate == nil {
		if instruction != "" {
			return nil, BadAuthRequest("请先选择要细化的候选")
		}
		return nil, nil
	}
	if req.SourceCandidate.ID == "" || len(req.SourceCandidate.ID) > 128 || req.SourceCandidate.Revision < 1 || instruction == "" || utf8.RuneCountInString(instruction) > 10000 {
		return nil, BadAuthRequest("请提供有效的来源候选、版本和 1 至 10000 字的细化要求")
	}
	if err := validateNovelPlanScope(node.Kind, req.Scope); err != nil {
		return nil, err
	}
	source, err := repo.NovelPlanCandidate(node.ProjectID, node.ID, req.SourceCandidate.ID)
	if err != nil {
		return nil, novelWorkspaceError(err)
	}
	if source.Revision != req.SourceCandidate.Revision || source.BaseRevision != node.Revision {
		return nil, novelPlanConflict("来源候选或规划版本已变化，请重新选择候选后细化")
	}
	if source.Status != "ready" {
		return nil, BadAuthRequest("只有待采用的有效候选可以继续细化")
	}
	if req.Scope != nil {
		if len(req.Scope) != len(source.Scope) {
			return nil, BadAuthRequest("细化必须沿用来源候选的字段范围")
		}
		for _, key := range req.Scope {
			if !slices.Contains(source.Scope, key) {
				return nil, BadAuthRequest("细化必须沿用来源候选的字段范围")
			}
		}
	}
	for _, ref := range source.UpstreamRefs {
		if current := nodes[ref.NodeID]; current == nil || current.Revision != ref.Revision {
			return nil, novelPlanConflict("来源候选引用的规划已变化，请基于最新规划重新生成")
		}
	}
	refs, _, err := resolveNovelPlanReferences(novelPlanDependencies(node.Draft), nodes, req.UseDraftRefs)
	if err != nil {
		return nil, err
	}
	if !slices.EqualFunc(refs, source.UpstreamRefs, func(a, b model.NovelPlanReference) bool {
		return a.NodeID == b.NodeID && a.Revision == b.Revision && a.Source == b.Source
	}) {
		return nil, novelPlanConflict("细化必须沿用来源候选的规划引用，请核对草稿引用许可")
	}
	if err := validateNovelLearningSnapshot(repo, node.ProjectID, source.ReferenceSources); err != nil {
		return nil, err
	}
	learning, _, err := resolveNovelLearningReferences(repo, node.ProjectID, node.Kind, novelPlanLearningRefs(node, req))
	if err != nil {
		return nil, err
	}
	if len(learning) != len(source.ReferenceSources) || (len(learning) > 0 && novelReferenceHash(learning) != novelReferenceHash(source.ReferenceSources)) {
		return nil, novelPlanConflict("来源候选的拆书参考内容已变化，请基于最新规划重新生成")
	}
	scope := append([]string{}, source.Scope...)
	return &model.NovelPlanRefinement{
		SourceCandidateID: source.ID, SourceRevision: source.Revision, BaseRevision: source.BaseRevision,
		ContentHash: novelReferenceHash(map[string]any{"title": source.Title, "fields": source.Fields, "scope": scope}),
		Title:       source.Title, Fields: maps.Clone(source.Fields), Scope: scope, Instruction: instruction,
		ModelLabel: source.ModelLabel, CreatedAt: source.CreatedAt,
		UpstreamRefs: append([]model.NovelPlanReference{}, source.UpstreamRefs...), ReferenceSources: source.ReferenceSources,
	}, nil
}

type novelPlanPreparation struct {
	Task  *model.Task
	Order *model.BillingOrder
	*novelPlanMaterial
}

type novelPlanMaterial struct {
	Prompt     string
	References []model.NovelPlanReference
	Refinement *model.NovelPlanRefinement
	Learning   []model.NovelReferenceSource
}

func (s *Service) prepareNovelPlan(project *model.NovelProject, node *model.NovelPlanNode, req GenerateNovelPlanRequest) (*novelPlanPreparation, error) {
	var settings NovelSettings
	if err := json.Unmarshal([]byte(project.SettingsJSON), &settings); err != nil {
		return nil, err
	}
	if req.Model != nil {
		settings.Model = *req.Model
	}
	if err := s.validateNovelModel(project.UserID, settings.Model, req.Config); err != nil {
		return nil, err
	}
	material, err := s.prepareNovelPlanMaterial(project, node, settings, req)
	if err != nil {
		return nil, err
	}
	return s.prepareNovelPlanTask(project, node, settings, req, material)
}

func (s *Service) prepareNovelPlanMaterial(project *model.NovelProject, node *model.NovelPlanNode, settings NovelSettings, req GenerateNovelPlanRequest) (*novelPlanMaterial, error) {
	nodes, err := s.repo.ListNovelPlanNodes(project.ID)
	if err != nil {
		return nil, err
	}
	byID := novelPlanMap(nodes)
	refinement, err := resolveNovelPlanRefinement(s.repo, node, byID, req)
	if err != nil {
		return nil, err
	}
	if refinement != nil {
		copy := *node
		copy.Draft.Title, copy.Draft.Fields = refinement.Title, maps.Clone(refinement.Fields)
		node = &copy
		req.Scope = refinement.Scope
	}
	prompt, refs, err := s.novelPlanPrompt(project, node, settings, byID, req)
	if err != nil {
		return nil, err
	}
	if refinement != nil {
		prompt += fmt.Sprintf("\n\n本轮细化：当前稿件来自已保存候选 %s（候选版本 %d），请在该候选内容上按以下要求继续完善，保留未要求改变的设定。输出为独立新候选，不覆盖来源候选；仍须遵循前述 JSON 结构与字段范围。\n细化要求：%s", refinement.SourceCandidateID, refinement.SourceRevision, refinement.Instruction)
	}
	learning, material, err := resolveNovelLearningReferences(s.repo, project.ID, node.Kind, novelPlanLearningRefs(node, req))
	if err != nil {
		return nil, err
	}
	prompt += material
	if utf8.RuneCountInString(prompt) > 250000 {
		return nil, BadAuthRequest("规划引用超过 25 万字，请减少引用")
	}
	return &novelPlanMaterial{Prompt: prompt, References: refs, Refinement: refinement, Learning: learning}, nil
}

func (s *Service) prepareNovelPlanTask(project *model.NovelProject, node *model.NovelPlanNode, settings NovelSettings, req GenerateNovelPlanRequest, material *novelPlanMaterial) (*novelPlanPreparation, error) {
	limit := req.MaxOutputTokens
	metadata := map[string]any{"source": "novel_planning", "planNodeId": node.ID, "baseRevision": node.Revision, "referenceSources": material.Learning}
	if material.Refinement != nil {
		metadata["sourceCandidate"] = req.SourceCandidate
	}
	task, order, err := s.prepareNovelTextTask(project, settings, req.Config, material.Prompt, metadata, limit, req.BudgetMicrocredits)
	if err != nil {
		return nil, err
	}
	return &novelPlanPreparation{Task: task, Order: order, novelPlanMaterial: material}, nil
}

func (s *Service) PreviewNovelPlan(userID, projectID, nodeID string, req GenerateNovelPlanRequest) (*NovelWritingPreview, error) {
	project, err := s.ownedNovelProject(userID, projectID)
	if err != nil {
		return nil, err
	}
	node, err := s.repo.NovelPlanNode(projectID, nodeID)
	if err != nil {
		return nil, novelWorkspaceError(err)
	}
	if req.Revision != node.Revision {
		return nil, novelRevisionConflict()
	}
	req.BudgetMicrocredits = 0
	prepared, err := s.prepareNovelPlan(project, node, req)
	if err != nil {
		return nil, err
	}
	preview := novelPlanMaterialPreview(prepared.novelPlanMaterial)
	if order := prepared.Order; order != nil {
		preview.EstimatedMicrocredits = &order.AmountMicrocredits
		preview.BillingMode = order.BillingMode
		preview.BudgetSupported = true
	}
	return preview, nil
}

func novelPlanMaterialPreview(prepared *novelPlanMaterial) *NovelWritingPreview {
	preview := &NovelWritingPreview{Prompt: prepared.Prompt, References: []NovelWritingReference{}, InputCharacters: utf8.RuneCountInString(prepared.Prompt), BillingMode: "none"}
	preview.References = append(preview.References, novelLearningPreview(prepared.Learning)...)
	if source := prepared.Refinement; source != nil {
		content, _ := json.Marshal(map[string]any{"title": source.Title, "fields": source.Fields})
		preview.References = append(preview.References, NovelWritingReference{Kind: "candidate", ID: source.SourceCandidateID, Title: source.Title, Revision: source.SourceRevision, Characters: utf8.RuneCount(content)})
	}
	for _, ref := range prepared.References {
		preview.References = append(preview.References, NovelWritingReference{Kind: "planning", ID: ref.NodeID, Title: ref.Title, Revision: ref.Revision, Characters: ref.Characters})
	}
	return preview
}

func projectNovelPlanCandidate(candidate *model.NovelPlanCandidate, task *model.Task) {
	if candidate.Scope == nil {
		candidate.Scope = []string{}
	}
	if candidate.UpstreamRefs == nil {
		candidate.UpstreamRefs = []model.NovelPlanReference{}
	}
	if candidate.Fields == nil {
		candidate.Fields = map[string]string{}
	}
	if task == nil {
		return
	}
	candidate.TaskStatus, candidate.TaskError = string(task.Status), taskForOutput(*task).Error
	candidate.ProviderCancelStatus = string(task.ProviderCancelStatus)
	if candidate.Status == "generating" {
		if task.Status == model.TaskStatusFailed {
			candidate.Status = "failed"
		}
		if task.Status == model.TaskStatusCancelled {
			candidate.Status = "cancelled"
		}
	}
}
func (s *Service) NovelPlanWorkspace(userID, projectID, nodeID string) (*NovelPlanWorkspace, error) {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	node, err := s.repo.NovelPlanNode(projectID, nodeID)
	if err != nil {
		return nil, novelWorkspaceError(err)
	}
	candidates, err := s.repo.ListNovelPlanCandidates(projectID, nodeID)
	if err != nil {
		return nil, err
	}
	for i := range candidates {
		task, err := novelRecordTask(s.repo, userID, candidates[i].TaskID)
		if err != nil {
			return nil, err
		}
		if task != nil && task.Status == model.TaskStatusSucceeded && candidates[i].Status == "generating" {
			if err := s.HandleTaskCompletion(*task); err != nil {
				return nil, err
			}
			item, err := s.repo.NovelPlanCandidate(projectID, nodeID, candidates[i].ID)
			if err != nil {
				return nil, err
			}
			candidates[i] = *item
		}
		projectNovelPlanCandidate(&candidates[i], task)
	}
	versions, err := s.repo.ListNovelPlanVersions(projectID, nodeID)
	if err != nil {
		return nil, err
	}
	nodes, err := s.repo.ListNovelPlanNodes(projectID)
	if err != nil {
		return nil, err
	}
	projectNovelPlanNode(node, novelPlanMap(nodes))
	batches, err := s.repo.ListNovelPlanBatches(projectID, nodeID)
	if err != nil {
		return nil, err
	}
	summaries := make([]NovelPlanBatchSummary, 0, len(batches))
	for _, batch := range batches {
		summaries = append(summaries, projectNovelPlanBatch(batch, candidates))
	}
	return &NovelPlanWorkspace{Node: node, Candidates: candidates, Versions: versions, Batches: summaries}, nil
}

func newNovelPlanCandidate(projectID string, node *model.NovelPlanNode, req GenerateNovelPlanRequest, hash string, prepared *novelPlanPreparation) *model.NovelPlanCandidate {
	candidate := &model.NovelPlanCandidate{ID: newID(), ProjectID: projectID, NodeID: node.ID, TaskID: prepared.Task.ID, RequestID: req.RequestID, RequestHash: hash, BaseRevision: node.Revision, Revision: 1, Title: node.Draft.Title, Fields: maps.Clone(node.Draft.Fields), Scope: req.Scope, UpstreamRefs: prepared.References, Status: "generating", ModelLabel: prepared.Task.Model, ReferenceSources: prepared.Learning}
	if source := prepared.Refinement; source != nil {
		candidate.Refinement = source
		candidate.Title, candidate.Fields, candidate.Scope = source.Title, maps.Clone(source.Fields), slices.Clone(source.Scope)
	}
	return candidate
}

// Admission is shared by individual and batch generation. It runs under the
// project lock before any task is inserted, so sibling batch tasks are allowed.
func validateNovelPlanAdmission(repo *repository.Repository, userID, projectID, nodeID string, req GenerateNovelPlanRequest, candidate *model.NovelPlanCandidate) error {
	current, err := repo.NovelPlanNode(projectID, nodeID)
	if err != nil {
		return err
	}
	if current.Revision != req.Revision {
		return novelRevisionConflict()
	}
	nodes, err := repo.ListNovelPlanNodes(projectID)
	if err != nil {
		return err
	}
	byID := novelPlanMap(nodes)
	refinement, err := resolveNovelPlanRefinement(repo, current, byID, req)
	if err != nil {
		return err
	}
	if novelReferenceHash(refinement) != novelReferenceHash(candidate.Refinement) {
		return novelPlanConflict("来源候选已变化，请重新预览后细化")
	}
	refs, _, err := resolveNovelPlanReferences(novelPlanDependencies(current.Draft), byID, req.UseDraftRefs)
	if err != nil {
		return err
	}
	if novelReferenceHash(refs) != novelReferenceHash(candidate.UpstreamRefs) {
		return novelPlanConflict("引用规划已修改，请重新预览后生成")
	}
	learning, _, err := resolveNovelLearningReferences(repo, projectID, current.Kind, novelPlanLearningRefs(current, req))
	if err != nil {
		return err
	}
	if len(learning) != len(candidate.ReferenceSources) || (len(learning) > 0 && novelReferenceHash(learning) != novelReferenceHash(candidate.ReferenceSources)) {
		return novelPlanConflict("拆书参考内容或本次选择已变化，请重新预览后生成")
	}
	candidates, err := repo.ListNovelPlanCandidates(projectID, nodeID)
	if err != nil {
		return err
	}
	for _, item := range candidates {
		existing, err := novelRecordTask(repo, userID, item.TaskID)
		if err != nil {
			return err
		}
		if existing != nil && existing.ProjectID != projectID {
			return BadAuthRequest("规划任务归属不一致")
		}
		if novelTaskActive(existing) {
			return BadAuthRequest("此规划仍有任务进行中，请等待或停止后再生成")
		}
	}
	return nil
}

// The caller holds the project lock and owns the transaction, including any Agent checkpoint.
func commitNovelPlanGeneration(repo *repository.Repository, userID, projectID, nodeID string, req GenerateNovelPlanRequest, candidate *model.NovelPlanCandidate, task *model.Task, order *model.BillingOrder, policy RuntimePolicySetting) error {
	if err := validateNovelPlanAdmission(repo, userID, projectID, nodeID, req, candidate); err != nil {
		return err
	}
	if err := createTaskWithStorageQuotaRepository(repo, task, order, policy); err != nil {
		return err
	}
	return repo.CreateNovelPlanCandidate(candidate)
}

func (s *Service) GenerateNovelPlan(userID, projectID, nodeID string, req GenerateNovelPlanRequest) (*NovelPlanGenerationResponse, error) {
	project, err := s.ownedNovelProject(userID, projectID)
	if err != nil {
		return nil, err
	}
	req.RequestID = strings.TrimSpace(req.RequestID)
	if req.Revision < 1 || req.RequestID == "" || len(req.RequestID) > 128 {
		return nil, BadAuthRequest("请提供有效的规划版本和生成请求标识")
	}
	encoded, err := json.Marshal(struct {
		NodeID  string
		Request GenerateNovelPlanRequest
	}{nodeID, req})
	if err != nil {
		return nil, err
	}
	digest := sha256.Sum256(encoded)
	hash := hex.EncodeToString(digest[:])
	replay := func(repo *repository.Repository) (*NovelPlanGenerationResponse, error) {
		candidate, err := repo.NovelPlanCandidateByRequest(projectID, req.RequestID)
		if err != nil {
			return nil, err
		}
		if candidate.NodeID != nodeID || candidate.RequestHash != hash {
			return nil, BadAuthRequest("此生成请求标识已用于其他规划内容")
		}
		task, err := repo.TaskForUser(userID, candidate.TaskID)
		if err != nil {
			return nil, err
		}
		projectNovelPlanCandidate(candidate, task)
		return &NovelPlanGenerationResponse{Candidate: candidate, Task: taskForOutput(*task)}, nil
	}
	if response, err := replay(s.repo); err == nil {
		return response, nil
	} else if !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	node, err := s.repo.NovelPlanNode(projectID, nodeID)
	if err != nil {
		return nil, novelWorkspaceError(err)
	}
	if node.Revision != req.Revision {
		return nil, novelRevisionConflict()
	}
	prepared, err := s.prepareNovelPlan(project, node, req)
	if err != nil {
		return nil, err
	}
	task, order := prepared.Task, prepared.Order
	policy, err := s.RuntimePolicy()
	if err != nil {
		return nil, err
	}
	candidate := newNovelPlanCandidate(projectID, node, req, hash, prepared)
	var response *NovelPlanGenerationResponse
	created := false
	s.storageMu.Lock()
	err = s.repo.Transaction(func(repo *repository.Repository) error {
		if err := repo.LockNovelProject(userID, projectID); err != nil {
			return err
		}
		if existing, err := replay(repo); err == nil {
			response = existing
			return nil
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		if err := commitNovelPlanGeneration(repo, userID, projectID, nodeID, req, candidate, task, order, policy); err != nil {
			return err
		}
		response = &NovelPlanGenerationResponse{Candidate: candidate, Task: taskForOutput(*task)}
		created = true
		return nil
	})
	s.storageMu.Unlock()
	if err != nil {
		return nil, novelWorkspaceError(err)
	}
	if created {
		s.recordActivity(userID, "task", 1)
		_ = s.log(userID, task.ID, "info", "小说规划候选已进入队列", "")
		s.wakeTaskDispatcher()
	}
	return response, nil
}

func (s *Service) novelPlanForTask(repo *repository.Repository, task *model.Task) (*model.NovelPlanCandidate, *model.NovelPlanNode, error) {
	var input struct {
		Metadata struct {
			Source string `json:"source"`
			NodeID string `json:"planNodeId"`
		} `json:"metadata"`
	}
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		return nil, nil, err
	}
	if task.Type != "canvas_text" || input.Metadata.Source != "novel_planning" {
		return nil, nil, BadAuthRequest("不是小说规划任务")
	}
	candidate, err := repo.NovelPlanCandidateByTask(task.ID)
	if err != nil {
		return nil, nil, err
	}
	if candidate.NodeID != input.Metadata.NodeID || candidate.ProjectID != task.ProjectID {
		return nil, nil, BadAuthRequest("规划与任务归属不一致")
	}
	if _, err := repo.GetNovelProject(task.UserID, task.ProjectID); err != nil {
		return nil, nil, err
	}
	node, err := repo.NovelPlanNode(task.ProjectID, candidate.NodeID)
	return candidate, node, err
}
func (s *Service) OnNovelPlanComplete(task model.Task, content string) error {
	if task.Status != model.TaskStatusSucceeded {
		return nil
	}
	return s.repo.Transaction(func(repo *repository.Repository) error {
		if err := repo.LockNovelProject(task.UserID, task.ProjectID); err != nil {
			return err
		}
		stored, err := repo.Task(task.ID)
		if err != nil {
			return err
		}
		if stored.Status != model.TaskStatusSucceeded {
			return nil
		}
		candidate, node, err := s.novelPlanForTask(repo, stored)
		if err != nil {
			return err
		}
		if candidate.Status != "generating" {
			return nil
		}
		var output struct {
			Title  string            `json:"title"`
			Fields map[string]string `json:"fields"`
		}
		decoder := json.NewDecoder(strings.NewReader(strings.TrimSpace(content)))
		decoder.DisallowUnknownFields()
		parseErr := decoder.Decode(&output)
		if parseErr == nil {
			var extra any
			if err := decoder.Decode(&extra); err != io.EOF {
				parseErr = errors.New("候选JSON后包含额外内容")
			}
		}
		expected := []string{}
		for _, field := range novelPlanSchema(node.Kind).Fields {
			if len(candidate.Scope) == 0 || slices.Contains(candidate.Scope, field.Key) {
				expected = append(expected, field.Key)
			}
		}
		if parseErr == nil {
			if len(output.Fields) != len(expected) {
				parseErr = errors.New("候选字段与指定范围不一致")
			}
			for _, key := range expected {
				if _, ok := output.Fields[key]; !ok {
					parseErr = errors.New("候选缺少字段：" + key)
				}
			}
		}
		if parseErr == nil {
			draft := node.Draft
			draft.Title = candidate.Title
			if len(candidate.Scope) == 0 {
				draft.Title = output.Title
			}
			draft.Fields = maps.Clone(candidate.Fields)
			for key, value := range output.Fields {
				draft.Fields[key] = value
			}
			nodes, err := repo.ListNovelPlanNodes(task.ProjectID)
			if err != nil {
				return err
			}
			parseErr = validateNovelPlanDraft(node.Kind, node.ID, &draft, novelPlanMap(nodes))
			if parseErr == nil {
				candidate.Title, candidate.Fields = draft.Title, draft.Fields
			}
		}
		candidate.Status = "ready"
		if parseErr != nil {
			candidate.Status = "invalid"
			candidate.Error = "模型输出格式不符合规划结构，请编辑候选字段后保存，或重新生成。"
		}
		return repo.UpdateNovelPlanCandidate(candidate, candidate.Revision, "generating")
	})
}

func (s *Service) SaveNovelPlanCandidate(userID, projectID, nodeID, candidateID string, req SaveNovelPlanCandidateRequest) (*model.NovelPlanCandidate, error) {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	var candidate *model.NovelPlanCandidate
	err := s.repo.Transaction(func(repo *repository.Repository) error {
		if err := repo.LockNovelProject(userID, projectID); err != nil {
			return err
		}
		var err error
		candidate, err = repo.NovelPlanCandidate(projectID, nodeID, candidateID)
		if err != nil {
			return err
		}
		if candidate.Revision != req.Revision {
			return novelRevisionConflict()
		}
		if candidate.Status != "ready" && candidate.Status != "invalid" {
			return BadAuthRequest("只有待采用的规划候选可以编辑")
		}
		node, err := repo.NovelPlanNode(projectID, nodeID)
		if err != nil {
			return err
		}
		if len(candidate.Scope) > 0 {
			if req.Title != candidate.Title {
				return BadAuthRequest("本轮候选不允许修改标题")
			}
			for key, value := range candidate.Fields {
				if !slices.Contains(candidate.Scope, key) && req.Fields[key] != value {
					return BadAuthRequest("不能修改本轮范围外的字段")
				}
			}
			for key, value := range req.Fields {
				if !slices.Contains(candidate.Scope, key) && candidate.Fields[key] != value {
					return BadAuthRequest("不能修改本轮范围外的字段")
				}
			}
		}
		draft := node.Draft
		draft.Title, draft.Fields = req.Title, req.Fields
		nodes, err := repo.ListNovelPlanNodes(projectID)
		if err != nil {
			return err
		}
		if err := validateNovelPlanDraft(node.Kind, nodeID, &draft, novelPlanMap(nodes)); err != nil {
			return err
		}
		old := candidate.Status
		candidate.Title, candidate.Fields, candidate.Status, candidate.Error = draft.Title, draft.Fields, "ready", ""
		return repo.UpdateNovelPlanCandidate(candidate, req.Revision, old)
	})
	return candidate, novelWorkspaceError(err)
}
func (s *Service) AdoptNovelPlanCandidate(userID, projectID, nodeID, candidateID string, req AdoptNovelPlanCandidateRequest) (*NovelPlanAdoption, error) {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	result := &NovelPlanAdoption{}
	err := s.repo.Transaction(func(repo *repository.Repository) error {
		if err := repo.LockNovelProject(userID, projectID); err != nil {
			return err
		}
		node, err := repo.NovelPlanNode(projectID, nodeID)
		if err != nil {
			return err
		}
		candidate, err := repo.NovelPlanCandidate(projectID, nodeID, candidateID)
		if err != nil {
			return err
		}
		result.Node, result.Candidate = node, candidate
		if candidate.Status == "adopted" {
			return nil
		}
		if candidate.Revision != req.Revision || node.Revision != req.NodeRevision || node.Revision != candidate.BaseRevision {
			return novelPlanConflict("规划已修改，旧候选不能覆盖当前稿，请重新生成")
		}
		if candidate.Status != "ready" {
			return BadAuthRequest("此候选尚不能采用")
		}
		nodes, err := repo.ListNovelPlanNodes(projectID)
		if err != nil {
			return err
		}
		byID := novelPlanMap(nodes)
		// These are the complete references captured for this request, including
		// explicitly accepted stale drafts. Only changes after generation invalidate it.
		for _, ref := range candidate.UpstreamRefs {
			if item := byID[ref.NodeID]; item == nil || item.Revision != ref.Revision {
				return novelPlanConflict("候选引用的规划已变化，请重新生成")
			}
		}
		before := novelPlanVersion(node, "adopt")
		node.Draft.Title, node.Draft.Fields = candidate.Title, maps.Clone(candidate.Fields)
		node.UpstreamRefs = candidate.UpstreamRefs
		if err := repo.SaveNovelPlanNode(node, req.NodeRevision, before); err != nil {
			return err
		}
		candidate.Status = "adopted"
		if err := repo.UpdateNovelPlanCandidate(candidate, req.Revision, "ready"); err != nil {
			return err
		}
		projectNovelPlanNode(node, byID)
		return nil
	})
	return result, novelWorkspaceError(err)
}
func (s *Service) DiscardNovelPlanCandidate(userID, projectID, nodeID, candidateID string, req NovelRevisionRequest) (*model.NovelPlanCandidate, error) {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	var candidate *model.NovelPlanCandidate
	err := s.repo.Transaction(func(repo *repository.Repository) error {
		if err := repo.LockNovelProject(userID, projectID); err != nil {
			return err
		}
		var err error
		candidate, err = repo.NovelPlanCandidate(projectID, nodeID, candidateID)
		if err != nil {
			return err
		}
		if candidate.Status == "discarded" {
			return nil
		}
		if candidate.Revision != req.Revision {
			return novelRevisionConflict()
		}
		if candidate.Status == "adopted" {
			return BadAuthRequest("已采用候选不能丢弃")
		}
		task, err := novelRecordTask(repo, userID, candidate.TaskID)
		if err != nil {
			return err
		}
		if novelTaskActive(task) {
			return BadAuthRequest("请先停止生成并等待任务结束")
		}
		old := candidate.Status
		candidate.Status = "discarded"
		return repo.UpdateNovelPlanCandidate(candidate, req.Revision, old)
	})
	return candidate, novelWorkspaceError(err)
}
