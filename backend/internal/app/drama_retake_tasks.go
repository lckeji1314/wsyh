package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"gorm.io/gorm"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// 仅准备任务。沿用平台视频模型准入与账单上限，不使用别的业务的审批或续拍授权。
func (s *Service) prepareRetakeGeneration(row *model.DramaRetake, p retakePlan, text string) (*model.Task, *model.BillingOrder, string, error) {
	prompt := fmt.Sprintf("以原片首尾参考帧为衔接依据，保持人物身份、服饰、视线、机位、光照和运动方向。主要修复动作安排在 %.3f 至 %.3f 秒，其余时间用于衔接。\n%s", float64(row.PatchFromMs)/1000, float64(row.PatchFromMs+row.ToMs-row.FromMs)/1000, strings.TrimSpace(text))
	if err := validateCreationContent([]any{prompt}); err != nil {
		return nil, nil, "", err
	}
	refs, err := s.retakeReferences(row, p.lastMs)
	if err != nil {
		return nil, nil, "", err
	}
	config := map[string]any{"videoSeconds": itoa(p.quote.GenerateSeconds), "videoGenerateAudio": "false"}
	p.screen.apply(config)
	if p.choice.ChannelID != "" {
		config["channelId"], config["model"], config["channelModelKey"] = p.choice.ChannelID, p.choice.ModelKey, p.choice.ModelKey
	}
	metadata := map[string]any{"source": "drama-retake", "dramaRetakeId": row.ID, "segmentId": row.SegmentID, "episodeId": row.EpisodeID}
	refs.bind(metadata, p.mode)
	input := map[string]any{"mode": "video", "config": config, "metadata": metadata, "prompt": prompt}
	refs.apply(input)
	taskID := newID()
	prep := &creationTaskPreparation{}
	task, err := s.CreateTask(row.UserID, CreateTaskRequest{
		ProjectID: row.ProjectID, Type: "canvas_video", Operation: p.mode.operation, Prompt: prompt,
		Model: p.choice.ModelKey, LogicalModelID: p.choice.LogicalModelID, Input: input, creationPrepare: prep,
		admission: &taskAdmission{ID: taskID, MaxCharge: row.CostMicrocredits},
	})
	if err != nil {
		return nil, nil, "", err
	}
	order := prep.Order
	if order == nil || order.ID == "" || order.UserID != row.UserID || order.Capability != "video" || order.TaskID != taskID || order.BillingMode != p.billingMode || order.AmountMicrocredits != row.CostMicrocredits || !order.ChargeLimitSet || order.ChargeLimitMicrocredits != row.CostMicrocredits {
		return nil, nil, "", creationConflict("补拍订单与授权费用不一致，请重新核价")
	}
	task.BillingOrderID = order.ID
	// 项目内直接发起的补拍也必须经过公共预留函数的作品余额和冻结费用校验。
	task.DramaBillingProjectID = &row.ProjectID
	var resolved map[string]any
	if err = json.Unmarshal([]byte(task.InputJSON), &resolved); err != nil {
		return nil, nil, "", err
	}
	if err = validateCloudAgentResolvedMediaOptions(config, resolved); err != nil {
		return nil, nil, "", err
	}
	actual, err := s.seriesPartProfile(row.UserID, "", resolved)
	if err != nil {
		return nil, nil, "", err
	}
	mode, err := refs.mode(actual, false)
	if err != nil || mode != p.mode || task.Operation != p.mode.operation || actual.providerID == "haryai-video" && p.screen.Size != "adaptive" {
		return nil, nil, "", creationConflict("实际视频线路不支持当前边界参考，请重新核价")
	}
	if err = s.protectTaskSecrets(resolved); err != nil {
		return nil, nil, "", err
	}
	raw, err := json.Marshal(resolved)
	if err != nil {
		return nil, nil, "", err
	}
	task.InputJSON = string(raw)
	channel, _ := resolved["config"].(map[string]any)
	sig, err := s.repo.CreationPriceSignature(task, stringValue(channel["channelId"]), stringValue(channel["model"]))
	if err != nil {
		return nil, nil, "", err
	}
	return task, order, sig, nil
}

const dramaRetakeRenderOperation = "drama_retake_render"

func (s *Service) prepareRetakeRender(row *model.DramaRetake) (*model.Task, error) {
	if row.PatchResourceID == "" || row.SourceResourceID == "" || row.PatchFromMs < 0 || row.FromMs < 0 || row.ToMs <= row.FromMs || row.ToMs > row.SourceDurationMs {
		return nil, BadAuthRequest("补片或合成区间无效")
	}
	task, err := s.CreateTimelineRenderTask(row.UserID, TimelineRenderCreateRequest{ProjectID: row.ProjectID, Timeline: retakeTimeline(row), prepareOnly: true})
	if err != nil {
		return nil, err
	}
	task.Operation = dramaRetakeRenderOperation
	task.Prompt = fmt.Sprintf("剧情段局部补拍 · %.3f–%.3f 秒", float64(row.FromMs)/1000, float64(row.ToMs)/1000)
	return task, nil
}

func (s *Service) persistRetakeTask(row *model.DramaRetake, task *model.Task, order *model.BillingOrder, signature string, bind func(*repository.Repository) error) error {
	if task == nil || task.ID == "" || task.UserID != row.UserID || task.ProjectID != row.ProjectID || task.Status != model.TaskStatusQueued || (task.Type == model.TaskTypeTimelineRender && order != nil) || (task.Type == "canvas_video" && (order == nil || signature == "")) {
		return BadAuthRequest("补拍任务的归属或计费信息无效")
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		return err
	}
	s.storageMu.Lock()
	err = s.repo.Transaction(func(tx *repository.Repository) error {
		if err := tx.LockDramaRender(row.UserID, row.ProjectID, row.EpisodeID); err != nil {
			return dramaLookupError(err)
		}
		if _, err := tx.LockDramaRetakeSource(row); errors.Is(err, gorm.ErrRecordNotFound) {
			return dramaSegmentChangedError()
		} else if err != nil {
			return err
		}
		for _, id := range []string{row.SourceResourceID, row.PatchResourceID} {
			if id == "" {
				continue
			}
			media, err := tx.ResourceForUser(row.UserID, id)
			if err != nil {
				return dramaLookupError(err)
			}
			if media.Status != model.ResourceStatusReady || media.Kind != "video" {
				return BadAuthRequest("补拍素材已失效")
			}
		}
		if err := bind(tx); err != nil {
			return err
		}
		if err := requireStoredFileCapacityWhileLocked(tx, row.UserID, task.Type, policy); err != nil {
			return err
		}
		if order != nil {
			if err := checkCreationPriceSignature(tx, task, signature); err != nil {
				return err
			}
		}
		if order != nil && strings.HasPrefix(row.OperationID, "agret-") {
			if err := bindRequiredProductionTask(tx, task, order, "rework", row.OperationID); err != nil {
				return err
			}
		}
		return createTaskWithStorageQuotaRepository(tx, task, order, policy)
	})
	s.storageMu.Unlock()
	if err != nil {
		if errors.Is(err, repository.ErrInsufficientCredits) {
			return BadAuthRequest("积分不足，请重新核价")
		}
		if errors.Is(err, repository.ErrActiveTaskLimit) && task.Type == "canvas_video" {
			return BadAuthRequest("已达到同时运行的任务上限，请稍后再试")
		}
		return err
	}
	s.recordActivity(row.UserID, "task", 1)
	s.wakeTaskDispatcher()
	return nil
}
