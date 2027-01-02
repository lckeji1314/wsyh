package app

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type EcommerceRoundView struct {
	ID         string               `json:"id"`
	ProjectID  string               `json:"projectId"`
	Ordinal    int                  `json:"ordinal"`
	ImageCount int                  `json:"imageCount"`
	Version    int64                `json:"version"`
	CreatedAt  time.Time            `json:"createdAt"`
	UpdatedAt  time.Time            `json:"updatedAt"`
	Plan       *model.EcommercePlan `json:"plan"`
	Draft      *EcommerceDraft      `json:"draft,omitempty"`
}

type EcommerceRoundPageResult struct {
	Rounds  []EcommerceRoundView `json:"rounds"`
	Total   int64                `json:"total"`
	HasMore bool                 `json:"hasMore"`
}

type EcommerceRoundConversion struct {
	CreatedRounds int   `json:"createdRounds"`
	TotalRounds   int64 `json:"totalRounds"`
	TotalImages   int64 `json:"totalImages"`
}

type EcommerceRoundImageUpdateRequest struct {
	Version int64                    `json:"version"`
	Image   *model.EcommercePlanTask `json:"image,omitempty"`
	Remove  bool                     `json:"remove"`
}

const ecommerceRoundPageMax = 20
const ecommerceRoundPageDefault = 10

func sameEcommerceProductForReuse(current, source EcommerceDraft) bool {
	mainPhotos := func(draft EcommerceDraft) map[string]bool {
		ids := make(map[string]bool)
		for _, refs := range [][]EcommerceReference{draft.References, draft.ReserveReferences} {
			for _, ref := range refs {
				if ref.Role == "primary" && ref.ResourceID != "" {
					ids[ref.ResourceID] = true
				}
			}
		}
		return ids
	}
	before, after := mainPhotos(source), mainPhotos(current)
	if len(before)+len(after) == 0 {
		// Older text-only projects can also have an empty product name.
		return strings.EqualFold(strings.TrimSpace(current.ProductName), strings.TrimSpace(source.ProductName))
	}
	for id := range before {
		if after[id] {
			return true
		}
	}
	return false
}

// Only a new binding needs to find an adopted result in the project's history.
// Existing bindings keep their saved source even after a later version is adopted.
func (s *Service) bindEcommerceReusedImages(project *model.EcommerceProject, draft EcommerceDraft, images []model.EcommercePlanTask, advancing bool) error {
	if !slices.ContainsFunc(images, func(image model.EcommercePlanTask) bool { return image.Reused }) {
		return nil
	}
	var previous model.EcommercePlan
	if err := json.Unmarshal([]byte(project.PlanJSON), &previous); err != nil {
		return err
	}
	pending := make(map[string]*model.EcommercePlanTask)
	for i := range images {
		image := &images[i]
		if !image.Reused {
			continue
		}
		existing := slices.IndexFunc(previous.Images, func(old model.EcommercePlanTask) bool {
			return old.ID == image.ID && old.Reused && (old.TaskID == image.TaskID || slices.ContainsFunc(old.Versions, func(v model.EcommerceImageVersion) bool { return v.TaskID == image.TaskID }))
		})
		if !advancing && existing >= 0 {
			image.SourceDraft = previous.Images[existing].SourceDraft
			image.ReferenceScreen = previous.Images[existing].ReferenceScreen
			image.LayoutReferenceID = previous.Images[existing].LayoutReferenceID
			continue
		}
		if draft.ReferenceMode == "detail" || draft.CloneOptions != nil || draft.ImageType == "sku" || draft.ImageType == "marketing" {
			return BadAuthRequest("当前创作模式不能替换为历史作品")
		}
		pending[image.TaskID] = image
	}
	if len(pending) == 0 {
		return nil
	}
	bind := func(candidates []model.EcommercePlanTask, rawDraft string) error {
		for _, original := range candidates {
			target := pending[original.TaskID]
			if target == nil {
				continue
			}
			source := json.RawMessage(rawDraft)
			if len(original.SourceDraft) > 0 {
				source = original.SourceDraft
			}
			var saved EcommerceDraft
			if json.Unmarshal(source, &saved) != nil || !sameEcommerceProductForReuse(draft, saved) {
				continue
			}
			// Ordinary reuse cannot turn a SKU-specific result into a generic
			// image, or relabel existing marketing copy as a different language.
			if target.SkuID != "" || original.SkuID != "" || target.Language != original.Language {
				continue
			}
			if draft.Language != "" && draft.Language != original.Language {
				if original.Language == "" || !saved.NoText || strings.TrimSpace(original.Copy) != "" || strings.TrimSpace(target.Copy) != "" {
					return BadAuthRequest("不能跨语言复用带字作品，请选择本语言版本或无字原图")
				}
				rows, err := s.repo.EcommerceActiveDeliveryRows(project.UserID, []string{original.TaskID})
				if err != nil {
					return err
				}
				if len(rows) > 0 {
					return BadAuthRequest("原作品已有文字排版，请按目标语言重新排版")
				}
			}
			target.Copy = original.Copy
			target.LayoutMode = original.LayoutMode
			target.SourceDraft, target.ProductReferenceIDs = source, original.ProductReferenceIDs
			target.ReferenceScreen = original.ReferenceScreen
			target.LayoutReferenceID = original.LayoutReferenceID
			delete(pending, original.TaskID)
		}
		return nil
	}
	if err := bind(previous.PreviousImages, project.DraftJSON); err != nil {
		return err
	}
	if advancing {
		if err := bind(previous.Images, project.DraftJSON); err != nil {
			return err
		}
	}
	before := 0
	for len(pending) > 0 {
		rounds, _, err := s.repo.EcommerceRoundPage(project.UserID, project.ID, ecommerceRoundPageMax, before)
		if err != nil {
			return err
		}
		for _, round := range rounds {
			var plan model.EcommercePlan
			if json.Unmarshal([]byte(round.PlanJSON), &plan) == nil {
				if err := bind(plan.Images, round.DraftJSON); err != nil {
					return err
				}
			}
			if len(pending) == 0 {
				return nil
			}
			before = round.Ordinal
		}
		if len(rounds) < ecommerceRoundPageMax {
			return BadAuthRequest("请选择同一商品历史轮次中已采用的作品")
		}
	}
	return nil
}

