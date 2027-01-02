package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"

	"gorm.io/gorm"
)

// 用户操作只写自己负责的列：业务意图（文本、锁定、审阅）和把槽位重置为待生成。
// 调度循环的结果写入带状态条件，因此两边并发时以用户最新意图为准。

func (s *Service) UpdateDramaSettings(userID string, projectID string, req UpdateDramaSettingsRequest) (DramaSummary, error) {
	_, productionRow, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return DramaSummary{}, err
	}
	fields := map[string]any{}
	if req.ExpectedRevision != nil && productionRow.Revision != *req.ExpectedRevision {
		return DramaSummary{}, dramaSettingsConflict()
	}
	if req.Settings != nil {
		next, err := s.prepareDramaSettings(userID, productionRow, *req.Settings)
		if err != nil {
			return DramaSummary{}, err
		}
		// 审批不属于可编辑的制作参数。旧页面即使未带版本，也不能覆盖并发开工写入的额度。
		fields["settings_json"] = encodeDramaSettings(next)
		// 用户改用其他制作参数后，旧报价不再可确认。保留原先已批准的费率；
		// 新参数首次需要更高费率或未报价的模型时，派发前重新暂停。
		if productionRow.Status != model.DramaStatusRunning && fields["settings_json"] != productionRow.SettingsJSON {
			snapshot, e := readDramaPriceSnapshot(productionRow.PriceSnapshotJSON)
			if e != nil {
				return DramaSummary{}, e
			}
			if snapshot.Pending != nil {
				stored, e := readStoredDramaSettings(productionRow.SettingsJSON)
				if e != nil {
					return DramaSummary{}, e
				}
				if stored.Approval == nil {
					snapshot.Pending = nil
					fields["price_snapshot_json"] = snapshot.encode()
					if productionRow.PauseReason == errDramaPriceChanged.Error() {
						fields["pause_reason"] = ""
					}
				}
			}
		}
		req.ExpectedRevision = &productionRow.Revision
	}
	if req.BudgetMicrocredits != nil {
		budget := *req.BudgetMicrocredits
		if budget < 0 {
			return DramaSummary{}, BadAuthRequest("预算不能为负数")
		}
		fields["budget_microcredits"] = budget
		if productionRow.PauseReason == dramaBudgetPauseReason {
			spent, err := s.dramaTotalSpent(productionRow)
			if err != nil {
				return DramaSummary{}, err
			}
			if budget == 0 || spent < budget {
				fields["pause_reason"] = ""
			}
		}
	}
	if len(fields) > 0 {
		if req.ExpectedRevision != nil {
			applied, err := s.repo.UpdateDramaSettingsIfRevision(userID, projectID, *req.ExpectedRevision, fields)
			if err != nil {
				return DramaSummary{}, err
			}
			if !applied {
				return DramaSummary{}, dramaSettingsConflict()
			}
		} else if err := s.repo.UpdateDramaProduction(productionRow.ProjectID, fields); err != nil {
			return DramaSummary{}, err
		}
	}
	return s.DramaSummary(userID, projectID)
}

func dramaSettingsConflict() error {
	return &AppError{Status: 409, Code: 409, Reason: "drama_settings_revision_conflict", Message: "作品设置已变化，请重新读取后再保存"}
}

func (s *Service) prepareDramaSettings(userID string, row *model.DramaProduction, settings DramaSettings) (DramaSettings, error) {
	if err := settings.validateBatchOptions(); err != nil {
		return DramaSettings{}, err
	}
	current, next := parseDramaSettings(row.SettingsJSON), settings.normalized()
	if next.SoundMode == "" {
		next.SoundMode = current.SoundMode
	}
	if next.NovelDialogueMode != production.NovelDialogueVerbatim && next.NovelDialogueMode != production.NovelDialogueAdapted {
		return next, BadAuthRequest("小说对白模式仅支持原文摘句或有出处的口语化改编")
	}
	if err := next.TextThinking.validate(); err != nil {
		return next, err
	}
	if !production.ValidAspectRatio(next.AspectRatio) {
		return next, BadAuthRequest("不支持的画幅：" + next.AspectRatio)
	}
	if problem := production.ValidateAssetPrompts(next.Assets); problem != "" {
		return next, BadAuthRequest(problem)
	}
	if err := s.validateDramaSkills(userID, next); err != nil {
		return next, err
	}
	if err := s.validateDramaModelOverrides(userID, next.Models); err != nil {
		return next, err
	}
	if row.Stage != model.DramaStageBible && next.AspectRatio != current.AspectRatio {
		return next, BadAuthRequest("制作开始后不能修改画幅")
	}
	if next.EpisodeMode != current.EpisodeMode || next.ChaptersPerEpisode != current.ChaptersPerEpisode {
		if row.PlanDone {
			return next, BadAuthRequest("已完成分集，不能再修改分集方式；之后可在制作台逐集追加新的一集")
		}
		if next.EpisodeMode == "" {
			next.EpisodeMode, next.ChaptersPerEpisode = current.EpisodeMode, current.ChaptersPerEpisode
		}
	}
	models, err := s.resolveDramaModels(userID, next)
	if err != nil {
		return next, err
	}
	if err := s.validateDramaImageSettings(models, next.Assets); err != nil {
		return next, err
	}
	next.Models = models
	return next, s.validateDramaVideoSettings(next)
}

func (s *Service) SetDramaRunning(userID string, projectID string, running bool) (DramaSummary, error) {
	_, productionRow, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return DramaSummary{}, err
	}
	if running {
		if err := s.resumeDrama(productionRow); err != nil {
			return DramaSummary{}, err
		}
	} else if productionRow.Status == model.DramaStatusRunning {
		if err := s.repo.UpdateDramaProduction(productionRow.ProjectID, map[string]any{"status": model.DramaStatusPaused}); err != nil {
			return DramaSummary{}, err
		}
	}
	s.wakeDramaScheduler()
	return s.DramaSummary(userID, projectID)
}

func (s *Service) startApprovedDrama(userID, projectID, operationID string, cap int64, expectedRevision int64, expectedSnapshot string, quote ...DramaEstimate) (DramaSummary, error) {
	if _, err := s.activateApprovedDrama(userID, projectID, operationID, "", cap, expectedRevision, expectedSnapshot, quote...); err != nil {
		return DramaSummary{}, err
	}
	return s.DramaSummary(userID, projectID)
}

func (s *Service) retryApprovedDrama(userID, projectID, operationID, scope string, cap int64, expectedRevision int64, expectedSnapshot string, quote ...DramaEstimate) (any, error) {
	if scope != "images" && scope != "videos" && scope != "all" {
		return nil, BadAuthRequest("未知的失败重试范围")
	}
	return s.activateApprovedDrama(userID, projectID, operationID, scope, cap, expectedRevision, expectedSnapshot, quote...)
}

func (s *Service) lockApprovedDramaWork(tx *repository.Repository, userID, operationID, projectID, tool, scope string, cap int64) (*model.MCPWorkAction, error) {
	work, err := tx.MCPWorkAction(userID, operationID)
	if err != nil {
		return nil, err
	}
	if err := s.lockWorkSource(tx, work); err != nil {
		return nil, err
	}
	work, err = tx.LockMCPWorkAction(userID, operationID)
	if err != nil {
		return nil, err
	}
	if work.Status != "executing" || work.ToolName != tool || work.TargetID != projectID || work.Fingerprint == "" || work.CapMicrocredits != cap || cap <= 0 || !work.ExpiresAt.After(time.Now()) {
		return nil, Forbidden("短剧工作单尚未获准执行或审批已失效")
	}
	args, err := workArguments(work)
	if err != nil {
		return nil, err
	}
	if tool == "drama_retry" && firstNonEmpty(strings.TrimSpace(stringValue(args["scope"])), "all") != scope {
		return nil, Forbidden("短剧重试范围与审批不一致")
	}
	return work, nil
}

// 先取得与调度器相同的租约，在事务中再次确认所有者、制作状态、内容快照与预算。
// 重试只重新绑定本轮批准的失败作业，不调用会恢复整部作品的网页重试流程。
func (s *Service) activateApprovedDrama(userID, projectID, operationID, scope string, cap int64, expectedRevision int64, expectedSnapshot string, quote ...DramaEstimate) (map[string]any, error) {
	return s.activateDramaGrant(userID, projectID, operationID, scope, cap, expectedRevision, expectedSnapshot, nil, quote...)
}

