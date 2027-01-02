package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// dramaSubmitRejected 是提交阶段的确定性业务拒绝：配置缺失、载荷损坏或超出模型上限等，
// 重试也不会成功。dispatch 只对这类错误把作业判为失败；其他提交错误视为瞬时故障，
// 保持排队等下一轮重试。
type dramaSubmitRejected struct{ message string }

func (e *dramaSubmitRejected) Error() string { return e.message }

func dramaReject(err error) error {
	var appErr *AppError
	if err == nil || dramaApprovalStopsDispatch(err) || errors.Is(err, repository.ErrDramaJobChanged) || errors.As(err, &appErr) && appErr.Retryable {
		return err
	}
	var rejected *dramaSubmitRejected
	if errors.As(err, &rejected) {
		return err
	}
	return &dramaSubmitRejected{message: err.Error()}
}

// dramaSubmitDeterministic 判断提交错误是否属于模型选择等确定性业务拒绝；可重试的限流错误不算。
func dramaSubmitDeterministic(err error) bool {
	var modelErr *ModelError
	if errors.As(err, &modelErr) {
		return true
	}
	var appErr *AppError
	if errors.As(err, &appErr) {
		return !appErr.Retryable
	}
	return false
}

// submit 在派发时构建任务请求；skip=true 表示目标已不再需要该工作。
func (r *dramaRun) submit(job *model.DramaJob) (*model.Task, bool, error) {
	reading, err := dramaJobSkillReading(job)
	if err != nil {
		return nil, false, dramaReject(err)
	}
	if reading != nil {
		if err := setDramaJobSkillReading(job, nil); err != nil {
			return nil, false, dramaReject(err)
		}
		if reading.PlanTaskID == "" {
			reading = nil
		}
	}
	switch job.Kind {
	case model.DramaJobBible:
		return r.submitBible(job, reading)
	case model.DramaJobPlan:
		return r.submitPlan(job, reading)
	case model.DramaJobScript:
		return r.submitScript(job, reading)
	case model.DramaJobCastImage:
		return r.submitCastImage(job)
	case model.DramaJobCastExtract:
		return r.submitCastExtract(job, reading)
	case model.DramaJobSegmentVideo:
		return r.submitSegmentVideo(job)
	case model.DramaJobSegmentPrompt:
		return r.submitSegmentPrompt(job, reading)
	}
	return nil, true, nil
}

func (r *dramaRun) metadata(job *model.DramaJob) map[string]any {
	return map[string]any{"source": "drama_production", "dramaJobId": job.ID, "domainProjectId": r.project.ID, "episodeId": job.EpisodeID, "shotId": job.ShotID}
}

func (r *dramaRun) createTaskWith(job *model.DramaJob, choice DramaModelChoice, capability string, operation string, prompt string, input map[string]any) (*model.Task, error) {
	if choice.Empty() {
		return nil, dramaReject(fmt.Errorf("没有可用的%s模型", map[string]string{"text": "文本", "image": "图片", "video": "视频"}[capability]))
	}
	config, _ := input["config"].(map[string]any)
	if config == nil {
		config = map[string]any{}
	}
	if choice.ChannelID != "" {
		config["channelId"], config["model"], config["channelModelKey"] = choice.ChannelID, choice.ModelKey, choice.ModelKey
	}
	input["config"], input["mode"], input["prompt"] = config, capability, prompt
	req := CreateTaskRequest{ProjectID: r.project.ID, Type: "canvas_" + capability, Operation: operation, Prompt: prompt, LogicalModelID: choice.LogicalModelID, Model: choice.ModelKey, Input: input}
	approvalID := ""
	// 已有任务产生的后续请求（如合规润色、结构修复）也不得越过时序核对。
	if job.Status == model.DramaJobRunning {
		if err := verifyDramaJobTimeline(r.s.repo, job); err != nil {
			return nil, err
		}
	}
	if grant := r.approval.forJob(r.production, job); grant != nil {
		if r.production.Status != model.DramaStatusRunning {
			return nil, repository.ErrDramaJobChanged
		}
		if !grant.allows(job) || (grant.retrying() && (job.Status != model.DramaJobQueued || capability != dramaDispatchPool(job.Kind))) {
			return nil, dramaReject(errors.New("网站审批未授权该工序或追加生成"))
		}
		if grant.retrying() {
			if reading, err := dramaJobSkillReading(job); err != nil || reading != nil {
				return nil, dramaReject(errors.New("技能选章和正文生成需要多次调用，请在短剧工坊确认后继续制作"))
			}
		}
		approvalID = grant.ID
	}
	task, err := r.s.submitDramaTask(r.project.UserID, req, job, approvalID)
	// 结果回写时也可能直接提交修复、精简等后续任务，额度不足时同样暂停。
	if dramaApprovalStopsDispatch(err) {
		r.production.Status, r.production.PauseReason = model.DramaStatusPaused, err.Error()
	}
	// 准入只说“指定的模型不存在”；作品里可能选了多个模型，点名是哪一个、去哪里改。
	var modelErr *ModelError
	if errors.As(err, &modelErr) && modelErr.ErrorCode == ErrCodeInvalidModelSelection {
		return nil, dramaModelUnavailable(capability, choice, "不可用（"+modelErr.Error()+"）")
	}
	return task, err
}

