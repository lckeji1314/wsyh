package app

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type NovelPlanField struct {
	Key   string `json:"key"`
	Label string `json:"label"`
}
type NovelPlanSchema struct {
	Kind        string           `json:"kind"`
	Label       string           `json:"label"`
	Description string           `json:"description"`
	Fields      []NovelPlanField `json:"fields"`
	ParentKinds []string         `json:"parentKinds"`
}
type NovelPlanStrategy struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	Description string `json:"description"`
}
type NovelPlanningView struct {
	Nodes      []model.NovelPlanNode `json:"nodes"`
	Schemas    []NovelPlanSchema     `json:"schemas"`
	Strategies []NovelPlanStrategy   `json:"strategies"`
}
type NovelPlanWorkspace struct {
	Node       *model.NovelPlanNode       `json:"node"`
	Candidates []model.NovelPlanCandidate `json:"candidates"`
	Versions   []model.NovelPlanVersion   `json:"versions"`
	Batches    []NovelPlanBatchSummary    `json:"batches"`
}
type CreateNovelPlanNodeRequest struct {
	Kind  string               `json:"kind"`
	Draft model.NovelPlanDraft `json:"draft"`
}
type SaveNovelPlanNodeRequest struct {
	Revision int64                `json:"revision"`
	Draft    model.NovelPlanDraft `json:"draft"`
}
type ConfirmNovelPlanNodeRequest struct {
	Revision     int64                     `json:"revision"`
	UseDraftRefs []model.NovelPlanDraftRef `json:"useDraftRefs"`
}
type ApplyNovelPlanChapterRequest struct {
	Revision        int64 `json:"revision"`
	ChapterRevision int64 `json:"chapterRevision"`
}

var novelPlanSchemas = []NovelPlanSchema{
	{"direction", "作品方向", "确定读者、核心吸引力和故事终点。", []NovelPlanField{{"premise", "核心创意"}, {"theme", "主题"}, {"audience", "目标读者"}, {"promise", "阅读期待"}, {"ending", "结局方向"}}, []string{}},
	{"world", "世界规则", "明确故事世界中能发生什么，以及必须付出的代价。", []NovelPlanField{{"rules", "核心规则"}, {"powerSystem", "力量与代价"}, {"timeline", "背景时间线"}}, []string{"direction"}},
	{"character", "人物", "人物目标、性格、处境与变化。", []NovelPlanField{{"identity", "身份与处境"}, {"personality", "性格与声音"}, {"goal", "目标与阻碍"}, {"arc", "成长或变化"}}, []string{"direction", "world"}},
	{"location", "地点", "可反复引用的场所档案。", []NovelPlanField{{"description", "环境与特点"}, {"significance", "剧情作用"}}, []string{"direction", "world"}},
	{"organization", "组织", "组织目标、结构及其矛盾。", []NovelPlanField{{"purpose", "目标与资源"}, {"structure", "组织结构"}, {"conflict", "内外冲突"}}, []string{"direction", "world"}},
	{"relationship", "关系", "通过引用绑定人物，记录关系变化。", []NovelPlanField{{"relationship", "当前关系"}, {"development", "变化与张力"}}, []string{"direction", "world"}},
	{"outline", "全书总纲", "从开端到结局的主线和转折。", []NovelPlanField{{"throughline", "故事主线"}, {"turningPoints", "关键转折"}, {"ending", "结局与兑现"}}, []string{"direction", "world"}},
	{"volume", "分卷", "长篇可按阶段划分，小作品可跳过。", []NovelPlanField{{"goal", "本卷目标"}, {"conflict", "核心冲突"}, {"turningPoint", "结尾转折"}}, []string{"outline"}},
	{"unit", "剧情单元", "围绕一个目标组织连续事件，可跳过此层。", []NovelPlanField{{"goal", "单元目标"}, {"events", "事件与因果"}, {"outcome", "结果与后续"}}, []string{"outline", "volume"}},
	{"chapter", "章纲", "约束这一章发生什么、透露什么，以及不能提前发生什么。", []NovelPlanField{{"events", "本章事件"}, {"entryState", "进入状态"}, {"exitState", "退出状态"}, {"expectation", "读者期待"}, {"payoff", "本章兑现"}, {"informationGap", "信息差"}, {"forbidden", "禁止提前发生"}}, []string{"outline", "volume", "unit"}},
}
var novelPlanStrategies = []NovelPlanStrategy{
	{"free", "自由构思", "适合已有清晰想法的作者，围绕指定目标组织内容。"},
	{"three_act", "三幕剧", "围绕建立、对抗、解决安排转折，适合主线明确的故事。"},
	{"nine_lines", "九线法", "同时梳理主线、人物成长、关系、目标、阻碍、悬念、伏笔、世界与情绪九条线索。"},
	{"web_serial", "网文节奏", "关注章节钩子、阶段目标、期待与兑现，避免机械重复爽点。"},
}

