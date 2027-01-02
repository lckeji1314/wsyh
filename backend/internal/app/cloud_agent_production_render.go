package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

const agentRenderOperation = "agent_production_render"

// Sources are either an approved action in this production, or a specific
// output of a task in the active canvas. No URL, resource ID or ffmpeg args
// can be supplied as a substitute for the server-side receipt.
type productionRenderClip struct {
	BindingID     string `json:"bindingId,omitempty"`
	PartIndex     *int   `json:"partIndex,omitempty"`
	TaskID        string `json:"taskId,omitempty"`
	OutputIndex   *int   `json:"outputIndex,omitempty"`
	StartMs       int64  `json:"startMs,omitempty"`
	SourceStartMs int64  `json:"sourceStartMs,omitempty"`
	DurationMs    int64  `json:"durationMs"`
	Muted         bool   `json:"muted,omitempty"`
}

type productionRenderSubtitle struct {
	StartMs    int64  `json:"startMs"`
	DurationMs int64  `json:"durationMs"`
	Text       string `json:"text"`
}

type productionRenderParams struct {
	Width      int                        `json:"width"`
	Height     int                        `json:"height"`
	DurationMs int64                      `json:"durationMs"`
	Clips      []productionRenderClip     `json:"clips"`
	Audio      []productionRenderClip     `json:"audio,omitempty"`
	Subtitles  []productionRenderSubtitle `json:"subtitles,omitempty"`
}

type productionRenderInput struct {
	timelineRenderInput
	ProductionID string `json:"productionId"`
	CanvasID     string `json:"canvasId,omitempty"`
}

func renderProductionChanged() error {
	return NewAppError(409, "合成来源、授权或成片选择已变化，请重新核对")
}

func readProductionCut(raw json.RawMessage) (productionRenderParams, error) {
	var p productionRenderParams
	if len(raw) > 64<<10 || decodeCloudAgentJSONObject(string(raw), &p) != nil ||
		p.Width < 16 || p.Height < 16 || p.Width%2 != 0 || p.Height%2 != 0 || p.Width > 1920 || p.Height > 1920 ||
		p.Width*p.Height > 1920*1080 || p.DurationMs <= 0 || p.DurationMs > maxVideoSeriesSeconds*1000 ||
		len(p.Clips) == 0 || len(p.Clips) > 40 || len(p.Audio) > 20 || len(p.Subtitles) > 120 {
		return p, BadAuthRequest("混剪需要有效偶数画幅、1 至 40 个镜头、最多 20 条声音、120 条字幕和不超过 120 秒的目标时长")
	}
	var cursor int64
	for _, clip := range p.Clips {
		if clip.StartMs != 0 || clip.DurationMs < 1000/renderFPS || clip.DurationMs > p.DurationMs-cursor {
			return p, BadAuthRequest("画面片段按列表顺序连续拼接，请检查片段时长")
		}
		cursor += clip.DurationMs
	}
	if cursor != p.DurationMs {
		return p, BadAuthRequest("镜头总时长与目标成片不一致")
	}
	for _, clip := range p.Audio {
		if clip.Muted || clip.StartMs < 0 || clip.DurationMs <= 0 || clip.DurationMs > p.DurationMs-clip.StartMs {
			return p, BadAuthRequest("配音不可静音或超出成片时长")
		}
	}
	cursor = 0
	for _, line := range p.Subtitles {
		if line.StartMs < cursor || line.DurationMs <= 0 || line.DurationMs > p.DurationMs-line.StartMs ||
			strings.TrimSpace(line.Text) == "" || strings.ContainsAny(line.Text, "\x00\r\n") || utf8.RuneCountInString(line.Text) > 500 {
			return p, BadAuthRequest("字幕重叠、越界或内容格式无效")
		}
		cursor = line.StartMs + line.DurationMs
	}
	return p, nil
}

// Source-level checks are repeated at admission, after acquiring the CPU
// slot and before adoption. The cut only retains immutable references.
type productionCutResolver struct {
	repo       *repository.Repository
	header     *model.AgentProduction
	canvasID   string
	productID  string
	signatures []string
	series     map[string]*VideoSeriesView
	bindings   map[string]*model.AgentProductionBinding
}