func (s *Service) activateDramaGrant(userID, projectID, operationID, scope string, cap int64, expectedRevision int64, expectedSnapshot string, director *directorStart, quote ...DramaEstimate) (map[string]any, error) {
	project, p, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, err
	}
	if project.Status != model.ProjectStatusActive || p.Revision != expectedRevision || expectedSnapshot == "" {
		return nil, dramaSettingsConflict()
	}
	settings, err := parseDramaSettingsStrict(p.SettingsJSON)
	if err != nil {
		return nil, err
	}
	models, err := s.resolveDramaModels(userID, settings)
	if err != nil {
		return nil, err
	}
	if missing := missingDramaCapabilities(models); len(missing) > 0 {
		return nil, BadAuthRequest("还没有可用的" + strings.Join(missing, "、") + "模型")
	}
	settings.Models = models
	unlock, err := s.lockDramaSchedule(project.ID)
	if err != nil {
		return nil, err
	}
	defer unlock()
	var result map[string]any
	err = s.repo.Transaction(func(tx *repository.Repository) error {
		tool := "drama_start"
		if scope != "" {
			tool = "drama_retry"
		}
		var work *model.MCPWorkAction
		if director == nil {
			w, err := s.lockApprovedDramaWork(tx, userID, operationID, project.ID, tool, scope, cap)
			if err != nil {
				return err
			}
			work = w
		} else if scope != "" || !director.scope.valid() || director.models != models || len(quote) != 1 || director.action.ProjectID != projectID || director.action.UserID != userID || director.action.Action != "start" || director.action.ProductionID != director.scope.ProductionID {
			return dramaSettingsConflict()
		}
		row, err := tx.DramaBillingProductionForUpdate(userID, project.ID)
		if err != nil {
			return err
		}
		if row.Revision != expectedRevision || row.SettingsJSON != p.SettingsJSON ||
			(row.Status != model.DramaStatusPaused && row.Status != model.DramaStatusCompleted && (scope != "" || row.Status != model.DramaStatusDraft)) {
			return dramaSettingsConflict()
		}
		snapshot, err := mcpDramaSnapshot(tx, userID, project.ID)
		if err != nil {
			return err
		}
		if snapshot != expectedSnapshot {
			return NewAppError(409, "短剧内容或任务状态已变化，请重新申请审批")
		}
		usage, err := tx.DramaApprovalUsage(userID, project.ID, operationID, "")
		if err != nil {
			return err
		}
		grant, err := newDramaApproval(operationID, cap, row.BudgetMicrocredits, usage.ProjectMicrocredits)
		if err != nil {
			return err
		}
		if director != nil {
			if err := checkProductionReworkWrite(director.ctx, tx, director.action); err != nil {
				return err
			}
			if err := bindProductionJob(tx, director.action, operationID); err != nil {
				return err
			}
			grant.Director = &director.scope
		}
		fields := map[string]any{"status": model.DramaStatusRunning, "pause_reason": "", "draft_json": ""}
		// 仅采用本次已按工作单指纹复核的报价，旧批准与待确认费率不跨操作复用。
		if len(quote) == 1 {
			fields["price_snapshot_json"] = quote[0].priceSnapshot()
		}
		if scope != "" {
			result, err = s.queueApprovedDramaRetries(tx, row, scope, grant, settings.Models)
			if err != nil {
				return err
			}
		} else if row.Status == model.DramaStatusCompleted {
			row.Stage = model.DramaStageProduce
			fields["stage"] = row.Stage
		}
		stored := storedDramaSettings{DramaSettings: settings, Approval: grant}
		fields["settings_json"], err = stored.encode()
		if err != nil {
			return err
		}
		if err := tx.UpdateDramaProduction(project.ID, fields); err != nil {
			return err
		}
		row.Status = model.DramaStatusRunning
		if scope == "" {
			result = dramaWorkResult(project, row)
		} else {
			result["projectId"], result["status"], result["stage"] = project.ID, row.Status, row.Stage
		}
		if director != nil {
			return nil
		}
		return persistDramaWorkReceipt(tx, work, result)
	})
	if err != nil {
		return nil, err
	}
	if scope != "" {
		s.wakeTaskDispatcher()
	}
	s.wakeDramaScheduler()
	return result, nil
}

// 先在事务外解析模型，避免外部查询占用作品锁。审批和恢复运行共用同一套准入条件。
func (s *Service) prepareDramaResume(productionRow *model.DramaProduction) (map[string]any, error) {
	if productionRow.Status == model.DramaStatusDraft {
		return nil, BadAuthRequest("请在草稿中确认制作参数和预算后开工")
	}
	snapshot, err := readDramaPriceSnapshot(productionRow.PriceSnapshotJSON)
	if err != nil {
		return nil, err
	}
	if snapshot.Pending != nil {
		return nil, NewAppError(409, errDramaPriceChanged.Error())
	}
	settings := parseDramaSettings(productionRow.SettingsJSON)
	models, err := s.resolveDramaModels(productionRow.UserID, settings)
	if err != nil {
		return nil, err
	}
	if missing := missingDramaCapabilities(models); len(missing) > 0 {
		return nil, BadAuthRequest("还没有可用的" + strings.Join(missing, "、") + "模型")
	}
	if exhausted, err := s.dramaBudgetExhausted(productionRow); err != nil {
		return nil, err
	} else if exhausted {
		return nil, BadAuthRequest("已达到预算上限（含画布精修花费），请先提高预算")
	}
	settings.Models = models
	// 开工后草稿表单不再使用，清掉避免长期保存第二份原文。
	fields := map[string]any{"status": model.DramaStatusRunning, "pause_reason": "", "settings_json": encodeDramaSettings(settings), "draft_json": ""}
	if productionRow.Status == model.DramaStatusCompleted {
		fields["stage"] = model.DramaStageProduce
	}
	return fields, nil
}

// resumeDrama 校验模型与预算后恢复作品的自动调度。
func (s *Service) resumeDrama(productionRow *model.DramaProduction) error {
	fields, err := s.prepareDramaResume(productionRow)
	if err != nil {
		return err
	}
	// 用户主动恢复暂停中的作品时开启普通网页制作。重复点击运行中的作品或过期请求
	// 不能在后台抹掉刚刚写入的外部授权。
	if err := s.repo.Transaction(func(tx *repository.Repository) error {
		locked, err := tx.DramaBillingProductionForUpdate(productionRow.UserID, productionRow.ProjectID)
		if err != nil {
			return err
		}
		if locked.SettingsJSON != productionRow.SettingsJSON || locked.PriceSnapshotJSON != productionRow.PriceSnapshotJSON {
			return dramaSettingsConflict()
		}
		if locked.Status == model.DramaStatusRunning && strings.Contains(locked.SettingsJSON, `"_externalApproval"`) {
			delete(fields, "settings_json")
		}
		return tx.UpdateDramaProduction(productionRow.ProjectID, fields)
	}); err != nil {
		return err
	}
	productionRow.Status, productionRow.PauseReason = model.DramaStatusRunning, ""
	return nil
}

// reopenDrama 在用户修改已完成内容后让调度循环重新接手；只改内容不代表要开始花钱，暂停中的制作保持暂停。
func (s *Service) reopenDrama(productionRow *model.DramaProduction) error {
	if productionRow.Status == model.DramaStatusCompleted {
		if err := s.repo.UpdateDramaProduction(productionRow.ProjectID, map[string]any{"status": model.DramaStatusRunning, "stage": model.DramaStageProduce}); err != nil {
			return err
		}
	}
	s.wakeDramaScheduler()
	return nil
}

// requestDramaWork 用于用户显式要求产出的操作（重新改编、生成、重试、放行、确认）：
// 暂停或已完成的制作直接恢复运行，否则请求只会写进状态而没有调度循环接手。
func (s *Service) requestDramaWork(productionRow *model.DramaProduction) error {
	if productionRow.Status == model.DramaStatusPaused || productionRow.Status == model.DramaStatusCompleted {
		if err := s.resumeDrama(productionRow); err != nil {
			return err
		}
	}
	s.wakeDramaScheduler()
	return nil
}

var dramaStageOrder = map[string]int{model.DramaEpisodeQueued: 0, model.DramaEpisodeScript: 1, model.DramaEpisodePrompts: 2, model.DramaEpisodeReview: 3, model.DramaEpisodeVideo: 4, model.DramaEpisodeRender: 5, model.DramaEpisodeDone: 6}

// episodeRewind 累积一次用户操作对多集的影响，最后统一写回并递增各集版本。
type episodeRewind struct {
	s        *Service
	project  string
	episodes map[string]*model.DramaEpisode
	targets  map[string]string
}

func (s *Service) newEpisodeRewind(projectID string) *episodeRewind {
	return &episodeRewind{s: s, project: projectID, episodes: map[string]*model.DramaEpisode{}, targets: map[string]string{}}
}

func (e *episodeRewind) to(episodeID string, stage string) error {
	if _, ok := e.episodes[episodeID]; !ok {
		episode, err := e.s.repo.DramaEpisode(e.project, episodeID)
		if err != nil {
			return err
		}
		e.episodes[episodeID] = episode
	}
	if current, ok := e.targets[episodeID]; !ok || dramaStageOrder[stage] < dramaStageOrder[current] {
		e.targets[episodeID] = stage
	}
	return nil
}

// commit 把集阶段回退到受影响的最早阶段；已有成片保留但标记过期。
func (e *episodeRewind) commit() error {
	for id, episode := range e.episodes {
		// 批量更新设定已标记相关视频，待选稿仍要沿用脚本任务登记的集版本。
		if episode.RewriteReviewRequired && episode.Stage == model.DramaEpisodeScript {
			if episode.FinalResourceID != "" {
				if err := e.s.repo.UpdateDramaEpisodeMeta(id, map[string]any{"final_stale": true}); err != nil {
					return err
				}
			}
			continue
		}
		target := e.targets[id]
		fields := map[string]any{"error": ""}
		if dramaStageOrder[episode.Stage] > dramaStageOrder[target] {
			fields["stage"] = target
		}
		if episode.FinalResourceID != "" {
			fields["final_stale"] = true
		}
		if err := e.s.repo.UpdateDramaEpisodeUser(id, fields); err != nil {
			return err
		}
	}
	return nil
}

type ApproveDramaEpisodeRequest struct {
	UseExistingPrompts bool   `json:"useExistingPrompts"`
	Revision           *int64 `json:"revision"`
	StoryboardDecision string `json:"storyboardDecision"`
	FinalResourceID    string `json:"finalResourceId"`
	ReviewSnapshot     string `json:"reviewSnapshot"`
}

func (s *Service) ApproveDramaEpisode(userID, projectID, episodeID string, req ApproveDramaEpisodeRequest) (DramaEpisodeDetail, error) {
	project, p, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return DramaEpisodeDetail{}, err
	}
	episode, err := s.repo.DramaEpisode(project.ID, episodeID)
	if err != nil {
		return DramaEpisodeDetail{}, err
	}
	if req.Revision == nil || *req.Revision < 0 {
		return DramaEpisodeDetail{}, BadAuthRequest("请提供审阅时的分集版本")
	}
	if *req.Revision != episode.Revision {
		return DramaEpisodeDetail{}, NewAppError(409, "本集已变化，请刷新后重新确认")
	}
	if req.StoryboardDecision != "" {
		if req.UseExistingPrompts || (req.StoryboardDecision != "accept" && req.StoryboardDecision != "discard") {
			return DramaEpisodeDetail{}, BadAuthRequest("请选择采用新分镜或保留原分镜，并提供本集当前版本")
		}
		if err := s.decideDramaStoryboard(project, p, episode, *req.Revision, req.StoryboardDecision == "accept"); err != nil {
			return DramaEpisodeDetail{}, err
		}
		s.wakeDramaScheduler()
		return s.DramaEpisodeDetail(userID, projectID, episodeID)
	}
	if req.UseExistingPrompts && !episode.RewriteReviewRequired {
		return DramaEpisodeDetail{}, BadAuthRequest("本集当前无需处理重写失败")
	}
	if episode.HistoryMediaHeld && episode.Approved && !episode.RewriteReviewRequired {
		return DramaEpisodeDetail{}, NewAppError(409, "恢复稿已确认，请直接选择要重做的剧情段")
	}
	if episode.RewriteReviewRequired || episode.HistoryMediaHeld {
		if req.ReviewSnapshot != "" || req.FinalResourceID != "" {
			return DramaEpisodeDetail{}, dramaReviewConflict()
		}
		if err := s.approveEpisodeRewrite(episode, req); err != nil {
			return DramaEpisodeDetail{}, err
		}
		s.wakeDramaScheduler()
		return s.DramaEpisodeDetail(userID, projectID, episodeID)
	}
	if err := s.approveDramaSnapshot(p, episode.ID, req); err != nil {
		return DramaEpisodeDetail{}, err
	}
	s.wakeDramaScheduler()
	return s.DramaEpisodeDetail(userID, projectID, episodeID)
}

