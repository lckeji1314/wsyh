package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"
	"yingce/backend/internal/ecommerceagent"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type EcommerceReference struct {
	ResourceID string `json:"resourceId"`
	Role       string `json:"role"`
	CatalogID  string `json:"catalogId,omitempty"`
	Name       string `json:"name,omitempty"`
	Width      int    `json:"width,omitempty"`
	Height     int    `json:"height,omitempty"`
}

type EcommerceSku struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Color      string `json:"color"`
	Spec       string `json:"spec"`
	Packaging  string `json:"packaging"`
	Claims     string `json:"claims"`
	Price      string `json:"price"`
	ResourceID string `json:"resourceId,omitempty"`
	Count      int    `json:"count"`
}

type EcommerceProductProfile struct {
	KeepStyle              bool   `json:"keepStyle"`
	KeepModel              bool   `json:"keepModel"`
	KeepInstruction        bool   `json:"keepInstruction"`
	Style                  string `json:"style,omitempty"`
	StylePrompt            string `json:"stylePrompt,omitempty"`
	PrimaryModelResourceID string `json:"primaryModelResourceId,omitempty"`
	ModelEnabled           bool   `json:"modelEnabled,omitempty"`
}

type EcommerceProductionGroup struct {
	ID          string `json:"id"`
	Count       int    `json:"count"`
	Ratio       string `json:"ratio"`
	Instruction string `json:"instruction,omitempty"`
}

type EcommerceDraft struct {
	ProductProfile           *EcommerceProductProfile   `json:"productProfile,omitempty"`
	ProductionGroups         []EcommerceProductionGroup `json:"productionGroups,omitempty"`
	ProductName              string                     `json:"productName"`
	Category                 string                     `json:"category"`
	Brand                    string                     `json:"brand"`
	Description              string                     `json:"description"`
	Claims                   string                     `json:"claims"`
	Materials                string                     `json:"materials"`
	Colors                   string                     `json:"colors"`
	Specifications           string                     `json:"specifications"`
	Packaging                string                     `json:"packaging"`
	Dimensions               string                     `json:"dimensions"`
	Audience                 string                     `json:"audience"`
	Scene                    string                     `json:"scene"`
	PricePosition            string                     `json:"pricePosition"`
	LockedDetails            string                     `json:"lockedDetails"`
	Platform                 string                     `json:"platform"`
	Region                   string                     `json:"region"`
	ImageType                string                     `json:"imageType"`
	Count                    int                        `json:"count"`
	Language                 string                     `json:"language"`
	NoText                   bool                       `json:"noText"`
	AgentModel               string                     `json:"agentModel"`
	ImageModel               string                     `json:"imageModel"`
	Ratio                    string                     `json:"ratio"`
	Resolution               string                     `json:"resolution"`
	Style                    string                     `json:"style"`
	StylePrompt              string                     `json:"stylePrompt"`
	Fidelity                 string                     `json:"fidelity"`
	Instruction              string                     `json:"instruction"`
	SkillIDs                 []string                   `json:"skillIds,omitempty"`
	ModelEnabled             bool                       `json:"modelEnabled"`
	PrimaryModelResourceID   string                     `json:"primaryModelResourceId,omitempty"`
	PlanningTaskID           string                     `json:"planningTaskId,omitempty"`
	DirectionsTaskID         string                     `json:"directionsTaskId,omitempty"`
	CreativeRecommendationID string                     `json:"creativeRecommendationId,omitempty"`
	CreativeDirectionID      string                     `json:"creativeDirectionId,omitempty"`
	TypeOptions              map[string]string          `json:"typeOptions,omitempty"`
	CloneOptions             map[string]string          `json:"cloneOptions,omitempty"`
	CreativeOptions          *EcommerceCreativeOptions  `json:"creativeOptions,omitempty"`
	ReferenceMode            string                     `json:"referenceMode,omitempty"`
	LayoutReferenceID        string                     `json:"layoutReferenceId,omitempty"`
	References               []EcommerceReference       `json:"references"`
	ReserveReferences        []EcommerceReference       `json:"reserveReferences,omitempty"`
	LayoutReferences         []EcommerceReference       `json:"layoutReferences"`
	Skus                     []EcommerceSku             `json:"skus"`
}

// Only ordered shot text and duration are synced. The editable draft, media,
// generation requests and voice assets stay out of the MCP snapshot.
type EcommerceMCPShot struct {
	Goal        string  `json:"goal"`
	Seconds     float64 `json:"seconds"`
	Description string  `json:"description"`
	Camera      string  `json:"camera"`
	Voiceover   string  `json:"voiceover"`
}

type EcommerceMCPScriptRequest struct {
	ExpectedSharedAt string             `json:"expectedSharedAt"`
	Shots            []EcommerceMCPShot `json:"shots"`
}

type EcommerceMCPScriptSnapshot struct {
	SharedAt string             `json:"sharedAt"`
	Shots    []EcommerceMCPShot `json:"shots"`
}

func (s *Service) ecommerceMCPScript(userID, id string) (EcommerceMCPScriptSnapshot, string, error) {
	snapshot := EcommerceMCPScriptSnapshot{Shots: []EcommerceMCPShot{}}
	if userID == "" || strings.TrimSpace(id) == "" {
		return snapshot, "", BadAuthRequest("请选择商品项目")
	}
	raw, err := s.repo.EcommerceMCPScript(userID, id)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return snapshot, "", NotFound("电商项目不存在")
	}
	if err == nil && raw != "" {
		err = json.Unmarshal([]byte(raw), &snapshot)
	}
	return snapshot, raw, err
}