func (c *productionCutResolver) product(id string) error {
	if id == "" || c.productID != "" && c.productID != id {
		return BadAuthRequest("同一成片须使用同一已授权商品项目")
	}
	c.productID = id
	return nil
}

func (c *productionCutResolver) resolveSeries(s *Service, b *model.AgentProductionBinding, part *int) (string, string, error) {
	v := c.series[b.ID]
	if v == nil {
		row, err := c.repo.VideoSeries(c.header.UserID, b.NativeJobID)
		if err != nil || row.Status != "done" || row.ProjectID != b.ProjectID {
			return "", "", BadAuthRequest("长视频尚未完成或不属于当前账号")
		}
		v, err = videoSeriesView(row)
		if err != nil || v.Plan.ProjectID != row.ProjectID || v.Plan.Source != row.Source || v.State.ConsentWithdrawn {
			return "", "", renderProductionChanged()
		}
		receipt := v.ID
		if v.Plan.Merge {
			receipt = v.State.OutputResourceID
		} else if len(v.State.Parts) == 1 {
			receipt = v.State.Parts[0].ResourceID
		}
		payload, err := decodeProductionPayload(b)
		if err != nil || payload.Result.Version != fmt.Sprint(v.Version) || payload.Result.NativeJobID != v.ID ||
			receipt != b.ReceiptRef || payload.Result.ReceiptRef != receipt {
			return "", "", renderProductionChanged()
		}
		if row.Source == "ecommerce" {
			if err = c.product(row.ProjectID); err != nil {
				return "", "", err
			}
			if _, err = c.repo.EcommerceProject(c.header.UserID, row.ProjectID); err != nil {
				return "", "", err
			}
		}
		if v.Plan.Narration != nil {
			if err = checkNarrationConsent(v.Plan.Narration); err != nil {
				return "", "", err
			}
		}
		if s != nil {
			if err = s.authorizeVideoSeries(c.header.UserID, v.Plan); err != nil {
				return "", "", err
			}
		}
		c.series[b.ID] = v
	}
	id, resource := v.State.MergeTaskID, v.State.OutputResourceID
	if part != nil {
		if *part < 0 || *part >= len(v.State.Parts) || v.State.Parts[*part].Status != "done" {
			return "", "", BadAuthRequest("长视频所选片段没有成功回执")
		}
		p := v.State.Parts[*part]
		id, resource = p.TaskID, p.ResourceID
	}
	if id == "" || resource == "" {
		return "", "", BadAuthRequest("请选择具体分段或已合成的长视频")
	}
	task, err := c.repo.TaskForUser(c.header.UserID, id)
	if err != nil || task.ProjectID != v.Plan.ProjectID || task.Status != model.TaskStatusSucceeded {
		return "", "", renderProductionChanged()
	}
	if part != nil {
		if task.Type != "canvas_video" || mcpWorkResourceID(task) != resource {
			return "", "", renderProductionChanged()
		}
	} else {
		var result timelineRenderResult
		if task.Type != model.TaskTypeTimelineRender || json.Unmarshal([]byte(task.ResultJSON), &result) != nil || result.ResourceID != resource {
			return "", "", renderProductionChanged()
		}
	}
	c.signatures = append(c.signatures, creationHash([]any{v.ID, v.Version, deliveryTaskSignature(task)}))
	return resource, "video", nil
}

