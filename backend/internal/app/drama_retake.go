package app

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
)

type DramaRetakeDraft struct {
	EpisodeID        string `json:"episodeId"`
	SegmentID        string `json:"segmentId"`
	SourceResourceID string `json:"sourceResourceId"`
	ExpectedRevision *int64 `json:"expectedRevision"`
	FromMs           *int64 `json:"fromMs"`
	ToMs             int64  `json:"toMs"`
	PatchResourceID  string `json:"patchResourceId,omitempty"`
	PatchFromMs      int64  `json:"patchFromMs,omitempty"`
	Prompt           string `json:"prompt,omitempty"`
}

type CreateDramaRetakeRequest struct {
	DramaRetakeDraft
	OperationID     string `json:"operationId"`
	QuoteRevision   string `json:"quoteRevision"`
	MaxMicrocredits *int64 `json:"maxMicrocredits"`
}

type AdoptDramaRetakeRequest struct {
	ExpectedRevision *int64 `json:"expectedRevision"`
	SourceResourceID string `json:"sourceResourceId"`
	ResourceID       string `json:"resourceId"`
}

type DramaRetakeQuote struct {
	SourceDurationMs int64   `json:"sourceDurationMs"`
	FromMs           int64   `json:"fromMs"`
	ToMs             int64   `json:"toMs"`
	SourceFPS        float64 `json:"sourceFps"`
	OutputFPS        int     `json:"outputFps"`
	GenerateSeconds  int     `json:"generateSeconds"`
	PatchFromMs      int64   `json:"patchFromMs"`
	KeepAudio        bool    `json:"keepAudio"`
	CostMicrocredits int64   `json:"costMicrocredits"`
	QuoteRevision    string  `json:"quoteRevision"`
	Model            string  `json:"model,omitempty"`
	Blocked          string  `json:"blocked,omitempty"`
}

type retakePlan struct {
	quote              DramaRetakeQuote
	source             retakeMedia
	lastMs             int64
	productionRevision int64
	choice             DramaModelChoice
	screen             dramaVideoScreen
	mode               seriesVideoMode
	billingMode        string
}

func retakeHash(values ...any) string {
	b, err := json.Marshal(values)
	if err != nil {
		return ""
	}
	return fmt.Sprintf("%x", sha256.Sum256(b))
}

func retakeSegment(repo *repository.Repository, userID, projectID string, draft DramaRetakeDraft) (*model.DramaProduction, *model.DramaSegment, error) {
	if userID == "" || projectID == "" || draft.EpisodeID == "" || draft.SegmentID == "" || draft.ExpectedRevision == nil || *draft.ExpectedRevision < 0 || draft.SourceResourceID == "" {
		return nil, nil, BadAuthRequest("局部补拍必须指定分集、剧情段、原视频和版本")
	}
	project, err := repo.ProjectForUser(userID, projectID)
	if err != nil {
		return nil, nil, dramaLookupError(err)
	}
	if project.Status == model.ProjectStatusArchived || project.Type != "short-drama" {
		return nil, nil, BadAuthRequest("当前作品不可补拍")
	}
	row, err := repo.DramaProduction(projectID)
	if err != nil {
		return nil, nil, dramaLookupError(err)
	}
	if row.UserID != userID {
		return nil, nil, NotFound("短剧不存在")
	}
	episode, err := repo.DramaEpisode(projectID, draft.EpisodeID)
	if err != nil {
		return nil, nil, dramaLookupError(err)
	}
	if err := requireDramaStoryboardDecision(episode); err != nil {
		return nil, nil, err
	}
	segment, err := repo.DramaSegment(projectID, draft.SegmentID)
	if err != nil {
		return nil, nil, dramaLookupError(err)
	}
	if segment.EpisodeID != episode.ID || segment.Revision != *draft.ExpectedRevision || segment.VideoResourceID != draft.SourceResourceID || (segment.VideoStatus != model.DramaMediaReady && segment.VideoStatus != model.DramaMediaStale) {
		return nil, nil, dramaSegmentChangedError()
	}
	// 预估、提交事务与采用候选都从此进入。只检查本段覆盖的镜头。
	if err := checkDramaRetakeTimeline(repo, episode, segment.SegmentIndex); err != nil {
		return nil, nil, err
	}
	if draft.PatchResourceID == "" {
		stored, err := readStoredDramaSettings(row.SettingsJSON)
		if err != nil {
			return nil, nil, err
		}
		if stored.ReviewMode == DramaReviewSample && episode.Number != 1 && !row.SampleApproved {
			return nil, nil, BadAuthRequest("请先确认首集样片")
		}
		if stored.Approval != nil && row.Status == model.DramaStatusRunning {
			return nil, nil, BadAuthRequest("网站授权制作运行中，请先暂停再单独确认补拍费用")
		}
	}
	return row, segment, nil
}

