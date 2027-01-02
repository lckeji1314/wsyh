package app

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

const (
	ecommerceBatchQuoteTTL        = model.EcommerceBatchQuoteTTL
	ecommerceBatchMaxAmount int64 = 1<<53 - 1
)

type EcommerceBatchQuoteRequest struct {
	IdempotencyKey string                       `json:"idempotencyKey"`
	Name           string                       `json:"name"`
	Concurrency    int                          `json:"concurrency"`
	SampleFirst    bool                         `json:"sampleFirst"`
	Items          []EcommerceBatchImageRequest `json:"items"`
}

type EcommerceBatchImageRequest struct {
	ProjectID  string             `json:"projectId"`
	Revision   int64              `json:"revision"`
	ImageID    string             `json:"imageId"`
	LayoutMode string             `json:"layoutMode,omitempty"`
	Request    WorkbenchTaskInput `json:"request"`
}

type EcommerceBatchControlRequest struct {
	Version               int64  `json:"version"`
	Action                string `json:"action"`
	MaxChargeMicrocredits *int64 `json:"maxChargeMicrocredits,omitempty"`
}

func (s *Service) ecommerceBatchAccess(userID string) error {
	if strings.TrimSpace(userID) == "" {
		return Unauthorized("请先登录")
	}
	return s.RequireFeature(FeatureEcommerce)
}

func (s *Service) EcommerceBatches(userID string) ([]model.EcommerceBatch, error) {
	if err := s.ecommerceBatchAccess(userID); err != nil {
		return nil, err
	}
	return s.repo.EcommerceBatches(userID, 50)
}

func (s *Service) EcommerceBatch(userID, id string) (*model.EcommerceBatch, error) {
	if err := s.ecommerceBatchAccess(userID); err != nil {
		return nil, err
	}
	if strings.TrimSpace(id) == "" {
		return nil, BadAuthRequest("缺少电商批次编号")
	}
	row, err := s.repo.EcommerceBatch(userID, id)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, NotFound("电商批次不存在")
	}
	return row, err
}

