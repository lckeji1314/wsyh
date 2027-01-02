package app

import (
	"encoding/json"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"yingce/backend/internal/model"
)

const (
	ecommerceMinImageCount       = 1
	ecommerceMaxImageCount       = 30
	ecommerceMaxReferences       = 24
	ecommerceMaxSkus             = 30
	ecommerceMaxSkills           = 8
	ecommerceMaxTypeOptions      = 16
	ecommerceMaxTypeOptionKey    = 80
	ecommerceMaxTypeOptionValue  = 4000
	ecommerceMaxProductName      = 160
	ecommerceMaxInstruction      = 8000
	ecommerceMaxProjectName      = 160
	ecommerceMaxPlanImages       = 500
	ecommerceMaxSourceDraftBytes = 128 << 10
	ecommerceMaxSkuCount         = 30
	ecommerceHistoryModeRounds   = "rounds"
	ecommercePlanningTaskType    = "canvas_text"
	ecommercePlanningTaskStage   = "creative-directions"
)

// 候选策划与正式保存共用素材归属、数量和参数校验。校验本身不写入项目。
func (s *Service) validateEcommerceDraft(userID, projectID string, req *SaveEcommerceProjectRequest) ([]EcommerceProductionGroup, error) {
	if err := validateEcommerceDraftCounts(&req.Draft); err != nil {
		return nil, err
	}
	slots, err := req.Draft.productionSlots()
	if err != nil {
		return nil, err
	}
	if profile := req.Draft.ProductProfile; profile != nil {
		if len(profile.Style) > 4000 || len(profile.StylePrompt) > 32000 {
			return nil, BadAuthRequest("商品档案风格说明过长")
		}
		if profile.PrimaryModelResourceID != "" && !ecommerceDraftHasReference(req.Draft.References, "model", profile.PrimaryModelResourceID) {
			return nil, BadAuthRequest("商品档案的模特必须来自已有模特参考图")
		}
	}
	if err := s.validateEcommerceReferenceDraft(userID, &req.Draft, req.Plan != nil); err != nil {
		return nil, err
	}
	if err := validateEcommerceDraftTextFields(&req.Draft); err != nil {
		return nil, err
	}
	if err := s.validateEcommerceDraftContent(userID, &req.Draft); err != nil {
		return nil, err
	}
	if err := s.validateEcommerceDraftTasks(userID, projectID, &req.Draft); err != nil {
		return nil, err
	}
	return slots, nil
}

// validateSaveEcommerceProject 在落库前按领域分段校验草稿、参考图、任务与策划方案，失败即返回明确原因。
func (s *Service) validateSaveEcommerceProject(userID string, project *model.EcommerceProject, req *SaveEcommerceProjectRequest) error {
	slots, err := s.validateEcommerceDraft(userID, project.ID, req)
	if err != nil {
		return err
	}
	roundMode, err := parseEcommerceHistoryMode(req.HistoryMode)
	if err != nil {
		return err
	}
	if req.Plan == nil {
		return nil
	}
	if req.Plan.TrialImageID != "" || req.Plan.Sample != nil {
		if err := s.validateEcommerceSample(userID, project.ID, req.Plan); err != nil {
			return err
		}
	}
	if err := s.validateEcommercePlanShape(userID, project, req.Plan, roundMode); err != nil {
		return err
	}
	if err := s.validateEcommerceBoundImageIdentity(project, req); err != nil {
		return err
	}
	return s.validateEcommercePlanDetails(userID, project, req, slots)
}

func validateEcommerceDraftCounts(draft *EcommerceDraft) error {
	if draft.Count < ecommerceMinImageCount || draft.Count > ecommerceMaxImageCount {
		return BadAuthRequest("生成数量须为1到30张")
	}
	if len(draft.References)+len(draft.ReserveReferences)+len(draft.LayoutReferences) > ecommerceMaxReferences || len(draft.Skus) > ecommerceMaxSkus {
		return BadAuthRequest("参考图片或SKU数量超出限制")
	}
	if len(draft.SkillIDs) > ecommerceMaxSkills || len(draft.VideoSkillIDs) > ecommerceMaxSkills {
		return BadAuthRequest("每轮最多选择 8 个 Skills")
	}
	return validateEcommerceCreativeOptions(draft.CreativeOptions)
}