func (s *Service) planDramaRetake(userID, projectID string, draft DramaRetakeDraft) (retakePlan, error) {
	var p retakePlan
	row, seg, err := retakeSegment(s.repo, userID, projectID, draft)
	if err != nil {
		return p, err
	}
	p.productionRevision = row.Revision
	if draft.FromMs == nil || draft.PatchFromMs < 0 || draft.PatchFromMs > 120000 || draft.PatchResourceID == draft.SourceResourceID {
		return p, BadAuthRequest("请选择有效补片和替换区间")
	}
	if draft.PatchResourceID == "" && (draft.PatchFromMs != 0 || strings.TrimSpace(draft.Prompt) == "" || utf8.RuneCountInString(draft.Prompt) > 8000 || mcpRecordPrivate([]any{draft.Prompt})) {
		return p, BadAuthRequest("请填写有效的补拍提示词，移除链接或敏感信息")
	}
	if _, err := renderFfmpegBinary(); err != nil || !mediaProbeAvailable() {
		return p, NewAppError(503, "局部补拍需要服务端 FFmpeg 和 ffprobe")
	}
	p.source, err = s.readRetakeMedia(userID, draft.SourceResourceID)
	if err != nil {
		return p, err
	}
	q := &p.quote
	q.FromMs, q.ToMs, q.SourceDurationMs, p.lastMs, err = p.source.cut(*draft.FromMs, draft.ToMs, seg.VideoContentDurationMs)
	if err != nil {
		return p, err
	}
	q.SourceFPS, q.OutputFPS, q.KeepAudio = p.source.fps, renderFPS, p.source.audio
	if draft.PatchResourceID != "" {
		patch, err := s.readRetakeMedia(userID, draft.PatchResourceID)
		if err != nil {
			return p, err
		}
		q.PatchFromMs = draft.PatchFromMs
		if q.PatchFromMs+(q.ToMs-q.FromMs) > patch.duration {
			return p, BadAuthRequest("补片从所选入点开始的可用画面不足，请调整区间或更换视频")
		}
	} else {
		if err := s.priceDramaRetake(userID, row, *seg, &p); err != nil {
			return p, err
		}
	}
	q.QuoteRevision = retakeHash(userID, projectID, draft, p.productionRevision, p.choice, p.screen.Size, p.screen.Resolution, p.mode.operation, p.billingMode, *q)
	return p, nil
}

