package app

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"
	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// Neither a missing report nor an explicit human override is a machine pass.
// A new operation must address the exact source from the earlier read.
func (s *Service) productionQuality(ctx context.Context, a productionAction) (productionResult, error) {
	var empty productionResult
	if err := ctx.Err(); err != nil {
		return empty, err
	}
	if a.Domain != "quality" || a.UserID == "" || a.RunID == "" || a.ObjectID == "" || a.State == nil || a.State.Request.Production == nil ||
		!s.productionAssetProjectBound(a) || a.State.Request.TargetScope != nil || strings.HasPrefix(a.UserID, "t:") ||
		a.ProductionID == "" || a.State.Request.Production.ID != a.ProductionID {
		return empty, Forbidden("质检对象不在当前制作范围")
	}
	if err := s.checkProductionAssetContext(ctx, a); err != nil {
		return empty, err
	}
	if len(a.Params) == 0 {
		a.Params = json.RawMessage("{}")
	}
	if a.Action == "technical" && a.Mode == "read" {
		return s.productionTechnical(ctx, a)
	}
	if a.SourceIndex != nil || a.ProjectID == "" {
		return empty, BadAuthRequest("请先选择本次短剧项目")
	}
	if err := s.RequireFeature(FeatureShortDrama); err != nil {
		return empty, err
	}
	project, prod, err := s.dramaForUser(a.UserID, a.ProjectID)
	if err != nil {
		return empty, err
	}
	if prod.UserID != a.UserID || project.ID != a.ProjectID || project.Type != "short-drama" || project.Status != model.ProjectStatusActive {
		return empty, Forbidden("当前短剧不可审片")
	}
	if a.Action == "issues" && a.Mode == "read" {
		return s.productionQualityIssues(ctx, a)
	}
	if a.Mode == "prepare" || a.Mode == "execute" {
		switch a.Action {
		case "scan":
			return s.productionQualityScan(ctx, a)
		case "review":
			return s.productionQualityReview(ctx, a)
		}
	}
	return empty, BadAuthRequest("请使用已授权的质检操作")
}

func productionReviewVersion(q *model.DramaQualityReport) string {
	return creationHash([]any{q.ID, q.EpisodeID, q.SegmentID, q.Revision, q.ResourceID, q.ContentDurationMs, q.RuleVersion, q.Status, q.IssuesJSON, q.ReviewVersion})
}

// Return evidence and localization, not arbitrary notes or model descriptions.
func productionIssueSummary(v DramaQualityView) map[string]any {
	return map[string]any{
		"reportId": v.ID, "version": productionReviewVersion(&v.DramaQualityReport),
		"episodeId": v.EpisodeID, "segmentId": v.SegmentID, "segmentIndex": v.SegmentIndex, "revision": v.Revision,
		"resourceId": v.ResourceID, "ruleVersion": v.RuleVersion, "status": v.Status, "decision": v.Decision,
		"issues": v.Issues[:min(len(v.Issues), 8)], "issueCount": len(v.Issues), "moreIssues": len(v.Issues) > 8,
		"requiresReview": v.Decision == "retake" || v.Decision == "" && v.Status != "passed",
	}
}

func productionScanVersion(userID string, ep *model.DramaEpisode, seg *model.DramaSegment) string {
	return creationHash([]any{userID, ep.ProjectID, ep.ID, ep.Revision, seg.ID, seg.Revision, seg.VideoResourceID, seg.VideoContentDurationMs, dramaQCRuleVersion})
}

