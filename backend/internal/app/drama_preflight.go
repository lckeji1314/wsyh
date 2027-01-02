package app

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type DramaPreflightRequest struct {
	EpisodeID string `json:"episodeId"`
	SegmentID string `json:"segmentId"`
}

const dramaPreflightWaitPrefix = "等待派发预检处理："

func (r *dramaRun) saveDramaPreflightWait(job *model.DramaJob, check DramaSegmentPreflight) error {
	for _, issue := range check.Issues {
		if issue.Blocking && !issue.Waived {
			wait := dramaPreflightWaitPrefix + truncateRunes(issue.Message, 160)
			if job.Error != wait {
				return r.s.repo.SetDramaPreflightWait(job, wait)
			}
			break
		}
	}
	return nil
}

type ReviewDramaPreflightRequest struct {
	DramaPreflightRequest
	Fingerprint string `json:"fingerprint"`
	Code        string `json:"code"`
	ShotID      string `json:"shotId"`
	Reason      string `json:"reason"`
	Waive       *bool  `json:"waive"`
}

type DramaPreflightIssue struct {
	FactIDs    []string `json:"factIds,omitempty"`
	Code       string   `json:"code"`
	ShotID     string   `json:"shotId"`
	Message    string   `json:"message"`
	Evidence   string   `json:"evidence"`
	Suggestion string   `json:"suggestion"`
	Blocking   bool     `json:"blocking"`
	Waivable   bool     `json:"waivable"`
	Waived     bool     `json:"waived"`
	Reason     string   `json:"reason"`
}

type DramaSegmentPreflight struct {
	SegmentID   string                `json:"segmentId"`
	Index       int                   `json:"index"`
	Revision    int64                 `json:"revision"`
	Status      string                `json:"status"`
	Wait        string                `json:"wait"`
	Issues      []DramaPreflightIssue `json:"issues"`
	Fingerprint string                `json:"fingerprint"`
	guard       *model.DramaPreflightGuard
}

type DramaPreflightResult struct {
	Segments []DramaSegmentPreflight `json:"segments"`
}

// 事实核查保留涉及的全部来源修订，结论只在相同证据下有效。
type dramaStoryFinding struct {
	FactIDs                                                          []string
	Code, ShotID, Message, Evidence, Suggestion, Fingerprint, FactID string
	FactRevision                                                     int64
	Blocking                                                         bool
}

type dramaPreflightContext struct {
	story   *dramaStorySnapshot
	reviews map[string][]model.DramaPreflightReview
}

// 每次调度或查看按集批量获取一次，不为每个待审问题单独查库。
func (r *dramaRun) preflightContext(episodeID string) (*dramaPreflightContext, error) {
	if v := r.preflight[episodeID]; v != nil {
		return v, nil
	}
	story, err := r.s.loadDramaStorySnapshot(r.production.ProjectID, episodeID)
	if err != nil {
		return nil, err
	}
	rows, err := r.s.repo.DramaPreflightReviews(r.production.UserID, r.production.ProjectID, episodeID, "")
	if err != nil {
		return nil, err
	}
	ctx := &dramaPreflightContext{story: story, reviews: map[string][]model.DramaPreflightReview{}}
	for _, item := range rows {
		ctx.reviews[item.SegmentID] = append(ctx.reviews[item.SegmentID], item)
	}
	if r.preflight == nil {
		r.preflight = map[string]*dramaPreflightContext{}
	}
	r.preflight[episodeID] = ctx
	return ctx, nil
}

// 仅对纯数据值取摘要。包含规则版本，防止旧版核对意见穿透新规则。
func preflightDigest(parts ...any) string {
	data, _ := json.Marshal(parts)
	return fmt.Sprintf("%x", sha256.Sum256(data))
}

func (v *DramaSegmentPreflight) add(issue DramaPreflightIssue) {
	for _, other := range v.Issues {
		if other.Code == issue.Code && other.ShotID == issue.ShotID {
			return
		}
	}
	v.Issues = append(v.Issues, issue)
}

func (v *DramaSegmentPreflight) classify() {
	v.Status = "ready"
	if v.Wait != "" {
		v.Status = "waiting"
	}
	for _, item := range v.Issues {
		if item.Waived {
			continue
		}
		if item.Blocking {
			v.Status = "blocked"
			return
		}
		if v.Wait == "" {
			v.Status = "warning"
		}
	}
}

