package app

import (
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"sync"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
)

// ===== 渠道/模型滚动健康熔断器 =====

type dramaHealthSample struct {
	at      time.Time
	success bool
}

type dramaHealthTracker struct {
	mu        sync.Mutex
	samples   map[string][]dramaHealthSample
	lastSweep time.Time
}

var globalDramaModelHealth = &dramaHealthTracker{samples: map[string][]dramaHealthSample{}}

const (
	dramaHealthWindow      = 5 * time.Minute
	dramaHealthMinFailures = 3
	dramaHealthFailRatio   = 0.6
)

func dramaHealthKey(userID, capability string, choice DramaModelChoice) string {
	return userID + "|" + capability + "|" + dramaChoiceCacheKey(choice)
}

func (h *dramaHealthTracker) record(userID, capability string, choice DramaModelChoice, success bool) {
	if choice.Empty() {
		return
	}
	key := dramaHealthKey(userID, capability, choice)
	now := time.Now()
	cutoff := now.Add(-dramaHealthWindow)
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.samples == nil {
		h.samples = map[string][]dramaHealthSample{}
	}
	if now.Sub(h.lastSweep) >= dramaHealthWindow {
		for k, samples := range h.samples {
			if len(samples) == 0 || !samples[len(samples)-1].at.After(cutoff) {
				delete(h.samples, k)
			}
		}
		h.lastSweep = now
	}
	list := h.samples[key]
	pruned := list[:0]
	for _, sample := range list {
		if sample.at.After(cutoff) {
			pruned = append(pruned, sample)
		}
	}
	pruned = append(pruned, dramaHealthSample{at: now, success: success})
	if len(pruned) > 50 {
		pruned = pruned[len(pruned)-50:]
	}
	h.samples[key] = pruned
}

// isUnhealthy 判断某模型近 5 分钟内是否连续抽风（至少 3 次失败且失败率 >= 60%）。
func (h *dramaHealthTracker) isUnhealthy(userID, capability string, choice DramaModelChoice) bool {
	if choice.Empty() {
		return false
	}
	key := dramaHealthKey(userID, capability, choice)
	cutoff := time.Now().Add(-dramaHealthWindow)
	h.mu.Lock()
	defer h.mu.Unlock()
	list := h.samples[key]
	total, failures := 0, 0
	for _, sample := range list {
		if sample.at.After(cutoff) {
			total++
			if !sample.success {
				failures++
			}
		}
	}
	return failures >= dramaHealthMinFailures && total > 0 && float64(failures)/float64(total) >= dramaHealthFailRatio
}

// ===== 备用模型自动挑选 =====

func (r *dramaRun) resolveDramaFallbackModel(capability string, primary DramaModelChoice, force bool) (DramaModelChoice, bool) {
	return r.chooseDramaFallback(capability, primary, force, *dramaModelIntent(capability), "", "")
}