func novelPlanSchema(kind string) *NovelPlanSchema {
	for i := range novelPlanSchemas {
		if novelPlanSchemas[i].Kind == kind {
			return &novelPlanSchemas[i]
		}
	}
	return nil
}
func novelPlanConflict(message string) error {
	return &AppError{Status: 409, Code: 409, Reason: "novel_plan_conflict", Message: message}
}
func novelPlanDependencies(draft model.NovelPlanDraft) []string {
	ids := append([]string{}, draft.ReferenceIDs...)
	if draft.ParentID != "" && !slices.Contains(ids, draft.ParentID) {
		ids = append([]string{draft.ParentID}, ids...)
	}
	return ids
}
func novelPlanMap(nodes []model.NovelPlanNode) map[string]*model.NovelPlanNode {
	result := map[string]*model.NovelPlanNode{}
	for i := range nodes {
		result[nodes[i].ID] = &nodes[i]
	}
	return result
}
func novelPlanRefsChanged(refs []model.NovelPlanReference, nodes map[string]*model.NovelPlanNode, seen map[string]bool) bool {
	for _, ref := range refs {
		node := nodes[ref.NodeID]
		if node == nil || node.Revision != ref.Revision {
			return true
		}
		if seen[node.ID] {
			continue
		}
		seen[node.ID] = true
		if novelPlanRefsChanged(node.UpstreamRefs, nodes, seen) {
			return true
		}
	}
	return false
}
func projectNovelPlanNode(node *model.NovelPlanNode, nodes map[string]*model.NovelPlanNode) {
	node.Issues = []model.NovelPlanIssue{}
	if node.UpstreamRefs == nil {
		node.UpstreamRefs = []model.NovelPlanReference{}
	}
	if node.ConfirmedUpstreamRefs == nil {
		node.ConfirmedUpstreamRefs = []model.NovelPlanReference{}
	}
	seen := map[string]bool{node.ID: true}
	var visit func(string)
	visit = func(id string) {
		if seen[id] {
			return
		}
		seen[id] = true
		up := nodes[id]
		if up == nil {
			return
		}
		reason := ""
		if up.ConfirmedRevision != up.Revision || up.Confirmed == nil {
			reason = "unconfirmed"
		}
		if novelPlanRefsChanged(up.UpstreamRefs, nodes, map[string]bool{up.ID: true}) {
			reason = "stale"
		}
		for _, ref := range node.UpstreamRefs {
			if ref.NodeID == id && ref.Revision != up.Revision && reason == "" {
				reason = "changed"
			}
		}
		if reason != "" {
			node.Issues = append(node.Issues, model.NovelPlanIssue{NodeID: id, Title: up.Draft.Title, Revision: up.Revision, ConfirmedRevision: up.ConfirmedRevision, Reason: reason})
		}
		for _, next := range novelPlanDependencies(up.Draft) {
			visit(next)
		}
	}
	for _, id := range novelPlanDependencies(node.Draft) {
		visit(id)
	}
}