func (c *productionCutResolver) resolve(s *Service, in productionRenderClip) (string, string, error) {
	if (in.BindingID == "") == (in.TaskID == "") || in.SourceStartMs < 0 || in.SourceStartMs > 24*3600*1000 {
		return "", "", BadAuthRequest("请指定唯一的已授权制作来源及有效的源时间")
	}
	user := c.header.UserID
	if in.BindingID != "" {
		if in.OutputIndex != nil {
			return "", "", BadAuthRequest("专业制作来源只可选择已绑定的分段或采用版本")
		}
		b := c.bindings[in.BindingID]
		if b == nil {
			var err error
			b, err = c.repo.AgentProductionBindingByID(user, c.header.ID, in.BindingID)
			if err != nil || b.ApprovalID == "" || b.ReceiptRef == "" {
				return "", "", BadAuthRequest("未找到本作品已批准的来源")
			}
			if err = verifyProductionGrant(c.repo, b); err != nil {
				return "", "", err
			}
			c.bindings[in.BindingID] = b
		}
		c.signatures = append(c.signatures, creationHash([]any{b.ID, b.InputDigest, b.ApprovalID, b.NativeJobID, b.TaskID, b.ReceiptRef}))
		switch {
		case b.Domain == "persona" && (b.Action == "series" || b.Action == "retake" || b.Action == "requote"):
			return c.resolveSeries(s, b, in.PartIndex)
		case b.Domain == "ecommerce" && b.Action == "adopt" && in.PartIndex == nil:
			if err := c.product(b.ProjectID); err != nil {
				return "", "", err
			}
			id, err := (&Service{repo: c.repo}).productionCommerceAdopted(user, b.ProjectID, json.RawMessage(b.PayloadJSON))
			if err == nil && id != b.ReceiptRef {
				return "", "", renderProductionChanged()
			}
			return id, "image", err
		case b.Domain == "persona" && b.Action == "speech" && b.TaskID != "" && in.PartIndex == nil:
			task, err := c.repo.TaskForUser(user, b.TaskID)
			if err != nil || task.Status != model.TaskStatusSucceeded || task.Type != "canvas_audio" || task.ID != b.NativeJobID || task.SubmissionHash != b.InputDigest {
				return "", "", renderProductionChanged()
			}
			p, ok := agentDeliveryOutputs(task)
			if !ok || p.kind != "audio" || len(p.outputs) != 1 || p.outputs[0].resourceID != b.ReceiptRef {
				return "", "", renderProductionChanged()
			}
			c.signatures = append(c.signatures, deliveryTaskSignature(task))
			return p.outputs[0].resourceID, "audio", nil
		default:
			return "", "", BadAuthRequest("只支持已核验的商品图、配音及分段视频")
		}
	}
	if c.canvasID == "" || in.OutputIndex == nil || *in.OutputIndex < 0 || in.PartIndex != nil {
		return "", "", BadAuthRequest("画布来源需要指定本画布的任务及真实输出序号")
	}
	task, err := c.repo.TaskForUser(user, in.TaskID)
	if err != nil || task.ProjectID != c.canvasID || task.Status != model.TaskStatusSucceeded ||
		(task.Type != "canvas_image" && task.Type != "canvas_video" && task.Type != "canvas_audio") {
		return "", "", BadAuthRequest("素材不属于当前画布的成功任务")
	}
	if task.AgentRunID != "" {
		run, err := c.repo.CloudAgentControl(user, task.AgentRunID)
		if err != nil || firstNonEmpty(run.ConversationID, run.ID) != c.header.ConversationID {
			return "", "", BadAuthRequest("该任务与本作品会话不一致")
		}
	}
	p, ok := agentDeliveryOutputs(task)
	if !ok || *in.OutputIndex >= len(p.outputs) {
		return "", "", BadAuthRequest("未找到指定输出")
	}
	c.signatures = append(c.signatures, deliveryTaskSignature(task))
	return p.outputs[*in.OutputIndex].resourceID, p.kind, nil
}