func (s *Service) EcommerceMCPScript(userID, id string) (EcommerceMCPScriptSnapshot, error) {
	snapshot, _, err := s.ecommerceMCPScript(userID, id)
	return snapshot, err
}

func (s *Service) UpdateEcommerceMCPScript(userID, id string, request EcommerceMCPScriptRequest) (EcommerceMCPScriptSnapshot, error) {
	var next EcommerceMCPScriptSnapshot
	current, before, err := s.ecommerceMCPScript(userID, id)
	if err != nil {
		return next, err
	}
	if err = s.RequireSkillAccess(userID); err != nil {
		return next, err
	}
	if err = s.RequireFeature(FeatureEcommerce); err != nil {
		return next, err
	}
	if err = s.RequireFeature(FeatureEcommerceVideo); err != nil {
		return next, err
	}
	if err = s.RequireStorageWritable(userID); err != nil {
		return next, err
	}
	if request.Shots == nil || len(request.Shots) > 100 {
		return next, BadAuthRequest("请提交镜头数组，最多 100 个镜头")
	}
	for i, shot := range request.Shots {
		if shot.Seconds < 1 || shot.Seconds > 60 || strings.TrimSpace(shot.Description+shot.Voiceover) == "" {
			return next, BadAuthRequest(fmt.Sprintf("请检查第 %d 镜的时长，并填写画面或口播", i+1))
		}
		for _, value := range []string{shot.Goal, shot.Description, shot.Camera, shot.Voiceover} {
			if utf8.RuneCountInString(value) > 4000 || mcpEcommercePrivateText(value) {
				return next, BadAuthRequest(fmt.Sprintf("第 %d 镜的文本过长或含链接、凭据，请检查后再同步", i+1))
			}
		}
	}
	// A lost receipt can be replayed. An explicit empty list keeps a version
	// so an older browser cannot resurrect a cleared script as a first write.
	if current.SharedAt != "" && slices.Equal(current.Shots, request.Shots) {
		return current, nil
	}
	const conflict = "分镜同步版本已变化，未覆盖服务器上的分镜"
	if request.ExpectedSharedAt != current.SharedAt {
		return next, creationConflict(conflict)
	}
	next = EcommerceMCPScriptSnapshot{SharedAt: time.Now().UTC().Format(time.RFC3339Nano), Shots: request.Shots}
	encoded, err := json.Marshal(next)
	if err != nil {
		return next, err
	}
	if err = s.repo.ReplaceEcommerceMCPScript(userID, id, before, string(encoded)); errors.Is(err, repository.ErrEcommerceRoundConflict) {
		latest, readErr := s.EcommerceMCPScript(userID, id)
		if readErr != nil {
			return next, readErr
		}
		if latest.SharedAt != "" && slices.Equal(latest.Shots, request.Shots) {
			return latest, nil
		}
		return next, creationConflict(conflict)
	}
	return next, err
}

type SaveEcommerceProjectRequest struct {
	Revision int64                `json:"revision"`
	Name     string               `json:"name"`
	Draft    EcommerceDraft       `json:"draft"`
	Plan     *model.EcommercePlan `json:"plan,omitempty"`
	// Round-aware clients opt in explicitly. Legacy clients leave these empty
	// and keep the original whole-plan contract byte for byte.
	HistoryMode   string `json:"historyMode,omitempty"`
	AdvanceRound  bool   `json:"advanceRound,omitempty"`
	ActiveRoundID string `json:"activeRoundId,omitempty"`
}

type DeleteEcommerceProjectsRequest struct {
	IDs           []string `json:"ids"`
	All           bool     `json:"all"`
	ExpectedTotal *int64   `json:"expectedTotal"`
}

// EcommerceSkillPrompt reads only installed, active skills owned by this user.
func (s *Service) EcommerceSkillPrompt(userID string, ids []string) (string, error) {
	if len(ids) > 0 {
		if err := s.RequireSkillAccess(userID); err != nil {
			return "", err
		}
	}
	if len(ids) > 8 {
		return "", BadAuthRequest("每轮最多选择 8 个 Skills")
	}
	seen := make(map[string]bool, len(ids))
	parts := make([]string, 0, len(ids))
	total := 0
	for _, id := range ids {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			return "", BadAuthRequest("技能 ID 不能为空或重复")
		}
		seen[id] = true
		skill, err := s.SkillDetail(userID, id)
		if err != nil {
			return "", err
		}
		if !skill.IsAdded {
			return "", BadAuthRequest("只能使用已安装且启用的技能")
		}
		file, err := s.SkillPackageFile(userID, id, "SKILL.md")
		if err != nil {
			return "", err
		}
		body, err := s.ecommerceSkillContext(userID, id, file)
		if err != nil {
			return "", err
		}
		latest, err := s.SkillDetail(userID, id)
		if err != nil {
			return "", err
		}
		if !latest.IsAdded || latest.VersionID != skill.VersionID || latest.ContentHash != skill.ContentHash {
			return "", creationConflict("技能在读取时已更新，请重新策划")
		}
		total += len(body)
		if total > 32000 {
			return "", BadAuthRequest("所选技能正文超过策划上下文上限，请减少选择")
		}
		parts = append(parts, fmt.Sprintf("技能 %q（版本 %s）：\n%s", skill.SkillName, skill.VersionID, body))
	}
	return strings.Join(parts, "\n\n"), nil
}