func validateNovelPlanDraft(kind, nodeID string, draft *model.NovelPlanDraft, nodes map[string]*model.NovelPlanNode) error {
	schema := novelPlanSchema(kind)
	if schema == nil {
		return BadAuthRequest("规划类型无效")
	}
	draft.Title = strings.TrimSpace(draft.Title)
	if draft.Title == "" || utf8.RuneCountInString(draft.Title) > 200 {
		return BadAuthRequest("规划名称需要填写且不能超过 200 字")
	}
	if utf8.RuneCountInString(draft.Instruction) > 10000 {
		return BadAuthRequest("写作指导不能超过 10000 字")
	}
	if draft.Strategy == "" {
		draft.Strategy = "free"
	}
	if !slices.ContainsFunc(novelPlanStrategies, func(item NovelPlanStrategy) bool { return item.ID == draft.Strategy }) {
		return BadAuthRequest("请选择有效的规划方法")
	}
	allowed := map[string]bool{}
	for _, field := range schema.Fields {
		allowed[field.Key] = true
	}
	if draft.Fields == nil {
		draft.Fields = map[string]string{}
	}
	total := 0
	for key, value := range draft.Fields {
		if !allowed[key] {
			return BadAuthRequest("规划包含不支持的字段：" + key)
		}
		total += utf8.RuneCountInString(value)
	}
	if total > 100000 {
		return BadAuthRequest("单条规划不能超过 10 万字")
	}
	if len(draft.ReferenceIDs) > 100 {
		return BadAuthRequest("单条规划最多引用 100 条资料")
	}
	if draft.ReferenceIDs == nil {
		draft.ReferenceIDs = []string{}
	}
	seen := map[string]bool{}
	for _, id := range draft.ReferenceIDs {
		if id == "" || seen[id] || id == nodeID || nodes[id] == nil {
			return BadAuthRequest("引用必须是同一作品中不重复的其他规划")
		}
		seen[id] = true
	}
	if draft.ParentID != "" {
		parent := nodes[draft.ParentID]
		if parent == nil || parent.ID == nodeID {
			return BadAuthRequest("父级规划无效")
		}
		if !slices.Contains(schema.ParentKinds, parent.Kind) {
			return BadAuthRequest("该规划不能放在所选父级下")
		}
	}
	if draft.ChapterID != "" && kind != "chapter" {
		return BadAuthRequest("只有章纲能关联正文章节")
	}
	visiting := map[string]bool{}
	var visit func(string) bool
	visit = func(id string) bool {
		if id == nodeID {
			return false
		}
		if visiting[id] {
			return true
		}
		visiting[id] = true
		for _, next := range novelPlanDependencies(nodes[id].Draft) {
			if nodes[next] == nil || !visit(next) {
				return false
			}
		}
		return true
	}
	for _, id := range novelPlanDependencies(*draft) {
		if !visit(id) {
			return BadAuthRequest("规划引用不能形成循环")
		}
	}
	for _, node := range nodes {
		if node.ID != nodeID && draft.ChapterID != "" && (node.Draft.ChapterID == draft.ChapterID || node.Confirmed != nil && node.Confirmed.ChapterID == draft.ChapterID) {
			return BadAuthRequest("此正文章节已关联另一份章纲")
		}
	}
	return nil
}