func (v *DramaSegmentPreflight) inspectLooks(draft dramaSegmentDraft, seg model.DramaSegment, req DramaSegmentRequest, casts map[string]model.DramaCast) {
	sent, first := map[string]string{}, map[string]string{}
	owner := func(id string) string {
		if parent := casts[id].ParentID; parent != "" {
			return parent
		}
		return id
	}
	for _, ref := range req.References {
		if ref.Sent && ref.CastID != "" {
			sent[owner(ref.CastID)] = ref.CastID
		}
	}
	for _, shot := range draft.shots {
		looks := map[string]string{}
		for _, id := range dramaShotCastIDs(shot) {
			if id == "" {
				continue
			}
			if _, ok := casts[id]; !ok {
				v.add(DramaPreflightIssue{Code: "asset_missing", ShotID: shot.ID, Message: "镜头绑定的设定已不存在", Evidence: id, Suggestion: "重新绑定本镜人物、造型、场景或道具", Blocking: true})
			}
		}
		for _, id := range decodeStringList(shot.LookCastIDsJSON) {
			if id != "" {
				looks[owner(id)] = id
			}
		}
		for _, actor := range decodeStringList(shot.CastIDsJSON) {
			chosen := firstNonEmpty(looks[actor], actor)
			if prior := first[actor]; prior != "" && chosen != prior && seg.ReferenceCastIDsJSON == "" && req.ReferenceCapacity > 0 {
				v.add(DramaPreflightIssue{Code: "multiple_looks_" + actor, ShotID: shot.ID, Message: casts[actor].Name + " 同段使用多个造型", Evidence: firstNonEmpty(casts[prior].LookName, "默认造型") + " → " + firstNonEmpty(casts[chosen].LookName, "默认造型"), Suggestion: "在换装处拆段或核对实际参考后确认剧情换装", Blocking: true, Waivable: true})
			}
			if first[actor] == "" {
				first[actor] = chosen
			}
			if other := sent[actor]; other != "" && other != chosen && seg.ReferenceCastIDsJSON != "" {
				v.add(DramaPreflightIssue{Code: "manual_look_" + actor, ShotID: shot.ID, Message: casts[actor].Name + " 镜头造型与手选参考不同", Evidence: "本镜为" + firstNonEmpty(casts[chosen].LookName, "默认造型") + "，实际参考为" + firstNonEmpty(casts[other].LookName, "默认造型"), Suggestion: "调整手选参考或确认采用当前画面", Waivable: true})
			}
		}
	}
}

// 在等待条件与正式派发中复用完全相同的核对逻辑。业务硬限制不进入可放行分支。
func (ctx *dramaPreflightContext) inspect(userID string, seg model.DramaSegment, draft dramaSegmentDraft, req DramaSegmentRequest, casts map[string]model.DramaCast, choice DramaModelChoice, body, wait string, requestErr error) DramaSegmentPreflight {
	v := DramaSegmentPreflight{SegmentID: seg.ID, Index: seg.SegmentIndex, Revision: seg.Revision, Issues: []DramaPreflightIssue{}, Wait: wait}
	findings, facts := ctx.story.preflight(draft.shots)
	deps := preflightInputs(draft.shots, req, casts, facts)
	source := preflightSource(seg, draft.shots, deps, casts, findings, facts)
	v.Fingerprint = preflightDigest("drama-preflight/v1", userID, source, choice, body, req.Operation, req.Header, req.References, req.AudioReferences, req.FirstFrameResourceID, req.FirstFramePending, req.Seconds, req.Size, req.Resolution, req.AspectRatio, req.GenerateAudio, req.ReviewNotes, req.Warning)
	v.guard = &model.DramaPreflightGuard{UserID: userID, Revision: seg.Revision, SourceDigest: source, Fingerprint: v.Fingerprint, Dependencies: deps}
	first := ""
	if len(draft.shots) > 0 {
		first = draft.shots[0].ID
	}
	if requestErr != nil || len(req.UnknownReferences) > 0 {
		evidence := req.Warning
		if requestErr != nil {
			evidence = requestErr.Error()
		}
		v.add(DramaPreflightIssue{Code: "invalid_request", ShotID: first, Message: "当前请求不能派发", Evidence: evidence, Suggestion: "核对模型能力、时长、台词和引用编号", Blocking: true})
	} else if req.Warning != "" {
		v.add(DramaPreflightIssue{Code: "image_reference", ShotID: first, Message: "部分参考图未随请求发送", Evidence: req.Warning, Suggestion: "核对参考排序、图片状态及模型上限", Waivable: true})
	}
	for _, ref := range req.AudioReferences {
		if !ref.Sent && ref.Note != "" {
			v.add(DramaPreflightIssue{Code: "audio_reference_" + ref.CastID, ShotID: first, Message: ref.Name + " 的音色没有发送", Evidence: ref.Note, Suggestion: "检查声音样本、参考图和音频限额，或改用单独配音", Waivable: true})
		}
	}
	for _, note := range req.ReviewNotes {
		v.add(DramaPreflightIssue{Code: "prompt_" + preflightDigest(note)[:16], ShotID: first, Message: "段提示词需核对", Evidence: note, Suggestion: "对照分镜、对白和导演意图核对", Waivable: true})
	}
	v.inspectLooks(draft, seg, req, casts)
	for _, f := range findings {
		code := "story_" + f.Code
		if f.Code == "story_timeline_conflict" {
			code = f.Code
		}
		v.add(DramaPreflightIssue{Code: code + "_" + preflightDigest(f.Fingerprint, f.Evidence)[:16], FactIDs: f.FactIDs, ShotID: f.ShotID, Message: f.Message, Evidence: f.Evidence, Suggestion: f.Suggestion, Blocking: f.Blocking, Waivable: f.Code != "story_timeline_conflict"})
	}
	for _, review := range ctx.reviews[seg.ID] {
		if review.Fingerprint != v.Fingerprint {
			continue
		}
		v.guard.LastReviewID = review.ID
		for i := range v.Issues {
			item := &v.Issues[i]
			if item.Waivable && review.Code == item.Code && review.ShotID == item.ShotID {
				item.Waived, item.Reason = review.Waive, review.Reason
			}
		}
	}
	v.classify()
	return v
}

