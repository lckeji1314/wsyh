package app

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// 复核报价和派发时的模型、协议及计价配置。批次只存摘要，不能持久化渠道设置原文。
func ecommerceBatchBinding(task *model.Task, order *model.BillingOrder, signature string) string {
	digest := sha256.Sum256([]byte(videoSeriesBinding(task, order) + ":" + signature))
	return hex.EncodeToString(digest[:])
}

// 每个图位只准备一张普通商品图。报价时已按保存的方案核对实物图和 SKU 顺序，
// 派发时再次经过工作台的项目归属、样稿和资源校验。此处不入队、不预占积分。
func (s *Service) prepareEcommerceBatchImage(userID, batchID, itemID string, req WorkbenchTaskInput, ceiling *int64) (*model.Task, *model.BillingOrder, string, error) {
	if strings.TrimSpace(userID) == "" || batchID == "" || itemID == "" || strings.TrimSpace(req.EcommerceProjectID) == "" ||
		req.Kind != WorkbenchKindImage || req.ToolID != "" || req.PresetID != "" || req.ToolVersion != 0 || req.PresetVersion != 0 ||
		req.Workbench != nil || req.TemplateMode != "" && req.TemplateMode != "free" || len(req.TemplateValues) != 0 ||
		req.Batch != nil || req.ModelChoice != nil || (strings.TrimSpace(req.ChannelID) == "") == (strings.TrimSpace(req.LogicalModelID) == "") {
		return nil, nil, "", BadAuthRequest("批量任务只能使用当前商品的普通图片方案和已选系统模型")
	}
	if len(req.References) == 0 || providerConfigOptionValue(req.Parameters["count"]) != "1" {
		return nil, nil, "", BadAuthRequest("请为每个图位提供商品参考，并设置单张生成")
	}
	limit := ecommerceBatchMaxAmount
	if ceiling != nil {
		if *ceiling < 0 || *ceiling > limit {
			return nil, nil, "", BadAuthRequest("批量图片授权金额无效")
		}
		limit = *ceiling
	}
	input, err := s.resolveWorkbenchTaskRequest(userID, req, true)
	if err != nil {
		return nil, nil, "", err
	}
	meta := input.Input["metadata"].(map[string]any)
	meta["ecommerceBatchId"], meta["ecommerceBatchItemId"] = batchID, itemID
	prepared := &creationTaskPreparation{}
	input.creationPrepare = prepared
	input.admission = &taskAdmission{ID: newID(), MaxCharge: limit}
	task, err := s.CreateTask(userID, *input)
	if err != nil {
		// 只有服务端明确说明名额已满且未建单时，才允许调度器等候后重试。
		var appErr *AppError
		if errors.As(err, &appErr) && appErr.Status == 429 && appErr.Reason == ReasonRateLimited &&
			appErr.Details["scope"] == "active_tasks" && appErr.Details["taskCreated"] == false {
			return nil, nil, "", repository.ErrActiveTaskLimit
		}
		return nil, nil, "", err
	}
	var resolved map[string]any
	if err = json.Unmarshal([]byte(task.InputJSON), &resolved); err != nil {
		return nil, nil, "", err
	}
	config, _ := resolved["config"].(map[string]any)
	if task.ID != input.admission.ID || task.ProjectID != req.EcommerceProjectID || task.UserID != userID ||
		task.Type != "canvas_image" || task.Operation != "image" || stringValue(config["channelId"]) == "" {
		return nil, nil, "", creationConflict("实际生成任务与批量图位不一致")
	}
	if err = validateCloudAgentResolvedMediaOptions(req.Parameters, resolved); err != nil {
		return nil, nil, "", err
	}
	if order := prepared.Order; order != nil {
		if order.ID == "" || order.Capability != "image" || order.TaskID != task.ID || order.UserID != userID ||
			order.AmountMicrocredits < 0 || order.AmountMicrocredits > limit || !order.ChargeLimitSet || order.ChargeLimitMicrocredits != order.AmountMicrocredits {
			return nil, nil, "", creationConflict("本张图片报价与批量授权不一致，请重新核价")
		}
		task.BillingOrderID = order.ID
	}
	signature, err := s.repo.CreationPriceSignature(task, stringValue(config["channelId"]), stringValue(config["model"]))
	if err != nil {
		return nil, nil, "", err
	}
	if err = s.protectTaskSecrets(resolved); err != nil {
		return nil, nil, "", err
	}
	raw, err := json.Marshal(resolved)
	if err != nil {
		return nil, nil, "", err
	}
	task.InputJSON = string(raw)
	return task, prepared.Order, ecommerceBatchBinding(task, prepared.Order, signature), nil
}
