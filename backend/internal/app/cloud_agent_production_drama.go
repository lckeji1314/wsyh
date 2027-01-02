package app

import (
	"context"
	"slices"
	"strings"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// A production grant lives with the existing short-drama approval. Never infer
// permission for a replacement episode from the position of a deleted one.
type directorDramaScope struct {
	ProductionID string         `json:"productionId"`
	EpisodeLimit int            `json:"episodeLimit,omitempty"`
	Episodes     map[int]string `json:"episodes"`
}
type directorStartRequest struct {
	EpisodeIDs      []string `json:"episodeIds,omitempty"`
	EpisodeLimit    int      `json:"episodeLimit,omitempty"`
	MaxMicrocredits int64    `json:"maxMicrocredits"`
}
type directorStart struct {
	ctx    context.Context
	action productionAction
	scope  directorDramaScope
	models DramaModels
}

func (d *directorDramaScope) valid() bool {
	if d == nil || strings.TrimSpace(d.ProductionID) == "" || d.EpisodeLimit < 0 || d.EpisodeLimit > 100 || len(d.Episodes) > 100 || d.EpisodeLimit == 0 && len(d.Episodes) == 0 {
		return false
	}
	seen := map[string]bool{}
	for n, id := range d.Episodes {
		if n < 1 || d.EpisodeLimit > 0 && n > d.EpisodeLimit || strings.TrimSpace(id) == "" || seen[id] {
			return false
		}
		seen[id] = true
	}
	return true
}

func (d *directorDramaScope) includes(number int, id string) bool {
	if number < 1 || id == "" {
		return false
	}
	if frozen, ok := d.Episodes[number]; ok {
		return frozen == id
	}
	return number <= d.EpisodeLimit
}

func (a *dramaApproval) directed() bool { return a != nil && a.Director != nil }

func freezeDirectorScope(productionID string, req directorStartRequest, episodes []model.DramaEpisode) (directorDramaScope, error) {
	d := directorDramaScope{ProductionID: productionID, EpisodeLimit: req.EpisodeLimit, Episodes: map[int]string{}}
	if (req.EpisodeLimit != 0) == (len(req.EpisodeIDs) != 0) || len(req.EpisodeIDs) > 100 {
		return d, BadAuthRequest("请选择前 1 到 100 集或明确的分集 ID 列表")
	}
	for _, ep := range episodes {
		if ep.Number <= d.EpisodeLimit || slices.Contains(req.EpisodeIDs, ep.ID) {
			d.Episodes[ep.Number] = ep.ID
		}
	}
	if !d.valid() || len(req.EpisodeIDs) > 0 && len(req.EpisodeIDs) != len(d.Episodes) {
		return d, BadAuthRequest("指定分集重复、不属于当前短剧或范围无效")
	}
	return d, nil
}

func (d *directorDramaScope) selectEpisodes(rows []model.DramaEpisode) ([]model.DramaEpisode, error) {
	selected := make([]model.DramaEpisode, 0, len(d.Episodes))
	matched := 0
	for _, ep := range rows {
		if !d.includes(ep.Number, ep.ID) {
			continue
		}
		selected = append(selected, ep)
		if d.Episodes[ep.Number] == ep.ID {
			matched++
		}
	}
	if matched != len(d.Episodes) {
		return nil, errDramaApprovalChanged
	}
	return selected, nil
}

// Only referenced cast images and their parent character may be purchased.
func directorCastRefs(repo *repository.Repository, projectID string, eps []model.DramaEpisode, casts []model.DramaCast) (map[string]bool, error) {
	refs := map[string]bool{}
	ids := make([]string, 0, len(eps))
	for _, ep := range eps {
		if ep.Stage != model.DramaEpisodeDone && !ep.HistoryMediaHeld && !ep.RewriteReviewRequired {
			ids = append(ids, ep.ID)
		}
	}
	if len(ids) == 0 {
		return refs, nil
	}
	shots, err := repo.DramaDirectorReferences(projectID, ids)
	if err != nil {
		return nil, err
	}
	for _, shot := range shots {
		for _, id := range dramaShotCastIDs(shot) {
			if id != "" {
				refs[id] = true
			}
		}
	}
	for _, cast := range casts {
		if refs[cast.ID] && cast.ParentID != "" {
			refs[cast.ParentID] = true
		}
	}
	return refs, nil
}

func (r *dramaRun) authorizedDirectorRender(id string) bool {
	return !r.approval.directed() || r.directorEpisodes[id]
}

func (r *dramaRun) directorAllows(job *model.DramaJob) bool {
	if !r.approval.directed() {
		return true
	}
	if job.EpisodeID != "" {
		return r.directorEpisodes[job.EpisodeID]
	}
	switch job.Kind {
	case model.DramaJobBible, model.DramaJobPlan:
		return true
	case model.DramaJobCastImage:
		return r.directorCasts[job.CastID]
	}
	return false
}

func checkDirectorDispatch(tx *repository.Repository, grant *dramaApproval, job *model.DramaJob) error {
	if !grant.directed() {
		return nil
	}
	if job.AutoRetry > 0 {
		return errDramaApprovalChanged
	}
	if job.EpisodeID != "" {
		ep, err := tx.DramaEpisode(job.ProjectID, job.EpisodeID)
		if err != nil {
			return err
		}
		if !grant.Director.includes(ep.Number, ep.ID) {
			return errDramaApprovalChanged
		}
		return nil
	}
	if job.Kind == model.DramaJobBible || job.Kind == model.DramaJobPlan {
		return nil
	}
	if job.Kind != model.DramaJobCastImage {
		return errDramaApprovalChanged
	}
	rows, err := tx.DramaEpisodes(job.ProjectID)
	if err != nil {
		return err
	}
	selected, err := grant.Director.selectEpisodes(rows)
	if err != nil {
		return err
	}
	casts, err := tx.DramaCasts(job.ProjectID)
	if err != nil {
		return err
	}
	refs, err := directorCastRefs(tx, job.ProjectID, selected, casts)
	if err != nil {
		return err
	}
	if !refs[job.CastID] {
		return errDramaApprovalChanged
	}
	return nil
}

func (s *Service) productionDrama(ctx context.Context, a productionAction) (productionResult, error) {
	var out productionResult
	if err := ctx.Err(); err != nil {
		return out, err
	}
	if a.Domain != "drama" || a.UserID == "" || a.ProjectID == "" || a.State == nil || a.State.Request.Production == nil || a.ProductionID == "" || a.State.Request.Production.ID != a.ProductionID || (a.ProjectID != a.State.Request.Production.ProjectID && (a.State.Request.Production.ProjectID != "" || !s.directorDramaProjectAllowed(a.UserID, a.ProductionID, a.ProjectID))) || a.SourceIndex != nil || a.State.Request.TargetScope != nil {
		return out, BadAuthRequest("请先指定本次制作的短剧项目")
	}
	if err := s.RequireFeature(FeatureShortDrama); err != nil {
		return out, err
	}
	project, p, err := s.dramaForUser(a.UserID, a.ProjectID)
	if err != nil {
		return out, err
	}
	if project.ID != a.ProjectID || project.Type != "short-drama" || project.Status != model.ProjectStatusActive || p.UserID != a.UserID {
		return out, NotFound("短剧作品不可用")
	}
	if a.Mode != "read" && a.State.Request.PermissionMode == "read_only" {
		return out, Forbidden("只读模式不能执行短剧制作")
	}
	if a.Mode == "execute" {
		if a.Binding == nil {
			return out, Forbidden("缺少短剧操作授权")
		}
		if err := validateProductionReworkBinding(a, a.Binding.ObjectVersion, a.Binding.AuthorizedMicrocredits); err != nil {
			return out, err
		}
	} else if a.Mode != "read" && a.Mode != "prepare" {
		return out, BadAuthRequest("短剧操作方式无效")
	}
	switch a.Action {
	case "voice_list", "voice_batch", "voice_cancel", "voice_adopt":
		return s.productionDramaVoice(ctx, a)
	case "render_read", "render_start", "render_adopt":
		return s.productionDramaRender(ctx, a)
	case "summary", "jobs", "episode", "facts":
		if a.Mode != "read" {
			return out, BadAuthRequest("此动作仅供查询")
		}
		return s.readDirectorDrama(a)
	}
	if a.Mode == "read" {
		return out, Forbidden("制作操作需要单独审批")
	}
	if a.OperationKey == "" || a.ProductionID == "" {
		return out, BadAuthRequest("短剧制作缺少稳定的操作身份")
	}
	switch a.Action {
	case "start":
		return s.startDirectorDrama(ctx, a, p)
	case "pause", "approve_sample", "approve_episode", "release_media":
		return s.reviewDirectorDrama(ctx, a, p)
	}
	return out, BadAuthRequest("不支持的短剧制作操作")
}

func (s *Service) readDirectorDrama(a productionAction) (productionResult, error) {
	var out productionResult
	var page struct {
		Offset int `json:"offset"`
		Limit  int `json:"limit"`
	}
	if err := decodeCloudAgentJSONObject(firstNonEmpty(string(a.Params), "{}"), &page); err != nil {
		return out, cloudAgentJSONArgumentError(err)
	}
	if page.Offset < 0 || page.Offset > 100000 || page.Limit < 0 || page.Limit > 40 {
		return out, BadAuthRequest("短剧目录每页最多 40 项")
	}
	if page.Limit == 0 {
		page.Limit = 12
	}
	bounds := func(count int) (int, int) { return min(count, page.Offset), min(count, page.Offset+page.Limit) }
	switch a.Action {
	case "summary":
		if a.ObjectID != "" {
			return out, BadAuthRequest("查询作品概览无需指定分集")
		}
		v, err := s.DramaSummary(a.UserID, a.ProjectID)
		if err != nil {
			return out, err
		}
		from, to := bounds(len(v.Episodes))
		eps := make([]map[string]any, 0, to-from)
		for _, ep := range v.Episodes[from:to] {
			eps = append(eps, map[string]any{"episodeId": ep.ID, "number": ep.Number, "title": ep.Title, "revision": ep.Revision, "stage": ep.Stage, "awaitingMedia": ep.AwaitingMedia, "finalResourceId": ep.FinalResourceID, "finalStale": ep.FinalStale, "stats": ep.Stats})
		}
		out.Data = map[string]any{"projectId": v.Project.ID, "name": v.Project.Name, "status": v.Production.Status, "reviewMode": v.Production.Settings.ReviewMode, "mediaMode": v.Production.Settings.MediaMode, "pauseReason": v.Production.PauseReason, "sampleApproved": v.Production.SampleApproved, "budgetMicrocredits": v.Production.BudgetMicrocredits, "spentMicrocredits": v.Production.SpentMicrocredits, "heldMicrocredits": v.Production.HeldMicrocredits, "revision": v.Production.Revision, "episodes": eps, "more": to < len(v.Episodes), "workflow": v.Workflow}
	case "jobs":
		if a.ObjectID != "" || page.Offset+page.Limit > 200 {
			return out, BadAuthRequest("仅可分页读取作品最近 200 条作业")
		}
		jobs, err := s.DramaJobs(a.UserID, a.ProjectID, min(200, page.Offset+page.Limit+1))
		if err != nil {
			return out, err
		}
		from, to := bounds(len(jobs))
		out.Data = map[string]any{"jobs": jobs[from:to], "more": to < len(jobs), "window": 200}
	case "episode":
		if a.ObjectID == "" {
			return out, BadAuthRequest("请从当前作品目录选择一集")
		}
		v, err := s.DramaEpisodeDetail(a.UserID, a.ProjectID, a.ObjectID)
		if err != nil {
			return out, err
		}
		ep := v.Episode
		from, to := bounds(len(v.Segments))
		segs := make([]map[string]any, 0, to-from)
		for _, seg := range v.Segments[from:to] {
			segs = append(segs, map[string]any{"segmentId": seg.ID, "index": seg.Index, "revision": seg.Revision, "shotIds": seg.ShotIDs, "durationMs": seg.DurationMs, "promptStatus": seg.PromptStatus, "videoStatus": seg.VideoStatus, "resourceId": seg.VideoResourceID, "tailId": seg.TailFrameResourceID})
		}
		out.Data = map[string]any{"episodeId": ep.ID, "number": ep.Number, "revision": ep.Revision, "stage": ep.Stage, "reviewSnapshot": v.ReviewSnapshot, "mediaReleased": ep.MediaReleased, "approved": ep.Approved, "finalResourceId": ep.FinalResourceID, "finalStale": ep.FinalStale, "durationMs": v.FinalDurationMs, "segments": segs, "more": to < len(v.Segments)}
	case "facts":
		board, err := s.DramaStoryFacts(a.UserID, a.ProjectID, a.ObjectID)
		if err != nil {
			return out, err
		}
		from, to := bounds(len(board.Facts))
		items := make([]map[string]any, 0, to-from)
		for _, fact := range board.Facts[from:to] {
			items = append(items, map[string]any{"id": fact.ID, "episodeId": fact.EpisodeID, "shotId": fact.ShotID, "subject": fact.SubjectName, "predicate": fact.Predicate, "topic": fact.Topic, "value": fact.Value, "status": fact.Status, "revision": fact.Revision, "storyOrder": fact.StoryOrder, "untilOrder": fact.UntilOrder, "sourceStale": fact.SourceStale})
		}
		out.Data = map[string]any{"facts": items, "more": board.Truncated || to < len(board.Facts), "issues": board.Issues[:min(8, len(board.Issues))], "issueCount": len(board.Issues)}
	}
	return out, nil
}

func (s *Service) startDirectorDrama(ctx context.Context, a productionAction, row *model.DramaProduction) (productionResult, error) {
	var out productionResult
	if a.ObjectID != "" {
		return out, BadAuthRequest("短剧开工请在参数中指定制作集数")
	}
	var req directorStartRequest
	if err := decodeCloudAgentJSONObject(string(a.Params), &req); err != nil {
		return out, cloudAgentJSONArgumentError(err)
	}
	if req.MaxMicrocredits <= 0 {
		return out, BadAuthRequest("短剧开工需要明确的本次积分上限")
	}
	key := "agdr-" + creationHash([]string{a.UserID, a.ProjectID, a.OperationKey})
	stored, err := readStoredDramaSettings(row.SettingsJSON)
	if err != nil {
		return out, err
	}
	if stored.Approval.directed() && stored.Approval.ID == key && stored.Approval.Director.ProductionID == a.ProductionID && a.Mode == "execute" {
		return s.pollProductionDrama(ctx, a)
	}
	if row.Status != model.DramaStatusDraft && row.Status != model.DramaStatusPaused && row.Status != model.DramaStatusCompleted {
		return out, BadAuthRequest("请先暂停当前排产后再调整制作范围")
	}
	plan, err := s.planExternalDramaProject(a.UserID, a.ProjectID, true)
	if err != nil {
		return out, err
	}
	if err = plan.quote(s); err != nil {
		return out, err
	}
	if plan.estimate.QuoteRevision == "" || plan.estimate.QuoteStatus != "priced" || plan.estimate.MaxMicrocredits <= 0 {
		return out, BadAuthRequest("无法核对完整短剧模型报价，未提交，请先核实渠道和价格")
	}
	if plan.production.BudgetMicrocredits > 0 && req.MaxMicrocredits > plan.production.BudgetMicrocredits-plan.spent-plan.held {
		return out, BadAuthRequest("本次上限超过扣除已用及冻结费用后的短剧预算")
	}
	eps, err := s.repo.DramaEpisodes(a.ProjectID)
	if err != nil {
		return out, err
	}
	scope, err := freezeDirectorScope(a.ProductionID, req, eps)
	if err != nil {
		return out, err
	}
	if plan.production.PlanDone && scope.EpisodeLimit > len(scope.Episodes) {
		return out, BadAuthRequest("制作范围包含不存在的集，请按当前分集目录选择")
	}
	snapshot, err := mcpDramaSnapshot(s.repo, a.UserID, a.ProjectID)
	if err != nil {
		return out, err
	}
	out.Version = creationHash([]any{"drama-director-v1", snapshot, scope, plan.settings.Models, plan.estimate.QuoteRevision, req.MaxMicrocredits})
	out.QuoteMicrocredits = req.MaxMicrocredits
	out.NativeJobID = key
	out.Data = map[string]any{"projectId": a.ProjectID, "name": plan.project.Name, "episodeLimit": req.EpisodeLimit, "episodeIds": req.EpisodeIDs, "maxMicrocredits": req.MaxMicrocredits, "wholeProjectEstimate": plan.estimate, "models": plan.settings.Models, "mediaMode": plan.settings.MediaMode, "reviewMode": plan.settings.ReviewMode, "scope": "包含必要的作品设定和分集规划，限所选集的分镜、参考图和视频。额外付费返工需再次确认。"}
	if a.Mode == "prepare" {
		return out, nil
	}
	if err = validateProductionReworkBinding(a, out.Version, out.QuoteMicrocredits); err != nil {
		return productionResult{}, err
	}
	auth := &directorStart{ctx: ctx, action: a, scope: scope, models: plan.settings.Models}
	if _, err = s.activateDramaGrant(a.UserID, a.ProjectID, key, "", req.MaxMicrocredits, plan.production.Revision, snapshot, auth, plan.estimate); err != nil {
		return productionResult{}, err
	}
	out.Pending = true
	return out, nil
}

type directorReviewRequest struct {
	Revision        *int64 `json:"revision"`
	ReviewSnapshot  string `json:"reviewSnapshot"`
	FinalResourceID string `json:"finalResourceId,omitempty"`
}

func (s *Service) reviewDirectorDrama(ctx context.Context, a productionAction, row *model.DramaProduction) (productionResult, error) {
	var out productionResult
	stored, err := readStoredDramaSettings(row.SettingsJSON)
	if err != nil {
		return out, err
	}
	grant := stored.Approval
	if !grant.directed() || grant.Director.ProductionID != a.ProductionID {
		return out, Forbidden("本次制作尚未取得该短剧的排产授权")
	}
	if row.Status != model.DramaStatusRunning && a.Action != "approve_sample" {
		return out, BadAuthRequest("当前排产已停止，请核对原记录后重新申请开工")
	}
	var req directorReviewRequest
	if a.Action == "pause" || a.Action == "release_media" {
		if err := decodeCloudAgentJSONObject(firstNonEmpty(string(a.Params), "{}"), &struct{}{}); err != nil {
			return out, cloudAgentJSONArgumentError(err)
		}
	} else if err := decodeCloudAgentJSONObject(string(a.Params), &req); err != nil {
		return out, cloudAgentJSONArgumentError(err)
	}
	data := map[string]any{"projectId": a.ProjectID, "status": row.Status, "action": a.Action}
	version := []any{row.ProjectID, row.Revision, row.Status, grant.ID, a.Action, a.ObjectID}
	if a.Action == "pause" {
		if a.ObjectID != "" {
			return out, BadAuthRequest("暂停仅作用于整部作品的后续排产")
		}
		data["notice"] = "已提交的原任务仍可能结算"
	} else {
		if a.ObjectID == "" {
			return out, BadAuthRequest("请选择已获授权的分集")
		}
		detail, err := s.DramaEpisodeDetail(a.UserID, a.ProjectID, a.ObjectID)
		if err != nil {
			return out, err
		}
		ep := detail.Episode
		if !grant.Director.includes(ep.Number, ep.ID) || ep.RewriteReviewRequired || ep.HistoryMediaHeld {
			return out, dramaReviewConflict()
		}
		data["episodeId"], data["episodeNumber"], data["title"], data["resourceId"] = ep.ID, ep.Number, ep.Title, ep.FinalResourceID
		version = append(version, ep.Revision, detail.ReviewSnapshot, ep.FinalResourceID)
		if a.Action == "release_media" {
			if stored.MediaMode != DramaMediaManual || ep.MediaReleased || len(detail.Shots) == 0 {
				return out, BadAuthRequest("请先完成本集分镜，且只放行尚未授权的手动制作集")
			}
			snapshot, err := mcpDramaSnapshot(s.repo, a.UserID, a.ProjectID)
			if err != nil {
				return out, err
			}
			version = append(version, snapshot)
			data["notice"] = "仅放行本集引用的参考图和视频，沿用原排产剩余额度"
		} else {
			if req.Revision == nil || ep.Revision != *req.Revision || req.ReviewSnapshot == "" || detail.ReviewSnapshot != req.ReviewSnapshot {
				return out, dramaReviewConflict()
			}
			if a.Action == "approve_sample" {
				if stored.ReviewMode != DramaReviewSample || ep.Number != 1 || ep.Stage != model.DramaEpisodeDone || ep.FinalStale || ep.FinalResourceID == "" || ep.FinalResourceID != req.FinalResourceID || row.SampleApproved {
					return out, dramaReviewConflict()
				}
				data["notice"] = "确认已审阅首集成片，后续制作仍受排产范围和限额约束"
			} else if stored.ReviewMode != DramaReviewEvery || ep.Stage != model.DramaEpisodeReview || req.FinalResourceID != "" || ep.Approved {
				return out, dramaReviewConflict()
			}
		}
	}
	out.Version = creationHash(version)
	out.Data = data
	if a.Action != "pause" {
		out.NativeJobID = grant.ID
	}
	if a.Mode == "prepare" {
		return out, nil
	}
	if err = validateProductionReworkBinding(a, out.Version, 0); err != nil {
		return productionResult{}, err
	}
	approvalCheck := func(tx *repository.Repository) error { return checkProductionReworkWrite(ctx, tx, a) }
	if a.Action == "pause" || a.Action == "release_media" {
		err = s.repo.Transaction(func(tx *repository.Repository) error {
			latest, err := tx.DramaBillingProductionForUpdate(a.UserID, a.ProjectID)
			if err != nil {
				return err
			}
			if latest.Status != row.Status || latest.Revision != row.Revision || latest.SettingsJSON != row.SettingsJSON {
				return dramaReviewConflict()
			}
			if err := approvalCheck(tx); err != nil {
				return err
			}
			if a.Action == "pause" {
				return tx.UpdateDramaProduction(a.ProjectID, map[string]any{"status": model.DramaStatusPaused, "pause_reason": "已按用户要求暂停导演制作"})
			}
			ep, err := tx.DramaEpisodeForApproval(a.ProjectID, a.ObjectID)
			if err != nil {
				return err
			}
			if !grant.Director.includes(ep.Number, ep.ID) || ep.HistoryMediaHeld || ep.RewriteReviewRequired || ep.MediaReleased {
				return dramaReviewConflict()
			}
			fresh, err := mcpDramaSnapshot(tx, a.UserID, a.ProjectID)
			if err != nil {
				return err
			}
			if fresh != version[len(version)-1] {
				return dramaReviewConflict()
			}
			return s.releaseDramaEpisodes(tx, a.ProjectID, []string{ep.ID})
		})
	} else {
		err = s.approveDramaSnapshotChecked(row, a.ObjectID, ApproveDramaEpisodeRequest{Revision: req.Revision, ReviewSnapshot: req.ReviewSnapshot, FinalResourceID: req.FinalResourceID}, approvalCheck)
	}
	if err != nil {
		return productionResult{}, err
	}
	s.wakeDramaScheduler()
	latest, err := s.repo.DramaProduction(a.ProjectID)
	if err != nil {
		return productionResult{}, err
	}
	data["status"] = latest.Status
	if a.Action == "pause" && latest.Status != model.DramaStatusPaused {
		return productionResult{}, dramaReviewConflict()
	}
	if a.Action == "approve_sample" && !latest.SampleApproved {
		return productionResult{}, dramaReviewConflict()
	}
	if a.Action == "release_media" || a.Action == "approve_episode" {
		ep, err := s.repo.DramaEpisode(a.ProjectID, a.ObjectID)
		if err != nil {
			return productionResult{}, err
		}
		if a.Action == "release_media" && !ep.MediaReleased || a.Action == "approve_episode" && !ep.Approved {
			return productionResult{}, dramaReviewConflict()
		}
		data["revision"] = ep.Revision
	}
	out.ReceiptRef = a.ProjectID
	if a.ObjectID != "" {
		out.ReceiptRef = a.ObjectID
		// The approval changed the native gate, not the output. Retain
		// the original grant and follow its next concrete stop or delivery.
		firstOnly := a.Action == "approve_sample" && max(grant.Director.EpisodeLimit, len(grant.Director.Episodes)) == 1
		if !firstOnly {
			out.Pending = true
			out.ReceiptRef = ""
		}
	}
	return out, nil
}

func (s *Service) pollProductionDrama(ctx context.Context, a productionAction) (productionResult, error) {
	var out productionResult
	if err := ctx.Err(); err != nil {
		return out, err
	}
	if a.Binding == nil || a.UserID == "" || a.UserID != a.Binding.UserID || a.ProjectID == "" || a.ProjectID != a.Binding.ProjectID || a.Binding.ProductionID != a.ProductionID || a.Binding.Domain != "drama" || a.Action != a.Binding.Action || a.Binding.ObjectID != a.ObjectID {
		return out, Forbidden("短剧回执归属不匹配")
	}
	if err := s.RequireFeature(FeatureShortDrama); err != nil {
		return out, err
	}
	switch a.Action {
	case "voice_batch", "voice_adopt", "voice_cancel":
		return s.pollProductionDramaVoice(ctx, a)
	case "render_start", "render_adopt":
		return s.pollProductionDramaRender(ctx, a)
	case "start", "approve_sample", "approve_episode", "release_media":
	default:
		return out, BadAuthRequest("请直接核对本次短剧操作的原始回执")
	}
	project, row, err := s.dramaForUser(a.UserID, a.ProjectID)
	if err != nil {
		return out, err
	}
	if project.Status != model.ProjectStatusActive || row.UserID != a.UserID {
		return out, NotFound("短剧不可用")
	}
	stored, err := readStoredDramaSettings(row.SettingsJSON)
	if err != nil {
		return out, err
	}
	grant := stored.Approval
	if !grant.directed() || grant.Director.ProductionID != a.ProductionID || grant.ID != a.Binding.NativeJobID {
		return out, creationConflict("当前排产授权已切换，请核对原作业")
	}
	out.NativeJobID = grant.ID
	out.Version = a.Binding.ObjectVersion
	out.QuoteMicrocredits = a.Binding.AuthorizedMicrocredits
	summary, err := s.DramaSummary(a.UserID, a.ProjectID)
	if err != nil {
		return out, err
	}
	var selected, finished int
	var evidence []string
	var hold string
	for _, ep := range summary.Episodes {
		if !grant.Director.includes(ep.Number, ep.ID) {
			continue
		}
		selected++
		switch {
		case ep.Stage == model.DramaEpisodeDone && !ep.FinalStale && ep.FinalResourceID != "":
			evidence = append(evidence, ep.FinalResourceID)
			finished++
		case ep.RewriteReviewRequired || ep.HistoryMediaHeld || ep.Stage == model.DramaEpisodeReview && stored.ReviewMode == DramaReviewEvery && !ep.Approved:
			hold = "请审阅本集分镜或提示词"
		case ep.AwaitingMedia:
			hold = "请确认本集媒体放行"
		case ep.Stage == model.DramaEpisodeRender:
			hold = "请检查成片合成进度或采用候选"
		case ep.Error != "" || ep.Stats.Failed > 0:
			hold = "部分作业异常，请核对原任务"
		}
	}
	resources, err := s.repo.WithContext(ctx).ResourcesForUserIDs(a.UserID, evidence)
	if err != nil {
		return out, err
	}
	valid := make(map[string]bool, len(resources))
	for _, asset := range resources {
		valid[asset.ID] = asset.Status == model.ResourceStatusReady && asset.Kind == "video" && asset.DurationMs > 0 && asset.Size > 0
	}
	for _, id := range evidence {
		if !valid[id] {
			return out, creationConflict("已采用成片的资源暂不可核验")
		}
	}
	expected := max(grant.Director.EpisodeLimit, len(grant.Director.Episodes))
	data := map[string]any{"projectId": row.ProjectID, "status": row.Status, "expected": expected, "selected": selected, "adopted": finished, "resources": evidence, "workflow": summary.Workflow, "spentMicrocredits": summary.Production.SpentMicrocredits, "heldMicrocredits": summary.Production.HeldMicrocredits}
	out.Data = data
	if finished == expected && selected == expected {
		out.ReceiptRef = creationHash(evidence)
		return out, nil
	}
	if row.Status != model.DramaStatusRunning {
		hold = firstNonEmpty(row.PauseReason, "当前排产已停止，请核对实际集数和成片")
	}
	if hold == "" && summary.Workflow.PrimaryAction.RequiresConfirmation {
		hold = summary.Workflow.PrimaryAction.Reason
	}
	if hold == "" && summary.Workflow.FailedItems > 0 && summary.Workflow.RunningJobs == 0 {
		hold = "请核对失败作业"
	}
	if hold != "" {
		out.Waiting = true
		data["reason"] = hold
	} else {
		out.Pending = true
	}
	return out, nil
}