func validCommerceCode(code string) bool {
	return len(code) <= 512 && utf8.RuneCountInString(code) <= 128 && strings.TrimSpace(code) == code && strings.IndexFunc(code, unicode.IsControl) < 0
}

func validateEcommerceDraftTextFields(draft *EcommerceDraft) error {
	if !validCommerceCode(draft.ProductCode) {
		return BadAuthRequest("商品货号最多 128 个字符，不能包含首尾空格或控制字符")
	}
	if len(draft.BrandText) > 1024 || len(draft.ModelNumber) > 512 || len(draft.ForbiddenContent) > 4000 {
		return BadAuthRequest("商品原文、型号或禁止内容过长")
	}
	if draft.ExpectedQuantity < 0 || draft.ExpectedQuantity > 9999 {
		return BadAuthRequest("单张画面的商品件数须为1到9999件，未知时请留空")
	}
	if len(draft.TypeOptions) > ecommerceMaxTypeOptions {
		return BadAuthRequest("创作类型参数超出限制")
	}
	for key, value := range draft.TypeOptions {
		if len(key) > ecommerceMaxTypeOptionKey || len(value) > ecommerceMaxTypeOptionValue {
			return BadAuthRequest("创作类型参数过长")
		}
	}
	if len(strings.TrimSpace(draft.ProductName)) > ecommerceMaxProductName || len(draft.Instruction) > ecommerceMaxInstruction {
		return BadAuthRequest("商品名称或策划要求过长")
	}
	return nil
}

func (s *Service) validateEcommerceDraftContent(userID string, draft *EcommerceDraft) error {
	if draft.CreativeRecommendationID != "" || draft.CreativeDirectionID != "" {
		selection, err := s.repo.EcommerceRecommendation(userID, draft.CreativeRecommendationID)
		if err != nil || selection.SelectedDirectionID == "" || selection.SelectedDirectionID != draft.CreativeDirectionID {
			return BadAuthRequest("所选创意方向不存在或不属于当前用户")
		}
	}
	if draft.Platform == "" || draft.ImageType == "" {
		return BadAuthRequest("请选择平台和图片类型")
	}
	for _, ref := range slices.Concat(draft.References, draft.ReserveReferences, draft.LayoutReferences) {
		switch ref.View {
		case "", "front", "back", "side", "top", "bottom", "angle", "package", "logo", "label", "detail":
		default:
			return BadAuthRequest("商品参考图角度或部位无效")
		}
		if ref.View != "" && !isEcommerceProductPhoto(ref.Role) && ref.Role != "sku" {
			return BadAuthRequest("仅商品和SKU参考图可以标记商品角度或部位")
		}
		if !validEcommerceReferenceRole(ref.Role) {
			return BadAuthRequest("参考图片用途无效")
		}
		if err := s.requireReadyImageResource(userID, ref.ResourceID, "参考图片不存在或不可用"); err != nil {
			return err
		}
	}
	if draft.ModelEnabled && draft.PrimaryModelResourceID != "" && !ecommerceDraftHasReference(draft.References, "model", draft.PrimaryModelResourceID) {
		return BadAuthRequest("主模特必须属于已添加的模特参考图")
	}
	return s.validateEcommerceDraftSkus(userID, draft)
}