func buildProductionCut(repo *repository.Repository, s *Service, h *model.AgentProduction, canvasID, projectID string, params json.RawMessage) (productionRenderInput, string, error) {
	var input productionRenderInput
	p, err := readProductionCut(params)
	if err != nil {
		return input, "", err
	}
	c := productionCutResolver{repo: repo, header: h, canvasID: canvasID, series: map[string]*VideoSeriesView{}, bindings: map[string]*model.AgentProductionBinding{}}
	if canvasID != "" {
		if _, err = repo.CanvasProjectForUser(h.UserID, canvasID); err != nil {
			return input, "", err
		}
	}
	project := renderProject{Version: 2, Width: p.Width, Height: p.Height, DurationMs: p.DurationMs, Fit: renderFitPad, Tracks: []renderTrack{{ID: "picture", Kind: "video"}, {ID: "voice", Kind: "audio"}, {ID: "caption", Kind: "subtitle"}}}
	var cursor int64
	for i, clip := range append(p.Clips, p.Audio...) {
		id, kind, e := c.resolve(s, clip)
		if e != nil {
			return input, "", e
		}
		overlay := i >= len(p.Clips)
		if overlay && kind != "audio" || !overlay && kind != "image" && kind != "video" || kind == "image" && clip.SourceStartMs != 0 {
			return input, "", BadAuthRequest("所选媒体类型或源时间与目标轨道不一致")
		}
		r, e := repo.ResourceForUser(h.UserID, id)
		if e != nil || r.Kind != kind || !strings.HasPrefix(r.MimeType, kind+"/") || r.Status != model.ResourceStatusReady || r.Size <= 0 ||
			(kind != "image" && r.DurationMs > 0 && clip.SourceStartMs+clip.DurationMs > r.DurationMs+1000/renderFPS) {
			return input, "", BadAuthRequest("来源未就绪、时长不足或已变化")
		}
		c.signatures = append(c.signatures, projectVisionImageSignature(r))
		part := renderClip{ID: fmt.Sprintf("source-%d", i), Kind: kind, TrackID: "picture", StartMs: cursor, SourceStartMs: clip.SourceStartMs, DurationMs: clip.DurationMs, Volume: 1}
		if overlay {
			part.TrackID, part.StartMs = "voice", clip.StartMs
		} else {
			cursor += clip.DurationMs
		}
		if clip.Muted {
			part.Volume = -1
		}
		part.DirectMedia = &struct {
			ID         string `json:"id"`
			Kind       string `json:"kind"`
			StorageKey string `json:"storageKey"`
		}{id, kind, "resource:" + id}
		project.Clips = append(project.Clips, part)
	}
	for i, line := range p.Subtitles {
		project.Clips = append(project.Clips, renderClip{ID: fmt.Sprintf("caption-%d", i), Kind: "subtitle", TrackID: "caption", Text: line.Text, StartMs: line.StartMs, DurationMs: line.DurationMs})
	}
	if projectID != "" && projectID != canvasID && projectID != c.productID {
		return input, "", BadAuthRequest("成片目标不是本次画布或商品项目")
	}
	input = productionRenderInput{timelineRenderInput{ProjectID: firstNonEmpty(projectID, c.productID, canvasID, h.ID), Timeline: project}, h.ID, canvasID}
	return input, creationHash([]any{h.UserID, h.ScopeDigest, input, c.signatures}), nil
}

func productionCutTaskID(b *model.AgentProductionBinding) string {
	return "ar" + creationHash([]string{b.UserID, b.ProductionID, b.ID, b.OperationKey})[:30]
}

func renderAdmission(ctx context.Context, tx *repository.Repository, a productionAction, version string) (*model.AgentProduction, error) {
	if err := validateProductionReworkBinding(a, version, 0); err != nil {
		return nil, err
	}
	if err := checkProductionReworkWrite(ctx, tx, a); err != nil {
		return nil, err
	}
	return tx.AgentProduction(a.UserID, a.ProductionID, false)
}

