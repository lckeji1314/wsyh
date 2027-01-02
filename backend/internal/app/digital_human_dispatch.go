package app

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"sync/atomic"

	"yingce/backend/internal/model"
)

// ApprovalID 由服务端在 enqueueVideoSeries 设置，外部任务请求不能自行指定。
const narrationTaskPrefix = "digital-human-series:"

func narrationCandidate(task *model.Task) bool {
	if task == nil || task.Type != "canvas_video" && task.Type != model.TaskTypeTimelineRender {
		return false
	}
	if strings.HasPrefix(task.ApprovalID, narrationTaskPrefix) {
		return true
	}
	if task.ApprovalID != "" || task.ProjectID != "" || !strings.Contains(task.InputJSON, "digital-human") {
		return false
	}
	// 旧版没有 ApprovalID。普通分句制作的 clientOperationId 是前端操作号，
	// 托管任务则为任务本身的编号，只有后者需要查询个人计划。
	var input struct {
		Metadata struct {
			Source      string `json:"source"`
			OperationID string `json:"clientOperationId"`
		} `json:"metadata"`
	}
	return json.Unmarshal([]byte(task.InputJSON), &input) == nil && input.Metadata.Source == "digital-human" &&
		(input.Metadata.OperationID == "" || input.Metadata.OperationID == task.ID)
}

func (s *Service) narrationForTask(task *model.Task) (*VideoSeriesView, error) {
	if !narrationCandidate(task) {
		return nil, nil
	}
	if id, ok := strings.CutPrefix(task.ApprovalID, narrationTaskPrefix); ok {
		view, err := s.GetVideoSeries(task.UserID, id)
		if err != nil {
			return nil, err
		}
		if view.Plan.Source != "digital-human" || view.Plan.Narration == nil || task.ProjectID != "" {
			return nil, Forbidden("此任务的数字人配音计划不可用")
		}
		return view, nil
	}
	rows, err := s.repo.DigitalHumanSeriesForTask(task.UserID, task.ID)
	if err != nil {
		return nil, err
	}
	for i := range rows {
		view, err := videoSeriesView(&rows[i])
		if err != nil {
			return nil, err
		}
		if view.Plan.Narration == nil {
			continue
		}
		if view.State.MergeTaskID == task.ID || slices.Contains(view.State.PreviousTaskIDs, task.ID) {
			return view, nil
		}
		for _, part := range view.State.Parts {
			if part.TaskID == task.ID {
				return view, nil
			}
		}
	}
	return nil, nil
}

func (s *Service) isNarrationTask(task *model.Task) (bool, error) {
	view, err := s.narrationForTask(task)
	return view != nil, err
}

// 已提交任务继续查回执和保存结果。暂停、部分失败只停止后续入队；
// 此前已入队的片段仍须持有有效授权，且不能使用其他段或其他线路的额度。
func (s *Service) authorizeNarrationDispatch(task *model.Task) error {
	if task == nil || task.Type != "canvas_video" || task.ProviderRequestID != "" || task.MediaRecoveryJSON != "" {
		return nil
	}
	view, err := s.narrationForTask(task)
	if err != nil || view == nil {
		return err
	}
	if view.State.ConsentWithdrawn || (view.Status != "running" && view.Status != "paused" && view.Status != "failed") {
		return Forbidden("数字人制作授权已撤回或本计划已停止")
	}
	if err := checkNarrationConsent(view.Plan.Narration); err != nil {
		return err
	}
	if err := checkNarrationBudget(view.Plan, &view.State); err != nil {
		return err
	}
	for _, part := range view.State.Parts {
		if task.ID == "" || part.TaskID != task.ID || part.Status != "running" {
			continue
		}
		var order *model.BillingOrder
		if task.BillingOrderID != "" {
			order, err = s.repo.BillingOrder(task.BillingOrderID)
			if err != nil {
				return err
			}
			if order.UserID != task.UserID || order.TaskID != task.ID ||
				(order.Status != model.BillingStatusReserved && order.Status != model.BillingStatusRunning) ||
				!order.ChargeLimitSet || order.ChargeLimitMicrocredits != part.AmountMicrocredits || order.AmountMicrocredits != part.AmountMicrocredits {
				return BadAuthRequest("配音片段的订单或授权金额已变化，请重新核价")
			}
		}
		if task.AuthorizedChargeMicrocredits != part.AmountMicrocredits || videoSeriesBinding(task, order) != part.ModelBinding {
			return BadAuthRequest("配音片段的模型线路或报价已变化，请重新核价")
		}
		if err := s.authorizeVideoSeries(task.UserID, view.Plan); err != nil {
			return err
		}
		return checkNarrationConsent(view.Plan.Narration)
	}
	return Forbidden("未找到本次配音片段的有效回执，请回到长视频记录核对")
}

type narrationDispatchKey struct{}

type narrationDispatchGuard struct {
	service *Service
	task    *model.Task
	created atomic.Bool
}

// worker 的首次核验与真正发送之间可能等待很久。取得渠道槽位后，对每次
// 参考素材上传、创建及协议内部重试再次核验。回执、轮询和下载不重新建单。
func checkNarrationOutbound(req *http.Request, kind string) error {
	guard, _ := req.Context().Value(narrationDispatchKey{}).(*narrationDispatchGuard)
	if guard == nil {
		return nil
	}
	if kind == "" {
		kind = providerRequestKind(req.Method, req.URL.Path)
	}
	if kind != "create" && kind != "upload" {
		return nil
	}
	if err := guard.service.authorizeNarrationDispatch(guard.task); err != nil {
		if guard.created.Load() {
			return routeDispatchUncertainError{"配音授权已失效，已停止重发，请核对先前请求的回执"}
		}
		return err
	}
	if kind == "create" {
		guard.created.Store(true)
	}
	return nil
}

func (s *Service) withNarrationDispatch(ctx context.Context, task *model.Task) context.Context {
	if !narrationCandidate(task) || task.Type != "canvas_video" || task.ProviderRequestID != "" {
		return ctx
	}
	return context.WithValue(ctx, narrationDispatchKey{}, &narrationDispatchGuard{service: s, task: task})
}