// RescriptDramaEpisode 从原文重新改编。已有镜头时，先生成供对比的分镜，不清空用户的编辑。
func (s *Service) RescriptDramaEpisode(userID string, projectID string, episodeID string) (DramaEpisodeDetail, error) {
	project, productionRow, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return DramaEpisodeDetail{}, err
	}
	episode, err := s.repo.DramaEpisode(project.ID, episodeID)
	if err != nil {
		return DramaEpisodeDetail{}, err
	}
	if episode.RewriteReviewRequired {
		return DramaEpisodeDetail{}, BadAuthRequest("请在本集重写面板重新选择分镜与提示词步骤")
	}
	if episode.ShotCount > 0 {
		settings := parseDramaSettings(productionRow.SettingsJSON)
		steps := &dramaRewriteSteps{
			Script: &DramaRewriteStep{Model: settings.Models.textFor(DramaStepScript), Skill: settings.ScriptSkill},
			Prompt: &DramaRewriteStep{Model: settings.Models.textFor(DramaStepPrompt), Skill: settings.PromptSkill},
		}
		run := dramaRun{s: s, project: project, production: productionRow, settings: settings}
		direct, err := run.readDirectStoryboard(episode)
		if err != nil {
			return DramaEpisodeDetail{}, BadAuthRequest("分镜导入失败：" + err.Error())
		}
		if direct != nil {
			episode.NovelDialogueMode = ""
			steps.Candidate, err = run.prepareScriptShots(episode, production.ScriptParseResult{Shots: direct}, true)
			if err != nil {
				return DramaEpisodeDetail{}, BadAuthRequest("分镜导入失败：" + err.Error())
			}
		}
		return s.beginDramaEpisodeRewrite(project, productionRow, episode, episode.Revision, steps)
	}
	fields := map[string]any{"stage": model.DramaEpisodeScript, "shot_count": 0, "duration_ms": 0, "approved": false, "error": "", "warning": ""}
	if episode.FinalResourceID != "" {
		fields["final_stale"] = true
	}
	err = s.repo.WithDramaEpisodeRevision(project.ID, episode.ID, episode.Revision, func(repo *repository.Repository) error {
		if err := repo.CancelQueuedDramaJobs(project.ID, func(db *gorm.DB) *gorm.DB { return db.Where("episode_id = ?", episode.ID) }); err != nil {
			return err
		}
		return repo.UpdateDramaEpisodeUser(episode.ID, fields)
	})
	if err != nil {
		return DramaEpisodeDetail{}, err
	}
	if err := s.requestDramaWork(productionRow); err != nil {
		return DramaEpisodeDetail{}, err
	}
	return s.DramaEpisodeDetail(userID, projectID, episodeID)
}

type dramaRenderRevision struct {
	Revision   int64 `json:"revision"`
	Incomplete bool  `json:"incomplete,omitempty"`
}

type SaveDramaFinalRequest struct {
	ResourceID string `json:"resourceId"`
	Revision   *int64 `json:"revision"`
}

func (s *Service) SaveDramaFinal(userID, projectID, episodeID string, req SaveDramaFinalRequest) (model.DramaEpisode, error) {
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return model.DramaEpisode{}, err
	}
	if req.Revision == nil || *req.Revision < 0 || strings.TrimSpace(req.ResourceID) == "" {
		return model.DramaEpisode{}, BadAuthRequest("需要本集版本与已上传的成片资源")
	}
	var saved model.DramaEpisode
	err = s.repo.Transaction(func(repo *repository.Repository) error {
		if _, err := repo.DramaBillingProductionForUpdate(userID, project.ID); err != nil {
			return err
		}
		episode, err := repo.DramaEpisode(project.ID, episodeID)
		if err != nil {
			return err
		}
		if episode.Stage == model.DramaEpisodeDone && !episode.FinalStale && episode.Revision-1 == *req.Revision && episode.FinalResourceID == req.ResourceID {
			saved = *episode
			return nil
		}
		if episode.Revision != *req.Revision {
			return NewAppError(409, "本集已修改，请刷新后重新导出")
		}
		if episode.Stage != model.DramaEpisodeRender && episode.Stage != model.DramaEpisodeDone {
			return BadAuthRequest("本集视频就绪后可保存成片，当前剪辑可下载到本机")
		}
		if current, err := dramaRenderStoryCurrent(repo, userID, project.ID, episodeID); err != nil {
			return err
		} else if !current {
			return &AppError{Status: 409, Code: 409, Reason: "drama_story_changed", Message: "本集含时序冲突或失效的剧情证据，请先到连戏检查核对"}
		}
		resource, err := repo.ResourceForUser(userID, req.ResourceID)
		if err != nil {
			return err
		}
		if resource.Kind != "video" || resource.Status != model.ResourceStatusReady || resource.MimeType != "video/mp4" || resource.DurationMs <= 0 {
			return BadAuthRequest("成片必须是已就绪且带时长的 MP4 视频")
		}
		applied, err := repo.UpdateDramaEpisodeIfRevision(episode.ID, episode.Revision, map[string]any{
			"stage": model.DramaEpisodeDone, "final_resource_id": resource.ID, "duration_ms": resource.DurationMs,
			"subtitle_srt": "", "final_stale": false, "error": "", "revision": episode.Revision + 1,
		})
		if err != nil {
			return err
		}
		if !applied {
			return NewAppError(409, "本集已修改，请刷新后重新导出")
		}
		if episode.Number == 1 {
			if err := repo.InvalidateDramaSample(project.ID); err != nil {
				return err
			}
		}
		if err := repo.CreateDramaTake(&model.DramaTake{ID: newID(), ProjectID: project.ID, OwnerID: episode.ID, Kind: "final", ResourceID: resource.ID, DurationMs: resource.DurationMs, CreatedAt: time.Now()}); err != nil {
			return err
		}
		updated, err := repo.DramaEpisode(project.ID, episode.ID)
		if err == nil {
			saved = *updated
		}
		return err
	})
	if err == nil {
		s.wakeDramaScheduler()
	}
	return saved, err
}

// UpdateDramaShot 修改镜头内容，并只把受影响的下游槽位标为过期。
func (s *Service) UpdateDramaShot(userID, projectID, shotID string, req UpdateDramaShotRequest) (model.DramaShot, error) {
	plan, err := s.prepareDramaShotUpdate(userID, projectID, shotID, req)
	if err != nil {
		return model.DramaShot{}, err
	}
	if req.ExpectedUpdatedAt == nil || req.ExpectedUpdatedAt.IsZero() {
		return model.DramaShot{}, BadAuthRequest("请提供正在编辑的镜头版本")
	}
	if !plan.Before.UpdatedAt.Equal(*req.ExpectedUpdatedAt) {
		return model.DramaShot{}, dramaShotEditConflict()
	}
	if len(plan.Fields) == 0 {
		return plan.Shot, nil
	}
	rows, err := s.repo.DramaSegments(plan.Shot.EpisodeID)
	if err != nil {
		return model.DramaShot{}, err
	}
	var segment *model.DramaSegment
	for i := range rows {
		if rows[i].SegmentIndex == plan.Shot.SegmentIndex {
			segment = &rows[i]
			break
		}
	}
	if segment == nil {
		return model.DramaShot{}, dramaSegmentChangedError()
	}
	detail, err := s.DramaEpisodeDetail(userID, projectID, plan.Shot.EpisodeID)
	if err != nil {
		return model.DramaShot{}, err
	}
	if err := requireDramaStoryboardDecision(&detail.Episode); err != nil {
		return model.DramaShot{}, err
	}
	duplicates, maxChars, headerChars := 0, 0, 0
	for _, row := range detail.Shots {
		if row.SegmentIndex == plan.Shot.SegmentIndex && row.Dialogue == plan.Before.Dialogue {
			duplicates++
		}
	}
	for _, row := range detail.Segments {
		if row.ID == segment.ID {
			maxChars, headerChars = row.Request.PromptMaxChars, utf8.RuneCountInString(row.Request.Header)+2
		}
	}
	promptFields := dramaShotPromptEdit(*segment, plan.Before, plan.Fields, duplicates, maxChars, headerChars)
	if err := remapDramaShotOverride(*segment, detail.Shots, plan.Shot, plan.Assets, plan.Production, promptFields); err != nil {
		return model.DramaShot{}, err
	}
	if err := s.repo.UpdateDramaShotScript(plan.Before, plan.Fields, *segment, promptFields); err != nil {
		if errors.Is(err, repository.ErrDramaSegmentChanged) {
			return model.DramaShot{}, dramaSegmentChangedError()
		}
		return model.DramaShot{}, err
	}
	saved, err := s.repo.DramaShot(plan.Shot.ProjectID, plan.Shot.ID)
	if err != nil {
		return model.DramaShot{}, err
	}
	return *saved, s.reopenDrama(plan.Production)
}

// 普通编辑与历史单镜恢复共用自动参考的首次出场顺序，手选参考图仍按原顺序。
func remapDramaShotOverride(segment model.DramaSegment, shots []model.DramaShot, replacement model.DramaShot, assets map[string]model.DramaCast, row *model.DramaProduction, fields map[string]any) error {
	if assets == nil || segment.ReferenceCastIDsJSON != "" || segment.VideoPromptOverride == "" {
		return nil
	}
	var group []model.DramaShot
	for _, shot := range shots {
		if shot.SegmentIndex == segment.SegmentIndex {
			group = append(group, shot)
		}
	}
	index := slices.IndexFunc(group, func(shot model.DramaShot) bool { return shot.ID == replacement.ID })
	if index < 0 {
		return dramaSegmentChangedError()
	}
	settings := parseDramaSettings(row.SettingsJSON)
	references := func() []DramaSegmentReference {
		drafts := buildDramaSegmentDrafts(settings, dramaBibleMeta{}, group, assets, []model.DramaSegment{segment})
		refs := drafts[0].view.Request.References
		// 自动参考中每个角色只有一张图。换造型仍是同一角色，原引用跟随造型。
		for i, ref := range refs {
			if look := assets[ref.CastID]; look.ParentID != "" {
				refs[i].CastID = look.ParentID
			}
		}
		return refs
	}
	before := references()
	group[index] = replacement
	after := references()
	if slices.Equal(before, after) {
		return nil
	}
	prompt, err := remapDramaSegmentPromptReferences(segment.VideoPromptOverride, before, after)
	if err != nil {
		return err
	}
	if prompt != segment.VideoPromptOverride {
		fields["video_prompt_override"] = prompt
	}
	return nil
}