func (s *Service) productionQualityIssues(ctx context.Context, a productionAction) (productionResult, error) {
	var out productionResult
	var p struct {
		Offset int `json:"offset"`
		Limit  int `json:"limit"`
	}
	if err := decodeCloudAgentJSONObject(string(a.Params), &p); err != nil {
		return out, cloudAgentJSONArgumentError(err)
	}
	if p.Limit == 0 {
		p.Limit = 4
	}
	if p.Limit < 1 || p.Limit > 8 || p.Offset < 0 {
		return out, BadAuthRequest("每页仅核对一至八个报告")
	}
	repo := s.repo.WithContext(ctx)
	episode, err := repo.DramaEpisode(a.ProjectID, a.ObjectID)
	if err != nil {
		return out, dramaLookupError(err)
	}
	page, err := s.DramaQualityIssues(a.UserID, a.ProjectID, episode.ID, p.Offset, p.Limit)
	if err != nil {
		return out, err
	}
	items := make([]map[string]any, 0, len(page.Items))
	for _, entry := range page.Items {
		items = append(items, productionIssueSummary(entry))
	}
	missing, total, err := repo.MissingDramaQuality(a.UserID, a.ProjectID, episode.ID, dramaQCRuleVersion, 2)
	if err != nil {
		return out, err
	}
	targets := make([]map[string]any, 0, len(missing))
	for _, seg := range missing {
		targets = append(targets, map[string]any{"segmentId": seg.ID, "resourceId": seg.VideoResourceID, "segmentIndex": seg.SegmentIndex, "version": productionScanVersion(a.UserID, episode, &seg)})
	}
	out.Data = map[string]any{"episodeId": episode.ID, "episodeRevision": episode.Revision, "reports": items, "total": page.Total, "offset": p.Offset, "missingReadySegments": total, "scanTargets": targets, "evidence": "仅当前版本的本地技术检查，未检查人物、商品或情节"}
	out.Version = creationHash(out.Data)
	return out, nil
}

func productionScanSource(repo *repository.Repository, userID, projectID, episodeID, segmentID, version string) (*model.DramaSegment, error) {
	if segmentID == "" || version == "" {
		return nil, BadAuthRequest("请从质检列表选择具体剧情段和版本")
	}
	ep, err := repo.DramaEpisode(projectID, episodeID)
	if err != nil {
		return nil, dramaLookupError(err)
	}
	seg, err := repo.DramaSegment(projectID, segmentID)
	if err != nil {
		return nil, dramaLookupError(err)
	}
	if seg.EpisodeID != ep.ID || seg.VideoStatus != model.DramaMediaReady || seg.VideoResourceID == "" || productionScanVersion(userID, ep, seg) != version {
		return nil, creationConflict("原视频、出点或当前集已更新，请重新选择")
	}
	resource, err := repo.ResourceForUser(userID, seg.VideoResourceID)
	if err != nil {
		return nil, dramaLookupError(err)
	}
	if resource.Status != model.ResourceStatusReady || dramaResourceMediaKind(*resource) != "video" {
		return nil, creationConflict("待检视频已失效")
	}
	return seg, nil
}

func (s *Service) productionQualityScan(ctx context.Context, a productionAction) (productionResult, error) {
	var out productionResult
	var p struct {
		SegmentID string `json:"segmentId"`
	}
	if err := decodeCloudAgentJSONObject(string(a.Params), &p); err != nil {
		return out, cloudAgentJSONArgumentError(err)
	}
	if err := validateMemorySelector(p.SegmentID, 36); err != nil {
		return out, err
	}
	repo := s.repo.WithContext(ctx)
	seg, err := productionScanSource(repo, a.UserID, a.ProjectID, a.ObjectID, p.SegmentID, a.Version)
	if err != nil {
		return out, err
	}
	out = productionResult{Version: a.Version, NativeJobID: "qc-" + seg.ID, Data: map[string]any{"episodeId": seg.EpisodeID, "segmentId": seg.ID, "resourceId": seg.VideoResourceID, "ruleVersion": dramaQCRuleVersion, "scope": "当前一段，仅本地检查，不提交生成任务"}}
	if a.Mode == "prepare" {
		return out, nil
	}
	if err = validateProductionReworkBinding(a, a.Version, 0); err != nil {
		return productionResult{}, err
	}
	if err = repo.Transaction(func(tx *repository.Repository) error { return checkProductionReworkWrite(ctx, tx, a) }); err != nil {
		return productionResult{}, err
	}
	// Reuse the native worker, including its distributed lease, resource
	// validation and conditional insert. Never ask the episode batch API to
	// advance to different segments while approval is pending.
	prior, err := repo.DramaQualityBySource(a.UserID, *seg, dramaQCRuleVersion)
	if err == nil && (prior.Status != "unavailable" || prior.Decision != "") {
		return productionScanReceipt(out, prior)
	}
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return productionResult{}, err
	}
	if err = ctx.Err(); err != nil {
		return productionResult{}, err
	}
	if !s.startDramaQualityScan(a.UserID, *seg) && !s.productionScanRunning(*seg) {
		// A worker may have finished between admission and the in-flight
		// check. Re-read once before reporting a saturated or closed pool.
		stored, lookupErr := repo.DramaQualityBySource(a.UserID, *seg, dramaQCRuleVersion)
		if lookupErr == nil {
			return productionScanReceipt(out, stored)
		}
		if !errors.Is(lookupErr, gorm.ErrRecordNotFound) {
			return productionResult{}, lookupErr
		}
		return productionResult{}, creationConflict("当前视频检查名额已满或服务正在停止，本段未启动，请稍后重新确认")
	}
	out.Pending = true
	return out, nil
}

