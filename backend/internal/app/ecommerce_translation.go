package app

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type EcommerceTranslationLine struct {
	Original string `json:"original"`
	Location string `json:"location"`
	Locked   bool   `json:"locked"`
}

type EcommerceTranslationOrder struct {
	OperationID string `json:"operationId"`
	TaskID      string `json:"taskId,omitempty"`
	State       string `json:"state"`
	Error       string `json:"error,omitempty"`
	Local       bool   `json:"local,omitempty"`
}

type EcommerceTranslationTarget struct {
	Language         string                     `json:"language"`
	Texts            []string                   `json:"texts,omitempty"`
	Translate        *EcommerceTranslationOrder `json:"translate,omitempty"`
	Render           *EcommerceTranslationOrder `json:"render,omitempty"`
	ResultResourceID string                     `json:"resultResourceId,omitempty"`
	Approved         bool                       `json:"approved,omitempty"`
	UseModel         bool                       `json:"useModel,omitempty"`
}

type EcommerceTranslationImage struct {
	ResourceID    string                       `json:"resourceId"`
	Name          string                       `json:"name"`
	ProjectID     string                       `json:"projectId,omitempty"`
	DeliverableID string                       `json:"deliverableId,omitempty"`
	Width         int                          `json:"width,omitempty"`
	Height        int                          `json:"height,omitempty"`
	Recognized    bool                         `json:"recognized,omitempty"`
	Lines         []EcommerceTranslationLine   `json:"lines,omitempty"`
	Detect        *EcommerceTranslationOrder   `json:"detect,omitempty"`
	Targets       []EcommerceTranslationTarget `json:"targets,omitempty"`
}

func (im *EcommerceTranslationImage) orderFor(stage, language string) *EcommerceTranslationOrder {
	if stage == "detect" && language == "" {
		return im.Detect
	}
	for _, target := range im.Targets {
		if target.Language == language {
			switch stage {
			case "translate":
				return target.Translate
			case "render":
				return target.Render
			}
		}
	}
	return nil
}

type EcommerceTranslationPayload struct {
	Name           string                      `json:"name"`
	Languages      []string                    `json:"languages"`
	SourceLanguage string                      `json:"sourceLanguage"`
	Images         []EcommerceTranslationImage `json:"images"`
}

type CreateEcommerceTranslationRequest struct {
	EcommerceTranslationPayload
	IdempotencyKey string `json:"idempotencyKey"`
}

type UpdateEcommerceTranslationRequest struct {
	EcommerceTranslationPayload
	Revision int64 `json:"revision"`
}

type EcommerceTranslationView struct {
	EcommerceTranslationPayload
	ID        string    `json:"id"`
	Revision  int64     `json:"revision"`
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
}

func translationPayload(row *model.EcommerceTranslation) (*EcommerceTranslationPayload, error) {
	var p EcommerceTranslationPayload
	if err := json.Unmarshal([]byte(row.ImagesJSON), &p); err != nil {
		return nil, err
	}
	return &p, nil
}

func translationView(row *model.EcommerceTranslation, p *EcommerceTranslationPayload) *EcommerceTranslationView {
	return &EcommerceTranslationView{EcommerceTranslationPayload: *p, ID: row.ID, Revision: row.Revision, CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt}
}

func (s *Service) EcommerceTranslations(userID string) ([]model.EcommerceTranslation, error) {
	if err := s.ecommerceBatchAccess(userID); err != nil {
		return nil, err
	}
	return s.repo.EcommerceTranslations(userID)
}

func (s *Service) EcommerceTranslation(userID, id string) (*EcommerceTranslationView, error) {
	if err := s.ecommerceBatchAccess(userID); err != nil {
		return nil, err
	}
	row, err := s.repo.EcommerceTranslation(userID, id, false)
	if err != nil {
		return nil, creationError(err)
	}
	p, err := translationPayload(row)
	if err != nil {
		return nil, err
	}
	// A task may already exist when the tab closed before its receipt was saved.
	for slot, op := range p.orders() {
		if op.State == "submitted" && !op.Local && op.TaskID == "" {
			if err := verifyTranslationOrder(s.repo, row, slot, op, ""); err != nil {
				return nil, err
			}
		}
	}
	return translationView(row, p), nil
}

func (s *Service) CreateEcommerceTranslation(userID string, req CreateEcommerceTranslationRequest) (*EcommerceTranslationView, error) {
	if err := s.ecommerceBatchAccess(userID); err != nil {
		return nil, err
	}
	if strings.TrimSpace(req.IdempotencyKey) == "" || len(req.IdempotencyKey) > 160 {
		return nil, BadAuthRequest("请提供图片翻译的操作号")
	}
	p := &req.EcommerceTranslationPayload
	if err := p.validate(nil); err != nil {
		return nil, err
	}
	row := &model.EcommerceTranslation{ID: newID(), UserID: userID, Name: p.Name, KeyHash: creationHash(req.IdempotencyKey), InputHash: creationHash(p), Revision: 1}
	existing := func() (*EcommerceTranslationView, error) {
		saved, err := s.repo.EcommerceTranslationByKey(userID, row.KeyHash)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
		if saved.InputHash != row.InputHash {
			return nil, creationConflict("本次操作号已关联其他翻译内容")
		}
		return s.EcommerceTranslation(userID, saved.ID)
	}
	if previous, err := existing(); previous != nil || err != nil {
		return previous, err
	}
	err := s.repo.Transaction(func(tx *repository.Repository) error {
		for _, image := range p.Images {
			if image.ProjectID != "" {
				if _, err := tx.EcommerceProject(userID, image.ProjectID); err != nil {
					return err
				}
			}
			if image.DeliverableID != "" {
				item, err := tx.EcommerceDeliverable(userID, image.ProjectID, image.DeliverableID)
				if err != nil {
					return err
				}
				if item.ResourceID != image.ResourceID {
					return creationConflict("来源排版成品已变化，请重新选择")
				}
			}
		}
		return persistTranslation(tx, row, p)
	})
	if err != nil {
		if previous, lookupErr := existing(); previous != nil || lookupErr != nil {
			return previous, lookupErr
		}
		return nil, creationError(err)
	}
	return translationView(row, p), nil
}