type dramaShotUpdatePlan struct {
	Before     model.DramaShot
	Shot       model.DramaShot
	Production *model.DramaProduction
	Fields     map[string]any
	Assets     map[string]model.DramaCast
}

// 出镜角色和说话人独立编辑。仅从本作品解析造型、角色、道具和场景。
func (plan *dramaShotUpdatePlan) bindAssets(req UpdateDramaShotRequest, casts []model.DramaCast) error {
	byID := make(map[string]model.DramaCast, len(casts))
	for _, cast := range casts {
		byID[cast.ID] = cast
	}
	shot := &plan.Shot
	fields := plan.Fields
	count := len(fields)
	storeIDs := func(key string, target *string, ids []string) {
		if !slices.Equal(ids, decodeStringList(*target)) {
			*target = encodeStringList(ids)
			fields[key] = *target
		}
	}
	for _, binding := range []struct {
		kind, column string
		ids          *[]string
		target       *string
	}{
		{"character", "cast_ids_json", req.CastIDs, &shot.CastIDsJSON},
		{"prop", "prop_ids_json", req.PropIDs, &shot.PropIDsJSON},
	} {
		if binding.ids == nil {
			continue
		}
		seen := map[string]bool{}
		for _, id := range *binding.ids {
			asset, ok := byID[id]
			if !ok || asset.Kind != binding.kind || asset.ParentID != "" || seen[id] {
				return BadAuthRequest("请选择本作品中有效且不重复的出镜角色和道具")
			}
			seen[id] = true
		}
		storeIDs(binding.column, binding.target, *binding.ids)
	}
	if req.CastIDs != nil || req.LookCastIDs != nil {
		selected := map[string]bool{}
		for _, id := range decodeStringList(shot.CastIDsJSON) {
			selected[id] = true
		}
		looks := decodeStringList(shot.LookCastIDsJSON)
		if req.LookCastIDs == nil {
			looks = slices.DeleteFunc(looks, func(id string) bool { return !selected[byID[id].ParentID] })
		} else {
			looks = *req.LookCastIDs
			for _, id := range looks {
				look, ok := byID[id]
				if !ok || look.Kind != "character" || look.ParentID == "" || !selected[look.ParentID] {
					return BadAuthRequest("请为每个出镜角色最多选择一套属于该角色的造型")
				}
				delete(selected, look.ParentID)
			}
		}
		storeIDs("look_cast_ids_json", &shot.LookCastIDsJSON, looks)
	}
	if req.SceneCastID != nil {
		id := *req.SceneCastID
		if id != "" {
			scene, ok := byID[id]
			if !ok || scene.Kind != "scene" || scene.ParentID != "" {
				return BadAuthRequest("请选择本作品中的场景")
			}
			if scene.Name != shot.Scene {
				shot.Scene, fields["scene"] = scene.Name, scene.Name
			}
		}
		if id != shot.SceneCastID {
			shot.SceneCastID, fields["scene_cast_id"] = id, id
		}
	}
	if len(fields) > count {
		plan.Assets = byID
	}
	return nil
}

func applyDramaShotText(shot *model.DramaShot, req UpdateDramaShotRequest) (map[string]any, error) {
	fields := map[string]any{}
	for _, f := range []struct {
		column string
		target *string
		value  *string
		limit  int
	}{
		{"speaker", &shot.Speaker, req.Speaker, 60}, {"dialogue", &shot.Dialogue, req.Dialogue, dramaMaxDialogueRunes}, {"action", &shot.Action, req.Action, 1000},
		{"shot_size", &shot.ShotSize, req.ShotSize, 30}, {"image_prompt", &shot.ImagePrompt, req.ImagePrompt, 2000}, {"camera", &shot.Camera, req.Camera, 60}, {"video_prompt", &shot.VideoPrompt, req.VideoPrompt, 2000},
	} {
		if f.value == nil {
			continue
		}
		value := strings.TrimSpace(*f.value)
		if utf8.RuneCountInString(value) > f.limit {
			return nil, BadAuthRequest("镜头内容过长")
		}
		if value != *f.target {
			*f.target = value
			fields[f.column] = value
		}
	}
	return fields, nil
}

// 人工保存和助手审批预览共用业务校验；此阶段不写库，也不唤醒制作调度。
func (s *Service) prepareDramaShotUpdate(userID, projectID, shotID string, req UpdateDramaShotRequest) (*dramaShotUpdatePlan, error) {
	project, p, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, err
	}
	shot, err := s.repo.DramaShot(project.ID, shotID)
	if err != nil {
		return nil, err
	}
	before := *shot
	fields, err := applyDramaShotText(shot, req)
	if err != nil {
		return nil, err
	}
	if req.Transition != nil {
		value := production.NormalizeTransition(*req.Transition)
		if value != shot.Transition {
			shot.Transition = value
			fields["transition"] = value
		}
	}
	if req.DurationSeconds != nil {
		value := *req.DurationSeconds
		if value < 1 || value > production.MaxStoryboardShotSeconds {
			return nil, BadAuthRequest("镜头时长超出范围")
		}
		duration := int64(value * 1000)
		if duration != shot.DurationMs {
			// 一个剧情段一次生成，段总时长不能超过该段视频模型的单次上限。
			if err := s.checkDramaSegmentDuration(project.ID, p, *shot, duration); err != nil {
				return nil, err
			}
			shot.DurationMs = duration
			fields["duration_ms"] = duration
		}
	}
	plan := &dramaShotUpdatePlan{Shot: *shot, Before: before, Production: p, Fields: fields}
	if req.CastIDs != nil || req.LookCastIDs != nil || req.PropIDs != nil || req.SceneCastID != nil {
		casts, err := s.repo.DramaCasts(project.ID)
		if err != nil {
			return nil, err
		}
		if err := plan.bindAssets(req, casts); err != nil {
			return nil, err
		}
	}
	return plan, nil
}

func (s *Service) UpdateDramaCast(userID string, projectID string, castID string, req UpdateDramaCastRequest) (model.DramaCast, error) {
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return model.DramaCast{}, err
	}
	cast, err := s.repo.DramaCast(project.ID, castID)
	if err != nil {
		return model.DramaCast{}, dramaLookupError(err)
	}
	fields, err := applyDramaCastImageFields(cast, req.ImagePrompt, req.ImageStyleID, req.ImageStyleName, req.ImageStylePrompt)
	if err != nil {
		return model.DramaCast{}, err
	}
	if req.Category != nil {
		if cast.ParentID != "" {
			return model.DramaCast{}, BadAuthRequest("造型的创作分类由所属角色决定")
		}
		category := strings.TrimSpace(*req.Category)
		if err := validateDramaCastText(category, "创作分类", 32, false); err != nil {
			return model.DramaCast{}, err
		}
		if category != cast.Category {
			fields["category"] = category
		}
	}
	if req.Name != nil {
		name := strings.TrimSpace(*req.Name)
		if name == "" || utf8.RuneCountInString(name) > 60 {
			return model.DramaCast{}, BadAuthRequest("名称需为 1 到 60 字")
		}
		fields["name"] = name
	}
	if req.Aliases != nil {
		aliases := []string{}
		for _, alias := range *req.Aliases {
			if alias = strings.TrimSpace(alias); alias != "" && len(aliases) < 20 {
				aliases = append(aliases, truncateRunes(alias, 40))
			}
		}
		encoded, _ := json.Marshal(aliases)
		fields["aliases_json"] = string(encoded)
	}
	for _, field := range []struct {
		column string
		value  *string
		limit  int
	}{{"appearance", req.Appearance, 1000}, {"description", req.Description, 1000}, {"voice_instructions", req.VoiceInstructions, 500}} {
		if field.value != nil {
			value := strings.TrimSpace(*field.value)
			if err := validateDramaCastText(value, field.column, field.limit, field.column == "appearance"); err != nil {
				return model.DramaCast{}, err
			}
			fields[field.column] = value
		}
	}
	if req.Locked != nil {
		fields["locked"] = *req.Locked
	}
	if len(fields) > 0 {
		if err := s.repo.UpdateDramaCastFields(cast.ID, fields); err != nil {
			return model.DramaCast{}, err
		}
	}
	updated, err := s.repo.DramaCast(project.ID, castID)
	if err != nil {
		return model.DramaCast{}, dramaLookupError(err)
	}
	return *updated, nil
}

// AddDramaCastLook 为角色新增一套造型：造型是角色的子行，只承载这套造型的名称、外观与默认适用章节；
// 名称、别名与声音沿用所属角色。新造型只保存为草稿，用户单独请求生成后才进入调度。
func (s *Service) AddDramaCastLook(userID, projectID, castID string, req DramaCastLookRequest) (map[string]any, error) {
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, err
	}
	character, err := s.repo.DramaCast(project.ID, castID)
	if err != nil {
		return nil, dramaLookupError(err)
	}
	if character.Kind != "character" || character.ParentID != "" {
		return nil, BadAuthRequest("只能为角色添加造型")
	}
	name := strings.TrimSpace(req.LookName)
	appearance := strings.TrimSpace(req.Appearance)
	if name == "" || utf8.RuneCountInString(name) > 60 {
		return nil, BadAuthRequest("造型名需为 1 到 60 字")
	}
	if production.IsBaseLookName(name) {
		return nil, BadAuthRequest("造型名不能与基础造型重名")
	}
	if err := validateDramaCastText(appearance, "这套造型的外观描述", 1000, true); err != nil {
		return nil, err
	}
	existing, err := s.repo.DramaCasts(project.ID)
	if err != nil {
		return nil, err
	}
	looks := dramaLooksForCharacter(existing, character.ID)
	if len(looks) >= production.MaxCharacterLooks {
		return nil, BadAuthRequest(fmt.Sprintf("每个角色最多 %d 套造型", production.MaxCharacterLooks))
	}
	from, to := dramaNormalizeLookRange(req.FromChapter, req.ToChapter)
	look := model.DramaCast{ID: newID(), ProjectID: project.ID, Kind: "character", ParentID: character.ID, Name: character.Name, LookName: truncateRunes(name, 60), Appearance: truncateRunes(appearance, 1000), LookFromChapter: from, LookToChapter: to, Position: character.Position*100 + len(looks) + 1, CreatedAt: time.Now(), UpdatedAt: time.Now()}
	look.ImageStatus = model.DramaMediaDraft
	if _, err := applyDramaCastImageFields(&look, req.ImagePrompt, req.ImageStyleID, req.ImageStyleName, req.ImageStylePrompt); err != nil {
		return nil, err
	}
	if err := s.repo.CreateDramaCasts([]model.DramaCast{look}); err != nil {
		return nil, err
	}
	return map[string]any{"look": look}, nil
}