func (s *Service) CreateEcommerceProject(userID string) (*model.EcommerceProject, error) {
	if err := s.RequireFeature(FeatureEcommerce); err != nil {
		return nil, err
	}
	project := &model.EcommerceProject{ID: newID(), UserID: userID, Name: "未命名商品", Status: "draft", DraftJSON: "{}", PlanJSON: "{}", ActiveRoundID: newID(), Revision: 1}
	if err := s.repo.CreateEcommerceProject(project); err != nil {
		return nil, err
	}
	return project, nil
}

func (s *Service) EcommerceProject(userID, id string) (*model.EcommerceProject, error) {
	return s.EcommerceProjectView(userID, id, false)
}

// EcommerceProjectView optionally returns only the bounded active round. This
// is a read-only projection: legacy inline history is never converted here.
func (s *Service) EcommerceProjectView(userID, id string, activeOnly bool) (*model.EcommerceProject, error) {
	project, err := s.repo.EcommerceProject(userID, id)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, NotFound("电商项目不存在")
	}
	if err == nil {
		s.refreshEcommerceStatus(userID, project)
		var draft EcommerceDraft
		if json.Unmarshal([]byte(project.DraftJSON), &draft) == nil && draft.DirectionsTaskID == "" && draft.CreativeDirectionID == "" {
			if task, taskErr := s.repo.EcommerceDirectionsTask(userID, id, project.CreatedAt); taskErr == nil {
				var input struct {
					Metadata map[string]json.RawMessage `json:"metadata"`
				}
				var source EcommerceDraft
				if json.Unmarshal([]byte(task.InputJSON), &input) == nil {
					raw := input.Metadata["ecommerceDraft"]
					if json.Unmarshal(raw, &source) == nil {
						source.DirectionsTaskID, source.PlanningTaskID = "", ""
						current := draft
						current.DirectionsTaskID, current.PlanningTaskID = "", ""
						a, _ := json.Marshal(source)
						b, _ := json.Marshal(current)
						if string(a) == string(b) {
							draft.DirectionsTaskID = task.ID
							raw, _ = json.Marshal(draft)
							project.DraftJSON = string(raw)
						}
					}
				}
			}
		}
	}
	if err == nil {
		if activeOnly {
			project.PlanJSON = ecommerceActivePlanJSON(project.PlanJSON)
		} else if project.ActiveRoundID != "" {
			// Bounded compatibility view: clients that do not request the active
			// plan still see the newest rounds, never the full history.
			project.PlanJSON = s.ecommercePlanWithRecentRounds(userID, project)
		}
		if count, countErr := s.repo.EcommerceRoundCount(userID, project.ID); countErr == nil {
			project.RoundCount = count
		}
		s.fillEcommerceCoverTasks(userID, project)
	}
	return project, err
}

func ecommerceActivePlanJSON(planJSON string) string {
	var plan model.EcommercePlan
	if json.Unmarshal([]byte(planJSON), &plan) != nil || len(plan.PreviousImages) == 0 {
		return planJSON
	}
	plan.PreviousImages = nil
	raw, err := json.Marshal(plan)
	if err != nil {
		return planJSON
	}
	return string(raw)
}

// ecommercePlanWithRecentRounds keeps old clients working: they get the active
// plan plus a bounded page of newer history instead of the whole archive.
func (s *Service) ecommercePlanWithRecentRounds(userID string, project *model.EcommerceProject) string {
	var plan model.EcommercePlan
	if json.Unmarshal([]byte(project.PlanJSON), &plan) != nil {
		return project.PlanJSON
	}
	plan.PreviousImages = nil
	rounds, _, err := s.repo.EcommerceRoundPage(userID, project.ID, ecommerceRoundPageDefault, 0)
	if err != nil {
		return project.PlanJSON
	}
	previous := make([]model.EcommercePlanTask, 0)
	for i := len(rounds) - 1; i >= 0; i-- {
		var archived model.EcommercePlan
		if json.Unmarshal([]byte(rounds[i].PlanJSON), &archived) != nil {
			continue
		}
		for _, image := range archived.Images {
			image.RoundID = rounds[i].ID
			previous = append(previous, image)
		}
	}
	if len(previous) > 0 {
		plan.PreviousImages = previous
	}
	raw, err := json.Marshal(plan)
	if err != nil {
		return project.PlanJSON
	}
	return string(raw)
}

func ecommerceImageTasks(raw string) ([]string, int) {
	var plan model.EcommercePlan
	ids := make([]string, 0, 4)
	if json.Unmarshal([]byte(raw), &plan) != nil {
		return ids, 0
	}
	for _, image := range plan.Images {
		if image.TaskID != "" {
			ids = append(ids, image.TaskID)
		}
	}
	return ids, len(plan.Images)
}

func (s *Service) fillEcommerceCoverTasks(userID string, project *model.EcommerceProject) {
	project.CoverTaskIDs, _ = ecommerceImageTasks(project.PlanJSON)
	if len(project.CoverTaskIDs) < 4 {
		s.addRoundCovers(userID, []*model.EcommerceProject{project})
	}
}

