package app

import (
	"encoding/json"
	"errors"
	"strings"

	"gorm.io/gorm"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
	"yingce/backend/internal/workbench"
)

// Include the server-assigned task ID. A client cannot reuse the receipt of a
// different generation, even if it selects the same project, round and SKU.
func ecommerceVideoBindingHash(task *model.Task, b *workbench.EcommerceVideoBinding, primary EcommerceReference, sku *EcommerceSku) string {
	return creationHash([]any{"ecommerce-video-v1", task.UserID, task.ProjectID, task.ID, b, primary.ResourceID, sku})
}

// Both the system workbench and the user-channel task endpoint arrive here
// after media normalization. Never derive the original SKU from review input.
func (s *Service) prepareEcommerceVideoBinding(task *model.Task, input map[string]any, retry bool) (*workbench.EcommerceVideoBinding, error) {
	meta, _ := input["metadata"].(map[string]any)
	raw, supplied := meta["ecommerceVideoBinding"]
	stamp, stamped := meta["ecommerceVideoBindingHash"]
	if !supplied && !stamped {
		return nil, nil
	}
	if stamped != retry || task.Type != "canvas_video" || workbenchKindFromTaskInput(input, task.Type) != WorkbenchKindVideo ||
		task.ProjectID == "" || meta["ecommerceProjectId"] != task.ProjectID || meta["workbench"] == nil {
		return nil, BadAuthRequest("商品视频绑定或工作台来源无效")
	}
	fields, ok := raw.(map[string]any)
	round, _ := fields["roundId"].(string)
	skuID, _ := fields["skuId"].(string)
	revision, _ := fields["projectRevision"].(float64)
	if !ok || len(fields) != 3 || round == "" || len(round) > 64 || strings.TrimSpace(round) != round ||
		skuID == "" || len(skuID) > 160 || strings.TrimSpace(skuID) != skuID ||
		revision < 1 || revision > 1<<53-1 || float64(int64(revision)) != revision {
		return nil, BadAuthRequest("请核对已保存的商品轮次、款式和修订号")
	}
	b := &workbench.EcommerceVideoBinding{RoundID: round, SkuID: skuID, ProjectRevision: int64(revision)}
	project, err := s.repo.EcommerceProject(task.UserID, task.ProjectID)
	if err != nil {
		return nil, wrapEcommerceNotFound(err)
	}
	if project.Revision != b.ProjectRevision || project.ActiveRoundID != b.RoundID {
		return nil, creationConflict("商品或轮次已变化，请重新核对视频款式")
	}
	var draft EcommerceDraft
	if json.Unmarshal([]byte(project.DraftJSON), &draft) != nil {
		return nil, BadAuthRequest("请先保存可读取的商品资料")
	}
	if err := s.validateEcommerceDraftSkus(task.UserID, &draft); err != nil {
		return nil, err
	}
	photos, sku, err := videoQualityPhotos(draft, skuID)
	if err != nil {
		return nil, err
	}
	if sku == nil || len(photos) < 2 || photos[1].ResourceID != sku.ResourceID {
		return nil, BadAuthRequest("请先保存商品主图和款式专图")
	}
	if err := s.requireReadyImageResource(task.UserID, photos[0].ResourceID, "商品主图不存在或不可用"); err != nil {
		return nil, err
	}
	// Single-frame video models need not receive every registered product
	// photo. A supplied SKU photo must still agree with the selected SKU.
	refs, _ := input["referenceImages"].([]any)
	for _, item := range refs {
		ref, _ := item.(map[string]any)
		id := stringValue(ref["resourceId"])
		if id != "" && id != sku.ResourceID && ecommerceDraftHasReference(draft.References, "sku", id) {
			return nil, BadAuthRequest("视频引用了其他款式的 SKU 专图")
		}
	}
	hash := ecommerceVideoBindingHash(task, b, photos[0], sku)
	if retry && stamp != hash {
		return nil, creationConflict("原视频任务的商品依据已变化，请重新选择款式")
	}
	meta["ecommerceVideoBindingHash"] = hash
	return b, nil
}

// Recheck under the same row lock as project updates and video reviews,
// before either initial billing or a retry reservation.
func (s *Service) withEcommerceVideoBinding(task *model.Task, b *workbench.EcommerceVideoBinding, fn func(*repository.Repository) error) error {
	if b == nil {
		return fn(s.repo)
	}
	err := s.repo.WithEcommerceVideoQualitySource(task.UserID, task.ProjectID, b.ProjectRevision, b.RoundID, fn)
	if errors.Is(err, repository.ErrEcommerceRoundConflict) || errors.Is(err, gorm.ErrRecordNotFound) {
		return creationConflict("商品或轮次已变化，请重新核对视频款式")
	}
	return err
}

func (s *Service) createBoundEcommerceVideo(task *model.Task, order *model.BillingOrder, policy RuntimePolicySetting, b *workbench.EcommerceVideoBinding) error {
	s.storageMu.Lock()
	err := func() error {
		defer s.storageMu.Unlock()
		err := s.withEcommerceVideoBinding(task, b, func(tx *repository.Repository) error {
			return createTaskWithStorageQuotaRepository(tx, task, order, policy)
		})
		if err == nil {
			s.recordTaskStorageDeltaLocked(task.UserID, 1, int64(len(task.Prompt)+len(task.InputJSON)+len(task.Error)))
		}
		return err
	}()
	if err == nil {
		s.wakeTaskDispatcher()
	}
	return err
}
