package app

import (
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"unicode"

	"yingce/backend/internal/model"
)

// A provider result belongs to the admitted task, never to whichever project
// happens to be open when the queue is resumed. Only save a plan, never images.
func (s *Service) settleQueuedEcommercePlanning(userID, projectID string, revision int64, task *model.Task, signature string) error {
	if userID == "" || projectID == "" || revision < 1 || task == nil || task.ID == "" ||
		task.UserID != userID || task.ProjectID != projectID || task.Type != ecommercePlanningTaskType ||
		task.Status != model.TaskStatusSucceeded || task.Operation != "text" {
		return BadAuthRequest("策划任务未完成或与商品项目不符")
	}
	if strings.TrimSpace(signature) == "" || len(signature) > 128000 {
		return BadAuthRequest("请核对本轮策划参数快照")
	}
	receipt, err := s.repo.EcommercePlanningReceipt(userID, "", projectID, revision)
	if err != nil {
		return err
	}
	if receipt.ProjectID != projectID || receipt.ProjectRevision != revision || receipt.TaskID != task.ID {
		return creationConflict("本轮策划回执与完成任务不一致")
	}
	project, err := s.repo.EcommerceProject(userID, projectID)
	if err != nil {
		return err
	}
	var input canvasGenerationInput
	var draft, source EcommerceDraft
	var previous model.EcommercePlan
	if json.Unmarshal([]byte(task.InputJSON), &input) != nil || input.Metadata["source"] != "ecommerce-agent" ||
		input.Metadata["stage"] != "planning" || input.Metadata["ecommerceProjectId"] != projectID ||
		input.Metadata["ecommercePlanningAdmission"] != true || input.Mode != "text" {
		return BadAuthRequest("任务不是本商品已受理的批量策划")
	}
	raw, err := json.Marshal(input.Metadata["ecommerceDraft"])
	if err != nil || json.Unmarshal(raw, &source) != nil || json.Unmarshal([]byte(project.DraftJSON), &draft) != nil ||
		json.Unmarshal([]byte(project.PlanJSON), &previous) != nil || draft.Count == 0 || draft.PlanningTaskID != "" ||
		!reflect.DeepEqual(source, draft) {
		return creationConflict("商品资料或参考图已变更，原策划回执已保留")
	}
	plan, err := s.queuedEcommercePlan(userID, draft, input, task.ResultJSON)
	if err != nil {
		return err
	}
	// The opaque browser signature is for the existing editor's stale-draft
	// check only. Task ownership, revision and draft equality were verified above.
	plan.InputSignature = signature
	if len(previous.Images) != 0 || len(previous.PreviousImages) != 0 || previous.Sample != nil || previous.TrialImageID != "" || project.Revision != revision {
		// Worker may have stopped after committing the project, before marking
		// its queue item complete. Replaying an identical commit is read-only.
		if project.Revision == revision+1 && reflect.DeepEqual(previous, plan) {
			return nil
		}
		return creationConflict("商品方案已更新，保留当前方案和已有作品")
	}
	_, err = s.SaveEcommerceProject(userID, projectID, SaveEcommerceProjectRequest{
		Revision: revision, ActiveRoundID: project.ActiveRoundID, HistoryMode: ecommerceHistoryModeRounds,
		Name: project.Name, Draft: draft, Plan: &plan,
	})
	return err
}

func (s *Service) queuedEcommercePlan(userID string, draft EcommerceDraft, input canvasGenerationInput, resultJSON string) (model.EcommercePlan, error) {
	var result map[string]any
	var plan model.EcommercePlan
	if json.Unmarshal([]byte(resultJSON), &result) != nil || strings.TrimSpace(stringValue(result["text"])) == "" {
		return plan, BadAuthRequest("策划没有返回可用的方案")
	}
	if review, ok := result["skillReview"].(map[string]any); ok && review["status"] == "needs_review" {
		return plan, BadAuthRequest("本轮策划需要人工复核，草稿保留在原任务中")
	}
	// The workbench adapter already applied assignments, copy guards and
	// detail review before it saved the task result. Avoid appending them twice.
	if input.Metadata["ecommerceAgentAdapter"] != ecommerceWorkbenchAdapter {
		if err := s.validateEcommerceWorkbenchPlanning(userID, input, draft, result); err != nil {
			return plan, err
		}
	}
	if json.Unmarshal([]byte(stringValue(result["text"])), &plan) != nil ||
		len(plan.Images) != draft.Count || plan.ConfirmedFacts == nil || plan.UncertainFacts == nil || plan.QualityChecks == nil {
		return plan, BadAuthRequest("策划结果缺少必要的商品事实、质检清单或图位")
	}
	plan.TrialImageID, plan.Sample, plan.PreviousImages = "", nil, nil
	plan.ConfirmedFacts = ecommerceUniqueStrings([]string{draft.ProductName, draft.Brand, draft.Description, draft.Claims, draft.Materials, draft.Colors, draft.Specifications, draft.Dimensions, draft.Packaging})
	shots := make(map[string]bool)
	components := make(map[string]bool)
	for index := range plan.Images {
		image := &plan.Images[index]
		// No task links, samples, layouts or billing decisions may originate
		// in model-generated text. Batch planning is only for real product photos.
		image.TaskID, image.Reused, image.ManualPrompt, image.RoundID = "", false, false, ""
		image.Versions, image.SourceDraft, image.ProductReferenceIDs = nil, nil, nil
		image.LayoutMode, image.LayoutReferenceID, image.ReferenceScreen = "", "", nil
		image.Platform, image.Language, image.ImageModel = draft.Platform, draft.Language, draft.ImageModel
		image.Ratio, image.Resolution = draft.Ratio, draft.Resolution
		image.VerifiedClaims = draft.Claims
		if draft.ImageType == "sku" {
			for _, sku := range draft.Skus {
				if sku.ID == image.SkuID && sku.Claims != "" {
					if image.VerifiedClaims != "" {
						image.VerifiedClaims += "；"
					}
					image.VerifiedClaims += sku.Claims
				}
			}
		} else {
			image.SkuID = ""
		}
		if ecommerceNoNewText(draft, image.ImageType) {
			image.Copy = ""
			if draft.ImageType == "detail" {
				image.InformationComponent = "无文字陈列｜用户选择无文字，本页只保留商品与画面陈列，不放置标题、标签或说明"
			}
		} else if draft.ImageType == "detail" {
			parts := ecommerceDetailComponentPattern.FindStringSubmatch(strings.TrimSpace(image.InformationComponent))
			if len(parts) < 2 || parts[1] == "无文字陈列" {
				return plan, BadAuthRequest("详情页信息组件与当前文字模式不符")
			}
			components[parts[1]] = true
		}
		// Match parsePlannerOutput's duplicate framing guard before recording
		// a browser-independent result.
		shot := strings.Map(func(r rune) rune {
			if unicode.IsSpace(r) || strings.ContainsRune("，。；、,.", r) {
				return -1
			}
			return unicode.ToLower(r)
		}, image.Composition+image.MainVisual)
		if shots[shot] {
			return plan, BadAuthRequest(fmt.Sprintf("第%d张与前面图片构图和主体重复，请核对原策划", index+1))
		}
		shots[shot] = true
	}
	if draft.ImageType == "detail" && draft.Count == 9 && !ecommerceNoNewText(draft, "detail") && len(components) < 4 {
		return plan, BadAuthRequest("九张详情图至少需要四种不同的信息组件版式")
	}
	return plan, nil
}