func (s *Service) addRoundCovers(userID string, projects []*model.EcommerceProject) {
	ids := make([]string, len(projects))
	for i, p := range projects {
		ids[i] = p.ID
	}
	covers, err := s.repo.EcommerceRoundCoverTaskIDs(userID, ids)
	if err != nil {
		return
	}
	for _, p := range projects {
		more := covers[p.ID]
		p.CoverTaskIDs = append(p.CoverTaskIDs, more[:min(len(more), 4-len(p.CoverTaskIDs))]...)
	}
}

func (s *Service) EcommerceProjects(userID string) ([]model.EcommerceProject, error) {
	projects, _, err := s.EcommerceProjectPage(userID, 1, 100)
	return projects, err
}

func (s *Service) EcommerceProjectPage(userID string, page, pageSize int) ([]model.EcommerceProject, int64, error) {
	projects, total, err := s.repo.EcommerceProjectPage(userID, page, pageSize)
	if err != nil {
		return nil, 0, err
	}
	if len(projects) == 0 {
		return projects, total, nil
	}
	states := make([]ecommerceProjectTasks, len(projects))
	projectIDs := make([]string, len(projects))
	var taskIDs []string
	for i := range projects {
		projectIDs[i] = projects[i].ID
		states[i] = readEcommerceProjectTasks(&projects[i])
		taskIDs = states[i].appendIDs(taskIDs)
	}
	tasks, taskErr := s.repo.EcommerceTasks(userID, taskIDs)
	counts, countErr := s.repo.EcommerceRoundCounts(userID, projectIDs)
	var needCovers []*model.EcommerceProject
	for i := range projects {
		p := &projects[i]
		if taskErr == nil {
			states[i].apply(p, tasks)
		}
		p.RoundCount = counts[p.ID]
		p.CoverTaskIDs = states[i].images
		if len(p.CoverTaskIDs) < 4 && (p.RoundCount > 0 || countErr != nil) {
			needCovers = append(needCovers, p)
		}
	}
	s.addRoundCovers(userID, needCovers)
	return projects, total, nil
}

func (s *Service) DeleteEcommerceProjects(userID string, req DeleteEcommerceProjectsRequest) (int64, error) {
	if err := s.RequireFeature(FeatureEcommerce); err != nil {
		return 0, err
	}
	if req.ExpectedTotal == nil || *req.ExpectedTotal < 1 || (req.All && len(req.IDs) != 0) || (!req.All && (len(req.IDs) == 0 || len(req.IDs) > 1000)) {
		return 0, BadAuthRequest("删除项目参数无效")
	}
	if !req.All {
		if *req.ExpectedTotal != int64(len(req.IDs)) {
			return 0, BadAuthRequest("删除项目数量无效")
		}
		seen := make(map[string]bool, len(req.IDs))
		for _, id := range req.IDs {
			if id == "" || len(id) > 64 || seen[id] {
				return 0, BadAuthRequest("项目 ID 为空、重复或过长")
			}
			seen[id] = true
		}
	}
	deleted, err := s.repo.DeleteEcommerceProjects(userID, req.IDs, req.All, *req.ExpectedTotal)
	if errors.Is(err, repository.ErrEcommerceProjectSelectionChanged) {
		return 0, creationConflict("项目列表已变化，请刷新后重新确认删除")
	}
	return deleted, err
}

// A close-up in a supplemental set is not a standalone detail page.
// Group membership comes from the confirmed list, not imageType.
func (draft EcommerceDraft) productionSlots() ([]EcommerceProductionGroup, error) {
	if len(draft.ProductionGroups) == 0 {
		return nil, nil
	}
	if draft.ImageType != "set" || draft.CloneOptions != nil || (draft.ReferenceMode != "" && draft.ReferenceMode != "product") {
		return nil, BadAuthRequest("风格借鉴、逐屏参考、版式复刻及专用创作请单独制作")
	}
	if draft.Count < 1 || draft.Count > 20 || len(draft.ProductionGroups) > 3 {
		return nil, BadAuthRequest("普通分组制作仅支持主图、套图和详情页共 1–20 张")
	}
	seen := make(map[string]bool)
	slots := make([]EcommerceProductionGroup, 0, draft.Count)
	for _, group := range draft.ProductionGroups {
		if (group.ID != "main" && group.ID != "set" && group.ID != "detail") || seen[group.ID] || group.Count < 1 || group.Count > draft.Count-len(slots) {
			return nil, BadAuthRequest("制作分组重复、类型无效或数量不符")
		}
		if strings.TrimSpace(group.Ratio) == "" || len(group.Ratio) > 32 || utf8.RuneCountInString(group.Instruction) > 500 {
			return nil, BadAuthRequest("制作分组画幅无效或要求超过 500 字")
		}
		seen[group.ID] = true
		for range group.Count {
			slots = append(slots, group)
		}
	}
	if len(slots) != draft.Count {
		return nil, BadAuthRequest("分组总张数与制作清单不符")
	}
	return slots, nil
}