func (s *Service) QuoteEcommerceBatch(userID string, req EcommerceBatchQuoteRequest) (*model.EcommerceBatch, error) {
	return s.quoteEcommerceBatch(userID, req, false)
}
func (s *Service) quoteEcommerceBatch(userID string, req EcommerceBatchQuoteRequest, requireOrder bool) (*model.EcommerceBatch, error) {
	if err := s.ecommerceBatchAccess(userID); err != nil {
		return nil, err
	}
	req.Name = strings.TrimSpace(req.Name)
	if strings.TrimSpace(req.IdempotencyKey) == "" || len(req.IdempotencyKey) > 128 || req.Name == "" || utf8.RuneCountInString(req.Name) > 160 ||
		req.Concurrency < 1 || req.Concurrency > 4 || len(req.Items) == 0 || len(req.Items) > 3000 {
		return nil, BadAuthRequest("请填写批次名称、提交标识，选择 1–4 个并发和 1–3000 个图位")
	}
	encoded, err := json.Marshal(req)
	if err != nil || len(encoded) > 16<<20 {
		return nil, BadAuthRequest("批次内容过大，请拆分后再询价")
	}
	var decoded any
	if json.Unmarshal(encoded, &decoded) != nil || validateCreationContent(decoded) != nil || mcpRecordPrivate(decoded) {
		return nil, BadAuthRequest("批次内容不能包含媒体正文、外部链接或凭据")
	}
	digest := fmt.Sprintf("%x", sha256.Sum256(encoded))
	existing := func() (*model.EcommerceBatch, error) {
		previous, e := s.repo.EcommerceBatchByKey(userID, req.IdempotencyKey)
		if e == nil && previous.InputHash != digest {
			return nil, creationConflict("批次内容已变化，请使用新的提交标识")
		}
		return previous, e
	}
	if previous, e := existing(); !errors.Is(e, gorm.ErrRecordNotFound) {
		return previous, e
	}
	row := &model.EcommerceBatch{
		ID: newID(), UserID: userID, Name: req.Name, IdempotencyKey: req.IdempotencyKey, InputHash: digest, Version: 1, Status: "quoted",
		Concurrency: req.Concurrency, SampleFirst: req.SampleFirst, Message: "已核价，确认后按实际入队的任务预占积分",
	}
	type source struct {
		project *model.EcommerceProject
		draft   EcommerceDraft
		plan    model.EcommercePlan
		used    map[string]bool
	}
	projects := make(map[string]*source)
	for i, entry := range req.Items {
		if entry.ProjectID == "" || entry.Request.EcommerceProjectID != entry.ProjectID || entry.Revision < 1 ||
			strings.TrimSpace(entry.ImageID) == "" || utf8.RuneCountInString(entry.ImageID) > 256 {
			return nil, BadAuthRequest(fmt.Sprintf("第 %d 项缺少有效的商品、版本或图位", i+1))
		}
		src := projects[entry.ProjectID]
		if src == nil {
			if len(projects) >= 100 {
				return nil, BadAuthRequest("单批最多 100 个商品项目")
			}
			project, e := s.repo.EcommerceProject(userID, entry.ProjectID)
			if errors.Is(e, gorm.ErrRecordNotFound) {
				return nil, NotFound("未找到批次中的商品项目")
			}
			if e != nil {
				return nil, e
			}
			src = &source{project: project, used: map[string]bool{}}
			if json.Unmarshal([]byte(project.PlanJSON), &src.plan) != nil || json.Unmarshal([]byte(project.DraftJSON), &src.draft) != nil ||
				src.draft.PlanningTaskID != "" || len(src.plan.Images) == 0 || len(src.plan.UncertainFacts) > 0 {
				return nil, BadAuthRequest(fmt.Sprintf("第 %d 项请先完成策划并确认商品事实", i+1))
			}
			projects[entry.ProjectID] = src
		}
		if entry.Revision != src.project.Revision || src.used[entry.ImageID] {
			return nil, creationConflict(fmt.Sprintf("第 %d 项商品版本已变化或图位重复，请刷新后核对", i+1))
		}
		index := -1
		for j, image := range src.plan.Images {
			if image.ID == entry.ImageID {
				index = j
				break
			}
		}
		if index < 0 {
			return nil, BadAuthRequest("图位不属于当前商品方案")
		}
		image := src.plan.Images[index]
		if image.TaskID != "" || len(image.Versions) > 0 || image.Reused || image.LayoutMode != entry.LayoutMode {
			return nil, creationConflict("图位已提交、已采用其他作品或排版已变更，请刷新后重新选取")
		}
		if entry.Request.EcommerceSourceTaskID != "" ||
			(entry.Request.EcommerceImageID != "" && entry.Request.EcommerceImageID != image.ID) ||
			(entry.Request.EcommerceRoundID != "" && entry.Request.EcommerceRoundID != src.project.ActiveRoundID) {
			return nil, creationConflict("批次任务与商品轮次或图位不一致，请重新选择")
		}
		// 只使用刚核验过的商品方案绑定，不让内部请求另选轮次或图位。
		entry.Request.EcommerceRoundID, entry.Request.EcommerceImageID = src.project.ActiveRoundID, image.ID
		if e := validateEcommerceBatchReferences(src.draft, src.plan, image, entry.Request); e != nil {
			return nil, e
		}
		raw, e := json.Marshal(entry.Request)
		if e != nil {
			return nil, e
		}
		item := model.EcommerceBatchItem{
			ID: newID(), BatchID: row.ID, UserID: userID, Ordinal: i, ProjectID: entry.ProjectID, Revision: entry.Revision, RoundID: src.project.ActiveRoundID,
			ProjectName: src.project.Name, ImageID: image.ID, ImageName: firstNonEmpty(image.Goal, image.Theme, image.ImageType),
			GroupID: ecommerceBatchImageGroup(src.draft, image, index), Language: firstNonEmpty(image.Language, src.draft.Language),
			SkuID: image.SkuID, LayoutMode: image.LayoutMode, Status: "pending", HistoryJSON: "[]", RequestJSON: string(raw), IsSample: req.SampleFirst && len(src.used) == 0,
		}
		for _, sku := range src.draft.Skus {
			if sku.ID == image.SkuID && image.SkuID != "" {
				item.SkuName = sku.Name
				break
			}
		}
		src.used[entry.ImageID] = true
		row.Items = append(row.Items, item)
	}
	if err = s.priceEcommerceBatch(row, requireOrder); err != nil {
		return nil, err
	}
	if err = s.repo.CreateEcommerceBatch(row); err != nil {
		if previous, e := existing(); !errors.Is(e, gorm.ErrRecordNotFound) {
			return previous, e
		}
		return nil, err
	}
	return row, nil
}