func ecommerceRoundView(round *model.EcommerceRound) EcommerceRoundView {
	view := EcommerceRoundView{
		ID:         round.ID,
		ProjectID:  round.ProjectID,
		Ordinal:    round.Ordinal,
		ImageCount: round.ImageCount,
		Version:    round.Version,
		CreatedAt:  round.CreatedAt,
		UpdatedAt:  round.UpdatedAt,
	}
	// 每轮只传一次当时的商品资料，避免对每张图片重复拷贝整套参考图清单。
	var draft EcommerceDraft
	if json.Unmarshal([]byte(round.DraftJSON), &draft) == nil && draft.ImageType != "" {
		view.Draft = &draft
	}
	var plan model.EcommercePlan
	if json.Unmarshal([]byte(round.PlanJSON), &plan) == nil {
		plan.PreviousImages = nil
		for i := range plan.Images {
			plan.Images[i].RoundID = round.ID
		}
		view.Plan = &plan
	}
	return view
}

func (s *Service) EcommerceRoundPage(userID, projectID string, limit, before int) (*EcommerceRoundPageResult, error) {
	if err := s.RequireFeature(FeatureEcommerce); err != nil {
		return nil, err
	}
	if limit <= 0 {
		limit = ecommerceRoundPageDefault
	}
	if limit > ecommerceRoundPageMax {
		limit = ecommerceRoundPageMax
	}
	if before < 0 {
		return nil, BadAuthRequest("历史分页游标无效")
	}
	if _, err := s.repo.EcommerceProject(userID, projectID); err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, NotFound("电商项目不存在")
		}
		return nil, err
	}
	rounds, total, err := s.repo.EcommerceRoundPage(userID, projectID, limit, before)
	if err != nil {
		return nil, err
	}
	result := &EcommerceRoundPageResult{Rounds: make([]EcommerceRoundView, 0, len(rounds)), Total: total}
	for i := range rounds {
		result.Rounds = append(result.Rounds, ecommerceRoundView(&rounds[i]))
	}
	if len(rounds) > 0 {
		result.HasMore = int64(rounds[len(rounds)-1].Ordinal) > 1
	}
	return result, nil
}