// UpdateDramaCastLook 只保存造型设定；外观变化可按请求标记下游视频过期，图片始终由用户单独请求生成。
func (s *Service) UpdateDramaCastLook(userID, projectID, lookID string, req DramaCastLookRequest) (map[string]any, error) {
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, err
	}
	look, err := s.repo.DramaCast(project.ID, lookID)
	if err != nil {
		return nil, dramaLookupError(err)
	}
	if look.ParentID == "" {
		return nil, BadAuthRequest("只能修改造型")
	}
	if look.ImageStatus == model.DramaMediaQueued || look.ImageStatus == model.DramaMediaRunning {
		return nil, BadAuthRequest("造型正在生成，请完成后再修改")
	}
	fields, err := applyDramaCastImageFields(look, req.ImagePrompt, req.ImageStyleID, req.ImageStyleName, req.ImageStylePrompt)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(req.LookName) != "" {
		name := strings.TrimSpace(req.LookName)
		if utf8.RuneCountInString(name) > 60 || production.IsBaseLookName(name) {
			return nil, BadAuthRequest("造型名无效")
		}
		fields["look_name"] = name
	}
	if req.Appearance != "" && strings.TrimSpace(req.Appearance) != look.Appearance {
		if err := validateDramaCastText(strings.TrimSpace(req.Appearance), "这套造型的外观描述", 1000, true); err != nil {
			return nil, err
		}
		fields["appearance"] = strings.TrimSpace(req.Appearance)
	}
	if req.FromChapter != nil || req.ToChapter != nil {
		from, to := dramaNormalizeLookRange(req.FromChapter, req.ToChapter)
		fields["look_from_chapter"], fields["look_to_chapter"] = from, to
	}
	if len(fields) == 0 {
		return map[string]any{"look": look}, nil
	}
	// 保存只更新设定；参考图保留到用户明确生成或替换图片。
	if err := s.repo.UpdateDramaCastFields(look.ID, fields); err != nil {
		return nil, err
	}
	affected := 0
	if _, ok := fields["appearance"]; ok && req.RestyleSegments {
		if affected, err = s.restyleDramaCastSegments(project.ID, look.ID); err != nil {
			return nil, err
		}
	}
	updated, err := s.repo.DramaCast(project.ID, lookID)
	if err != nil {
		return nil, dramaLookupError(err)
	}
	s.wakeDramaScheduler()
	return map[string]any{"look": updated, "affectedSegments": affected}, nil
}

// DeleteDramaCastLook 删除一套造型；引用它的镜头回退到角色本体，受影响的剧情段视频过期需重做。
func (s *Service) DeleteDramaCastLook(userID, projectID, lookID string, restyleSegments bool) (map[string]any, error) {
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, err
	}
	look, err := s.repo.DramaCast(project.ID, lookID)
	if err != nil {
		return nil, dramaLookupError(err)
	}
	if look.ParentID == "" {
		return nil, BadAuthRequest("只能删除造型")
	}
	affected := 0
	if restyleSegments {
		if affected, err = s.restyleDramaCastSegments(project.ID, look.ID); err != nil {
			return nil, err
		}
	}
	if err := s.repo.DeleteDramaCastLook(project.ID, lookID); err != nil {
		return nil, err
	}
	s.wakeDramaScheduler()
	return map[string]any{"affectedSegments": affected}, nil
}

// dramaNormalizeLookRange 归一造型的默认适用章节：负数按 0（不限），起止颠倒时交换。
func dramaNormalizeLookRange(from, to *int) (int, int) {
	fromValue, toValue := 0, 0
	if from != nil {
		fromValue = max(*from, 0)
	}
	if to != nil {
		toValue = max(*to, 0)
	}
	if fromValue > 0 && toValue > 0 && fromValue > toValue {
		fromValue, toValue = toValue, fromValue
	}
	return fromValue, toValue
}

// SetDramaCastVoice 为角色指定声音：从声音库选一条带样本音频的声音，或用刚上传 / 录制的样本（自动登记到声音库）。
// clear=true 时清除，只按声线描述生成。视频模型支持参考音频时，该角色说话的剧情段会带上这段样本；
// restyleSegments=true 时让引用该角色的剧情段视频过期，需重新生成。造型沿用所属角色的声音，不能单独指定。
func (s *Service) SetDramaCastVoice(userID, projectID, castID string, req SetDramaCastVoiceRequest, clear bool) (map[string]any, error) {
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, err
	}
	cast, err := s.repo.DramaCast(project.ID, castID)
	if err != nil {
		return nil, err
	}
	if cast.Kind != "character" || cast.ParentID != "" {
		return nil, BadAuthRequest("只能为角色指定声音，造型沿用所属角色的声音")
	}
	fields := map[string]any{"voice_profile_id": "", "voice_sample_resource_id": ""}
	if !clear {
		profile, err := s.resolveVoiceProfile(userID, req.VoiceProfileID, req.SampleResourceID, firstNonEmpty(req.VoiceName, cast.Name+"的声音"))
		if err != nil {
			return nil, err
		}
		// 视频模型只能参考真实音频；声音库里只有音色名、没有样本的内置声音无法随视频请求发送。
		if strings.TrimSpace(profile.SampleResourceID) == "" {
			return nil, BadAuthRequest("这个声音没有样本音频，视频模型无法参考；请上传或录制一段角色的声音")
		}
		fields["voice_profile_id"], fields["voice_sample_resource_id"] = profile.ID, profile.SampleResourceID
	}
	if err := s.repo.UpdateDramaCastFields(cast.ID, fields); err != nil {
		return nil, err
	}
	affected := 0
	if req.RestyleSegments {
		if affected, err = s.restyleDramaCastSegments(project.ID, cast.ID); err != nil {
			return nil, err
		}
	}
	updated, err := s.repo.DramaCast(project.ID, castID)
	if err != nil {
		return nil, err
	}
	s.wakeDramaScheduler()
	return map[string]any{"cast": updated, "affectedSegments": affected}, nil
}

// RegenerateDramaCast 重做参考图；restyleSegments=true 时让引用该设定的剧情段视频过期，需重新生成。
// 段提示词只引用“参考图N”编号，不随图片内容变化，保持不变。
func (s *Service) RegenerateDramaCast(userID string, projectID string, castID string, restyleSegments bool) (map[string]any, error) {
	project, productionRow, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, err
	}
	cast, err := s.repo.DramaCast(project.ID, castID)
	if err != nil {
		return nil, err
	}
	if cast.Locked {
		return nil, BadAuthRequest("设定已锁定，请先解锁")
	}
	if !dramaCastHasImageBrief(*cast) {
		return nil, BadAuthRequest("请先填写外貌或外形描述，再生成参考图")
	}
	// queued 表示用户明确请求：手动生图模式下即使资产尚未整体放行也会生成。
	if err := s.repo.UpdateDramaCastFields(cast.ID, map[string]any{"image_status": model.DramaMediaQueued}); err != nil {
		return nil, err
	}
	// 重试角色本体时，把它因本体失败而落败的造型一起重新排队。
	if cast.ParentID == "" {
		casts, err := s.repo.DramaCasts(project.ID)
		if err != nil {
			return nil, err
		}
		for _, look := range casts {
			if look.ParentID != cast.ID || look.ImageStatus != model.DramaMediaFailed {
				continue
			}
			if _, err := s.repo.UpdateDramaCastIf(look.ID, []string{model.DramaMediaFailed}, map[string]any{"image_status": model.DramaMediaQueued}); err != nil {
				return nil, err
			}
		}
	}
	affected := 0
	if restyleSegments {
		if affected, err = s.restyleDramaCastSegments(project.ID, cast.ID); err != nil {
			return nil, err
		}
	}
	if err := s.requestDramaWork(productionRow); err != nil {
		return nil, err
	}
	return map[string]any{"affectedSegments": affected}, nil
}

// restyleDramaCastSegments 让引用该设定、已生成或生成中的剧情段视频过期，并把所在集退回视频阶段。返回过期的段数。
func (s *Service) restyleDramaCastSegments(projectID, castID string) (int, error) {
	shots, err := s.repo.DramaShotsReferencingCast(projectID, castID)
	if err != nil {
		return 0, err
	}
	rewind := s.newEpisodeRewind(projectID)
	marked := map[string]bool{}
	affected := 0
	for _, shot := range shots {
		key := shot.EpisodeID + "|" + itoa(shot.SegmentIndex)
		if marked[key] {
			continue
		}
		marked[key] = true
		changed, err := s.repo.MarkDramaSegmentVideoStale(shot.EpisodeID, shot.SegmentIndex)
		if err != nil {
			return 0, err
		}
		if !changed {
			continue
		}
		if err := rewind.to(shot.EpisodeID, model.DramaEpisodeVideo); err != nil {
			return 0, err
		}
		affected++
	}
	return affected, rewind.commit()
}

// DramaAssetSchemeCatalog 是参考图方案目录：内置方案的默认提示词与可用变量。
type DramaAssetSchemeCatalog struct {
	Schemes            []production.AssetScheme `json:"schemes"`
	ScenePrompt        string                   `json:"scenePrompt"`
	PropPrompt         string                   `json:"propPrompt"`
	CharacterVariables []string                 `json:"characterVariables"`
	SceneVariables     []string                 `json:"sceneVariables"`
	PropVariables      []string                 `json:"propVariables"`
}