func (s *Service) productionRender(ctx context.Context, a productionAction) (productionResult, error) {
	var out productionResult
	if a.Domain != "render" || a.UserID == "" || a.ProductionID == "" || a.State != nil && a.State.Request.TargetScope != nil {
		return out, Forbidden("请选择本人完整的创作任务")
	}
	repo := s.repo.WithCloudAgentRunnerContext(ctx)
	if a.Action == "status" && a.Mode == "read" || a.Action == "adopt" && (a.Mode == "prepare" || a.Mode == "execute") {
		return s.productionRenderSelection(ctx, a)
	}
	if a.Action != "compose" || (a.Mode != "prepare" && a.Mode != "execute") || a.State == nil || a.ObjectID != "" {
		return out, BadAuthRequest("请使用有效的成片操作和制作参数")
	}
	if _, err := renderFfmpegBinary(); err != nil || !mediaProbeAvailable() {
		return out, NewAppError(503, "成片需要可用的 FFmpeg 和 ffprobe")
	}
	h, err := repo.AgentProduction(a.UserID, a.ProductionID, false)
	if err != nil {
		return out, err
	}
	if h.PauseRequested || h.StopRequested {
		return out, BadAuthRequest("作品已暂停或停止")
	}
	input, digest, err := buildProductionCut(repo, s, h, a.State.Request.CanvasID, a.ProjectID, a.Params)
	if err != nil {
		return out, err
	}
	preview := map[string]any{"width": input.Timeline.Width, "height": input.Timeline.Height, "durationMs": input.Timeline.DurationMs, "items": len(input.Timeline.Clips), "subtitleMode": "srt", "adopted": false}
	out = productionResult{Data: preview, Version: digest}
	if a.Mode == "prepare" {
		return out, nil
	}
	if a.Binding == nil {
		return productionResult{}, Forbidden("缺少合成审批")
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		return productionResult{}, err
	}
	task, err := s.CreateTimelineRenderTask(a.UserID, TimelineRenderCreateRequest{ProjectID: input.ProjectID, Timeline: input.Timeline, prepareOnly: true})
	if err != nil {
		return productionResult{}, err
	}
	raw, err := json.Marshal(input)
	if err != nil {
		return productionResult{}, err
	}
	task.ID, task.RequestID, task.SubmissionHash = productionCutTaskID(a.Binding), a.Binding.ID, digest
	task.Operation, task.Prompt, task.InputJSON, task.ApprovalID = agentRenderOperation, "导演成片 · 候选版本", string(raw), a.ApprovalID
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	err = repo.Transaction(func(tx *repository.Repository) error {
		owner, e := renderAdmission(ctx, tx, a, digest)
		if e != nil {
			return e
		}
		_, stamp, e := buildProductionCut(tx, nil, owner, input.CanvasID, a.ProjectID, a.Params)
		if e != nil {
			return e
		}
		if stamp != digest {
			return renderProductionChanged()
		}
		saved, e := tx.TaskForUser(a.UserID, task.ID)
		if e == nil {
			if saved.Operation != task.Operation || saved.SubmissionHash != digest || saved.RequestID != task.RequestID ||
				saved.ApprovalID != task.ApprovalID || saved.InputJSON != task.InputJSON {
				return renderProductionChanged()
			}
			return nil
		}
		if !errors.Is(e, gorm.ErrRecordNotFound) {
			return e
		}
		if e = bindProductionJob(tx, a, task.ID); e != nil {
			return e
		}
		if e = requireStoredFileCapacityWhileLocked(tx, a.UserID, task.Type, policy); e != nil {
			return e
		}
		if e = createTaskWithStorageQuotaRepository(tx, task, nil, policy); e != nil {
			return e
		}
		return tx.CheckCloudAgentRunner(a.UserID, a.RunID)
	})
	if err != nil {
		return productionResult{}, err
	}
	delete(s.taskStorageUsageCache, a.UserID)
	s.wakeTaskDispatcher()
	out.TaskID, out.NativeJobID, out.Pending = task.ID, task.ID, true
	return out, nil
}