// 候选策划与正式保存共用素材归属、数量和参数校验。校验本身不写入项目。
func (s *Service) validateEcommerceDraft(userID, id string, req *SaveEcommerceProjectRequest) ([]EcommerceProductionGroup, error) {
	if req.Draft.Count < 1 || req.Draft.Count > 30 {
		return nil, BadAuthRequest("生成数量须为1到30张")
	}
	slots, err := req.Draft.productionSlots()
	if err != nil {
		return nil, err
	}
	if profile := req.Draft.ProductProfile; profile != nil {
		if len(profile.Style) > 4000 || len(profile.StylePrompt) > 32000 {
			return nil, BadAuthRequest("商品档案风格说明过长")
		}
		if profile.PrimaryModelResourceID != "" {
			linked := false
			for _, ref := range req.Draft.References {
				if ref.Role == "model" && ref.ResourceID == profile.PrimaryModelResourceID {
					linked = true
					break
				}
			}
			if !linked {
				return nil, BadAuthRequest("商品档案的模特必须来自已有模特参考图")
			}
		}
	}
	if len(req.Draft.References)+len(req.Draft.ReserveReferences)+len(req.Draft.LayoutReferences) > 24 || len(req.Draft.Skus) > 30 {
		return nil, BadAuthRequest("参考图片或SKU数量超出限制")
	}
	if len(req.Draft.SkillIDs) > 8 {
		return nil, BadAuthRequest("每轮最多选择 8 个 Skills")
	}
	if err := validateEcommerceCreativeOptions(req.Draft.CreativeOptions); err != nil {
		return nil, err
	}
	if err := s.validateEcommerceReferenceDraft(userID, &req.Draft, req.Plan != nil); err != nil {
		return nil, err
	}
	if len(req.Draft.TypeOptions) > 16 {
		return nil, BadAuthRequest("创作类型参数超出限制")
	}
	for key, value := range req.Draft.TypeOptions {
		if len(key) > 80 || len(value) > 4000 {
			return nil, BadAuthRequest("创作类型参数过长")
		}
	}
	if len(strings.TrimSpace(req.Draft.ProductName)) > 160 || len(req.Draft.Instruction) > 8000 {
		return nil, BadAuthRequest("商品名称或策划要求过长")
	}
	if req.Draft.CreativeRecommendationID != "" || req.Draft.CreativeDirectionID != "" {
		selection, err := s.repo.EcommerceRecommendation(userID, req.Draft.CreativeRecommendationID)
		if err != nil || selection.SelectedDirectionID == "" || selection.SelectedDirectionID != req.Draft.CreativeDirectionID {
			return nil, BadAuthRequest("所选创意方向不存在或不属于当前用户")
		}
	}
	if req.Draft.Platform == "" || req.Draft.ImageType == "" {
		return nil, BadAuthRequest("请选择平台和图片类型")
	}
	references := append([]EcommerceReference{}, req.Draft.References...)
	references = append(references, req.Draft.ReserveReferences...)
	for _, ref := range append(references, req.Draft.LayoutReferences...) {
		if !validEcommerceReferenceRole(ref.Role) {
			return nil, BadAuthRequest("参考图片用途无效")
		}
		resource, e := s.repo.ResourceForUser(userID, ref.ResourceID)
		if e != nil || resource.Kind != "image" || resource.Status != model.ResourceStatusReady {
			return nil, BadAuthRequest("参考图片不存在或不可用")
		}
	}
	if req.Draft.ModelEnabled && req.Draft.PrimaryModelResourceID != "" {
		found := false
		for _, ref := range req.Draft.References {
			if ref.Role == "model" && ref.ResourceID == req.Draft.PrimaryModelResourceID {
				found = true
				break
			}
		}
		if !found {
			return nil, BadAuthRequest("主模特必须属于已添加的模特参考图")
		}
	}
	for _, sku := range req.Draft.Skus {
		if sku.Count < 0 || sku.Count > 30 {
			return nil, BadAuthRequest("SKU生成数量无效")
		}
		if sku.ResourceID != "" {
			resource, e := s.repo.ResourceForUser(userID, sku.ResourceID)
			if e != nil || resource.Kind != "image" || resource.Status != model.ResourceStatusReady {
				return nil, BadAuthRequest("SKU参考图不存在或不可用")
			}
			linked := false
			for _, ref := range req.Draft.References {
				if ref.Role == "sku" && ref.ResourceID == sku.ResourceID {
					linked = true
					break
				}
			}
			if !linked {
				return nil, BadAuthRequest("SKU参考图须加入商品参考图列表")
			}
		}
	}
	if req.Draft.PlanningTaskID != "" {
		task, e := s.repo.TaskForUser(userID, req.Draft.PlanningTaskID)
		if e != nil || task.Type != "canvas_text" {
			return nil, BadAuthRequest("策划任务不存在或不属于当前用户")
		}
	}
	if req.Draft.DirectionsTaskID != "" {
		task, e := s.repo.TaskForUser(userID, req.Draft.DirectionsTaskID)
		var input struct {
			Metadata struct {
				ProjectID string `json:"ecommerceProjectId"`
				Stage     string `json:"stage"`
			} `json:"metadata"`
		}
		if e != nil || task.Type != "canvas_text" || json.Unmarshal([]byte(task.InputJSON), &input) != nil || input.Metadata.ProjectID != id || input.Metadata.Stage != "creative-directions" {
			return nil, BadAuthRequest("商品分析任务不存在或不属于当前项目")
		}
	}
	return slots, nil
}