// 报价仅预备受控任务。每次派发重新校验请求、模型绑定与额度，已交付或在途的授权不被重新计价。
func (s *Service) priceEcommerceBatch(row *model.EcommerceBatch, requireOrder bool) error {
	var total int64
	projects := map[string]*model.EcommerceProject{}
	for i := range row.Items {
		item := &row.Items[i]
		if item.Status == "pending" {
			project := projects[item.ProjectID]
			if project == nil {
				var err error
				project, err = s.repo.EcommerceProject(row.UserID, item.ProjectID)
				if errors.Is(err, gorm.ErrRecordNotFound) {
					return NotFound("待生成的商品项目已不存在")
				}
				if err != nil {
					return err
				}
				projects[item.ProjectID] = project
			}
			if project.Revision != item.Revision || project.ActiveRoundID != item.RoundID {
				return creationConflict("商品方案已变更，请按最新方案另建批次")
			}
			var req WorkbenchTaskInput
			if json.Unmarshal([]byte(item.RequestJSON), &req) != nil || req.EcommerceProjectID != item.ProjectID {
				return BadAuthRequest("批次的生成请求无效")
			}
			task, order, binding, err := s.prepareEcommerceBatchImage(row.UserID, row.ID, item.ID, req, nil)
			if errors.Is(err, repository.ErrActiveTaskLimit) {
				return RateLimited("账号任务名额已满，请等待已有任务完成后重新核价")
			}
			if err != nil {
				return err
			}
			if requireOrder && order == nil {
				return creationConflict("图片模型未提供可核验的报价上限")
			}
			item.AmountMicrocredits, item.Binding = task.AuthorizedChargeMicrocredits, binding
		}
		if item.AmountMicrocredits < 0 || item.AmountMicrocredits > ecommerceBatchMaxAmount-total {
			return BadAuthRequest("批次总金额超出可确认范围")
		}
		total += item.AmountMicrocredits
	}
	row.AmountMicrocredits = total
	return nil
}

func (s *Service) ControlEcommerceBatch(userID, id string, req EcommerceBatchControlRequest) (*model.EcommerceBatch, error) {
	return s.controlEcommerceBatch(userID, id, req, nil)
}

func (s *Service) controlEcommerceBatch(userID, id string, req EcommerceBatchControlRequest, guard commerceProductionGuard) (*model.EcommerceBatch, error) {
	row, err := s.EcommerceBatch(userID, id)
	if err != nil {
		return nil, err
	}
	if req.Version < 1 || req.Version != row.Version {
		return nil, creationConflict("批次进度已变化，请刷新后重新确认")
	}
	if req.Action == "start" && time.Since(row.UpdatedAt) > ecommerceBatchQuoteTTL {
		return nil, creationConflict("报价已过期，请重新核价")
	}
	var changed []model.EcommerceBatchItem
	if req.Action == "requote" {
		if err = s.requoteEcommerceBatch(row); err != nil {
			return nil, err
		}
		changed = row.Items
	} else {
		if req.Action == "approve" {
			for i := range row.Items {
				item := &row.Items[i]
				if item.IsSample {
					if item.ResourceID == "" || s.requireReadyImageResource(userID, item.ResourceID, "样稿不可用") != nil {
						return nil, creationConflict("样稿未就绪或已不可用，请核实后再继续")
					}
				}
			}
		}
		changed, err = applyEcommerceBatchControl(row, req)
		if err != nil {
			return nil, err
		}
	}
	row.LeaseID, row.LeaseUntil, row.NextRunAt = "", time.Time{}, time.Time{}
	if err = guard.write(s.repo, func(tx *repository.Repository) error { return tx.SaveEcommerceBatch(row, changed) }); errors.Is(err, repository.ErrEcommerceBatchConflict) {
		return nil, creationConflict("批次进度已变化，请刷新后重新确认")
	}
	if err != nil {
		return nil, err
	}
	return row, nil
}

func (s *Service) requoteEcommerceBatch(row *model.EcommerceBatch) error {
	switch row.Status {
	case "quoted", "paused", "failed", "partial":
	default:
		return creationConflict("此批次当前不能重新核价")
	}
	pending := 0
	for i := range row.Items {
		item := &row.Items[i]
		switch item.Status {
		case "blocked", "queued", "running":
			if item.TaskID == "" {
				item.Status, item.Message = "pending", ""
			} else if err := s.observeEcommerceBatchItem(item, false); err != nil {
				return err
			}
		}
		if item.Status == "pending" {
			pending++
		}
	}
	row.UsedMicrocredits = ecommerceBatchUsed(row.Items)
	if pending == 0 {
		// 仅找回原回执时直接同步结果，不把已扣费的任务变为待下单。
		row.Status = "running"
		return advanceEcommerceBatch(row, 0, ecommerceBatchOps{
			Observe: func(*model.EcommerceBatchItem) error { return nil },
			Save:    func(*model.EcommerceBatch, []model.EcommerceBatchItem) error { return nil },
		})
	}
	if err := s.priceEcommerceBatch(row, false); err != nil {
		return err
	}
	row.Status, row.Message = "quoted", "已重新核价，确认后继续剩余图位"
	return nil
}