func (s *Service) DramaAssetSchemes() DramaAssetSchemeCatalog {
	return DramaAssetSchemeCatalog{Schemes: production.AssetSchemes(), ScenePrompt: production.DefaultScenePrompt(), PropPrompt: production.DefaultPropPrompt(), CharacterVariables: production.CharacterAssetVariables, SceneVariables: production.SceneAssetVariables, PropVariables: production.PropAssetVariables}
}

type RegenerateDramaCastsRequest struct {
	Kind            string `json:"kind"`
	RestyleSegments bool   `json:"restyleSegments"`
}

// RegenerateDramaCasts 按当前参考图方案重做某一类（角色/道具/场景）全部未锁定的参考图（换方案后使用）。
func (s *Service) RegenerateDramaCasts(userID string, projectID string, req RegenerateDramaCastsRequest) (map[string]any, error) {
	if req.Kind != "character" && req.Kind != "prop" && req.Kind != "scene" {
		return nil, BadAuthRequest("请选择要重做的是角色、道具还是场景")
	}
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, err
	}
	casts, err := s.repo.DramaCasts(project.ID)
	if err != nil {
		return nil, err
	}
	casted, skipped, shots := 0, 0, 0
	for _, cast := range casts {
		if cast.Kind != req.Kind {
			continue
		}
		if cast.Locked || cast.ImageStatus == model.DramaMediaQueued || cast.ImageStatus == model.DramaMediaRunning {
			skipped++
			continue
		}
		result, err := s.RegenerateDramaCast(userID, projectID, cast.ID, req.RestyleSegments)
		if err != nil {
			return nil, err
		}
		if affected, ok := result["affectedSegments"].(int); ok {
			shots += affected
		}
		casted++
	}
	return map[string]any{"queued": casted, "skipped": skipped, "affectedSegments": shots}, nil
}

// DramaCastImpact 预览修改某个设定会影响多少集和镜头。
func (s *Service) DramaCastImpact(userID string, projectID string, castID string) (map[string]any, error) {
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, err
	}
	shots, err := s.repo.DramaShotsReferencingCast(project.ID, castID)
	if err != nil {
		return nil, err
	}
	episodes, segments := map[string]bool{}, map[string]bool{}
	for _, shot := range shots {
		episodes[shot.EpisodeID] = true
		segments[shot.EpisodeID+"|"+itoa(shot.SegmentIndex)] = true
	}
	return map[string]any{"segments": len(segments), "episodes": len(episodes)}, nil
}

// RetryFailedDrama 先恢复付费结果与保存任务，再将其余失败项交给调度循环。
func (s *Service) RetryFailedDrama(userID, projectID, scope string) (map[string]any, error) {
	project, p, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, err
	}
	var jobKind string
	switch scope {
	case "all":
	case "images":
		jobKind = model.DramaJobCastImage
	case "videos":
		jobKind = model.DramaJobSegmentVideo
	default:
		return nil, BadAuthRequest("未知的失败重试范围")
	}
	var segments, casts int
	var held dramaRetryHolds
	err = s.repo.Transaction(func(tx *repository.Repository) error {
		targets, err := tx.FailedDramaTargetsForUpdate(project.ID, jobKind)
		if err != nil {
			return err
		}
		var replayEpisodes []string
		if scope == "all" {
			if err := requeueDramaJobsForChangedTextModel(tx, p, &held); err != nil {
				return err
			}
			replayEpisodes, err = retryDramaScriptResults(tx, userID, project.ID)
			if err != nil {
				return err
			}
			if err := retryInvalidDramaPlan(tx, p); err != nil {
				return err
			}
			replayEpisodes = append(replayEpisodes, held.episodes...)
			if err := retryEpisodeRewriteJobs(tx, project.ID, replayEpisodes, held.segments...); err != nil {
				return err
			}
			if err := tx.RetryDramaResultJobs(project.ID); err != nil {
				return err
			}
		}
		segments, casts, err = s.retryDramaMediaResults(tx, project, targets, scope == "all", &held)
		if err != nil {
			return err
		}
		if scope != "images" {
			count, err := tx.RetryFailedDramaSegments(project.ID, targets.Segments, scope == "all", held.segments...)
			if err != nil {
				return err
			}
			segments += count
		}
		if scope != "videos" {
			count, err := tx.RetryFailedDramaCastImages(project.ID, targets.Casts, held.casts...)
			if err != nil {
				return err
			}
			casts += count
		}
		if scope == "all" {
			return tx.ClearDramaEpisodeErrors(project.ID, targets.Episodes, replayEpisodes)
		}
		return nil
	})
	if errors.Is(err, repository.ErrDramaJobChanged) || errors.Is(err, repository.ErrTaskStateConflict) || errors.Is(err, repository.ErrDramaEpisodeRevisionConflict) {
		return nil, NewAppError(409, "失败项已变化，请刷新后重试")
	}
	if err != nil {
		return nil, err
	}
	result := map[string]any{"segments": segments, "casts": casts, "held": len(held.episodes) + len(held.segments) + len(held.casts)}
	if scope != "all" && segments+casts == 0 {
		return result, nil
	}
	if casts+segments > 0 {
		s.wakeTaskDispatcher()
	}
	return result, s.requestDramaWork(p)
}

// requeueDramaJobsForChangedTextModel preserves the no-duplicate-generation
// retry path when the selected model is unchanged. When a user changed the
// model after a text result failed during parsing or persistence, replaying the
// old successful task would keep using that old model, so the scheduler needs
// a fresh task instead.
func requeueDramaJobsForChangedTextModel(repo *repository.Repository, production *model.DramaProduction, held *dramaRetryHolds) error {
	projectID := production.ProjectID
	settings := parseDramaSettings(production.SettingsJSON)
	jobs, err := repo.LatestFailedDramaJobs(projectID)
	if err != nil {
		return err
	}
	for _, job := range jobs {
		choice, ok := dramaTextChoiceForJob(settings.Models, job.Kind)
		if !ok || strings.TrimSpace(job.TaskID) == "" {
			continue
		}
		if job.Kind == model.DramaJobBible && production.Stage != model.DramaStageBible || job.Kind == model.DramaJobPlan && production.PlanDone {
			continue
		}
		task, taskErr := repo.TaskForUser(production.UserID, job.TaskID)
		if taskErr != nil {
			if errors.Is(taskErr, gorm.ErrRecordNotFound) {
				return NewAppError(409, "找不到原文本任务，未重新提交，请先核对任务记录")
			}
			return taskErr
		}
		if task.ProjectID != projectID || task.Type != "canvas_text" {
			return NewAppError(409, "原文本任务与当前作品不匹配，未重新提交")
		}
		if task.Status != model.TaskStatusSucceeded {
			wait, err := dramaSubmissionHeld(repo, task)
			if err != nil {
				return err
			}
			if wait {
				switch job.Kind {
				case model.DramaJobScript:
					held.episodes = append(held.episodes, job.EpisodeID)
				case model.DramaJobSegmentPrompt:
					held.segments = append(held.segments, job.ShotID)
				default:
					return NewAppError(409, "原设定或分集任务已取消或受理结果不明，未重新提交，请先核对原单")
				}
			}
			continue
		}
		sameModel, err := dramaTextTaskUsesChoice(task, choice)
		if err != nil {
			return err
		}
		if sameModel {
			continue
		}
		payload, payloadChanged, err := refreshDramaJobTextModel(job, choice)
		if err != nil {
			return err
		}
		if _, err := repo.RequeueDramaJobForNewTaskWithPayload(projectID, job.ID, job.TaskID, payload, payloadChanged); err != nil {
			return err
		}
	}
	return nil
}

// refreshDramaJobTextModel drops a stale model embedded in a rewrite payload.
// Ordinary jobs resolve the current settings at submit time, while explicit
// rewrite jobs carry the originally selected model in their payload.
func refreshDramaJobTextModel(job model.DramaJob, choice DramaModelChoice) (string, bool, error) {
	if job.Kind != model.DramaJobScript && job.Kind != model.DramaJobSegmentPrompt {
		return job.PayloadJSON, false, nil
	}
	var payload dramaRevisionPayload
	if strings.TrimSpace(job.PayloadJSON) == "" {
		return job.PayloadJSON, false, nil
	}
	if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
		return "", false, err
	}
	if payload.Rewrite == nil {
		return job.PayloadJSON, false, nil
	}
	if job.Kind == model.DramaJobScript && payload.Rewrite.Script != nil {
		payload.Rewrite.Script.Model = choice
	} else if job.Kind == model.DramaJobSegmentPrompt && payload.Rewrite.Prompt != nil {
		payload.Rewrite.Prompt.Model = choice
	} else {
		return job.PayloadJSON, false, nil
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return "", false, err
	}
	return string(encoded), true, nil
}

func dramaTextChoiceForJob(models DramaModels, kind string) (DramaModelChoice, bool) {
	switch kind {
	case model.DramaJobBible:
		return models.textFor(DramaStepBible), true
	case model.DramaJobPlan:
		return models.textFor(DramaStepPlan), true
	case model.DramaJobScript:
		return models.textFor(DramaStepScript), true
	case model.DramaJobSegmentPrompt:
		return models.textFor(DramaStepPrompt), true
	default:
		return DramaModelChoice{}, false
	}
}

func dramaTextTaskUsesChoice(task *model.Task, choice DramaModelChoice) (bool, error) {
	if choice.LogicalModelID != "" {
		return task.LogicalModelID != "" && task.LogicalModelID == choice.LogicalModelID, nil
	}
	if task.LogicalModelID != "" {
		return false, nil
	}
	if task.ProtocolBindingJSON != "" {
		binding, err := decodeTaskProtocolBinding(task.ProtocolBindingJSON)
		if err != nil {
			return false, fmt.Errorf("读取原文本任务渠道身份失败：%w", err)
		}
		if binding.ChannelID != strings.TrimSpace(choice.ChannelID) {
			return false, nil
		}
	}
	// Very old tasks did not persist a model identity. Keep their replay behavior
	// because there is no reliable evidence that the model changed.
	if strings.TrimSpace(task.Model) == "" {
		return true, nil
	}
	return dramaModelKeyMatches(strings.TrimSpace(task.Model), strings.TrimSpace(choice.ChannelID), strings.TrimSpace(choice.ModelKey)), nil
}

