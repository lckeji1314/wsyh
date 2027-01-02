package app

import (
	"encoding/json"
	"errors"
	"fmt"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// 队列任务与账务才是实际执行依据。批次只持有待提交清单、授权和原始回执。
type ecommerceBatchOps struct {
	Observe func(*model.EcommerceBatchItem) error
	Save    func(*model.EcommerceBatch, []model.EcommerceBatchItem) error
	Submit  func(*model.EcommerceBatch, int) error
}

func applyEcommerceBatchControl(row *model.EcommerceBatch, req EcommerceBatchControlRequest) ([]model.EcommerceBatchItem, error) {
	if req.Version < 1 || row.Version != req.Version {
		return nil, creationConflict("批次版本已变化，请刷新后重试")
	}
	if req.Action == "start" || req.Action == "approve" || req.Action == "retry_failed" {
		if req.MaxChargeMicrocredits == nil || *req.MaxChargeMicrocredits != row.AmountMicrocredits || *req.MaxChargeMicrocredits < 0 ||
			row.AmountMicrocredits > ecommerceBatchMaxAmount || row.UsedMicrocredits > row.AmountMicrocredits {
			return nil, creationConflict("缺少有效的批次授权或金额已变化，请重新确认报价")
		}
	}
	var changed []model.EcommerceBatchItem
	switch req.Action {
	case "start":
		if row.Status != "quoted" {
			return nil, creationConflict("此批次已经提交或需要重新询价")
		}
		row.Status, row.Message = "running", "已确认报价，等待提交"
	case "pause":
		if row.Status != "running" {
			return nil, creationConflict("仅执行中的批次可以暂停")
		}
		row.Status, row.Message = "paused", "已暂停后续提交，已提交任务继续执行"
	case "resume":
		if row.Status != "paused" {
			return nil, creationConflict("此批次未暂停")
		}
		row.Status, row.Message = "running", "正在核对原任务并继续"
	case "approve":
		if row.Status != "awaiting_approval" || !row.SampleFirst || row.Approved {
			return nil, creationConflict("当前没有待确认的样稿")
		}
		samples := 0
		for _, item := range row.Items {
			if !item.IsSample {
				continue
			}
			samples++
			if item.Status != "succeeded" || item.ResourceID == "" || item.TaskID == "" {
				return nil, creationConflict("仍有样稿未交付，请先检查样稿")
			}
		}
		if samples == 0 {
			return nil, creationConflict("缺少样稿，无法确认")
		}
		row.Status, row.Message, row.Approved = "running", "已确认样稿，继续提交剩余图片", true
	case "retry_failed":
		if row.Status != "failed" && row.Status != "partial" {
			return nil, creationConflict("请等待当前批次结束后重试失败项")
		}
		for i := range row.Items {
			item := &row.Items[i]
			if item.Status != "failed" {
				continue
			}
			// 保留原任务编号，派发时再次检查费用、恢复能力和原始图位。
			item.Status, item.Message = "pending", "已确认重试，等待核对原任务"
			changed = append(changed, *item)
		}
		if len(changed) == 0 {
			return nil, BadAuthRequest("没有可安全重试的失败项，请核对任务或先恢复保存")
		}
		row.Status, row.Message = "running", "仅重新提交已核清的失败图位"
	case "cancel":
		switch row.Status {
		case "quoted", "running", "awaiting_approval", "paused", "failed", "partial":
			row.Status, row.Message = "cancelling", "已停止新提交，正在核对已提交任务"
		default:
			return nil, creationConflict("此批次当前无法取消")
		}
	default:
		return nil, BadAuthRequest("未知的电商批次操作")
	}
	return changed, nil
}

// 已交付、在途及费用未决的任务按授权上限计入。可安全重做的失败项已核对退款。
func ecommerceBatchUsed(items []model.EcommerceBatchItem) int64 {
	var used int64
	for _, item := range items {
		if item.TaskID == "" || item.Status == "failed" || item.Status == "pending" || item.Status == "cancelled" {
			continue
		}
		if item.AmountMicrocredits < 0 || item.AmountMicrocredits > ecommerceBatchMaxAmount-used {
			return ecommerceBatchMaxAmount + 1
		}
		used += item.AmountMicrocredits
	}
	return used
}

func ecommerceBatchFits(row *model.EcommerceBatch, item *model.EcommerceBatchItem) bool {
	return row.AmountMicrocredits >= 0 && row.AmountMicrocredits <= ecommerceBatchMaxAmount && row.UsedMicrocredits >= 0 &&
		item.AmountMicrocredits >= 0 && item.AmountMicrocredits <= row.AmountMicrocredits-row.UsedMicrocredits
}

// 与任务、订单和商品方案在同一事务持久化；同项目其余明细只跟进本批次自己产生的修订。
func bindEcommerceBatchTask(row *model.EcommerceBatch, index int, taskID string) ([]model.EcommerceBatchItem, error) {
	if row.Status != "running" || index < 0 || index >= len(row.Items) || taskID == "" {
		return nil, repository.ErrEcommerceBatchConflict
	}
	item := &row.Items[index]
	if item.Status != "pending" || item.ResourceID != "" || (row.SampleFirst && !row.Approved && !item.IsSample) || !ecommerceBatchFits(row, item) {
		return nil, repository.ErrEcommerceBatchConflict
	}
	if item.TaskID != "" {
		var ids []string
		if item.TaskID == taskID || (item.HistoryJSON != "" && json.Unmarshal([]byte(item.HistoryJSON), &ids) != nil) {
			return nil, repository.ErrEcommerceBatchConflict
		}
		ids = append(ids, item.TaskID)
		raw, err := json.Marshal(ids)
		if err != nil {
			return nil, err
		}
		item.HistoryJSON = string(raw)
	}
	item.TaskID, item.Status, item.Message = taskID, "queued", "已入队"
	row.UsedMicrocredits += item.AmountMicrocredits
	row.Message = "制作中"
	changed := make([]model.EcommerceBatchItem, 0, 1)
	for i := range row.Items {
		if row.Items[i].ProjectID == item.ProjectID {
			row.Items[i].Revision++
			changed = append(changed, row.Items[i])
		}
	}
	return changed, nil
}

// 每轮先收集有限个在途回执，再提交空位允许的图位。即使服务重启，也不会重发持有回执的任务。
func advanceEcommerceBatch(row *model.EcommerceBatch, slots int, ops ecommerceBatchOps) error {
	if row.Status != "running" && row.Status != "cancelling" {
		return nil
	}
	if len(row.Items) == 0 || row.Concurrency < 1 || row.Concurrency > 4 {
		return BadAuthRequest("批次清单或并发配置无效")
	}
	cancelling := row.Status == "cancelling"
	waitingForSamples := row.SampleFirst && !row.Approved
	active, successes, samples, readySamples, pending := 0, 0, 0, 0, 0
	var candidates []int
	var changed []model.EcommerceBatchItem
	for i := range row.Items {
		item := &row.Items[i]
		previous := *item
		if item.Status == "queued" || item.Status == "running" {
			if item.TaskID == "" {
				return repository.ErrEcommerceBatchConflict
			}
			if err := ops.Observe(item); err != nil {
				return err
			}
		}
		if cancelling && item.Status == "pending" {
			item.Status, item.Message = "cancelled", "已取消后续提交"
		}
		if previous != *item {
			changed = append(changed, *item)
		}
		if item.IsSample {
			samples++
			if item.Status == "succeeded" && item.ResourceID != "" {
				readySamples++
			}
		}
		switch item.Status {
		case "queued", "running":
			active++
		case "succeeded":
			successes++
		case "pending":
			pending++
			if !waitingForSamples || item.IsSample {
				candidates = append(candidates, i)
			}
		}
	}
	previousStatus, previousMessage := row.Status, row.Message
	if len(changed) > 0 {
		row.UsedMicrocredits = ecommerceBatchUsed(row.Items)
	}
	switch {
	case cancelling && active == 0:
		row.Status, row.Message = "cancelled", "已取消后续制作，已生成的作品仍可查看"
	case cancelling || active > 0:
	case waitingForSamples && pending > 0 && samples > 0 && readySamples == samples:
		row.Status, row.Message = "awaiting_approval", "请检查各商品样稿，确认后再生成剩余图片"
	case len(candidates) == 0:
		switch {
		case successes == len(row.Items):
			row.Status, row.Message = "completed", "批次制作完成"
		case successes == 0:
			row.Status, row.Message = "failed", "尚无成功作品，请核对失败原因与账务"
		default:
			row.Status, row.Message = "partial", fmt.Sprintf("已完成 %d/%d 张，请核对未完成项", successes, len(row.Items))
		}
	}
	if len(changed) > 0 || previousStatus != row.Status || previousMessage != row.Message {
		if err := ops.Save(row, changed); err != nil {
			return err
		}
	}
	if row.Status != "running" {
		return nil
	}
	available := min(slots, row.Concurrency-active, len(candidates))
	for i := 0; i < available; i++ {
		index := candidates[i]
		item := &row.Items[index]
		if !ecommerceBatchFits(row, item) {
			row.Status, row.Message = "paused", "剩余预算不足，已停止新提交，请重新核价"
			return ops.Save(row, nil)
		}
		if err := ops.Submit(row, index); err != nil {
			if errors.Is(err, repository.ErrActiveTaskLimit) {
				return nil
			}
			return err
		}
		if row.Status != "running" {
			break
		}
	}
	return nil
}