func (s *Service) SaveEcommerceProject(userID, id string, req SaveEcommerceProjectRequest) (*model.EcommerceProject, error) {
	if err := s.RequireFeature(FeatureEcommerce); err != nil {
		return nil, err
	}
	project, err := s.EcommerceProject(userID, id)
	if err != nil {
		return nil, err
	}
	if req.Revision != project.Revision {
		return nil, BadAuthRequest("项目已在其他窗口更新，请刷新后重试")
	}
	slots, err := s.validateEcommerceDraft(userID, id, &req)
	if err != nil {
		return nil, err
	}
	roundMode := req.HistoryMode == "rounds"
	if req.HistoryMode != "" && !roundMode {
		return nil, BadAuthRequest("不支持的保存历史模式")
	}
	if req.Plan != nil {
		if req.Plan.TrialImageID != "" || req.Plan.Sample != nil {
			if err := s.validateEcommerceSample(userID, id, req.Plan); err != nil {
				return nil, err
			}
		}
		if roundMode && len(req.Plan.PreviousImages) > 0 {
			return nil, BadAuthRequest("历史轮次由服务端单独保存，请刷新页面后重试")
		}
		if !roundMode && len(req.Plan.Images)+len(req.Plan.PreviousImages) == 0 {
			return nil, BadAuthRequest("策划图片不能为空")
		}
		if len(req.Plan.Images)+len(req.Plan.PreviousImages) > 500 {
			return nil, BadAuthRequest("当前画布已达500张历史图片，请新建项目继续")
		}
		images := slices.Concat(req.Plan.PreviousImages, req.Plan.Images)
		seen := make(map[string]bool, len(images))
		for _, image := range images {
			if image.ID == "" || seen[image.ID] {
				return nil, BadAuthRequest("画布图片ID重复或为空")
			}
			seen[image.ID] = true
		}
		for _, image := range req.Plan.PreviousImages {
			if len(image.SourceDraft) > 128<<10 {
				return nil, BadAuthRequest("历史图片参数快照过长")
			}
			if image.TaskID == "" {
				return nil, BadAuthRequest("历史生成任务不存在或不属于当前用户")
			}
		}
		if err := s.validateEcommerceImageVersions(userID, id, images, project.PlanJSON); err != nil {
			return nil, err
		}
	}
	if req.Plan != nil && len(req.Plan.Images) > 0 {
		if err := validateEcommercePlanContent(req.Plan); err != nil {
			return nil, err
		}
		if err := s.bindEcommerceReusedImages(project, req.Draft, req.Plan.Images, req.AdvanceRound); err != nil {
			return nil, err
		}
		for _, image := range req.Plan.Images {
			if err := validateEcommerceProductSelections(req.Draft, image); err != nil {
				return nil, err
			}
		}
		if err := s.validateEcommerceReferencePlan(userID, req.Draft, req.Plan); err != nil {
			return nil, err
		}
		if len(req.Plan.Images) != req.Draft.Count {
			return nil, BadAuthRequest("策划图片数量与当前设置不一致，请重新策划")
		}
		for i, image := range req.Plan.Images {
			if len(slots) > 0 {
				g := slots[i]
				if image.GroupID != g.ID || (g.ID != "set" && image.ImageType != g.ID) {
					return nil, BadAuthRequest("图片与制作清单的分组或用途不一致")
				}
			} else if image.GroupID != "" && image.GroupID != "set" && image.GroupID != "main" && image.GroupID != "detail" {
				return nil, BadAuthRequest("图片分组无效")
			}
		}
		if req.Draft.ImageType == "sku" {
			counts := make(map[string]int, len(req.Draft.Skus))
			for _, sku := range req.Draft.Skus {
				if sku.ID == "" || strings.TrimSpace(sku.Name) == "" {
					return nil, BadAuthRequest("SKU名称或ID不能为空")
				}
				if _, exists := counts[sku.ID]; exists {
					return nil, BadAuthRequest("SKU ID不能重复")
				}
				counts[sku.ID] = 0
			}
			for _, image := range req.Plan.Images {
				if _, exists := counts[image.SkuID]; !exists {
					return nil, BadAuthRequest("SKU策划图未关联有效SKU")
				}
				counts[image.SkuID]++
			}
			for _, sku := range req.Draft.Skus {
				if counts[sku.ID] != sku.Count {
					return nil, BadAuthRequest("SKU策划张数与商品设置不一致")
				}
			}
		}
	}
	draftJSON, err := json.Marshal(req.Draft)
	if err != nil {
		return nil, err
	}
	planJSON := []byte("{}")
	if req.Plan != nil {
		planJSON, err = json.Marshal(req.Plan)
		if err != nil {
			return nil, err
		}
	}
	project.Name = strings.TrimSpace(req.Name)
	if project.Name == "" {
		project.Name = strings.TrimSpace(req.Draft.ProductName)
	}
	if project.Name == "" {
		project.Name = "未命名商品"
	}
	if len(project.Name) > 160 {
		return nil, BadAuthRequest("项目名称过长")
	}
	project.DraftJSON = string(draftJSON)
	project.PlanJSON = string(planJSON)
	project.Status = "draft"
	if req.Draft.PlanningTaskID != "" {
		project.Status = "planning"
	} else if req.Plan != nil {
		project.Status = "awaiting_confirmation"
	}
	s.refreshEcommerceStatus(userID, project)
	if roundMode {
		err = s.repo.SaveEcommerceProjectRounds(project, req.Revision, repository.EcommerceRoundsSaveOptions{
			RoundMode:     true,
			AdvanceRound:  req.AdvanceRound,
			ActiveRoundID: req.ActiveRoundID,
		})
		if errors.Is(err, repository.ErrEcommerceRoundConflict) {
			return nil, creationConflict("项目已在其他窗口更新，请刷新后重试")
		}
		if err != nil {
			return nil, err
		}
		if count, countErr := s.repo.EcommerceRoundCount(userID, project.ID); countErr == nil {
			project.RoundCount = count
		}
		return project, nil
	}
	if err := s.repo.SaveEcommerceProject(project, req.Revision); err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, BadAuthRequest("项目已更新，请刷新后重试")
		}
		return nil, err
	}
	return project, nil
}