func (s *Service) validateEcommerceDraftSkus(userID string, draft *EcommerceDraft) error {
	seen := make(map[string]bool, len(draft.Skus))
	codes := make(map[string]bool, len(draft.Skus))
	bound := make(map[string]bool, len(draft.Skus))
	total := 0
	for _, sku := range draft.Skus {
		if sku.SKUCode != "" {
			key := strings.ToLower(sku.SKUCode)
			if !validCommerceCode(sku.SKUCode) || codes[key] {
				return BadAuthRequest("SKU 编码格式无效或同一商品中有重复编码，请核对后重试")
			}
			codes[key] = true
		}
		if sku.ID == "" || strings.TrimSpace(sku.ID) != sku.ID || len(sku.ID) > 160 || seen[sku.ID] {
			return BadAuthRequest("SKU ID无效或重复")
		}
		seen[sku.ID] = true
		if len(sku.Name) > 512 || len(sku.Color) > 512 || len(sku.ModelNumber) > 512 || len(sku.Spec) > 1024 || len(sku.Packaging) > 1024 || len(sku.Claims) > 4000 || len(sku.Price) > 512 {
			return BadAuthRequest("SKU资料过长")
		}
		if sku.ExpectedQuantity < 0 || sku.ExpectedQuantity > 9999 {
			return BadAuthRequest("SKU单张画面商品件数须为1到9999件，未知时请留空")
		}
		if sku.Count < 0 || sku.Count > ecommerceMaxSkuCount {
			return BadAuthRequest("SKU生成数量无效")
		}
		total += sku.Count
		if sku.ResourceID == "" {
			continue
		}
		if bound[sku.ResourceID] {
			return BadAuthRequest("同一张SKU专图只能绑定一个款式，共用图片请标记为商品主图或细节参考")
		}
		bound[sku.ResourceID] = true
		if err := s.requireReadyImageResource(userID, sku.ResourceID, "SKU参考图不存在或不可用"); err != nil {
			return err
		}
		if !ecommerceDraftHasReference(draft.References, "sku", sku.ResourceID) {
			return BadAuthRequest("SKU参考图须加入商品参考图列表")
		}
	}
	if draft.ImageType == "sku" && total > ecommerceMaxImageCount {
		return BadAuthRequest("SKU生成总数不能超过30张")
	}
	return nil
}

func (s *Service) validateEcommerceDraftTasks(userID, projectID string, draft *EcommerceDraft) error {
	if draft.PlanningTaskID != "" {
		task, err := s.repo.TaskForUser(userID, draft.PlanningTaskID)
		if err != nil || !isEcommercePlanningReceipt(task, projectID) {
			return BadAuthRequest("策划回执与当前商品或任务阶段不匹配，请重新核对原任务")
		}
	}
	if draft.DirectionsTaskID != "" {
		if !s.isEcommerceDirectionsTask(userID, projectID, draft.DirectionsTaskID) {
			return BadAuthRequest("商品分析任务不存在或不属于当前项目")
		}
	}
	return nil
}

// Only a planning receipt can resume a draft. Product recognition, review
// and video scripts all share the same canvas_text task type.
func isEcommercePlanningReceipt(task *model.Task, projectID string) bool {
	if task == nil || projectID == "" || task.ProjectID != projectID || task.Type != ecommercePlanningTaskType {
		return false
	}
	var input struct {
		Metadata struct {
			Source    string `json:"source"`
			Stage     string `json:"stage"`
			ProjectID string `json:"ecommerceProjectId"`
		} `json:"metadata"`
	}
	if json.Unmarshal([]byte(task.InputJSON), &input) != nil {
		return false
	}
	return input.Metadata.Source == "ecommerce-agent" && input.Metadata.Stage == "planning" && input.Metadata.ProjectID == projectID
}

func (s *Service) isEcommerceDirectionsTask(userID, projectID, taskID string) bool {
	task, err := s.repo.TaskForUser(userID, taskID)
	if err != nil || task.Type != ecommercePlanningTaskType {
		return false
	}
	var input struct {
		Metadata struct {
			ProjectID string `json:"ecommerceProjectId"`
			Stage     string `json:"stage"`
		} `json:"metadata"`
	}
	if json.Unmarshal([]byte(task.InputJSON), &input) != nil {
		return false
	}
	return input.Metadata.ProjectID == projectID && input.Metadata.Stage == ecommercePlanningTaskStage
}

func parseEcommerceHistoryMode(mode string) (bool, error) {
	switch mode {
	case "":
		return false, nil
	case ecommerceHistoryModeRounds:
		return true, nil
	default:
		return false, BadAuthRequest("不支持的保存历史模式")
	}
}