// dramaModelKeyMatches accepts both the current channel model key and the
// historical CHANNEL_ID::MODEL_KEY value persisted by older task creators.
func dramaModelKeyMatches(actual, channelID, expected string) bool {
	actual = strings.TrimSpace(actual)
	channelID = strings.TrimSpace(channelID)
	expected = strings.TrimSpace(expected)
	if actual == expected {
		return true
	}
	if separator := strings.LastIndex(actual, "::"); separator >= 0 {
		prefix, modelKey := strings.TrimSpace(actual[:separator]), strings.TrimSpace(actual[separator+2:])
		return modelKey == expected && prefix == channelID
	}
	return false
}

type GenerateDramaSegmentsRequest struct {
	ExpectedRevision *int64            `json:"expectedRevision,omitempty"`
	Segments         []int             `json:"segments"`
	VideoModel       *DramaModelChoice `json:"videoModel"`
	OnlySelected     bool              `json:"onlySelected,omitempty"`
	RetryFailed      bool              `json:"retryFailed,omitempty"`
}

func (req GenerateDramaSegmentsRequest) segmentIndexes() ([]int, error) {
	if len(req.Segments) == 0 || len(req.Segments) > production.MaxScriptShots {
		return nil, BadAuthRequest(fmt.Sprintf("请选择 1 至 %d 个剧情段", production.MaxScriptShots))
	}
	indexes := slices.Clone(req.Segments)
	slices.Sort(indexes)
	return slices.Compact(indexes), nil
}

// GenerateDramaSegments 显式请求剧情段视频重生成，所有段先校验再统一写入。
func (s *Service) GenerateDramaSegments(userID, projectID, episodeID string, req GenerateDramaSegmentsRequest) (map[string]any, error) {
	if req.RetryFailed && (!req.OnlySelected || req.VideoModel != nil) {
		return nil, BadAuthRequest("失败重试只能使用原模型并仅处理选中的剧情段")
	}
	project, p, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, err
	}
	indexes, err := req.segmentIndexes()
	if err != nil {
		return nil, err
	}
	episode, err := s.repo.DramaEpisode(project.ID, episodeID)
	if err != nil {
		return nil, err
	}
	if episode.RewriteReviewRequired {
		return nil, BadAuthRequest("请先确认本集重写后的全部提示词，再生成视频")
	}
	if req.ExpectedRevision != nil && *req.ExpectedRevision != episode.Revision {
		return nil, NewAppError(409, "本集已变化，请刷新后重新生成")
	}
	settings := parseDramaSettings(p.SettingsJSON)
	if settings.ReviewMode == DramaReviewSample && episode.Number != 1 && !p.SampleApproved {
		return nil, BadAuthRequest("请先确认第 1 集样片")
	}
	var modelJSON *string
	if req.VideoModel != nil {
		encoded := ""
		if !req.VideoModel.Empty() {
			if err := s.requireDramaModelOption(userID, "video", *req.VideoModel); err != nil {
				return nil, err
			}
			b, _ := json.Marshal(req.VideoModel)
			encoded = string(b)
		}
		modelJSON = &encoded
	}
	rows, err := s.repo.DramaSegments(episode.ID)
	if err != nil {
		return nil, err
	}
	known := map[int]model.DramaSegment{}
	for _, row := range rows {
		known[row.SegmentIndex] = row
	}
	shots, err := s.repo.DramaShots(episode.ID)
	if err != nil {
		return nil, err
	}
	duration := map[int]int64{}
	cuts := map[int]bool{}
	for i, shot := range shots {
		if i == 0 || shots[i-1].SegmentIndex != shot.SegmentIndex {
			cuts[shot.SegmentIndex] = i == 0 || settings.VideoContinuity == DramaContinuityScene && dramaSceneCut(shots, i)
		}
		duration[shot.SegmentIndex] += shot.DurationMs
	}
	run := dramaRun{s: s}
	// 模型与时长检查不占用写事务。只在锁定目标、排除原单恢复项后才应用新生成的准入结果。
	check := func(index int, seg model.DramaSegment) error {
		if !dramaPromptReady(seg) {
			return BadAuthRequest("请先核对并保存完整视频提示词，也可选择 AI 撰写")
		}
		if mediaBusyStatus(seg.VideoStatus) {
			return BadAuthRequest("剧情段视频正在生成或排队")
		}
		if modelJSON != nil {
			seg.VideoModelJSON = *modelJSON
		}
		profile, err := run.videoProfile(segmentVideoChoice(seg, settings.Models.Video))
		if err != nil {
			return err
		}
		if issue := profile.screen(settings.AspectRatio, profile.effectiveResolution(settings.VideoResolution)).Issue; issue != "" {
			return BadAuthRequest(issue)
		}
		if issue := profile.continuityIssue(settings); issue != "" && !cuts[index] {
			return BadAuthRequest(issue)
		}
		draft := dramaSegmentDraft{view: DramaSegmentView{DurationMs: duration[index]}, passthrough: episode.Passthrough}
		seconds, err := draft.requestSeconds(settings, profile.Durations)
		if err != nil {
			return BadAuthRequest(fmt.Sprintf("第 %d 段：%s", index+1, err.Error()))
		}
		if err := segPromptDurationIssue(seg, seconds); err != nil {
			return BadAuthRequest(err.Error())
		}
		return nil
	}
	work := dramaSegmentWork{
		kind: model.DramaJobSegmentVideo, videoModelJSON: modelJSON, releaseEpisode: !req.OnlySelected && !episode.HistoryMediaHeld,
		project: project, retryFailed: req.RetryFailed, known: known, admission: make(map[int]error, len(indexes)),
	}
	for _, index := range indexes {
		seg, ok := known[index]
		if !ok {
			return nil, BadAuthRequest("剧情段不存在")
		}
		if req.RetryFailed && seg.VideoStatus != model.DramaMediaFailed {
			return nil, NewAppError(409, "所选剧情段已不再是失败状态，请刷新后重试")
		}
		work.admission[index] = check(index, seg)
	}
	return s.queueDramaSegmentWork(p, episode, indexes, work)
}

type dramaSegmentWork struct {
	kind           string
	videoModelJSON *string
	releaseEpisode bool
	project        *model.Project
	retryFailed    bool
	known          map[int]model.DramaSegment
	admission      map[int]error
}

func (s *Service) queueDramaSegmentWork(row *model.DramaProduction, episode *model.DramaEpisode, indexes []int, work dramaSegmentWork) (map[string]any, error) {
	kind, videoModelJSON := work.kind, work.videoModelJSON
	if err := requireDramaStoryboardDecision(episode); err != nil {
		return nil, err
	}
	var exhausted bool
	if row.Status == model.DramaStatusPaused || row.Status == model.DramaStatusCompleted && kind == model.DramaJobSegmentPrompt {
		var err error
		exhausted, err = s.dramaBudgetExhausted(row)
		if err != nil {
			return nil, err
		}
	}
	var queued, recovered, held int
	selected := indexes
	err := s.repo.WithDramaEpisodeRevision(row.ProjectID, episode.ID, episode.Revision, func(repo *repository.Repository) error {
		status, err := repo.DramaProductionStatusForUpdate(row.ProjectID)
		if err != nil {
			return err
		}
		row.Status = status
		if status == model.DramaStatusDraft {
			return BadAuthRequest("请先开始制作")
		}
		var protected map[string]string
		if kind == model.DramaJobSegmentVideo {
			var recoveries []dramaSegmentRecovery
			indexes, recoveries, held, err = s.planDramaSegmentRecovery(repo, work, episode.ID, selected)
			if err != nil {
				return err
			}
			for _, index := range indexes {
				if issue := work.admission[index]; issue != nil {
					return issue
				}
			}
			if err := s.recoverDramaSegmentWork(repo, recoveries); err != nil {
				return err
			}
			recovered = len(recoveries)
			if len(indexes) == 0 {
				return nil
			}
			if recovered+held > 0 {
				protected = make(map[string]string, len(selected))
				for _, i := range selected {
					protected[work.known[i].ID] = model.DramaMediaFailed
				}
				for _, i := range indexes {
					delete(protected, work.known[i].ID)
				}
				for _, item := range recoveries {
					protected[item.job.ShotID] = model.DramaMediaRunning
				}
			}
		}
		if exhausted {
			return BadAuthRequest("已达到预算上限（含画布精修花费），请先提高预算")
		}
		segments, err := repo.RequestDramaSegmentWork(row.ProjectID, episode.ID, indexes, kind, videoModelJSON)
		if err != nil {
			return err
		}
		queued = len(segments)
		if len(protected) > 0 {
			// 前段重做可能让已恢复或待核对的连带段失效，必须整批回滚。
			rows, err := repo.DramaSegments(episode.ID)
			if err != nil {
				return err
			}
			for _, seg := range rows {
				expected, ok := protected[seg.ID]
				if !ok {
					continue
				}
				if seg.Revision != work.known[seg.SegmentIndex].Revision || seg.VideoStatus != expected {
					return NewAppError(409, "重做前段会使后段的原结果过期，请分开处理")
				}
				delete(protected, seg.ID)
			}
			if len(protected) > 0 {
				return repository.ErrDramaSegmentChanged
			}
		}
		if status != model.DramaStatusPaused && kind == model.DramaJobSegmentVideo {
			if work.releaseEpisode {
				if err := s.releaseDramaEpisodes(repo, row.ProjectID, []string{episode.ID}); err != nil {
					return err
				}
			} else if err := s.queueDramaShotReferenceImages(repo, row.ProjectID, []string{episode.ID}, indexes); err != nil {
				return err
			}
		}
		rank, label := dramaRankVideo, "视频"
		if kind == model.DramaJobSegmentPrompt {
			rank, label = dramaRankPrompt, "视频提示词"
		}
		now := time.Now()
		jobs := make([]model.DramaJob, 0, len(segments))
		for _, segment := range segments {
			previous := dramaPreviousSegmentWork{Status: segment.PromptStatus, Error: segment.PromptError}
			if kind == model.DramaJobSegmentVideo {
				previous = dramaPreviousSegmentWork{Status: segment.VideoStatus, Error: segment.VideoError}
				if videoModelJSON != nil {
					previous.VideoModelJSON = &segment.VideoModelJSON
				}
			}
			payload, _ := json.Marshal(dramaRevisionPayload{Revision: segment.Revision + 1, PreviousWork: &previous})
			jobs = append(jobs, model.DramaJob{
				ID: newID(), ProjectID: row.ProjectID, EpisodeID: episode.ID, ShotID: segment.ID, Kind: kind,
				Status: model.DramaJobQueued, RunWhilePaused: status == model.DramaStatusPaused || status == model.DramaStatusCompleted && kind == model.DramaJobSegmentPrompt, PayloadJSON: string(payload),
				Priority:  segmentPriority(rank, episode.Number, segment.SegmentIndex),
				Label:     fmt.Sprintf("第 %d 集 第 %d 段%s", episode.Number, segment.SegmentIndex+1, label),
				CreatedAt: now, UpdatedAt: now,
			})
		}
		return repo.CreateDramaJobs(jobs)
	})
	if errors.Is(err, repository.ErrDramaEpisodeRevisionConflict) || errors.Is(err, repository.ErrDramaSegmentChanged) || errors.Is(err, repository.ErrDramaJobChanged) || errors.Is(err, repository.ErrTaskStateConflict) {
		return nil, NewAppError(409, "本集剧情段已变化，请刷新后重新生成")
	}
	if err != nil {
		return nil, err
	}
	if recovered > 0 {
		s.wakeTaskDispatcher()
	}
	if row.Status == model.DramaStatusCompleted && kind != model.DramaJobSegmentPrompt && queued > 0 {
		if err := s.resumeDrama(row); err != nil {
			return nil, err
		}
	}
	s.wakeDramaScheduler()
	result := map[string]any{"queued": queued}
	if kind == model.DramaJobSegmentVideo {
		result["recovered"], result["held"] = recovered, held
		if work.retryFailed {
			result["queued"] = queued + recovered
		}
	}
	return result, nil
}