func (s *Service) UpdateEcommerceTranslation(userID, id string, req UpdateEcommerceTranslationRequest) (*EcommerceTranslationView, error) {
	p := &req.EcommerceTranslationPayload
	return s.changeTranslation(userID, id, req.Revision, p)
}

func (s *Service) DeleteEcommerceTranslation(userID, id string, revision int64) error {
	_, err := s.changeTranslation(userID, id, revision, nil)
	return err
}

func (s *Service) changeTranslation(userID, id string, revision int64, next *EcommerceTranslationPayload) (*EcommerceTranslationView, error) {
	if err := s.ecommerceBatchAccess(userID); err != nil {
		return nil, err
	}
	if id == "" || revision < 1 {
		return nil, BadAuthRequest("请核对翻译批次及版本")
	}
	var saved *EcommerceTranslationView
	err := s.repo.Transaction(func(tx *repository.Repository) error {
		row, err := tx.EcommerceTranslation(userID, id, true)
		if err != nil {
			return err
		}
		if row.Revision != revision {
			return creationConflict("翻译记录已更新，请重新打开后核对")
		}
		original, err := translationPayload(row)
		if err != nil {
			return err
		}
		if next == nil {
			for _, op := range original.orders() {
				if op.State == "submitted" {
					return creationConflict("翻译任务正在进行或回执未核实，请先核对任务状态")
				}
			}
			return tx.DeleteEcommerceTranslation(userID, id, revision)
		}
		if err = next.validate(original); err != nil {
			return err
		}
		if err = checkTranslationOrders(tx, row, original, next); err != nil {
			return err
		}
		row.Revision++
		row.UpdatedAt = time.Now().UTC()
		row.Name = next.Name
		if err = persistTranslation(tx, row, next); err != nil {
			return err
		}
		saved = translationView(row, next)
		return nil
	})
	return saved, creationError(err)
}

func validTranslationLanguage(code string) bool {
	switch code {
	case "zh-CN", "zh-TW", "en", "ja", "ko", "ru", "fr", "de", "es", "pt", "ar":
		return true
	}
	return false
}

func (p *EcommerceTranslationPayload) validate(previous *EcommerceTranslationPayload) error {
	p.Name = strings.TrimSpace(p.Name)
	if p.Name == "" || utf8.RuneCountInString(p.Name) > 256 || len(p.Images) < 1 || len(p.Images) > 50 || len(p.Languages) < 1 || len(p.Languages) > 11 ||
		(p.SourceLanguage != "auto" && !validTranslationLanguage(p.SourceLanguage)) {
		return BadAuthRequest("请填写翻译名称、选择 1 至 50 张图片和有效的翻译语言")
	}
	for i, lang := range p.Languages {
		if !validTranslationLanguage(lang) || slices.Contains(p.Languages[:i], lang) {
			return BadAuthRequest("翻译目标语言无效或重复")
		}
	}
	if previous != nil && (p.SourceLanguage != previous.SourceLanguage || !slices.Equal(p.Languages, previous.Languages) || len(p.Images) != len(previous.Images)) {
		return creationConflict("图片或语言清单已变化，请另建翻译批次")
	}
	seen := make(map[string]bool)
	for i, image := range p.Images {
		if image.ResourceID == "" || len(image.ResourceID) > 80 || seen[image.ResourceID] || utf8.RuneCountInString(image.Name) > 256 ||
			image.Width < 0 || image.Height < 0 || len(image.Lines) > 100 || len(image.Targets) > len(p.Languages) ||
			len(image.ProjectID) > 36 || len(image.DeliverableID) > 36 || (image.DeliverableID != "" && image.ProjectID == "") {
			return BadAuthRequest("翻译图片重复、资料无效或文字超过 100 行")
		}
		seen[image.ResourceID] = true
		if previous != nil {
			old := previous.Images[i]
			if old.ResourceID != image.ResourceID || old.ProjectID != image.ProjectID || old.DeliverableID != image.DeliverableID {
				return creationConflict("原图或排版版本变化，请另建翻译批次")
			}
		}
		for _, line := range image.Lines {
			if utf8.RuneCountInString(line.Original) > 2000 || utf8.RuneCountInString(line.Location) > 256 {
				return BadAuthRequest("单行原文或位置过长")
			}
		}
		languages := make(map[string]bool)
		for _, target := range image.Targets {
			if languages[target.Language] || !slices.Contains(p.Languages, target.Language) || (len(target.Texts) > 0 && len(target.Texts) != len(image.Lines)) {
				return BadAuthRequest("译文语言、行数与原文不匹配")
			}
			languages[target.Language] = true
			for _, line := range target.Texts {
				if utf8.RuneCountInString(line) > 2000 {
					return BadAuthRequest("单行译文超过 2000 字")
				}
			}
			rendered := target.Render != nil && target.Render.State == "succeeded"
			if (target.ResultResourceID != "") != rendered || (target.Approved && !rendered) || len(target.ResultResourceID) > 80 {
				return BadAuthRequest("请先完成译图并核对结果后再采用")
			}
		}
	}
	if previous == nil && len(p.orders()) > 0 {
		return BadAuthRequest("新建翻译批次不能带入已有任务")
	}
	return nil
}