func (s *Service) DramaPreflight(userID, projectID string, req DramaPreflightRequest) (DramaPreflightResult, error) {
	result := DramaPreflightResult{Segments: []DramaSegmentPreflight{}}
	if strings.TrimSpace(req.EpisodeID) == "" {
		return result, BadAuthRequest("需要核对的分集")
	}
	project, p, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return result, err
	}
	episode, err := s.repo.DramaEpisode(project.ID, req.EpisodeID)
	if err != nil {
		return result, dramaLookupError(err)
	}
	stored, err := readStoredDramaSettings(p.SettingsJSON)
	if err != nil {
		return result, err
	}
	run := &dramaRun{s: s, project: project, production: p, settings: stored.DramaSettings, approval: stored.Approval}
	if stored.Approval.retrying() && p.Status == model.DramaStatusRunning {
		run.settings.AutoFallbackModel, run.settings.AutoSafeRewrite, run.settings.KeyframeFirst = false, false, false
		run.settings.FallbackModels = DramaFallbackModels{}
	}
	exhausted, err := s.dramaBudgetExhausted(p)
	if err != nil {
		return result, err
	}
	if err := run.loadCasts(); err != nil {
		return result, err
	}
	rows, err := s.repo.DramaSegments(episode.ID)
	if err != nil {
		return result, err
	}
	shots, err := s.repo.DramaShots(episode.ID)
	if err != nil {
		return result, err
	}
	casts := make(map[string]model.DramaCast, len(run.casts))
	for _, c := range run.casts {
		casts[c.ID] = c
	}
	drafts := buildDramaSegmentDrafts(run.settings, parseDramaBibleMeta(p.BibleJSON), shots, casts, rows)
	if len(drafts) != len(rows) {
		return result, NewAppError(409, "分镜编排已变化，请刷新后核对")
	}
	context, err := run.preflightContext(episode.ID)
	if err != nil {
		return result, err
	}
	speakers := dramaSpeakerIndex(casts)
	resources, err := s.dramaPreviewResources(userID, "", rows, drafts, casts, speakers)
	if err != nil {
		return result, err
	}
	prep := dramaSegmentPreparation{
		videoProfile: s.dramaPreviewVideoProfiles(buildDramaSegmentViews(run.settings, drafts, rows)),
		speakerIndex: speakers,
		resource: func(id string) (*model.Resource, error) {
			resource, ok := resources[id]
			if !ok {
				return nil, gorm.ErrRecordNotFound
			}
			return &resource, nil
		},
	}
	jobs, err := s.repo.ActiveDramaEpisodeJobs(project.ID, episode.ID, -1)
	if err != nil {
		return result, err
	}
	pending := map[string]model.DramaJob{}
	extractPending := false
	for _, job := range jobs {
		if job.Kind == model.DramaJobCastExtract {
			extractPending = true
		}
		if job.Kind == model.DramaJobSegmentVideo {
			pending[job.ShotID] = job
		}
	}
	for i, seg := range rows {
		if req.SegmentID != "" && seg.ID != req.SegmentID {
			continue
		}
		draft := drafts[i]
		draft.passthrough = episode.Passthrough
		job := pending[seg.ID]
		pendingPrep := prep
		var payload dramaRevisionPayload
		if job.PayloadJSON != "" && json.Unmarshal([]byte(job.PayloadJSON), &payload) == nil && payload.Revision == seg.Revision {
			pendingPrep.keyframeResourceID, pendingPrep.skipKeyframe = payload.KeyframeResourceID, payload.KeyframeSkipped
			if id := payload.KeyframeResourceID; id != "" {
				res, err := s.repo.ResourceForUser(userID, id)
				if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
					return result, err
				}
				if res != nil && err == nil {
					resources[id] = *res
				}
			}
			if payload.SafeRewritePrompt != "" {
				seg.VideoPromptOverride = payload.SafeRewritePrompt
			}
		}
		if fallback, switched := run.resolveDramaFallbackModel("video", segmentVideoChoice(seg, run.settings.Models.Video), payload.Revision == seg.Revision && payload.UseFallbackModel); switched {
			encoded, err := json.Marshal(fallback)
			if err != nil {
				return result, err
			}
			seg.VideoModelJSON = string(encoded)
			pendingPrep.videoProfile = run.videoProfile
		}
		wait := dramaVideoWaitReason(run.settings, p, episode, rows, i, shots, run.castLookup, pendingPrep.videoProfile, extractPending, job.RunWhilePaused)
		switch {
		case project.Status == model.ProjectStatusArchived:
			wait = "作品已归档，不能派发"
		case exhausted:
			wait = dramaBudgetPauseReason
		case !stored.Approval.forJob(p, &job).allows(&job):
			wait = "不在本次审批的失败重试范围内"
		}
		if wait == "" && run.needsReview(episode) && seg.VideoStatus != model.DramaMediaQueued {
			wait = "等待逐集审阅"
		}
		var previous *model.DramaSegment
		if i > 0 {
			previous = &rows[i-1]
		}
		request, _, _, prepareErr := pendingPrep.prepare(run.settings, draft, seg, previous, casts)
		if prepareErr == nil {
			prepareErr = segPromptDurationIssue(seg, request.Seconds)
		}
		result.Segments = append(result.Segments, context.inspect(userID, rows[i], draft, request, casts, segmentVideoChoice(seg, run.settings.Models.Video), firstNonEmpty(seg.VideoPromptOverride, seg.VideoPrompt), wait, prepareErr))
	}
	if req.SegmentID != "" && len(result.Segments) == 0 {
		return result, NotFound("未找到指定剧情段")
	}
	return result, nil
}