func (s *Service) productionScanRunning(seg model.DramaSegment) bool {
	key := dramaQCWorkKey(seg)
	w := &s.dramaTails
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.running[key]
}

func productionScanReceipt(out productionResult, q *model.DramaQualityReport) (productionResult, error) {
	v, err := dramaQCView(*q)
	if err != nil {
		return productionResult{}, err
	}
	out.Data = productionIssueSummary(v)
	out.ReceiptRef = q.ID
	out.Waiting = q.Decision == "retake" || q.Decision == "" && q.Status != "passed"
	return out, nil
}

func (s *Service) pollProductionInspection(ctx context.Context, a productionAction) (productionResult, error) {
	var out productionResult
	b := a.Binding
	if b == nil || b.UserID != a.UserID || b.ProductionID != a.ProductionID || b.Domain != "quality" || b.Action != "scan" || !strings.HasPrefix(b.NativeJobID, "qc-") {
		return out, Forbidden("缺少原始质检绑定")
	}
	repo := s.repo.WithContext(ctx)
	if err := s.RequireFeature(FeatureShortDrama); err != nil {
		return out, err
	}
	project, prod, err := s.dramaForUser(b.UserID, b.ProjectID)
	if err != nil {
		return out, err
	}
	if project.Status != model.ProjectStatusActive || project.Type != "short-drama" || prod.UserID != b.UserID {
		return out, Forbidden("当前项目不能继续审片")
	}
	seg, err := productionScanSource(repo, b.UserID, b.ProjectID, b.ObjectID, strings.TrimPrefix(b.NativeJobID, "qc-"), b.ObjectVersion)
	if err != nil {
		return out, err
	}
	out.NativeJobID, out.Version = b.NativeJobID, b.ObjectVersion
	q, err := repo.DramaQualityBySource(b.UserID, *seg, dramaQCRuleVersion)
	if err == nil {
		if q.Status == "unavailable" && q.Decision == "" && s.productionScanRunning(*seg) {
			out.Pending = true
			return out, nil
		}
		return productionScanReceipt(out, q)
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return productionResult{}, err
	}
	started := b.UpdatedAt
	if started.Before(b.CreatedAt) {
		started = b.CreatedAt
	}
	if started.IsZero() || time.Since(started) > dramaTailLeaseTTL {
		return productionResult{}, creationConflict("尚未收到原段检查报告，请核对质检状态后再补检")
	}
	out.Pending = true
	return out, nil
}

func (s *Service) productionQualityReview(ctx context.Context, a productionAction) (productionResult, error) {
	var out productionResult
	var p struct {
		Decision string `json:"decision"`
		Note     string `json:"note,omitempty"`
	}
	if err := decodeCloudAgentJSONObject(string(a.Params), &p); err != nil {
		return out, cloudAgentJSONArgumentError(err)
	}
	if p.Decision != "accept" && p.Decision != "retake" || utf8.RuneCountInString(p.Note) > 500 {
		return out, BadAuthRequest("请明确审片决定，备注最多 500 字")
	}
	repo := s.repo.WithContext(ctx)
	q, err := repo.DramaQualityByID(a.UserID, a.ProjectID, a.ObjectID)
	if err != nil {
		return out, dramaLookupError(err)
	}
	seg, err := repo.DramaSegment(a.ProjectID, q.SegmentID)
	if err != nil {
		return out, dramaLookupError(err)
	}
	if seg.EpisodeID != q.EpisodeID || seg.Revision != q.Revision || seg.VideoResourceID != q.ResourceID || seg.VideoContentDurationMs != q.ContentDurationMs || q.RuleVersion != dramaQCRuleVersion {
		return out, creationConflict("视频或质检报告已更新")
	}
	q.SegmentIndex = seg.SegmentIndex
	view, err := dramaQCView(*q)
	if err != nil {
		return out, err
	}
	if a.Version == "" || productionReviewVersion(q) != a.Version {
		return out, creationConflict("审片结论已更新，请重新核对")
	}
	out.Version = a.Version
	if a.Mode == "prepare" {
		out.Data = map[string]any{"report": productionIssueSummary(view), "decision": p.Decision, "note": p.Note, "effect": "仅记录人工决定，不授权购买或生成"}
		return out, nil
	}
	if err = validateProductionReworkBinding(a, a.Version, 0); err != nil {
		return productionResult{}, err
	}
	req := DramaQualityReviewRequest{Revision: &q.Revision, ResourceID: q.ResourceID, RuleVersion: q.RuleVersion, ReviewVersion: q.ReviewVersion, Decision: p.Decision, Note: p.Note}
	result, err := s.reviewDramaQuality(a.UserID, a.ProjectID, q.ID, req, func(tx *repository.Repository) error { return checkProductionReworkWrite(ctx, tx, a) })
	if err != nil {
		return productionResult{}, err
	}
	out.ReceiptRef = result.ID
	out.Data = productionIssueSummary(result)
	return out, nil
}