type ecommerceProjectTasks struct {
	validDraft           bool
	planning, directions string
	images               []string
	imageCount           int
}

func readEcommerceProjectTasks(project *model.EcommerceProject) ecommerceProjectTasks {
	var state ecommerceProjectTasks
	state.images, state.imageCount = ecommerceImageTasks(project.PlanJSON)
	var draft EcommerceDraft
	state.validDraft = json.Unmarshal([]byte(project.DraftJSON), &draft) == nil
	state.planning = draft.PlanningTaskID
	if draft.CreativeDirectionID == "" {
		state.directions = draft.DirectionsTaskID
	}
	return state
}

func (state ecommerceProjectTasks) appendIDs(ids []string) []string {
	if !state.validDraft {
		return ids
	}
	if state.planning != "" {
		return append(ids, state.planning)
	}
	if state.directions != "" {
		ids = append(ids, state.directions)
	}
	return append(ids, state.images...)
}

func (s *Service) refreshEcommerceStatus(userID string, project *model.EcommerceProject) {
	state := readEcommerceProjectTasks(project)
	if tasks, err := s.repo.EcommerceTasks(userID, state.appendIDs(nil)); err == nil {
		state.apply(project, tasks)
	}
}

func (state ecommerceProjectTasks) apply(project *model.EcommerceProject, tasks map[string]repository.EcommerceTask) {
	if !state.validDraft {
		return
	}
	id := state.planning
	if id == "" {
		id = state.directions
	}
	if task, ok := tasks[id]; ok {
		switch {
		case task.Status == model.TaskStatusFailed:
			project.Status = "failed"
		case task.Status == model.TaskStatusCancelled:
			project.Status = "cancelled"
		case state.planning == "" && task.Status == model.TaskStatusSucceeded:
			project.Status = "awaiting_confirmation"
		default:
			project.Status = "planning"
		}
		return
	}
	if state.planning != "" {
		return
	}
	if state.imageCount == 0 {
		project.Status = "draft"
		return
	}
	queued, running, succeeded, failed, cancelled := 0, 0, 0, 0, 0
	for _, id := range state.images {
		task, ok := tasks[id]
		if !ok {
			continue
		}
		switch task.Status {
		case model.TaskStatusSucceeded:
			succeeded++
		case model.TaskStatusFailed:
			failed++
		case model.TaskStatusCancelled:
			cancelled++
		case model.TaskStatusRunning:
			running++
		default:
			queued++
		}
	}
	switch {
	case succeeded == state.imageCount:
		project.Status = "completed"
	case running > 0:
		project.Status = "running"
	case queued > 0:
		project.Status = "queued"
	case succeeded > 0 && failed+cancelled > 0:
		project.Status = "partial_success"
	case failed > 0:
		project.Status = "failed"
	case cancelled > 0:
		project.Status = "cancelled"
	default:
		project.Status = "awaiting_confirmation"
	}
}

func validEcommerceReferenceRole(role string) bool {
	switch role {
	case "primary", "detail", "sku", "style", "logo", "package", "competitor", "model":
		return true
	}
	return false
}

func (s *Service) validateEcommercePlan(userID string, plan *model.EcommercePlan) error {
	if err := validateEcommercePlanContent(plan); err != nil {
		return err
	}
	var ids []string
	for _, image := range plan.Images {
		if image.TaskID != "" {
			ids = append(ids, image.TaskID)
		}
	}
	tasks, err := s.repo.EcommerceTasks(userID, ids)
	for _, id := range ids {
		if err != nil || tasks[id].Type != "canvas_image" {
			return BadAuthRequest("生成任务不存在或不属于当前用户")
		}
	}
	return nil
}