// A task reclaimed by a different worker must still match the signed cut.
// Never use timeline JSON or progress alone as proof of source authority.
func validateProductionRender(repo *repository.Repository, s *Service, task *model.Task) error {
	var in productionRenderInput
	if task.Operation != agentRenderOperation || task.Type != model.TaskTypeTimelineRender || task.Provider != "local" || task.Model != "ffmpeg" ||
		task.BillingOrderID != "" || task.ApprovalID == "" || json.Unmarshal([]byte(task.InputJSON), &in) != nil ||
		in.Timeline.Narration != nil || in.ProjectID != task.ProjectID || in.ProductionID == "" {
		return renderProductionChanged()
	}
	h, err := repo.AgentProduction(task.UserID, in.ProductionID, false)
	if err != nil {
		return err
	}
	if h.StopRequested && task.Status != model.TaskStatusSucceeded {
		return BadAuthRequest("作品已停止")
	}
	b, err := repo.AgentProductionBindingByID(task.UserID, h.ID, task.RequestID)
	if err != nil {
		return err
	}
	payload, err := decodeProductionPayload(b)
	a, digest := payload.Action, payload.Prepared.Version
	if err != nil || b.Domain != "render" || b.Action != "compose" || digest != task.SubmissionHash || b.ApprovalID != task.ApprovalID ||
		productionCutTaskID(b) != task.ID || b.TaskID != "" && b.TaskID != task.ID {
		return renderProductionChanged()
	}
	if err = verifyProductionGrant(repo, b); err != nil {
		return err
	}
	latest, stamp, err := buildProductionCut(repo, s, h, in.CanvasID, a.ProjectID, a.Params)
	if err != nil {
		return err
	}
	if stamp != digest || creationHash(in) != creationHash(latest) {
		return renderProductionChanged()
	}
	return nil
}

func (s *Service) pollProductionRender(ctx context.Context, a productionAction) (productionResult, error) {
	if a.Binding == nil || a.Binding.NativeJobID == "" {
		return productionResult{}, renderProductionChanged()
	}
	a.Mode, a.Action, a.ObjectID = "read", "status", a.Binding.ID
	out, err := s.productionRenderSelection(ctx, a)
	if err == nil && !out.Pending && out.ReceiptRef == "" {
		return productionResult{}, BadAuthRequest("合成未完成或来源已变化，请核对原任务")
	}
	return out, err
}

