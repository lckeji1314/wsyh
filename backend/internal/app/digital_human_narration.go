package app

import (
	"context"
	"encoding/json"
	"errors"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type NarrationCue struct {
	StartSample int64  `json:"startSample"`
	EndSample   int64  `json:"endSample"`
	Text        string `json:"text"`
	Source      string `json:"source"`
	Speaker     string `json:"speaker,omitempty"`
}

type NarrationMarker struct {
	Sample int64  `json:"sample"`
	Kind   string `json:"kind"`
	Label  string `json:"label"`
}

// 配音授权、采样时钟和派生素材的绑定随报价持久化。外部提交不能指定实际音频切片。
type VideoSeriesNarration struct {
	ResourceID   string            `json:"resourceId"`
	Fingerprint  string            `json:"fingerprint"`
	SampleRate   int               `json:"sampleRate"`
	TotalSamples int64             `json:"totalSamples"`
	Boundaries   []int64           `json:"boundaries"`
	Mode         string            `json:"mode"`
	Consent      bool              `json:"consent"`
	ValidUntil   string            `json:"validUntil,omitempty"`
	Cues         []NarrationCue    `json:"cues,omitempty"`
	Markers      []NarrationMarker `json:"markers,omitempty"`
	Binding      string            `json:"binding,omitempty"`
}

func checkNarrationConsent(n *VideoSeriesNarration) error {
	if n == nil || !n.Consent {
		return Forbidden("请确认本次配音和人物的使用授权")
	}
	if n.ValidUntil != "" {
		until, err := time.Parse(time.RFC3339, n.ValidUntil)
		if err != nil || !until.After(time.Now()) {
			return Forbidden("本计划授权已到期或时间无效，请重新核对授权并创建新计划")
		}
	}
	return nil
}

// SRT 精度为毫秒。字幕往返按最近毫秒取整，避免 44.1 kHz 在每次导入后多出 1ms。
func narrationSubtitleMs(sample, rate int64) int64 {
	return (sample*1000 + rate/2) / rate
}

func validateNarrationText(n *VideoSeriesNarration) error {
	if n == nil || n.SampleRate <= 0 {
		return BadAuthRequest("缺少配音采样率")
	}
	if len(n.Cues) > 5000 || len(n.Markers) > 300 {
		return BadAuthRequest("字幕或表演标记过多")
	}
	var previous int64
	for _, c := range n.Cues {
		if c.StartSample < previous || c.EndSample <= c.StartSample || c.EndSample > n.TotalSamples || strings.TrimSpace(c.Text) == "" || utf8.RuneCountInString(c.Text) > 500 || utf8.RuneCountInString(c.Speaker) > 64 {
			return BadAuthRequest("字幕重叠、越界或文字长度无效")
		}
		if narrationSubtitleMs(c.EndSample, int64(n.SampleRate)) <= narrationSubtitleMs(c.StartSample, int64(n.SampleRate)) {
			return BadAuthRequest("字幕不足一毫秒，请先合并或调整时间")
		}
		switch c.Source {
		case "manual", "estimated", "tts", "asr", "aligned":
		default:
			return BadAuthRequest("请指定字幕时间来源")
		}
		previous = c.EndSample
	}
	for _, m := range n.Markers {
		if m.Sample < 0 || m.Sample >= n.TotalSamples || strings.TrimSpace(m.Label) == "" || utf8.RuneCountInString(m.Label) > 160 || utf8.RuneCountInString(m.Kind) > 16 {
			return BadAuthRequest("表演标记无效或超出配音范围")
		}
	}
	raw, err := json.Marshal([]any{n.Cues, n.Markers})
	if err != nil || len(raw) > 1<<20 || mcpRecordPrivate(string(raw)) {
		return BadAuthRequest("字幕和表演内容过长或包含链接、凭据")
	}
	return validateCreationContent(string(raw))
}

func (s *Service) narrationBinding(userID string, p VideoSeriesPlan) (string, error) {
	n := p.Narration
	if n == nil || p.Source != "digital-human" || !n.Consent || n.ResourceID == "" || n.Fingerprint == "" || (n.Mode != "reference" && n.Mode != "overlay") {
		return "", BadAuthRequest("请确认本次人物、动作与配音的使用范围和授权")
	}
	current, err := s.narrationAudioFingerprint(userID, n.ResourceID)
	if err != nil {
		return "", err
	}
	if current != n.Fingerprint {
		return "", NewAppError(409, "原始配音已变化，请重新分析")
	}
	// 母轨以解码文件版本为准，媒体后台补齐容器时长不应令旧报价失效。
	ids := map[string]bool{}
	if p.BaseResourceID != "" {
		ids[p.BaseResourceID] = true
	}
	for _, part := range p.Parts {
		count := 0
		for _, ref := range part.References {
			if ref.Kind == "audio" {
				count++
			}
			if ref.ResourceID != n.ResourceID || ref.Kind != "audio" {
				ids[ref.ResourceID] = true
			}
		}
		if n.Mode == "reference" && count != 1 || n.Mode == "overlay" && count != 0 {
			return "", BadAuthRequest("配音用途与片段引用不符")
		}
	}
	list := make([]string, 0, len(ids))
	for id := range ids {
		list = append(list, id)
	}
	sort.Strings(list)
	snapshot, err := mcpCreativeResourceSnapshot(s.repo, userID, list)
	if err != nil {
		return "", err
	}
	return creationHash([]any{userID, p.PersonaID, p.PersonaVersion, p.ChannelID, p.LogicalModelID, p.Model, p.BaseResourceID, n.Mode, n.ValidUntil, n.Fingerprint, n.Boundaries, snapshot}), nil
}

func (s *Service) authorizeNarration(userID string, p VideoSeriesPlan) error {
	if p.Narration == nil {
		return nil
	}
	if err := checkNarrationConsent(p.Narration); err != nil {
		return err
	}
	if !mediaProbeAvailable() {
		return NewAppError(503, "数字人合成需要 FFprobe，请先检查服务端媒体环境")
	}
	if _, err := renderFfmpegBinary(); err != nil {
		return NewAppError(503, "数字人合成需要 FFmpeg，请先检查服务端媒体环境")
	}
	expected, err := s.narrationBinding(userID, p)
	if err != nil {
		return err
	}
	if expected == "" || p.Narration.Binding != expected {
		return NewAppError(409, "配音授权或引用素材已变化，请重新准备制作计划")
	}
	return nil
}

// 先完整复核母轨和样本范围，再物化当前路线真正需要的切片。仅此入口允许创建长配音计划。
func (s *Service) QuoteNarration(ctx context.Context, userID string, p VideoSeriesPlan) (*VideoSeriesView, error) {
	n := p.Narration
	if n == nil || p.Source != "digital-human" || !n.Consent || n.Binding != "" || n.Fingerprint == "" || (n.Mode != "reference" && n.Mode != "overlay") || !p.Merge || len(p.Parts) == 0 || len(p.Parts) > 300 || len(n.Boundaries) != len(p.Parts)+1 || n.SampleRate <= 0 || n.SampleRate > 192000 || n.TotalSamples <= 0 || n.TotalSamples > int64(n.SampleRate)*300 {
		return nil, BadAuthRequest("请检查配音计划、使用授权及 5 分钟时长上限")
	}
	if err := validateVideoSeriesPlan(p); err != nil {
		return nil, err
	}
	if err := checkNarrationConsent(n); err != nil {
		return nil, err
	}
	if err := validateNarrationText(n); err != nil {
		return nil, err
	}
	if !mediaProbeAvailable() {
		return nil, NewAppError(503, "数字人合成需要 FFprobe，请先检查服务端媒体环境")
	}
	// 此时还没有受信切片和授权指纹。先检查账号、档案以及原片和引用，
	// 避免为无权使用的请求生成派生资源。
	base := p
	base.Narration = nil
	if err := s.authorizeVideoSeries(userID, base); err != nil {
		return nil, err
	}
	if p.BaseResourceID != "" {
		info, err := s.videoSeriesVideoInfo(userID, p.BaseResourceID)
		if err != nil {
			return nil, err
		}
		if info.DurationMs <= 0 || info.DurationMs > 300000-narrationSampleMs(n.TotalSamples, int64(n.SampleRate)) {
			return nil, BadAuthRequest("原片和新增配音合计不能超过 5 分钟")
		}
	}
	checked := make(map[string]bool)
	for _, part := range p.Parts {
		for _, ref := range part.References {
			if ref.Kind == "audio" {
				return nil, BadAuthRequest("参考音频由服务端根据原音轨生成，请移除手填切片")
			}
		}
		key := creationHash([]any{part.References, part.Link})
		if !checked[key] {
			if _, err := s.seriesPartReferences(userID, part, ""); err != nil {
				return nil, err
			}
			checked[key] = true
		}
	}
	var a *NarrationAnalysis
	var clips []string
	var err error
	if n.Mode == "reference" {
		a, clips, err = s.sliceNarrationAudio(ctx, userID, n.ResourceID, n.Fingerprint, n.Boundaries)
	} else {
		a, err = s.AnalyzeNarrationAudio(ctx, userID, n.ResourceID)
	}
	if err != nil {
		return nil, err
	}
	if a.Silent || a.SampleRate != n.SampleRate || a.TotalSamples != n.TotalSamples || a.Fingerprint != n.Fingerprint {
		return nil, BadAuthRequest("配音无声或与分析结果不符，请重新选择")
	}
	if n.Mode == "reference" {
		if len(clips) != len(p.Parts) {
			return nil, BadAuthRequest("配音切片数量与分段不一致")
		}
		for i, id := range clips {
			p.Parts[i].References = append(p.Parts[i].References, VideoSeriesReference{Kind: "audio", ResourceID: id, Role: "reference_audio"})
		}
	}
	if err = ctx.Err(); err != nil {
		return nil, err
	}
	n.Binding, err = s.narrationBinding(userID, p)
	if err != nil {
		return nil, err
	}
	return s.newVideoSeriesQuote(userID, p, "")
}

// 局部重做生成独立报价，保留原作品。只允许从用户当前的完整镜头集派生，
// 客户端不提供已付费的任务 ID 或金额，也不能借重做重新提交尚在结算的任务。
func (s *Service) QuoteNarrationRetake(userID, id string, version int64, index int) (*VideoSeriesView, error) {
	v, err := s.GetVideoSeries(userID, id)
	if err != nil {
		return nil, err
	}
	if v.Version != version || v.Plan.Narration == nil || v.State.ConsentWithdrawn || (v.Status != "done" && v.Status != "failed") ||
		index < 0 || index >= len(v.Plan.Parts) {
		return nil, videoSeriesConflict()
	}
	for _, item := range v.State.Parts {
		if item.Status != "done" || item.ResourceID == "" || item.TaskID == "" {
			return nil, BadAuthRequest("请先同步未完成片段，再选择需要重做的镜头")
		}
	}
	state := VideoSeriesState{Parts: v.State.Parts}
	state.Parts[index] = VideoSeriesPartState{}
	if err = s.priceVideoSeries(userID, v.Plan, &state, false); err != nil {
		return nil, err
	}
	state.Stage = "仅重做所选镜头，其他镜头保留，请复核衔接"
	planJSON, err := json.Marshal(v.Plan)
	if err != nil {
		return nil, err
	}
	stateJSON, err := json.Marshal(state)
	if err != nil {
		return nil, err
	}
	row := &model.VideoSeries{ID: newID(), UserID: userID, Source: v.Plan.Source, Version: 1, Status: "quoted", PlanJSON: string(planJSON), StateJSON: string(stateJSON)}
	if err = s.createNarrationRetakeQuote(id, version, row); err != nil {
		return nil, err
	}
	return videoSeriesView(row)
}

// 核价可能耗时。落库前重新读取同一版本，避免另一个窗口已撤回授权后仍发出新报价。
func (s *Service) createNarrationRetakeQuote(sourceID string, version int64, row *model.VideoSeries) error {
	return s.repo.Transaction(func(tx *repository.Repository) error {
		source, err := tx.VideoSeriesForUpdate(row.UserID, sourceID, version)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return videoSeriesConflict()
		}
		if err != nil {
			return err
		}
		v, err := videoSeriesView(source)
		if err != nil {
			return err
		}
		if v.Plan.Source != "digital-human" || v.Plan.ProjectID != "" || v.State.ConsentWithdrawn ||
			(v.Status != "done" && v.Status != "failed") {
			return videoSeriesConflict()
		}
		if err = checkNarrationConsent(v.Plan.Narration); err != nil {
			return err
		}
		if err = tx.CreateVideoSeries(row); err != nil {
			return err
		}
		return checkNarrationConsent(v.Plan.Narration)
	})
}

func hasRetainedClips(state VideoSeriesState) bool {
	for _, p := range state.Parts {
		if p.Status == "done" {
			return true
		}
	}
	return false
}