func (s *Service) priceDramaRetake(userID string, row *model.DramaProduction, seg model.DramaSegment, p *retakePlan) error {
	q := &p.quote
	settings := parseDramaSettings(row.SettingsJSON)
	p.choice = segmentVideoChoice(seg, settings.Models.Video)
	q.Model = firstNonEmpty(p.choice.Label, p.choice.ModelKey, p.choice.LogicalModelID)
	profile, err := s.dramaVideoProfile(p.choice)
	if err != nil || profile.video == nil {
		q.Blocked = "当前视频模型不可用，请检查设置或选择已有视频作为补片"
		return nil
	}
	length := q.ToMs - q.FromMs
	q.GenerateSeconds = production.SnapVideoSeconds(length, profile.Durations)
	generated := int64(q.GenerateSeconds) * 1000
	if generated < length || q.GenerateSeconds > 120 {
		q.Blocked = "补拍区间超过模型单次时长，请缩短区间"
		return nil
	}
	q.PatchFromMs = (generated - length) / 2
	// 必须同时接受首、尾参考。不能静默把其中一张丢掉或改作普通参考。
	media := seriesPartMedia{first: map[string]any{"role": "first_frame"}, last: map[string]any{"role": "last_frame"}}
	p.mode, err = media.mode(profile.video, false)
	if err != nil || p.mode.firstAsReference || profile.MinImages > 2 || profile.video.providerID == "haryai-video" && settings.AspectRatio != "adaptive" {
		q.Blocked = "当前模型不支持使用原片首尾双帧补拍，请改用已有视频"
		return nil
	}
	p.screen = profile.screen(settings.AspectRatio, profile.effectiveResolution(settings.VideoResolution))
	if p.screen.Issue != "" {
		q.Blocked = p.screen.Issue
		return nil
	}
	options := map[string]any{"videoSeconds": itoa(q.GenerateSeconds), "videoGenerateAudio": "false"}
	p.screen.apply(options)
	intent := ModelRequestIntent{Capability: "video", Operation: p.mode.operation, Inputs: map[string]int{"image": 2}, Options: options}
	var price *LogicalModelQuote
	if p.choice.LogicalModelID != "" {
		price, err = s.QuoteLogicalModel(userID, p.choice.LogicalModelID, intent)
	} else {
		price, err = s.QuoteChannelModel(userID, ChannelModelQuoteRequest{ChannelID: p.choice.ChannelID, ModelKey: p.choice.ModelKey, Intent: intent})
	}
	if err != nil || price == nil || price.AmountMicrocredits < 0 || price.AmountMicrocredits > 1<<53-1 || (price.BillingMode != "fixed_request" && price.BillingMode != "per_second") {
		q.Blocked = "模型没有可锁定的单次报价，请改用已有视频"
		return nil
	}
	p.billingMode = price.BillingMode
	q.CostMicrocredits = price.AmountMicrocredits
	if row.BudgetMicrocredits > 0 {
		spent, err := s.dramaTotalSpent(row)
		if err != nil {
			return err
		}
		if q.CostMicrocredits > row.BudgetMicrocredits-spent {
			q.Blocked = "补拍费用超过作品剩余预算，尚未提交"
		}
	}
	return nil
}

func (s *Service) EstimateDramaRetake(userID, projectID string, req DramaRetakeDraft) (DramaRetakeQuote, error) {
	p, err := s.planDramaRetake(userID, projectID, req)
	return p.quote, err
}

func (s *Service) ListDramaRetakes(userID, projectID, segmentID string) (map[string]any, error) {
	if _, _, err := s.dramaForUser(userID, projectID); err != nil {
		return nil, err
	}
	if segmentID == "" {
		return nil, BadAuthRequest("请选择要查看的剧情段")
	}
	if _, err := s.repo.DramaSegment(projectID, segmentID); err != nil {
		return nil, dramaLookupError(err)
	}
	rows, err := s.repo.DramaRetakes(userID, projectID, segmentID)
	return map[string]any{"items": rows}, err
}

func (s *Service) previousDramaRetake(userID, projectID, op, digest string) (*model.DramaRetake, error) {
	row, err := s.repo.DramaRetakeForOperation(userID, projectID, op)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if row.RequestHash != digest {
		return nil, creationConflict("该补拍操作号已经用于另一份请求")
	}
	return row, nil
}

func (s *Service) CreateDramaRetake(userID, projectID string, req CreateDramaRetakeRequest) (*model.DramaRetake, error) {
	return s.createDramaRetakeWithBinding(userID, projectID, req, nil)
}