func (s *Service) validateEcommercePlanShape(userID string, project *model.EcommerceProject, plan *model.EcommercePlan, roundMode bool) error {
	if roundMode && len(plan.PreviousImages) > 0 {
		return BadAuthRequest("历史轮次由服务端单独保存，请刷新页面后重试")
	}
	if !roundMode && len(plan.Images) == 0 && len(plan.PreviousImages) == 0 {
		return BadAuthRequest("策划图片不能为空")
	}
	if len(plan.PreviousImages)+len(plan.Images) > ecommerceMaxPlanImages {
		return BadAuthRequest("当前画布已达500张历史图片，请新建项目继续")
	}
	all := slices.Concat(plan.PreviousImages, plan.Images)
	if err := validateEcommercePlanImageIDs(all, "画布图片ID重复或为空"); err != nil {
		return err
	}
	for _, image := range plan.PreviousImages {
		if len(image.SourceDraft) > ecommerceMaxSourceDraftBytes {
			return BadAuthRequest("历史图片参数快照过长")
		}
		if image.TaskID == "" {
			return BadAuthRequest("历史生成任务不存在或不属于当前用户")
		}
	}
	return s.validateEcommerceImageVersions(userID, project.ID, all, project.PlanJSON)
}

func validateEcommercePlanImageIDs(images []model.EcommercePlanTask, message string) error {
	seen := make(map[string]struct{}, len(images))
	for _, image := range images {
		if image.ID == "" {
			return BadAuthRequest(message)
		}
		if _, exists := seen[image.ID]; exists {
			return BadAuthRequest(message)
		}
		seen[image.ID] = struct{}{}
	}
	return nil
}

func (s *Service) validateEcommercePlanDetails(userID string, project *model.EcommerceProject, req *SaveEcommerceProjectRequest, slots []EcommerceProductionGroup) error {
	draft, plan := &req.Draft, req.Plan
	if len(plan.Images) == 0 {
		return nil
	}
	if err := validateEcommercePlanContent(plan); err != nil {
		return err
	}
	if err := s.bindEcommerceReusedImages(project, *draft, plan.Images, req.AdvanceRound); err != nil {
		return err
	}
	for _, image := range plan.Images {
		if err := validateEcommerceProductSelections(*draft, image); err != nil {
			return err
		}
	}
	if err := s.validateEcommerceReferencePlan(userID, *draft, plan); err != nil {
		return err
	}
	if len(plan.Images) != draft.Count {
		return BadAuthRequest("策划图片数量与当前设置不一致，请重新策划")
	}
	for i, image := range plan.Images {
		if len(slots) > 0 {
			g := slots[i]
			if image.GroupID != g.ID || (g.ID != "set" && image.ImageType != g.ID) {
				return BadAuthRequest("图片与制作清单的分组或用途不一致")
			}
		} else if image.GroupID != "" && image.GroupID != "set" && image.GroupID != "main" && image.GroupID != "detail" {
			return BadAuthRequest("图片分组无效")
		}
	}
	if draft.ImageType == "sku" {
		return validateEcommerceSKUPlanCounts(draft.Skus, plan.Images)
	}
	return nil
}

func validateEcommerceSKUPlanCounts(skus []EcommerceSku, images []model.EcommercePlanTask) error {
	counts := make(map[string]int, len(skus))
	for _, sku := range skus {
		if sku.ID == "" || strings.TrimSpace(sku.Name) == "" {
			return BadAuthRequest("SKU名称或ID不能为空")
		}
		if _, exists := counts[sku.ID]; exists {
			return BadAuthRequest("SKU ID不能重复")
		}
		counts[sku.ID] = 0
	}
	for _, image := range images {
		if _, exists := counts[image.SkuID]; !exists {
			return BadAuthRequest("SKU策划图未关联有效SKU")
		}
		counts[image.SkuID]++
	}
	for _, sku := range skus {
		if counts[sku.ID] != sku.Count {
			return BadAuthRequest("SKU策划张数与商品设置不一致")
		}
	}
	return nil
}

func (s *Service) requireReadyImageResource(userID, resourceID, message string) error {
	resource, err := s.repo.ResourceForUser(userID, resourceID)
	if err != nil || resource.Kind != "image" || resource.Status != model.ResourceStatusReady {
		return BadAuthRequest(message)
	}
	return nil
}

func ecommerceDraftHasReference(references []EcommerceReference, role, resourceID string) bool {
	for _, ref := range references {
		if ref.Role == role && ref.ResourceID == resourceID {
			return true
		}
	}
	return false
}