// A caller cannot supply its own timeline, expected source URL or disk path.
// Every timeline and SRT comes from the owning production and the original task.
type productionTechnicalParams struct {
	EpisodeID          string `json:"episodeId,omitempty"`
	BindingID          string `json:"bindingId,omitempty"`
	TaskID             string `json:"taskId,omitempty"`
	OutputIndex        *int   `json:"outputIndex,omitempty"`
	ExpectedDurationMS int64  `json:"expectedDurationMs,omitempty"`
	RequireAudio       bool   `json:"requireAudio,omitempty"`
}

type productionTechnicalSource struct {
	timeline  *renderProject
	subtitles string
	stamp     string
}

func (s *Service) productionTechnicalSource(ctx context.Context, a productionAction, p productionTechnicalParams) (productionTechnicalSource, error) {
	var out productionTechnicalSource
	invalid := Forbidden("请选择本轮已授权的任务产物、专业来源或当前制作的合成结果")
	selectors := 0
	for _, selected := range []bool{a.SourceIndex != nil, p.EpisodeID != "", p.BindingID != "", p.TaskID != ""} {
		if selected {
			selectors++
		}
	}
	if selectors > 1 || p.TaskID == "" && p.OutputIndex != nil {
		return out, invalid
	}
	repo := s.repo.WithContext(ctx)
	switch {
	case a.SourceIndex != nil:
		i := *a.SourceIndex
		if i < 0 || i >= len(a.State.Request.ProfessionalSources) {
			return out, invalid
		}
		src := a.State.Request.ProfessionalSources[i]
		tool := map[string]string{"ecommerce": agenttool.EcommerceGetProduct, "persona": agenttool.PersonaGetProfile, "remake": agenttool.RemakeGetAnalysis}[src.Type]
		if tool == "" || !cloudAgentToolAllowed(a.State.Request, tool) {
			return out, invalid
		}
		b, err := s.boundProfessionalSource(a.UserID, a.State.Request, i, tool)
		if err != nil {
			return out, err
		}
		if b.source.ResourceID != a.ObjectID {
			return out, invalid
		}
		out.stamp = b.source.Version
	case p.EpisodeID != "":
		if err := s.RequireFeature(FeatureShortDrama); err != nil {
			return out, err
		}
		if a.ProjectID == "" {
			return out, invalid
		}
		src, err := loadDramaRender(repo, a.UserID, a.ProjectID, p.EpisodeID)
		if err != nil {
			return out, err
		}
		if src.archived || src.view.Status != "succeeded" || src.view.ResourceID != a.ObjectID || src.plan.digest == "" {
			return out, invalid
		}
		out.timeline, out.subtitles, out.stamp = &src.plan.timeline, src.view.SubtitleSRT, src.view.Snapshot
	case p.BindingID != "":
		sel := a
		// The production can span a different canvas and a commerce project.
		// Resolve the native project from the scoped render binding.
		sel.Domain, sel.Action, sel.Mode, sel.ObjectID, sel.ProjectID = "render", "status", "read", p.BindingID, ""
		checked, err := s.productionRender(ctx, sel)
		if err != nil {
			return out, err
		}
		if checked.Pending || checked.ReceiptRef != a.ObjectID || checked.TaskID == "" {
			return out, invalid
		}
		task, err := repo.TaskForUser(a.UserID, checked.TaskID)
		if err != nil {
			return out, err
		}
		var input productionRenderInput
		var result timelineRenderResult
		if task.Status != model.TaskStatusSucceeded || json.Unmarshal([]byte(task.InputJSON), &input) != nil || input.ProductionID != a.ProductionID ||
			json.Unmarshal([]byte(task.ResultJSON), &result) != nil || result.ResourceID != a.ObjectID {
			return out, invalid
		}
		out.timeline, out.subtitles, out.stamp = &input.Timeline, result.SubtitleSRT, checked.Version
	default:
		if p.TaskID == "" || p.OutputIndex == nil || *p.OutputIndex < 0 || !slices.Contains(a.State.TaskIDs, p.TaskID) || a.State.Request.CanvasID == "" {
			return out, invalid
		}
		task, err := repo.TaskForUser(a.UserID, p.TaskID)
		if err != nil {
			return out, err
		}
		if task.Status != model.TaskStatusSucceeded || task.ProjectID != a.State.Request.CanvasID || task.AgentRunID != a.RunID {
			return out, invalid
		}
		outputs, ok := agentDeliveryOutputs(task)
		if !ok || *p.OutputIndex >= len(outputs.outputs) || outputs.outputs[*p.OutputIndex].resourceID != a.ObjectID {
			return out, invalid
		}
		out.stamp = deliveryTaskSignature(task)
	}
	return out, nil
}