func (s *Service) ReviewDramaPreflight(userID, projectID string, req ReviewDramaPreflightRequest) (DramaPreflightResult, error) {
	var result DramaPreflightResult
	req.Reason = strings.TrimSpace(req.Reason)
	if req.Waive == nil || strings.TrimSpace(req.SegmentID) == "" || req.Fingerprint == "" || req.Code == "" || (*req.Waive && req.Reason == "") || utf8.RuneCountInString(req.Reason) > 200 {
		return result, BadAuthRequest("请提供目标、当前版本和核对决定，放行原因须为 1 至 200 字")
	}
	preview, err := s.DramaPreflight(userID, projectID, req.DramaPreflightRequest)
	if err != nil {
		return result, err
	}
	check := preview.Segments[0]
	stale := NewAppError(409, "核对依据或放行状态已变化，请刷新后重新确认")
	if req.Fingerprint != check.Fingerprint {
		return result, stale
	}
	index := slices.IndexFunc(check.Issues, func(it DramaPreflightIssue) bool { return it.Code == req.Code && it.ShotID == req.ShotID })
	if index < 0 {
		return result, stale
	}
	issue := check.Issues[index]
	if !issue.Waivable {
		return result, BadAuthRequest("此项不能放行，请处理后重新核对")
	}
	if issue.Waived == *req.Waive {
		return result, stale
	}
	review := model.DramaPreflightReview{ID: newID(), UserID: userID, ProjectID: projectID, EpisodeID: req.EpisodeID, SegmentID: req.SegmentID, Code: req.Code, ShotID: req.ShotID, Fingerprint: req.Fingerprint, Waive: *req.Waive, Reason: req.Reason, CreatedAt: time.Now().UTC()}
	err = s.repo.Transaction(func(tx *repository.Repository) error {
		if current, err := tx.ProjectForUser(userID, projectID); err != nil {
			return err
		} else if current.Status == model.ProjectStatusArchived {
			return BadAuthRequest("作品已归档，不能更改核对决定")
		}
		if _, err := tx.DramaBillingProductionForUpdate(userID, projectID); err != nil {
			return err
		}
		if err := verifyDramaPreflight(tx, projectID, req.EpisodeID, req.SegmentID, check.guard); err != nil {
			return err
		}
		return tx.SaveDramaPreflightReview(&review)
	})
	if errors.Is(err, repository.ErrDramaJobChanged) || errors.Is(err, gorm.ErrRecordNotFound) {
		return result, stale
	}
	if err != nil {
		return result, err
	}
	check.Issues[index].Waived, check.Issues[index].Reason = review.Waive, review.Reason
	check.classify()
	s.wakeDramaScheduler()
	return DramaPreflightResult{Segments: []DramaSegmentPreflight{check}}, nil
}

// 仅使用排序后的实体 ID，禁止 map 的迭代顺序影响可复核的输入。
func preflightFactIDs(facts map[string]int64) []string {
	return slices.Sorted(maps.Keys(facts))
}