func dramaFallbackVideoOptionFits(option DramaModelOption, aspectRatio, continuity string) bool {
	if continuity != DramaContinuityParallel && !option.TailFrameChain {
		return false
	}
	if len(option.VideoRatios) > 0 {
		found := false
		for _, ratio := range option.VideoRatios {
			if ratio == aspectRatio {
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	return true
}

// ===== 通用 JSON 自愈负载与 AI 修复 =====

// 作品圣经、分集规划和新设定补全共享重写参数，重试时须保留取材范围和设定 ID。
type dramaTextJobPayload struct {
	Start            int      `json:"start,omitempty"`
	End              int      `json:"end,omitempty"`
	CastIDs          []string `json:"castIds,omitempty"`
	InvalidOutput    string   `json:"invalidOutput,omitempty"`
	JSONRepaired     int      `json:"jsonRepaired,omitempty"`
	ForceThinkingOff bool     `json:"forceThinkingOff,omitempty"`
	UseFallbackModel bool     `json:"useFallbackModel,omitempty"`
}

func dramaSchemaHintForJob(kind string) (label string, example string) {
	switch kind {
	case model.DramaJobBible:
		return "作品圣经", `{"logline":"","tone":"","visualRules":"","eraAnchor":"","forbiddenElements":[],"allowedExceptions":[],"characters":[{"name":"","aliases":[],"role":"","gender":"","age":"","description":"","appearance":"","voice":"","looks":[]}],"props":[{"name":"","description":"","appearance":""}],"scenes":[{"name":"","description":"","appearance":""}]}`
	case model.DramaJobCastExtract:
		return "新设定补全", `{"characters":[{"name":"","aliases":[],"role":"","gender":"","age":"","description":"","appearance":"","voice":"","looks":[]}],"props":[{"name":"","description":"","appearance":""}],"scenes":[{"name":"","description":"","appearance":""}]}`
	case model.DramaJobPlan:
		return "分集规划", `{"episodes":[{"title":"","chapters":[1],"synopsis":"","hook":"","cliffhanger":""}]}`
	case model.DramaJobScript:
		return "剧本与分镜", `{"shots":[{"scene":"","characters":[],"looks":{},"props":[],"speaker":"","dialogue":"","action":"","shotSize":"","camera":"","durationSeconds":4,"transition":"cut","imagePrompt":"","videoPrompt":"","sourceQuote":""}],"cast":[]}`
	}
	return "结构化文本", `{}`
}

func dramaTextJobStep(kind string) string {
	switch kind {
	case model.DramaJobBible, model.DramaJobCastExtract:
		return DramaStepBible
	case model.DramaJobPlan:
		return DramaStepPlan
	case model.DramaJobScript:
		return DramaStepScript
	default:
		return DramaStepPrompt
	}
}

func isDramaTextJob(kind string) bool {
	switch kind {
	case model.DramaJobBible, model.DramaJobPlan, model.DramaJobScript, model.DramaJobCastExtract, model.DramaJobSegmentPrompt:
		return true
	}
	return false
}

// repairInvalidJSONOutput 在原任务已产出有效文字但 JSON 格式损坏时，发一次轻量级格式整理调用，
// 忠实保留原创作内容而不丢弃已付费的文本。
func (r *dramaRun) repairInvalidJSONOutput(job *model.DramaJob, issue *dramaTextOutputIssue) (bool, error) {
	if !issue.jsonMalformed || len([]rune(strings.TrimSpace(issue.rawText))) < 60 {
		return false, nil
	}
	// 读取并检查是否已执行过 JSON 修复，防止死循环。
	payloadMap := map[string]json.RawMessage{}
	if strings.TrimSpace(job.PayloadJSON) != "" {
		if err := json.Unmarshal([]byte(job.PayloadJSON), &payloadMap); err != nil || payloadMap == nil {
			return true, r.failJob(job, "无法读取结构化文本任务参数")
		}
	}
	if string(payloadMap["jsonRepaired"]) == "1" {
		return false, nil
	}
	payloadMap["jsonRepaired"] = json.RawMessage("1")
	encoded, err := json.Marshal(payloadMap)
	if err != nil {
		return false, err
	}
	next := *job
	next.PayloadJSON = string(encoded)

	step := dramaTextJobStep(job.Kind)
	choice := r.settings.Models.textFor(step)
	if fallback, switched := r.resolveDramaFallbackModel("text", choice, false); switched {
		choice = fallback
	}
	label, schema := dramaSchemaHintForJob(job.Kind)
	prompt := production.JSONRepairPrompt(label, schema, issue.message, issue.rawText)
	input := r.textInputJSON(job, production.JSONRepairSystemPrompt(), step, 16384, true)
	recordDramaAttempt(&next, "", "auto_json_repair", "检测到格式异常，已自动整理输出结构", 0)
	return r.submitTextContinuation(job, &next, choice, prompt, input)
}

// scheduleSafeRewrite 当图片/视频模型触发内容安全规范且项目开启了自动合规润色时，
// 先派发一次轻量文本润色任务，完成后自动用润色后的安全描述重提原媒体任务。
func (r *dramaRun) scheduleSafeRewrite(job *model.DramaJob, task *model.Task, call model.ApiCallLog, payload dramaRevisionPayload) (bool, error) {
	if !r.settings.AutoSafeRewrite {
		return false, nil
	}
	if !isDramaContentPolicyFailure(task, call) || strings.TrimSpace(task.Prompt) == "" {
		return false, nil
	}
	if payload.SafeRewritten >= 1 || payload.SafeRewriting {
		return false, nil
	}
	choice := r.settings.Models.textFor(DramaStepPrompt)
	if choice.Empty() {
		return false, nil
	}
	mediaKind := "video"
	if job.Kind == model.DramaJobCastImage {
		mediaKind = "image"
	}
	payload.SafeRewritten = 1
	payload.SafeRewriting = true
	encoded, err := json.Marshal(payload)
	if err != nil {
		return false, err
	}
	next := *job
	next.PayloadJSON = string(encoded)
	rewritePrompt := production.SafeRewritePrompt(mediaKind, task.Prompt, firstNonEmpty(call.ErrorCode, task.Error))
	input := r.textInputWithOptions(job, production.SafeRewriteSystemPrompt(), DramaStepPrompt, "", 4096, true)
	recordDramaAttempt(&next, "", "auto_safe_rewrite", "画面描述触发安全规范，已提交合规润色", 0)
	return r.submitTextContinuation(job, &next, choice, rewritePrompt, input)
}

// 续任务的尝试记录、载荷与任务绑定由 persistDramaTask 同事务写入，失败时保留原任务。
func (r *dramaRun) submitTextContinuation(job, next *model.DramaJob, choice DramaModelChoice, prompt string, input map[string]any) (bool, error) {
	if r.production.Status != model.DramaStatusRunning && !job.RunWhilePaused {
		return false, &dramaSyncDeferred{err: errDramaContinuationPaused}
	}
	if _, err := r.createTaskWith(next, choice, "text", "text", prompt, input); err != nil {
		if errors.Is(err, errDramaSlotChanged) {
			return true, r.cancelObsoleteJob(job)
		}
		var rejected *dramaSubmitRejected
		if errors.As(err, &rejected) || dramaSubmitDeterministic(err) {
			return true, r.failJob(job, "自动修复未能提交："+err.Error())
		}
		return false, &dramaSyncDeferred{err: err}
	}
	*job = *next
	return true, nil
}

// 视频作业内还可能执行首帧图片和文本润色。以实际任务为准，不使用作业默认模型推测。
func dramaTaskHealthChoice(task *model.Task) (string, DramaModelChoice) {
	capability, ok := strings.CutPrefix(task.Type, "canvas_")
	if !ok || (capability != "text" && capability != "image" && capability != "video") {
		return "", DramaModelChoice{}
	}
	if task.LogicalModelID != "" {
		return capability, DramaModelChoice{LogicalModelID: task.LogicalModelID}
	}
	var input struct {
		Config struct {
			ChannelID string `json:"channelId"`
			ModelKey  string `json:"channelModelKey"`
		} `json:"config"`
	}
	if task.InputJSON != "" && json.Unmarshal([]byte(task.InputJSON), &input) != nil {
		return "", DramaModelChoice{}
	}
	choice := DramaModelChoice{ChannelID: input.Config.ChannelID, ModelKey: input.Config.ModelKey}
	if task.ProtocolBindingJSON != "" {
		binding, err := decodeTaskProtocolBinding(task.ProtocolBindingJSON)
		if err != nil || (binding.ChannelID != choice.ChannelID && choice.ChannelID != "") {
			return "", DramaModelChoice{}
		}
		choice.ChannelID = binding.ChannelID
	}
	if choice.ModelKey == "" {
		choice.ModelKey = strings.TrimPrefix(task.Model, choice.ChannelID+"::")
	}
	return capability, choice
}

func (r *dramaRun) resolveDramaCastFallback(cast *model.DramaCast, force bool) (DramaModelChoice, bool) {
	refs := 0
	if cast.ParentID != "" {
		refs = 1
	}
	return r.resolveDramaImageFallback(r.settings.Models.imageFor(cast.Kind), force, r.castImageRatio(cast.Kind), r.settings.Assets.ResolutionFor(cast.Kind), refs)
}

func (r *dramaRun) resolveDramaImageFallback(primary DramaModelChoice, force bool, ratio, tier string, refs int) (DramaModelChoice, bool) {
	intent := *dramaModelIntent("image")
	if refs > 0 {
		intent.Operation = "image_to_image"
		intent.Inputs = map[string]int{"image": refs}
	}
	return r.chooseDramaFallback("image", primary, force, intent, ratio, tier)
}

func (r *dramaRun) resolveDramaVideoFallback(segment model.DramaSegment, primary DramaModelChoice, force bool) (DramaModelChoice, bool) {
	// 逐段选模属于用户明确指定，不跟随项目自动切换。
	if strings.TrimSpace(segment.VideoModelJSON) != "" || !r.settings.AutoFallbackModel {
		return primary, false
	}
	profile, err := r.videoProfile(primary)
	if err != nil {
		return primary, false
	}
	seconds := segment.PromptSeconds
	if seconds <= 0 {
		seconds, err = r.settings.Storyboard.SegmentLimits(profile.Durations).TargetRequestSeconds(profile.Durations)
		if err != nil {
			return primary, false
		}
	}
	op, inputs := dramaSegmentOperation(r.settings, profile)
	opts := map[string]any{"videoSeconds": itoa(seconds), "videoGenerateAudio": strconv.FormatBool(r.settings.generateAudio(profile.GenerateAudio))}
	if screen := profile.screen(r.settings.AspectRatio, profile.effectiveResolution(r.settings.VideoResolution)); screen.Issue == "" {
		screen.apply(opts)
	}
	return r.chooseDramaFallback("video", primary, force, ModelRequestIntent{Capability: "video", Operation: op, Inputs: inputs, Options: opts}, "", "")
}

// 显式备选限定在用户指定的范围。仅在允许自动选模且未指定备选时，
// 比较目录中相同能力、相同请求规格的健康候选。最终价格仍由派单事务核准。
func (r *dramaRun) chooseDramaFallback(capability string, primary DramaModelChoice, force bool, intent ModelRequestIntent, ratio, tier string) (DramaModelChoice, bool) {
	explicit := r.settings.FallbackModels.forCapability(capability)
	if r.project == nil || primary.Empty() || !r.settings.AutoFallbackModel || (explicit.Empty() && r.approval != nil) {
		return primary, false
	}
	userID := r.project.UserID
	if !force && !globalDramaModelHealth.isUnhealthy(userID, capability, primary) {
		return primary, false
	}
	options, _, err := r.s.dramaModelOptions(userID, capability)
	if err != nil || len(options) == 0 {
		return primary, false
	}
	quote := func(choice DramaModelChoice) (int64, bool) {
		actual := intent
		if capability == "image" && ratio != "" {
			request := r.s.dramaImageRequestFor(choice, ratio, tier)
			if request.Issue != "" {
				return 0, false
			}
			actual.Options = map[string]any{"count": "1"}
			request.apply(actual.Options)
		}
		return r.s.quoteDramaChoice(userID, choice, actual)
	}
	return selectDramaFallback(options, primary, explicit, quote, func(option DramaModelOption) bool {
		if option.Capability != capability || globalDramaModelHealth.isUnhealthy(userID, capability, option.Choice) {
			return false
		}
		if capability == "video" {
			return dramaFallbackVideoOptionFits(option, r.settings.AspectRatio, r.settings.VideoContinuity) &&
				(intent.Options["videoGenerateAudio"] != "true" || option.GenerateAudio != nil && *option.GenerateAudio)
		}
		return true
	})
}

func selectDramaFallback(options []DramaModelOption, primary, explicit DramaModelChoice, quote func(DramaModelChoice) (int64, bool), fits func(DramaModelOption) bool) (DramaModelChoice, bool) {
	maxCost, priced := quote(primary)
	if !priced || maxCost < 0 {
		return primary, false
	}
	var best DramaModelChoice
	checked := 0
	for _, option := range options {
		if option.Choice.Empty() || dramaSameChoice(option.Choice, primary) || (!explicit.Empty() && !dramaSameChoice(option.Choice, explicit)) {
			continue
		}
		if !fits(option) {
			continue
		}
		// 目录可能很大，限制每次故障的附加报价次数。
		checked++
		if cost, ok := quote(option.Choice); ok && cost >= 0 && (cost < maxCost || cost == maxCost && best.Empty()) {
			best, maxCost = option.Choice, cost
		}
		if checked >= 4 {
			break
		}
	}
	if !best.Empty() {
		return best, true
	}
	return primary, false
}