type productionTechFinding struct {
	Code     string `json:"code"`
	Severity string `json:"severity"`
	ClipID   string `json:"clipId,omitempty"`
	FromMS   int64  `json:"fromMs"`
	ToMS     int64  `json:"toMs"`
}

type productionTechnicalReport struct {
	ResourceID     string                  `json:"resourceId"`
	Kind           string                  `json:"kind"`
	Status         string                  `json:"status"`
	Reason         string                  `json:"reason,omitempty"`
	DurationMS     int64                   `json:"durationMs,omitempty"`
	AudioStatus    string                  `json:"audioStatus"`
	SubtitleStatus string                  `json:"subtitleStatus"`
	Findings       []productionTechFinding `json:"findings"`
	Omitted        int                     `json:"omitted,omitempty"`
	Scope          string                  `json:"scope"`
}

func (r *productionTechnicalReport) add(code, severity, id string, start, end int64) {
	if severity == "error" {
		r.Status = "failed"
	} else if r.Status == "verified" {
		r.Status = "warning"
	}
	if len(r.Findings) >= 24 {
		r.Omitted++
		return
	}
	r.Findings = append(r.Findings, productionTechFinding{code, severity, id, start, end})
}

func (r *productionTechnicalReport) checkTimeline(t renderProject, srt string) bool {
	needsAudio := false
	r.SubtitleStatus = "absent"
	var cues []renderClip
	for _, c := range t.Clips {
		if c.Kind != "subtitle" && c.Kind != "audio" {
			continue
		}
		if c.Kind == "audio" {
			needsAudio = true
		} else {
			cues = append(cues, c)
		}
		if c.StartMs < 0 || c.DurationMs <= 0 || c.StartMs >= r.DurationMS || c.DurationMs > r.DurationMS-c.StartMs {
			r.add(c.Kind+"_out_of_bounds", "error", c.ID, c.StartMs, c.StartMs+c.DurationMs)
			if c.Kind == "subtitle" {
				r.SubtitleStatus = "invalid"
			}
		}
		if c.Kind == "audio" && c.SourceDurationMs > 0 && c.DurationMs > c.SourceDurationMs-c.SourceStartMs {
			r.add("audio_source_short", "warning", c.ID, c.StartMs, c.StartMs+c.DurationMs)
		}
	}
	slices.SortStableFunc(cues, func(a, b renderClip) int { return cmp.Compare(a.StartMs, b.StartMs) })
	var end int64
	for _, c := range cues {
		if c.StartMs < end {
			r.add("subtitle_overlap", "warning", c.ID, c.StartMs, min(end, c.StartMs+c.DurationMs))
			r.SubtitleStatus = "review"
		}
		end = max(end, c.StartMs+c.DurationMs)
	}
	if buildRenderSubtitleSRT(t) != srt {
		r.add("subtitle_version_mismatch", "error", "", 0, r.DurationMS)
		r.SubtitleStatus = "invalid"
	} else if len(cues) > 0 && r.SubtitleStatus == "absent" {
		r.SubtitleStatus = "timeline_verified"
	}
	return needsAudio
}