// The author's explicit selections are revision-bound; a later edit never inherits consent.
func resolveNovelPlanReferences(ids []string, nodes map[string]*model.NovelPlanNode, useDraft []model.NovelPlanDraftRef) ([]model.NovelPlanReference, string, error) {
	permissions := map[string]int64{}
	for _, ref := range useDraft {
		if ref.ID == "" || ref.Revision < 1 || permissions[ref.ID] != 0 {
			return nil, "", BadAuthRequest("草稿引用许可无效或重复")
		}
		permissions[ref.ID] = ref.Revision
	}
	refs := []model.NovelPlanReference{}
	seen := map[string]bool{}
	var material strings.Builder
	var visit func(string) error
	visit = func(id string) error {
		if seen[id] {
			return nil
		}
		seen[id] = true
		node := nodes[id]
		if node == nil {
			return BadAuthRequest("引用的规划不存在或不属于此作品")
		}
		stale := novelPlanRefsChanged(node.ConfirmedUpstreamRefs, nodes, map[string]bool{node.ID: true})
		unsettled := node.Confirmed == nil || node.Revision != node.ConfirmedRevision || stale
		allowedRevision, allowed := permissions[id]
		if allowed && allowedRevision != node.Revision {
			return novelPlanConflict("已允许引用的“" + node.Draft.Title + "”又有修改，请重新核对")
		}
		if unsettled && !allowed {
			return novelPlanConflict("“" + node.Draft.Title + "”尚未确认或其依据已变化，请确认规划，或明确选择使用当前草稿")
		}
		draft, source, revision := node.Confirmed, "confirmed", node.ConfirmedRevision
		if allowed {
			draft, source, revision = &node.Draft, "draft", node.Revision
		}
		for _, next := range novelPlanDependencies(*draft) {
			if err := visit(next); err != nil {
				return err
			}
		}
		content := *draft
		content.ReferenceRefs = nil
		encoded, _ := json.Marshal(content)
		fmt.Fprintf(&material, "\n## 规划资料：%s（ID %s，版本 %d，%s）\n%s\n", draft.Title, node.ID, revision, source, encoded)
		refs = append(refs, model.NovelPlanReference{NodeID: id, Revision: revision, Source: source, Title: draft.Title, Characters: utf8.RuneCount(encoded)})
		return nil
	}
	for _, id := range ids {
		if err := visit(id); err != nil {
			return nil, "", err
		}
	}
	for id := range permissions {
		if !seen[id] {
			return nil, "", BadAuthRequest("草稿许可包含本次未引用的规划")
		}
	}
	return refs, material.String(), nil
}

func snapshotNovelPlanRefs(draft model.NovelPlanDraft, nodes map[string]*model.NovelPlanNode) []model.NovelPlanReference {
	refs := []model.NovelPlanReference{}
	seen := map[string]bool{}
	var visit func(string)
	visit = func(id string) {
		if seen[id] {
			return
		}
		seen[id] = true
		node := nodes[id]
		if node == nil {
			return
		}
		source := "confirmed"
		if node.ConfirmedRevision != node.Revision {
			source = "draft"
		}
		refs = append(refs, model.NovelPlanReference{NodeID: id, Revision: node.Revision, Source: source})
		for _, next := range novelPlanDependencies(node.Draft) {
			visit(next)
		}
	}
	for _, id := range novelPlanDependencies(draft) {
		visit(id)
	}
	return refs
}
func novelPlanVersion(node *model.NovelPlanNode, reason string) *model.NovelPlanVersion {
	return &model.NovelPlanVersion{ID: newID(), ProjectID: node.ProjectID, NodeID: node.ID, Revision: node.Revision, Draft: node.Draft, UpstreamRefs: node.UpstreamRefs, Reason: reason}
}

