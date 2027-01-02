package app

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"unicode/utf8"

	"gorm.io/gorm"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type translationSlot struct {
	image                   int
	source, stage, language string
}

func (p *EcommerceTranslationPayload) orders() map[translationSlot]*EcommerceTranslationOrder {
	all := make(map[translationSlot]*EcommerceTranslationOrder)
	for i, im := range p.Images {
		if im.Detect != nil {
			all[translationSlot{i, im.ResourceID, "detect", ""}] = im.Detect
		}
		for _, t := range im.Targets {
			if t.Translate != nil {
				all[translationSlot{i, im.ResourceID, "translate", t.Language}] = t.Translate
			}
			if t.Render != nil {
				all[translationSlot{i, im.ResourceID, "render", t.Language}] = t.Render
			}
		}
	}
	return all
}

func (p *EcommerceTranslationPayload) target(slot translationSlot) EcommerceTranslationTarget {
	for _, target := range p.Images[slot.image].Targets {
		if target.Language == slot.language {
			return target
		}
	}
	return EcommerceTranslationTarget{}
}

func checkTranslationOrders(tx *repository.Repository, row *model.EcommerceTranslation, previous, next *EcommerceTranslationPayload) error {
	before, after := previous.orders(), next.orders()
	for slot, old := range before {
		if old.State != "submitted" {
			continue
		}
		current := after[slot]
		if current == nil || current.OperationID != old.OperationID || old.Local != current.Local ||
			(old.TaskID != "" && old.TaskID != current.TaskID) {
			return creationConflict("请先同步已提交的任务，不能覆盖待核对的翻译回执")
		}
	}
	seen := make(map[string]bool)
	for slot, op := range after {
		if len(op.OperationID) > 160 || op.OperationID == "" || strings.TrimSpace(op.OperationID) != op.OperationID || seen[op.OperationID] ||
			(op.State != "submitted" && op.State != "failed" && op.State != "succeeded") || utf8.RuneCountInString(op.Error) > 1000 {
			return BadAuthRequest("翻译操作号、状态或错误说明无效")
		}
		seen[op.OperationID] = true
		if op.Error != "" {
			op.Error = redactDiagnosticText(op.Error, 1000)
		}
		old := before[slot]
		same := old != nil && old.OperationID == op.OperationID
		current := next.target(slot)
		origin := previous.target(slot)
		image := next.Images[slot.image]
		if same && slot.stage != "detect" && !slices.Equal(previous.Images[slot.image].Lines, image.Lines) {
			return creationConflict("原文已变化，请先清除关联的旧译稿")
		}
		if slot.stage == "render" {
			if same && !slices.Equal(origin.Texts, current.Texts) {
				return creationConflict("译稿已变化，请先清除旧译图")
			}
			if op.State == "succeeded" {
				if !image.Recognized || len(current.Texts) == 0 || current.ResultResourceID == slot.source {
					return BadAuthRequest("请核对原文、完整译稿及另存的译图")
				}
				for i, text := range current.Texts {
					if strings.TrimSpace(text) == "" || (image.Lines[i].Locked && image.Lines[i].Original != text) {
						return BadAuthRequest("译稿有未填内容或受保护的原文已变化")
					}
				}
			}
		}
		if same && *old == *op && (slot.stage != "render" || origin.ResultResourceID == current.ResultResourceID) {
			continue
		}
		if same && old.State != "submitted" {
			return creationConflict("已完成的翻译操作不能改写，请重新确认该项")
		}
		if op.Local {
			if op.TaskID != "" || slot.stage == "translate" || (slot.stage == "render" && image.DeliverableID == "") {
				return BadAuthRequest("本地处理仅支持离线识别或复用已保存的排版")
			}
			continue
		}
		if !same && (op.State != "submitted" || op.TaskID != "") {
			return creationConflict("请先登记本次翻译操作，再绑定任务回执")
		}
		if err := verifyTranslationOrder(tx, row, slot, op, current.ResultResourceID); err != nil {
			return err
		}
	}
	return nil
}

// A public task may carry arbitrary metadata. Only the server-assigned task ID,
// admission digest and exact per-source binding are valid translation receipts.
func verifyTranslationOrder(tx *repository.Repository, row *model.EcommerceTranslation, slot translationSlot, op *EcommerceTranslationOrder, resultID string) error {
	id := translationTaskID(row.UserID, op.OperationID)
	if op.TaskID != "" && op.TaskID != id {
		return creationConflict("翻译回执与当前操作号不一致")
	}
	task, err := tx.TaskForUser(row.UserID, id)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		// A save marking a request as unaccepted is serialized with submission
		// on the batch row. A late submit will find no pending operation.
		if op.TaskID == "" && op.State != "succeeded" {
			return nil
		}
		return creationConflict("未找到原翻译任务，请先核对回执")
	}
	if err != nil {
		return err
	}
	var input struct {
		Metadata struct {
			Source, Stage, TranslationBatchID, SourceResourceID, Language, ClientOperationID string
		}
	}
	expected := "canvas_text"
	if slot.stage == "render" {
		expected = "canvas_image"
	}
	if task.Type != expected || task.SubmissionHash == "" || json.Unmarshal([]byte(task.InputJSON), &input) != nil ||
		input.Metadata.Source != "ecommerce-translation" || input.Metadata.Stage != slot.stage || input.Metadata.TranslationBatchID != row.ID ||
		input.Metadata.SourceResourceID != slot.source || input.Metadata.ClientOperationID != op.OperationID || input.Metadata.Language != slot.language {
		return creationConflict("原任务与翻译图片、语言或阶段不一致")
	}
	if op.State == "failed" && op.TaskID == "" {
		return creationConflict("原操作已有任务，请先同步翻译回执")
	}
	op.TaskID = id
	switch op.State {
	case "submitted":
		return nil
	case "succeeded":
		if task.Status != model.TaskStatusSucceeded {
			return creationConflict("原任务尚未完成，请同步任务状态")
		}
		if slot.stage == "render" {
			resourceID, err := ecommerceSavedImageResourceID(task)
			if err != nil || resourceID != resultID {
				return creationConflict("译图与原任务的输出不一致")
			}
		}
	case "failed":
		// A successful text request can still have an invalid model response.
		if task.Status == model.TaskStatusSucceeded && slot.stage != "render" {
			return nil
		}
		if (task.Status != model.TaskStatusCancelled && task.Status != model.TaskStatusFailed) ||
			task.ProviderCancelStatus == model.ProviderCancelStatusUncertain || task.ProviderCancelStatus == model.ProviderCancelStatusRequested || task.MediaRecoveryJSON != "" {
			return creationConflict("翻译任务或上游回执尚待核对")
		}
		if task.BillingOrderID != "" {
			bill, err := tx.BillingOrder(task.BillingOrderID)
			if err != nil {
				return err
			}
			if bill.TaskID != task.ID || bill.UserID != row.UserID || bill.Status != model.BillingStatusRefunded {
				return creationConflict("原任务账单尚待核对")
			}
		}
	}
	return nil
}