func (s *Service) productionTechnical(ctx context.Context, a productionAction) (productionResult, error) {
	var out productionResult
	var p productionTechnicalParams
	if err := decodeCloudAgentJSONObject(string(a.Params), &p); err != nil {
		return out, cloudAgentJSONArgumentError(err)
	}
	if p.ExpectedDurationMS < 0 || p.ExpectedDurationMS > 86_400_000 {
		return out, BadAuthRequest("请指定有效目标时长")
	}
	ctx, cancel := context.WithTimeout(ctx, mediaProbeTimeout)
	defer cancel()
	select {
	case agentDeliveryReaders <- struct{}{}:
		defer func() { <-agentDeliveryReaders }()
	case <-ctx.Done():
		return out, ctx.Err()
	}
	source, err := s.productionTechnicalSource(ctx, a, p)
	if err != nil {
		return out, err
	}
	repo := s.repo.WithContext(ctx)
	resource, err := repo.ResourceForUser(a.UserID, a.ObjectID)
	if err != nil {
		return out, projectMemoryLookup(err)
	}
	if resource.Status != model.ResourceStatusReady || !slices.Contains([]string{"image", "audio", "video"}, resource.Kind) {
		return out, BadAuthRequest("所选媒体尚未就绪或类型不支持")
	}
	if resource.Kind == "image" && (p.RequireAudio || p.ExpectedDurationMS > 0) {
		return out, BadAuthRequest("图片不支持音轨和时长检查")
	}
	stamp := projectVisionImageSignature(resource)
	out.Version = creationHash([]any{source.stamp, stamp})
	if a.Version != "" && a.Version != out.Version {
		return productionResult{}, creationConflict("待核验的媒体版本已变化")
	}
	r := productionTechnicalReport{ResourceID: resource.ID, Kind: resource.Kind, AudioStatus: "unchecked", SubtitleStatus: "unchecked", Findings: []productionTechFinding{}, Scope: "只核实媒体技术信息和已有时间线，不证明字幕画面安全区、口型、身份、内容或正式采用"}
	r.DurationMS, r.Status, r.Reason = s.probeDeliveryFile(ctx, resource)
	if r.Status == "verified" {
		if p.ExpectedDurationMS > 0 && absQualityDuration(r.DurationMS, p.ExpectedDurationMS) > 100 {
			r.add("target_duration_mismatch", "error", "", min(p.ExpectedDurationMS, r.DurationMS), max(p.ExpectedDurationMS, r.DurationMS))
		}
		if source.timeline != nil {
			if absQualityDuration(r.DurationMS, source.timeline.DurationMs) > 100 {
				r.add("timeline_duration_mismatch", "error", "", min(r.DurationMS, source.timeline.DurationMs), max(r.DurationMS, source.timeline.DurationMs))
			}
			p.RequireAudio = r.checkTimeline(*source.timeline, source.subtitles) || p.RequireAudio
		}
		if resource.Kind == "audio" || resource.Kind == "video" && p.RequireAudio {
			r.AudioStatus = "unknown"
			if resource.Provider == "local" && filepath.IsLocal(filepath.FromSlash(resource.ObjectKey)) {
				path := s.resourceObjectPath(resource.ObjectKey)
				if info, probeErr := probeDramaQCStreams(ctx, path); probeErr == nil {
					switch {
					case !info.hasAudio:
						r.AudioStatus = "missing"
						r.add("audio_missing", "error", "", 0, r.DurationMS)
					case info.audioEndMs <= 0:
						r.AudioStatus = "duration_unknown"
					case info.audioEndMs+250 < r.DurationMS:
						r.AudioStatus = "short"
						r.add("audio_short", "warning", "", info.audioEndMs, r.DurationMS)
					default:
						r.AudioStatus = "duration_verified"
					}
				}
			}
			if r.AudioStatus == "unknown" || r.AudioStatus == "duration_unknown" {
				if r.Status != "failed" {
					r.Status = "unknown"
				}
				r.Reason = "audio_evidence_unavailable"
			}
		}
	}
	if err = ctx.Err(); err != nil {
		return productionResult{}, err
	}
	current, err := repo.ResourceForUser(a.UserID, a.ObjectID)
	if err != nil || current.Status != model.ResourceStatusReady || projectVisionImageSignature(current) != stamp {
		return productionResult{}, creationConflict("核验期间素材已变化，请重读原作品")
	}
	// A replacement render or a revoked source can leave a readable old file.
	latest, err := s.productionTechnicalSource(ctx, a, p)
	if err != nil {
		return productionResult{}, err
	}
	if latest.stamp != source.stamp {
		return productionResult{}, creationConflict("核验期间作品或输入版本已变化，请重新选择")
	}
	out.Data = r
	return out, nil
}

func absQualityDuration(x, y int64) int64 { return max(x, y) - min(x, y) }