func (s *Service) NovelPlanning(userID, projectID string) (*NovelPlanningView, error) {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	nodes, err := s.repo.ListNovelPlanNodes(projectID)
	if err != nil {
		return nil, err
	}
	byID := novelPlanMap(nodes)
	for i := range nodes {
		projectNovelPlanNode(&nodes[i], byID)
	}
	return &NovelPlanningView{Nodes: nodes, Schemas: novelPlanSchemas, Strategies: novelPlanStrategies}, nil
}
func (s *Service) CreateNovelPlanNode(userID, projectID string, req CreateNovelPlanNodeRequest) (*model.NovelPlanNode, error) {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	node := &model.NovelPlanNode{ID: newID(), ProjectID: projectID, Kind: req.Kind, Revision: 1, Draft: req.Draft}
	err := s.repo.Transaction(func(repo *repository.Repository) error {
		if err := repo.LockNovelProject(userID, projectID); err != nil {
			return err
		}
		nodes, err := repo.ListNovelPlanNodes(projectID)
		if err != nil {
			return err
		}
		if len(nodes) >= 1000 {
			return BadAuthRequest("单部作品最多保存 1000 条规划")
		}
		byID := novelPlanMap(nodes)
		if err := validateNovelPlanDraft(node.Kind, node.ID, &node.Draft, byID); err != nil {
			return err
		}
		if err := validateNovelPlanLearningRefs(repo, projectID, node.Kind, node.Draft.ReferenceRefs, nil); err != nil {
			return err
		}
		if node.Draft.ChapterID != "" {
			if _, err := repo.GetNovelChapterByID(projectID, node.Draft.ChapterID); err != nil {
				return err
			}
		}
		node.UpstreamRefs = snapshotNovelPlanRefs(node.Draft, byID)
		projectNovelPlanNode(node, byID)
		if err := repo.CreateNovelPlanNode(node); err != nil {
			return err
		}
		project, err := repo.GetNovelProject(userID, projectID)
		if err != nil {
			return err
		}
		if project.Status == "draft" {
			project.Status = "planning"
			return repo.UpdateNovelProject(project)
		}
		return nil
	})
	return node, novelWorkspaceError(err)
}
func (s *Service) SaveNovelPlanNode(userID, projectID, nodeID string, req SaveNovelPlanNodeRequest) (*model.NovelPlanNode, error) {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	var node *model.NovelPlanNode
	err := s.repo.Transaction(func(repo *repository.Repository) error {
		if err := repo.LockNovelProject(userID, projectID); err != nil {
			return err
		}
		var err error
		node, err = repo.NovelPlanNode(projectID, nodeID)
		if err != nil {
			return err
		}
		if node.Revision != req.Revision {
			return novelRevisionConflict()
		}
		nodes, err := repo.ListNovelPlanNodes(projectID)
		if err != nil {
			return err
		}
		byID := novelPlanMap(nodes)
		if err := validateNovelPlanDraft(node.Kind, node.ID, &req.Draft, byID); err != nil {
			return err
		}
		if err := validateNovelPlanLearningRefs(repo, projectID, node.Kind, req.Draft.ReferenceRefs, node.Draft.ReferenceRefs); err != nil {
			return err
		}
		if req.Draft.ChapterID != "" {
			if _, err := repo.GetNovelChapterByID(projectID, req.Draft.ChapterID); err != nil {
				return err
			}
		}
		before := novelPlanVersion(node, "save")
		node.Draft = req.Draft
		node.UpstreamRefs = snapshotNovelPlanRefs(node.Draft, byID)
		if err := repo.SaveNovelPlanNode(node, req.Revision, before); err != nil {
			return err
		}
		projectNovelPlanNode(node, byID)
		return nil
	})
	return node, novelWorkspaceError(err)
}
func (s *Service) ConfirmNovelPlanNode(userID, projectID, nodeID string, req ConfirmNovelPlanNodeRequest) (*model.NovelPlanNode, error) {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	var node *model.NovelPlanNode
	err := s.repo.Transaction(func(repo *repository.Repository) error {
		if err := repo.LockNovelProject(userID, projectID); err != nil {
			return err
		}
		var err error
		node, err = repo.NovelPlanNode(projectID, nodeID)
		if err != nil {
			return err
		}
		if node.Revision != req.Revision {
			return novelRevisionConflict()
		}
		hasText := false
		for _, text := range node.Draft.Fields {
			if strings.TrimSpace(text) != "" {
				hasText = true
			}
		}
		if !hasText {
			return BadAuthRequest("请先填写规划内容再确认")
		}
		nodes, err := repo.ListNovelPlanNodes(projectID)
		if err != nil {
			return err
		}
		byID := novelPlanMap(nodes)
		refs, _, err := resolveNovelPlanReferences(novelPlanDependencies(node.Draft), byID, req.UseDraftRefs)
		if err != nil {
			return err
		}
		snapshot := node.Draft
		if _, _, err := resolveNovelLearningReferences(repo, projectID, node.Kind, snapshot.ReferenceRefs); err != nil {
			return err
		}
		node.Confirmed = &snapshot
		node.ConfirmedRevision = node.Revision
		node.UpstreamRefs = refs
		node.ConfirmedUpstreamRefs = refs
		if err := repo.ConfirmNovelPlanNode(node, req.Revision); err != nil {
			return err
		}
		projectNovelPlanNode(node, byID)
		return nil
	})
	return node, novelWorkspaceError(err)
}
func (s *Service) RestoreNovelPlanVersion(userID, projectID, nodeID, versionID string, req NovelRevisionRequest) (*model.NovelPlanNode, error) {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	var node *model.NovelPlanNode
	err := s.repo.Transaction(func(repo *repository.Repository) error {
		if err := repo.LockNovelProject(userID, projectID); err != nil {
			return err
		}
		var err error
		node, err = repo.NovelPlanNode(projectID, nodeID)
		if err != nil {
			return err
		}
		if node.Revision != req.Revision {
			return novelRevisionConflict()
		}
		version, err := repo.NovelPlanVersion(projectID, nodeID, versionID)
		if err != nil {
			return err
		}
		nodes, err := repo.ListNovelPlanNodes(projectID)
		if err != nil {
			return err
		}
		byID := novelPlanMap(nodes)
		if err := validateNovelPlanDraft(node.Kind, node.ID, &version.Draft, byID); err != nil {
			return err
		}
		before := novelPlanVersion(node, "restore")
		node.Draft, node.UpstreamRefs = version.Draft, version.UpstreamRefs
		if err := repo.SaveNovelPlanNode(node, req.Revision, before); err != nil {
			return err
		}
		projectNovelPlanNode(node, byID)
		return nil
	})
	return node, novelWorkspaceError(err)
}
func (s *Service) ApplyNovelPlanToChapter(userID, projectID, nodeID string, req ApplyNovelPlanChapterRequest) (*model.NovelChapter, error) {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	var chapter *model.NovelChapter
	err := s.repo.Transaction(func(repo *repository.Repository) error {
		if err := repo.LockNovelProject(userID, projectID); err != nil {
			return err
		}
		node, err := repo.NovelPlanNode(projectID, nodeID)
		if err != nil {
			return err
		}
		if node.Revision != req.Revision || node.ConfirmedRevision != node.Revision || node.Confirmed == nil {
			return novelPlanConflict("请确认当前章纲后再应用")
		}
		if node.Kind != "chapter" || node.Confirmed.ChapterID == "" {
			return BadAuthRequest("请先将章纲关联到正文章节")
		}
		nodes, err := repo.ListNovelPlanNodes(projectID)
		if err != nil {
			return err
		}
		if _, _, err := resolveNovelPlanReferences([]string{node.ID}, novelPlanMap(nodes), nil); err != nil {
			return err
		}
		chapter, err = repo.GetNovelChapterByID(projectID, node.Confirmed.ChapterID)
		if err != nil {
			return err
		}
		if chapter.Revision != req.ChapterRevision {
			return novelRevisionConflict()
		}
		before := novelVersion(chapter, "planning")
		var outline strings.Builder
		for _, field := range novelPlanSchema("chapter").Fields {
			if text := node.Confirmed.Fields[field.Key]; text != "" {
				fmt.Fprintf(&outline, "%s：\n%s\n\n", field.Label, text)
			}
		}
		byID := novelPlanMap(nodes)
		for _, id := range node.Confirmed.ReferenceIDs {
			if item := byID[id]; item != nil && item.Kind == "character" && item.Confirmed != nil {
				fmt.Fprintf(&outline, "出场人物：%s（%s）\n", item.Confirmed.Title, id)
			}
		}
		chapter.Outline = strings.TrimSpace(outline.String())
		if err := validateNovelChapterText(chapter.Title, chapter.Outline, chapter.Content); err != nil {
			return err
		}
		return repo.SaveNovelChapterRevision(chapter, req.ChapterRevision, before)
	})
	return chapter, novelWorkspaceError(err)
}