func (s *Service) ConvertEcommerceRounds(userID, projectID string, expectedRevision int64) (*model.EcommerceProject, EcommerceRoundConversion, error) {
	var conversion EcommerceRoundConversion
	if err := s.RequireFeature(FeatureEcommerce); err != nil {
		return nil, conversion, err
	}
	project, created, err := s.repo.ConvertEcommerceProjectRounds(userID, projectID, expectedRevision)
	if errors.Is(err, repository.ErrEcommerceRoundConflict) {
		return nil, conversion, creationConflict("项目已在其他窗口更新，请刷新后重试")
	}
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, conversion, NotFound("电商项目不存在")
	}
	if err != nil {
		return nil, conversion, err
	}
	conversion.CreatedRounds = created
	if total, images, err := s.repo.EcommerceRoundStats(userID, projectID); err == nil {
		conversion.TotalRounds = total
		conversion.TotalImages = images
	}
	project.RoundCount = conversion.TotalRounds
	s.fillEcommerceCoverTasks(userID, project)
	return project, conversion, nil
}

func (s *Service) UpdateEcommerceRoundImage(userID, projectID, roundID, imageID string, req EcommerceRoundImageUpdateRequest) (*EcommerceRoundView, error) {
	if err := s.RequireFeature(FeatureEcommerce); err != nil {
		return nil, err
	}
	if (req.Image == nil) == !req.Remove {
		return nil, BadAuthRequest("请指定要更新的图片或移除操作")
	}
	if strings.TrimSpace(imageID) == "" {
		return nil, BadAuthRequest("图片ID不能为空")
	}
	round, err := s.repo.EcommerceRound(userID, projectID, roundID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, NotFound("历史轮次不存在")
	}
	if err != nil {
		return nil, err
	}
	if req.Image != nil {
		image := *req.Image
		if image.ID != imageID {
			return nil, BadAuthRequest("图片ID与路径不一致")
		}
		if len(image.Prompt) > 32000 {
			return nil, BadAuthRequest("图片提示词过长")
		}
		if len(image.SourceDraft) > 128<<10 {
			return nil, BadAuthRequest("历史图片参数快照过长")
		}
		var versionPlan model.EcommercePlan
		if err := json.Unmarshal([]byte(round.PlanJSON), &versionPlan); err != nil {
			return nil, err
		}
		found := false
		for i := range versionPlan.Images {
			if versionPlan.Images[i].ID == imageID {
				if image.GroupID != versionPlan.Images[i].GroupID {
					return nil, BadAuthRequest("历史作品不能更改原制作分组")
				}
				image.LayoutReferenceID = versionPlan.Images[i].LayoutReferenceID
				image.Reused = versionPlan.Images[i].Reused
				if image.Reused {
					image.SourceDraft = versionPlan.Images[i].SourceDraft
					image.ReferenceScreen = versionPlan.Images[i].ReferenceScreen
				}
				var source EcommerceDraft
				if err := json.Unmarshal([]byte(round.DraftJSON), &source); err != nil {
					return nil, err
				}
				if err := validateEcommerceProductSelections(source, image); err != nil {
					return nil, err
				}
				// Historical edits follow the same identity and version protection as current slots.
				historical := &model.EcommerceProject{ID: projectID, UserID: userID, ActiveRoundID: round.ID, PlanJSON: round.PlanJSON, DraftJSON: round.DraftJSON}
				update := &SaveEcommerceProjectRequest{Draft: source, Plan: &model.EcommercePlan{Images: []model.EcommercePlanTask{image}}}
				if err := s.validateEcommerceBoundImageIdentity(historical, update); err != nil {
					return nil, err
				}
				versionPlan.Images[i] = image
				found = true
			}
		}
		if !found {
			return nil, BadAuthRequest("图片不在该历史轮次中")
		}
		if err := s.validateEcommerceImageVersions(userID, projectID, versionPlan.Images, round.PlanJSON); err != nil {
			return nil, err
		}
		req.Image = &image
	}
	updated, _, err := s.repo.UpdateEcommerceRoundImage(userID, projectID, roundID, imageID, repository.EcommerceRoundImageUpdate{ExpectedVersion: req.Version, Image: req.Image, Remove: req.Remove})
	if errors.Is(err, repository.ErrEcommerceRoundConflict) {
		return nil, creationConflict("这轮历史已在其他窗口更新，请刷新后重试")
	}
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, BadAuthRequest("图片不在该历史轮次中")
	}
	if err != nil {
		return nil, err
	}
	view := ecommerceRoundView(updated)
	return &view, nil
}