func validateEcommercePlanContent(plan *model.EcommercePlan) error {
	if len(plan.InputSignature) > 128000 {
		return BadAuthRequest("策划参数快照过长")
	}
	if len(plan.Images) < 1 || len(plan.Images) > 30 {
		return BadAuthRequest("策划图片数量须为1到30张")
	}
	if strings.TrimSpace(plan.ProductSummary) == "" || strings.TrimSpace(plan.VisualStrategy) == "" {
		return BadAuthRequest("策划缺少商品分析或视觉策略")
	}
	seen := make(map[string]bool, len(plan.Images))
	seenTasks := make(map[string]bool, len(plan.Images))
	for index, image := range plan.Images {
		if image.ID == "" || seen[image.ID] {
			return BadAuthRequest(fmt.Sprintf("第%d张图片的策划ID无效", index+1))
		}
		seen[image.ID] = true
		if image.ImageType == "" || image.Platform == "" || image.Language == "" || image.Goal == "" || image.Theme == "" || image.Composition == "" || image.MainVisual == "" || image.Fidelity == "" || image.Prompt == "" || image.ImageModel == "" || image.Ratio == "" || image.Resolution == "" {
			return BadAuthRequest(fmt.Sprintf("第%d张图片的策划字段不完整", index+1))
		}
		if len(image.Prompt) > 32000 {
			return BadAuthRequest("图片提示词过长")
		}
		if image.TaskID == "" {
			if ecommerceagent.PlatformNoText(image.Platform, image.ImageType, "") && strings.TrimSpace(image.Copy) != "" {
				return BadAuthRequest(fmt.Sprintf("第%d张按所选平台采用无新增文字方案，请清空文案后再生成", index+1))
			}
			if phrase := ecommerceagent.RestrictedListingPhrase(image.Copy); phrase != "" {
				return BadAuthRequest(fmt.Sprintf("第%d张文案含高风险宣传词「%s」，请改为有依据的具体描述", index+1, phrase))
			}
			continue
		}
		if seenTasks[image.TaskID] {
			return BadAuthRequest("同一生成任务不能绑定多张策划图")
		}
		seenTasks[image.TaskID] = true
	}
	return nil
}

// Version task IDs are durable links to paid results, not arbitrary client
// resource pointers. Validate every candidate, including the inactive ones.
func (s *Service) validateEcommerceImageVersions(userID, projectID string, images []model.EcommercePlanTask, savedPlanJSON ...string) error {
	var ids []string
	for _, image := range images {
		if len(image.Versions) > 50 {
			return BadAuthRequest("每张图片最多保留50个版本")
		}
		if image.TaskID != "" && len(image.Versions) == 0 {
			ids = append(ids, image.TaskID)
		}
		for _, version := range image.Versions {
			ids = append(ids, version.TaskID)
		}
	}
	tasks, taskErr := s.repo.EcommerceTasks(userID, ids)
	var previousTasks map[string]string
	owns := func(taskID, slotID string) bool {
		task, ok := tasks[taskID]
		if taskErr != nil || !ok || task.Type != "canvas_image" {
			return false
		}
		if task.ProjectID != "" {
			return task.ProjectID == projectID
		}
		// A legacy task without a project is valid only in its already saved slot.
		if previousTasks == nil {
			previousTasks = ecommerceImageTasksBySlot(savedPlanJSON...)
		}
		return slotID != "" && previousTasks[taskID] == slotID
	}
	boundTasks := make(map[string]string, len(ids))
	for _, image := range images {
		seen := make(map[string]bool, len(image.Versions))
		for _, version := range image.Versions {
			if version.TaskID == "" || version.ID != version.TaskID || seen[version.TaskID] {
				return BadAuthRequest("图片版本ID无效或重复")
			}
			seen[version.TaskID] = true
			if strings.TrimSpace(version.Prompt) == "" || version.ImageModel == "" || version.Ratio == "" || version.Resolution == "" || len(version.Prompt) > 32000 || len(version.Copy) > 32000 || len(version.NegativePrompt) > 32000 || len(version.EditRequest) > 8000 || len(version.CreatedAt) > 64 {
				return BadAuthRequest("图片版本参数不完整或过长")
			}
			if !owns(version.TaskID, image.ID) {
				return BadAuthRequest("图片版本任务不存在或不属于当前电商项目")
			}
		}
		if len(image.Versions) > 0 && !seen[image.TaskID] {
			return BadAuthRequest("当前图片任务不在版本列表中")
		}
		if image.TaskID != "" && len(image.Versions) == 0 {
			if !owns(image.TaskID, image.ID) {
				return BadAuthRequest("图片生成任务不存在或不属于当前电商项目")
			}
			seen[image.TaskID] = true
		}
		for taskID := range seen {
			if previous, exists := boundTasks[taskID]; exists && previous != image.ID {
				return BadAuthRequest("同一生成任务不能绑定多张策划图或版本")
			}
			boundTasks[taskID] = image.ID
		}
		if !image.Reused {
			continue
		}
		if image.TaskID == "" {
			return BadAuthRequest("复用作品缺少来源任务")
		}
		task, err := s.repo.TaskForUser(userID, image.TaskID)
		if err != nil || task.ProjectID != projectID {
			return BadAuthRequest("只能复用同一商品已完成的图片")
		}
		if _, err := s.ecommerceSavedImage(task); err != nil {
			return err
		}
	}
	return nil
}

func ecommerceImageTasksBySlot(savedPlanJSON ...string) map[string]string {
	previousTasks := make(map[string]string)
	for _, raw := range savedPlanJSON {
		var plan model.EcommercePlan
		if json.Unmarshal([]byte(raw), &plan) != nil {
			continue
		}
		for _, image := range append(plan.Images, plan.PreviousImages...) {
			if image.TaskID != "" {
				previousTasks[image.TaskID] = image.ID
			}
			for _, version := range image.Versions {
				previousTasks[version.TaskID] = image.ID
			}
		}
	}
	return previousTasks
}