// An Agent operation must acquire its immutable business reference before
// reserving a charge. The ordinary studio path has no production binding.
func (s *Service) createDramaRetakeWithBinding(userID, projectID string, req CreateDramaRetakeRequest, bind func(*repository.Repository) error) (*model.DramaRetake, error) {
	if _, _, err := s.dramaForUser(userID, projectID); err != nil {
		return nil, err
	}
	if !validRetakeOperation(req.OperationID) || req.MaxMicrocredits == nil || *req.MaxMicrocredits < 0 || len(req.QuoteRevision) != 64 {
		return nil, BadAuthRequest("请先核对补拍报价、授权金额和操作号")
	}
	digest := retakeHash(req)
	if prior, err := s.previousDramaRetake(userID, projectID, req.OperationID, digest); err != nil || prior != nil {
		return prior, err
	}
	p, err := s.planDramaRetake(userID, projectID, req.DramaRetakeDraft)
	if err != nil {
		return nil, err
	}
	q := p.quote
	if q.Blocked != "" {
		return nil, BadAuthRequest(q.Blocked)
	}
	if req.QuoteRevision != q.QuoteRevision || *req.MaxMicrocredits != q.CostMicrocredits {
		return nil, creationConflict("补拍内容、素材版本或费用发生变化，请重新核价")
	}
	now := time.Now()
	row := &model.DramaRetake{ID: newID(), UserID: userID, ProjectID: projectID, EpisodeID: req.EpisodeID, SegmentID: req.SegmentID, Revision: *req.ExpectedRevision, SourceResourceID: req.SourceResourceID, OperationID: req.OperationID, RequestHash: digest, QuoteRevision: q.QuoteRevision, CostMicrocredits: q.CostMicrocredits, FromMs: q.FromMs, ToMs: q.ToMs, SourceDurationMs: q.SourceDurationMs, Width: p.source.width, Height: p.source.height, KeepAudio: q.KeepAudio, PatchFromMs: q.PatchFromMs, PatchResourceID: req.PatchResourceID, CreatedAt: now, UpdatedAt: now}
	var task *model.Task
	var order *model.BillingOrder
	var signature string
	if row.PatchResourceID == "" {
		task, order, signature, err = s.prepareRetakeGeneration(row, p, req.Prompt)
		if err != nil {
			return nil, err
		}
		row.GenerateTaskID, row.Status = task.ID, "generating"
	} else {
		task, err = s.prepareRetakeRender(row)
		if err != nil {
			return nil, err
		}
		row.RenderTaskID, row.Status = task.ID, "rendering"
	}
	err = s.persistRetakeTask(row, task, order, signature, func(tx *repository.Repository) error {
		if bind != nil {
			if err := bind(tx); err != nil {
				return err
			}
		}
		prod, _, err := retakeSegment(tx, userID, projectID, req.DramaRetakeDraft)
		if err != nil {
			return err
		}
		if prod.Revision != p.productionRevision {
			return creationConflict("补拍设置已修改，请重新核价")
		}
		if active, err := tx.HasActiveDramaRetake(row); err != nil {
			return err
		} else if active {
			return creationConflict("这版原片已有补拍任务在执行，请先核对该任务")
		}
		ok, err := tx.InsertDramaRetake(row)
		if err != nil {
			return err
		}
		if !ok {
			return repository.ErrDramaJobChanged
		}
		return nil
	})
	if err != nil {
		if prior, replayErr := s.previousDramaRetake(userID, projectID, req.OperationID, digest); replayErr != nil || prior != nil {
			return prior, replayErr
		}
		return nil, err
	}
	return row, nil
}

func validRetakeOperation(id string) bool {
	if len(id) < 8 || len(id) > 64 {
		return false
	}
	for _, ch := range id {
		if !(ch >= 'a' && ch <= 'z' || ch >= 'A' && ch <= 'Z' || ch >= '0' && ch <= '9' || ch == '-' || ch == '_') {
			return false
		}
	}
	return true
}