func (s *Service) productionRenderSelection(ctx context.Context, a productionAction) (productionResult, error) {
	var out productionResult
	repo := s.repo.WithCloudAgentRunnerContext(ctx)
	h, err := repo.AgentProduction(a.UserID, a.ProductionID, false)
	if err != nil {
		return out, err
	}
	b, err := repo.AgentProductionBindingByID(a.UserID, h.ID, a.ObjectID)
	if err != nil {
		return out, err
	}
	if b.Domain != "render" || b.Action != "compose" || b.TaskID != productionCutTaskID(b) || b.NativeJobID != b.TaskID {
		return out, renderProductionChanged()
	}
	task, err := repo.TaskForUser(a.UserID, b.TaskID)
	if err != nil {
		return out, err
	}
	if task.Operation != agentRenderOperation || task.RequestID != b.ID || task.ApprovalID != b.ApprovalID ||
		a.ProjectID != "" && task.ProjectID != a.ProjectID {
		return out, renderProductionChanged()
	}
	data := map[string]any{"taskId": task.ID, "bindingId": b.ID, "status": task.Status, "adopted": h.SelectedOutputBindingID == b.ID}
	out = productionResult{TaskID: task.ID, NativeJobID: task.ID, Data: data}
	if task.Status != model.TaskStatusSucceeded {
		if a.Action == "adopt" {
			return productionResult{}, BadAuthRequest("只有合成成功并通过文件核对的版本才可采用")
		}
		out.Pending = task.Status == model.TaskStatusQueued || task.Status == model.TaskStatusRunning
		if !out.Pending {
			data["reason"] = truncateRunes(task.Error, 256)
		}
		return out, nil
	}
	var result timelineRenderOutput
	if json.Unmarshal([]byte(task.ResultJSON), &result) != nil || result.ResourceID == "" {
		return productionResult{}, renderProductionChanged()
	}
	video, err := repo.ResourceForUser(a.UserID, result.ResourceID)
	if err != nil {
		return productionResult{}, err
	}
	key := dramaRenderOutputKey(task)
	if key == nil || video.UploadKey == nil || *video.UploadKey != *key || video.Kind != "video" || video.Status != model.ResourceStatusReady ||
		video.MimeType != "video/mp4" || video.Size <= 0 || video.Size != result.Size || result.DurationMs <= 0 || video.DurationMs != result.DurationMs {
		return productionResult{}, renderProductionChanged()
	}
	data["resourceId"], data["durationMs"], data["width"], data["height"] = video.ID, video.DurationMs, result.Width, result.Height
	data["subtitleAvailable"] = result.SubtitleSRT != ""
	if err = validateProductionRender(repo, s, task); err != nil {
		if a.Action == "adopt" {
			return productionResult{}, err
		}
		data["status"] = "stale"
		return out, nil
	}
	info, err := s.probeStoredResourceMedia(ctx, video)
	if err != nil || info.Width != result.Width || info.Height != result.Height || mediaProbeTag(info.Tags, "AIGC") != result.AIGC ||
		info.DurationMs < video.DurationMs-100 || info.DurationMs > video.DurationMs+100 {
		return productionResult{}, BadAuthRequest("成片文件、时长或来源标识未通过核对，已保留候选")
	}
	resourceStamp := projectVisionImageSignature(video)
	out.ReceiptRef = video.ID
	out.Version = creationHash([]any{b.ID, task.SubmissionHash, resourceStamp, h.SelectedOutputBindingID, h.AuthorizationRevision, h.ControlRevision})
	data["version"], data["fileVerified"] = out.Version, true
	if a.Action != "adopt" {
		return out, nil
	}
	if a.Version == "" || a.Version != out.Version && !(a.Mode == "execute" && h.SelectedOutputBindingID == b.ID) {
		return productionResult{}, renderProductionChanged()
	}
	if a.Mode == "prepare" {
		// The adoption has no separate job or charge.
		out.NativeJobID, out.TaskID, out.ReceiptRef = "", "", ""
		return out, nil
	}
	err = repo.Transaction(func(tx *repository.Repository) error {
		current, e := renderAdmission(ctx, tx, a, a.Version)
		if e != nil {
			return e
		}
		if current.SelectedOutputBindingID != h.SelectedOutputBindingID || current.AuthorizationRevision != h.AuthorizationRevision || current.ControlRevision != h.ControlRevision {
			return renderProductionChanged()
		}
		latest, e := tx.TaskForUser(a.UserID, task.ID)
		if e != nil {
			return e
		}
		if deliveryTaskSignature(latest) != deliveryTaskSignature(task) {
			return renderProductionChanged()
		}
		if e = validateProductionRender(tx, nil, latest); e != nil {
			return e
		}
		resource, e := tx.ResourceForUser(a.UserID, video.ID)
		if e != nil {
			return e
		}
		if resource.Status != model.ResourceStatusReady || projectVisionImageSignature(resource) != resourceStamp {
			return renderProductionChanged()
		}
		if current.SelectedOutputBindingID == b.ID {
			return nil
		}
		current.SelectedOutputBindingID = b.ID
		return tx.SaveAgentProduction(current, current.ControlRevision)
	})
	if err != nil {
		return productionResult{}, err
	}
	data["adopted"] = true
	out.NativeJobID = ""
	return out, nil
}

// ffmpeg can pad a short source with silence or its final frame. Check the
// probed source ranges before encoding so padding cannot hide a missing shot.
func checkProductionRenderSources(plan renderPlan) error {
	for _, segments := range [][]renderSegment{plan.Segments, plan.AudioOverlays} {
		for _, seg := range segments {
			if seg.Source == nil || seg.Kind != "image" && (seg.Source.DurationMs <= 0 || seg.Clip.SourceStartMs+seg.DurationMs > seg.Source.DurationMs+1000/renderFPS) {
				return BadAuthRequest("原片或配音的实测时长无法覆盖所选区间")
			}
		}
	}
	return nil
}

func verifyProductionRenderFile(ctx context.Context, plan renderPlan, path string) error {
	info, err := probeMediaFile(ctx, path)
	w, h := plan.size()
	target := planDurationMs(plan)
	if err != nil || info.Width != w || info.Height != h || info.DurationMs <= 0 || info.DurationMs < target-100 ||
		info.DurationMs > target+100 || mediaProbeTag(info.Tags, "AIGC") != renderAIGCJSON(plan) {
		return BadAuthRequest("成片的画幅、时长或来源标识不匹配")
	}
	hasAudio, err := probeHasAudioStream(ctx, path)
	if err != nil || !hasAudio {
		return BadAuthRequest("成片缺少预期音轨")
	}
	return nil
}
