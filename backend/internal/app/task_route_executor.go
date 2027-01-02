package app

import (
	"context"
	"errors"
	"net/http"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// taskRouteExecutor 负责一次任务执行中的路由提交与失败切换策略。
// Provider 具体协议仍由 processTask 和各 provider 函数负责；这里仅管理“何时结束当前路由、何时允许换路由”。
type taskRouteExecutor struct {
	port taskRouteExecutionPort
}

type taskRouteExecutionPort interface {
	dispatchClaimedRoute(task *model.Task, attempt *model.RouteAttempt) error
	processTask(ctx context.Context, task model.Task) (map[string]interface{}, []map[string]interface{}, error)
	refreshTaskProviderState(task *model.Task) error
	finishTaskRouteAttempt(attempt *model.RouteAttempt, task *model.Task, taskErr error)
	nextRouteAttemptAfterFailure(task *model.Task, attempt *model.RouteAttempt, taskErr error) (*model.RouteAttempt, error)
	log(userID string, taskID string, level string, message string, payload string) error
}

// Pass an immutable identity to the provider hooks. In particular, do not
// retain the task pointer which the executor mutates on route failover.
type providerDispatchKey struct{}
type providerDispatch struct {
	task      model.Task
	attemptID string
}

func withProviderDispatch(ctx context.Context, task *model.Task, attempt *model.RouteAttempt) context.Context {
	ctx = withProviderSubmissionKey(ctx, attempt)
	if task == nil || attempt == nil || attempt.ID == "" {
		return ctx
	}
	identity := model.Task{
		ID: task.ID, UserID: task.UserID, RouteRun: task.RouteRun, RouteID: task.RouteID,
		LeaseOwner: task.LeaseOwner, BillingOrderID: task.BillingOrderID,
		Attempts: task.Attempts, ProviderRequestID: task.ProviderRequestID,
	}
	return context.WithValue(ctx, providerDispatchKey{}, &providerDispatch{task: identity, attemptID: attempt.ID})
}

func checkClaimedProviderCreate(req *http.Request, kind string) error {
	ctx := req.Context()
	dispatch, _ := ctx.Value(providerDispatchKey{}).(*providerDispatch)
	if dispatch == nil {
		return nil
	}
	if kind == "" {
		kind = providerRequestKind(req.Method, req.URL.Path)
	}
	if kind != "create" {
		return nil
	}
	// A synchronous response ID (e.g. text) is also stored as an accepted
	// receipt. An adapter without a resume operation must not buy it again.
	if dispatch.task.ProviderRequestID != "" {
		return routeDispatchUncertainError{"已受理的任务只允许查询原请求，请核对原订单"}
	}
	metadata, _ := ctx.Value(providerAnalyticsKey{}).(providerAnalyticsContext)
	if metadata.Service == nil || metadata.TaskID != dispatch.task.ID || metadata.UserID != dispatch.task.UserID || metadata.BillingOrderID != dispatch.task.BillingOrderID {
		return repository.ErrTaskLeaseLost
	}
	return metadata.Service.repo.WithContext(ctx).CheckProviderDispatch(&dispatch.task, dispatch.attemptID)
}

type taskRouteExecutionResult struct {
	result            map[string]interface{}
	canvasOps         []map[string]interface{}
	err               error
	providerSucceeded bool
}

func newTaskRouteExecutor(s *Service) *taskRouteExecutor {
	return &taskRouteExecutor{port: s}
}

func (s *Service) routeExecutor() *taskRouteExecutor {
	if s.taskRouteExecutor != nil {
		return s.taskRouteExecutor
	}
	// 部分单元测试直接构造 Service 字面量；延迟创建保持内部测试和工具兼容。
	return newTaskRouteExecutor(s)
}

func (e *taskRouteExecutor) execute(ctx context.Context, task *model.Task, attempt *model.RouteAttempt) (taskRouteExecutionResult, error) {
	var execution taskRouteExecutionResult
	for {
		if err := ctx.Err(); err != nil {
			execution.err = err
			break
		}
		if dispatchErr := e.port.dispatchClaimedRoute(task, attempt); dispatchErr != nil {
			execution.err = dispatchErr
			break
		}
		execution.result, execution.canvasOps, execution.err = e.port.processTask(withProviderDispatch(ctx, task, attempt), *task)
		if stateErr := e.port.refreshTaskProviderState(task); stateErr != nil {
			if execution.err != nil {
				return taskRouteExecutionResult{}, stateErr
			}
			// 上游已经成功返回结果。刷新任务状态失败不能让结果被丢弃，否则任务
			// 仍停留在 running，租约过期后会被再次领取并重复调用上游。记录告警后
			// 继续走结果落库（保存时仍由租约和状态条件保护）。
			_ = e.port.log(task.UserID, task.ID, "warn", "刷新任务上游状态失败，继续保存生成结果", stateErr.Error())
		}
		var deliveryFailure *mediaRecoveryError
		if errors.As(execution.err, &deliveryFailure) {
			// The provider succeeded. Delivery must never enter route failover.
			e.port.finishTaskRouteAttempt(attempt, task, nil)
			execution.providerSucceeded = true
			return execution, nil
		}
		e.port.finishTaskRouteAttempt(attempt, task, execution.err)
		if execution.err == nil {
			break
		}
		nextAttempt, routeErr := e.port.nextRouteAttemptAfterFailure(task, attempt, execution.err)
		if routeErr != nil {
			_ = e.port.log(task.UserID, task.ID, "warn", "备用路由不可用，保留原始失败", routeErr.Error())
			break
		}
		if nextAttempt == nil {
			break
		}
		// Route selection updates the persisted task in the service port. Keep the
		// in-memory task aligned as well because the next provider execution reads
		// its route from this object before it reaches the repository again.
		task.RouteID = nextAttempt.RouteID
		attempt = nextAttempt
		_ = e.port.log(task.UserID, task.ID, "warn", "上游未创建任务，切换备用能力路由", nextAttempt.RouteID)
	}
	execution.providerSucceeded = execution.err == nil
	return execution, nil
}