func mediaBusyStatus(status string) bool {
	return status == model.DramaMediaQueued || status == model.DramaMediaRunning
}

// requireDramaModelOption 只接受当前目录中可由服务端执行的模型，防止提交任意渠道标识。
func (s *Service) requireDramaModelOption(userID string, capability string, choice DramaModelChoice) error {
	_, err := s.lookupDramaModelOption(userID, capability, choice)
	return err
}

func (s *Service) lookupDramaModelOption(userID string, capability string, choice DramaModelChoice) (DramaModelOption, error) {
	options, unavailable, err := s.dramaModelOptions(userID, capability)
	if err != nil {
		return DramaModelOption{}, err
	}
	for _, item := range unavailable {
		if dramaSameChoice(item.Choice, choice) {
			return DramaModelOption{}, BadAuthRequest("所选模型不能用于短剧：" + item.Reason)
		}
	}
	for _, option := range options {
		if dramaSameChoice(option.Choice, choice) {
			return option, nil
		}
	}
	return DramaModelOption{}, BadAuthRequest("所选" + map[string]string{"text": "文本", "image": "图片", "video": "视频"}[capability] + "模型不可用，请重新选择")
}

func dramaSameChoice(a, b DramaModelChoice) bool {
	if a.LogicalModelID != "" || b.LogicalModelID != "" {
		return a.LogicalModelID == b.LogicalModelID
	}
	return a.ChannelID == b.ChannelID && a.ModelKey == b.ModelKey
}

// releaseDramaEpisodes 放行指定集的视频生成，并把这些集引用、尚未请求的参考图标记为待生成。
func (s *Service) releaseDramaEpisodes(repo *repository.Repository, projectID string, episodeIDs []string) error {
	if len(episodeIDs) == 0 {
		return nil
	}
	for _, id := range episodeIDs {
		episode, err := repo.DramaEpisode(projectID, id)
		if err != nil {
			return err
		}
		if episode.RewriteReviewRequired {
			return BadAuthRequest("请先确认本集重写后的全部提示词，再放行视频")
		}
		if !episode.MediaReleased || episode.HistoryMediaHeld {
			if err := repo.UpdateDramaEpisodeUser(episode.ID, map[string]any{"media_released": true, "history_media_held": false}); err != nil {
				return err
			}
		}
	}
	return s.queueDramaShotReferenceImages(repo, projectID, episodeIDs, nil)
}

func (s *Service) queueDramaShotReferenceImages(repo *repository.Repository, projectID string, episodeIDs []string, indexes []int) error {
	p, err := repo.DramaProduction(projectID)
	if err != nil {
		return err
	}
	settings := parseDramaSettings(p.SettingsJSON)
	assets, err := repo.DramaCasts(projectID)
	if err != nil {
		return err
	}
	casts := make(map[string]model.DramaCast, len(assets))
	for _, cast := range assets {
		casts[cast.ID] = cast
	}
	lookup := func(id string) (model.DramaCast, bool) { cast, ok := casts[id]; return cast, ok }
	// 必须在当前写事务中读取段覆盖模型和参考配置，否则切换模型时会按旧上限补图。
	run := dramaRun{s: &Service{repo: repo, pluginRuntime: s.pluginRuntime, pluginRuntimeErr: s.pluginRuntimeErr}}
	for _, episodeID := range episodeIDs {
		shots, err := repo.DramaShots(episodeID)
		if err != nil {
			return err
		}
		rows, err := repo.DramaSegments(episodeID)
		if err != nil {
			return err
		}
		drafts := buildDramaSegmentDrafts(settings, dramaBibleMeta{}, shots, casts, rows)
		for i, draft := range drafts {
			if i >= len(rows) || rows[i].SegmentIndex != draft.view.Index {
				return repository.ErrDramaSegmentChanged
			}
			row := rows[i]
			if len(indexes) > 0 && !slices.Contains(indexes, row.SegmentIndex) {
				continue
			}
			if row.VideoStatus != model.DramaMediaQueued && row.VideoStatus != "" {
				if row.VideoResourceID != "" || (row.VideoStatus != model.DramaMediaStale && row.VideoStatus != model.DramaMediaDraft) {
					continue
				}
				updated, err := repo.UpdateDramaSegmentRevision(row.ID, row.Revision, map[string]any{"video_status": "", "video_error": ""})
				if err != nil {
					return err
				}
				if !updated {
					return repository.ErrDramaSegmentChanged
				}
			}
			if len(draft.view.Request.References) == 0 {
				continue
			}
			profile, err := run.videoProfile(segmentVideoChoice(row, settings.Models.Video))
			if err != nil {
				return err
			}
			tail := i > 0 && !settings.parallelVideo() && (settings.VideoContinuity != DramaContinuityScene || !draft.input.NewScene)
			slots := profile.plannedImageSlots(settings, tail)
			pending, _ := dramaReferencesInProgress(draft.view.Request.References, slots, lookup, true)
			for _, cast := range pending {
				if mediaBusyStatus(cast.ImageStatus) {
					continue
				}
				if _, err := repo.UpdateDramaCastIf(cast.ID, []string{"", model.DramaMediaDraft}, map[string]any{"image_status": model.DramaMediaQueued}); err != nil {
					return err
				}
				cast.ImageStatus = model.DramaMediaQueued
				casts[cast.ID] = cast
			}
		}
	}
	return nil
}

// queueUnrequestedDramaCastImages 把作品里尚未请求的参考图（含草稿造型）排进队列。
// 「生成全部参考图」走这里，避免造型一直停在 draft、只能手工逐个点。
func queueUnrequestedDramaCastImages(repo *repository.Repository, projectID string) error {
	casts, err := repo.DramaCasts(projectID)
	if err != nil {
		return err
	}
	for _, cast := range casts {
		if cast.Locked || !dramaCastHasImageBrief(cast) {
			continue
		}
		if _, err := repo.UpdateDramaCastIf(cast.ID, []string{"", model.DramaMediaDraft}, map[string]any{"image_status": model.DramaMediaQueued}); err != nil {
			return err
		}
	}
	return nil
}

// ReleaseDramaMedia 是手动生图模式的“开始生图”：先确认剧情、分镜和资产，再按需放行。
func (s *Service) ReleaseDramaMedia(userID string, projectID string, req ReleaseDramaMediaRequest) (DramaSummary, error) {
	project, productionRow, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return DramaSummary{}, err
	}
	err = s.repo.Transaction(func(repo *repository.Repository) error {
		switch req.Target {
		case "episodes":
			if len(req.EpisodeIDs) == 0 || len(req.EpisodeIDs) > 500 {
				return BadAuthRequest("请选择要生成画面的集")
			}
			return s.releaseDramaEpisodes(repo, project.ID, req.EpisodeIDs)
		case "all":
			episodes, err := repo.DramaEpisodes(project.ID)
			if err != nil {
				return err
			}
			ids := make([]string, 0, len(episodes))
			for _, episode := range episodes {
				ids = append(ids, episode.ID)
			}
			if err := s.releaseDramaEpisodes(repo, project.ID, ids); err != nil {
				return err
			}
		case "assets":
		default:
			return BadAuthRequest("请选择要放行的范围")
		}
		if err := repo.UpdateDramaProduction(project.ID, map[string]any{"assets_released": true}); err != nil {
			return err
		}
		return queueUnrequestedDramaCastImages(repo, project.ID)
	})
	if err != nil {
		return DramaSummary{}, err
	}
	if err := s.requestDramaWork(productionRow); err != nil {
		return DramaSummary{}, err
	}
	return s.DramaSummary(userID, projectID)
}

func (s *Service) checkDramaSegmentDuration(projectID string, p *model.DramaProduction, shot model.DramaShot, nextMs int64) error {
	shots, err := s.repo.DramaShots(shot.EpisodeID)
	if err != nil {
		return err
	}
	total := nextMs
	for _, item := range shots {
		if item.SegmentIndex == shot.SegmentIndex && item.ID != shot.ID {
			total += item.DurationMs
		}
	}
	segments, err := s.repo.DramaSegments(shot.EpisodeID)
	if err != nil {
		return err
	}
	choice := parseDramaSettings(p.SettingsJSON).Models.Video
	for _, segment := range segments {
		if segment.SegmentIndex == shot.SegmentIndex {
			choice = segmentVideoChoice(segment, choice)
		}
	}
	profile, err := s.dramaVideoProfile(choice)
	if err != nil {
		return err
	}
	if limit := int64(profile.maxSeconds()) * 1000; total > limit {
		return BadAuthRequest(fmt.Sprintf("本段合计 %.1f 秒，超过视频模型单次最长 %d 秒；请缩短镜头或重新改编本集", float64(total)/1000, profile.maxSeconds()))
	}
	return nil
}