func (s *Service) submitDramaTask(userID string, req CreateTaskRequest, job *model.DramaJob, approvalID string) (*model.Task, error) {
	if s.dramaTaskHook != nil && approvalID == "" {
		task, err := s.dramaTaskHook(userID, req, nil)
		if err == nil && job.Status == model.DramaJobRunning {
			err = s.repo.Transaction(func(repo *repository.Repository) error {
				return bindDramaRunningTask(repo, job, task.ID)
			})
		}
		return task, err
	}
	prepare := &creationTaskPreparation{}
	req.creationPrepare = prepare
	task, err := s.CreateTask(userID, req)
	if err != nil {
		return nil, err
	}
	var input map[string]any
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		return nil, err
	}
	if err := s.protectTaskSecrets(input); err != nil {
		return nil, err
	}
	encoded, err := json.Marshal(input)
	if err != nil {
		return nil, err
	}
	task.InputJSON = string(encoded)
	task.ApprovalID = approvalID
	return s.persistDramaTask(job, task, prepare.Order)
}

func (s *Service) persistDramaTask(job *model.DramaJob, task *model.Task, order *model.BillingOrder) (*model.Task, error) {
	policy, err := s.RuntimePolicy()
	if err != nil {
		return nil, err
	}
	if order != nil {
		task.BillingOrderID = order.ID
	}
	// 任务与计费预留、作业绑定在同一事务中提交，提交前不会唤醒 dispatcher。绑定只在作业仍是派发前
	// 读到的状态时生效；期间被取消或重试则整笔回滚，不留下已扣费却没人认领的任务。
	var priceChanged bool
	err = func() error {
		s.storageMu.Lock()
		defer s.storageMu.Unlock()
		return s.repo.Transaction(func(repo *repository.Repository) error {
			if err := checkDramaTaskApproval(repo, job, task, order); err != nil {
				if errors.Is(err, errDramaPriceChanged) {
					// 仅提交待确认的报价，禁止落单、预留积分及绑定任务。
					if validErr := repo.CheckDramaPriceJob(job); validErr != nil {
						return validErr
					}
					priceChanged = true
					return nil
				}
				return err
			}
			if strings.HasPrefix(task.ApprovalID, "agdr-") {
				if err := bindRequiredProductionTask(repo, task, order, "drama", task.ApprovalID); err != nil {
					return errors.Join(errDramaApprovalChanged, err)
				}
			}
			if err := createTaskWithStorageQuotaRepository(repo, task, order, policy); err != nil {
				return err
			}
			return bindDramaRunningTask(repo, job, task.ID)
		})
	}()
	if err == nil && priceChanged {
		return nil, errDramaPriceChanged
	}
	if errors.Is(err, repository.ErrActiveTaskLimit) {
		return nil, BadAuthRequest(fmt.Sprintf("同时排队或运行的任务最多 %d 个，请等待已有任务完成", policy.Task.ActiveTaskLimit))
	}
	if errors.Is(err, repository.ErrInsufficientCredits) {
		return nil, BadAuthRequest("积分不足，请先使用兑换码充值")
	}
	if errors.Is(err, repository.ErrLogicalModelUnavailable) {
		return nil, BadAuthRequest("所选模型已停用、归档或配置已更新，请重新选择")
	}
	if err != nil {
		return nil, err
	}
	s.recordActivity(task.UserID, "task", 1)
	_ = s.log(task.UserID, task.ID, "info", "短剧任务已进入队列并绑定作业", "")
	s.wakeTaskDispatcher()
	return taskForOutput(*task), nil
}

var errDramaSlotChanged = fmt.Errorf("作业目标已变化：%w", repository.ErrDramaJobChanged)

func bindDramaRunningTask(repo *repository.Repository, job *model.DramaJob, taskID string) error {
	if err := bindDramaPreflight(repo, job, taskID); err != nil {
		return err
	}
	bound := *job
	bound.Preflight = nil
	bound.NextRetryAt, bound.Error = nil, ""
	bound.Status, bound.TaskID, bound.CostMicrocredits = model.DramaJobRunning, taskID, 0
	if bound.StartedAt == nil {
		now := time.Now()
		bound.StartedAt = &now
	}
	if job.Kind == model.DramaJobSegmentPrompt || job.Kind == model.DramaJobSegmentVideo || job.Kind == model.DramaJobCastImage {
		var payload dramaRevisionPayload
		if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
			return fmt.Errorf("读取生成任务版本失败：%w", err)
		}
		var updated bool
		var err error
		if job.Kind == model.DramaJobCastImage {
			allowed := []string{"", model.DramaMediaDraft, model.DramaMediaQueued}
			if job.Status == model.DramaJobRunning {
				allowed = []string{model.DramaMediaRunning}
			}
			updated, err = repo.UpdateDramaCastImage(job.ProjectID, job.CastID, payload.Revision, allowed, map[string]any{"image_status": model.DramaMediaRunning})
		} else {
			field := "video_status"
			if job.Kind == model.DramaJobSegmentPrompt {
				field = "prompt_status"
			}
			updated, err = repo.UpdateDramaSegmentRevision(job.ShotID, payload.Revision, map[string]any{field: model.DramaMediaRunning})
		}
		if err != nil {
			return err
		}
		if !updated {
			return errDramaSlotChanged
		}
	}
	if err := repo.BindDramaJobTask(&bound, job.Status, job.TaskID); err != nil {
		return err
	}
	*job = bound
	return nil
}
