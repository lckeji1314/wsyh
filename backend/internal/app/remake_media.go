package app

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
)

type RemakeMediaFrame struct {
	ResourceID string `json:"resourceId"`
	TimeMs     int64  `json:"timeMs"`
}

type RemakeMediaShot struct {
	Index   int                `json:"index"`
	StartMs int64              `json:"startMs"`
	EndMs   int64              `json:"endMs"`
	First   RemakeMediaFrame   `json:"first"`
	Middle  RemakeMediaFrame   `json:"middle"`
	Last    RemakeMediaFrame   `json:"last"`
	Samples []RemakeMediaFrame `json:"samples,omitempty"`
}

type remakeSilence struct {
	StartMs int64 `json:"startMs"`
	EndMs   int64 `json:"endMs"`
}

type RemakeMediaAnalysis struct {
	ResourceID      string             `json:"resourceId"`
	DurationMs      int64              `json:"durationMs"`
	Width           int                `json:"width"`
	Height          int                `json:"height"`
	FPS             float64            `json:"fps"`
	HasAudio        bool               `json:"hasAudio"`
	AudioResourceID string             `json:"audioResourceId,omitempty"`
	Silences        []remakeSilence    `json:"silences"`
	Shots           []RemakeMediaShot  `json:"shots"`
	Enhancement     *RemakeEnhancement `json:"enhancement,omitempty"`
}

// Evidence refers to the corresponding host shot on the original timeline.
// Missing observations are unknown. None of these fields grants approval.
type RemakeShotEvidence struct {
	Index         int      `json:"index"`
	StartMs       int64    `json:"startMs"`
	EndMs         int64    `json:"endMs"`
	Reselected    bool     `json:"reselected,omitempty"`
	Transition    string   `json:"transition,omitempty"`
	Camera        string   `json:"camera,omitempty"`
	SubjectMotion string   `json:"subjectMotion,omitempty"`
	Easing        string   `json:"easing,omitempty"`
	Rhythm        string   `json:"rhythm,omitempty"`
	AudioVisual   string   `json:"audioVisual,omitempty"`
	ReviewReasons []string `json:"reviewReasons,omitempty"`
}

type RemakeEnhancement struct {
	// Stored only in the private cache envelope, never in API responses.
	binding       *remakeProfessionalBinding
	RequestedMode string               `json:"requestedMode"`
	ActualMode    string               `json:"actualMode"`
	Status        string               `json:"status"`
	Reason        string               `json:"reason,omitempty"`
	Version       string               `json:"version,omitempty"`
	Shots         []RemakeShotEvidence `json:"shots,omitempty"`
	Comparison    *RemakeComparison    `json:"comparison,omitempty"`
}

type RemakeComparison struct {
	ResourceID string `json:"resourceId"`
	Status     string `json:"status"`
	Summary    string `json:"summary,omitempty"`
}

type RemakeMediaStatus struct {
	ID     string               `json:"id"`
	Status string               `json:"status"`
	Stage  string               `json:"stage"`
	Result *RemakeMediaAnalysis `json:"result,omitempty"`
}

const (
	remakeLease   = 45 * time.Second
	remakeTimeout = 12 * time.Minute
	remakeVariant = "shots-v2"
)

var remakeMediaSlots = make(chan struct{}, 2)

func (s *Service) remakeSource(userID, resourceID string) error {
	_, err := s.remakeSourceRecord(userID, resourceID)
	return err
}

func (s *Service) remakeSourceRecord(userID, resourceID string) (*model.Resource, error) {
	if strings.TrimSpace(userID) == "" || resourceID == "" || len(resourceID) > 36 {
		return nil, BadAuthRequest("请先选择已上传的视频")
	}
	resource, err := s.repo.ResourceForUser(userID, resourceID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, NotFound("参考视频不存在或无权访问")
	}
	if err != nil {
		return nil, err
	}
	if resource.Kind != "video" || !strings.HasPrefix(resource.MimeType, "video/") || resource.Status != model.ResourceStatusReady {
		return nil, BadAuthRequest("请选择已上传完成的视频")
	}
	if resource.Size <= 0 || resource.Size > maxRemakeBytes {
		return nil, BadAuthRequest("请上传大小不超过 512 MB 的视频")
	}
	return resource, nil
}

func (s *Service) remakeStatus(job *model.RemakeMediaJob) (*RemakeMediaStatus, error) {
	state := &RemakeMediaStatus{ID: job.ID, Status: job.Status, Stage: job.Stage}
	if job.Status == "running" && !job.LeaseUntil.After(time.Now()) {
		state.Status = "failed"
		state.Stage = "分析进程中断，请重新分析"
	}
	if job.Status != "completed" {
		return state, nil
	}
	var result RemakeMediaAnalysis
	if err := json.Unmarshal([]byte(job.ResultJSON), &result); err != nil || result.ResourceID != job.ResourceID || len(result.Shots) == 0 {
		return nil, NewAppError(http.StatusInternalServerError, "视频分析记录无法读取")
	}
	if extra := result.Enhancement; extra != nil && extra.Comparison != nil {
		if err := s.remakeSource(job.UserID, extra.Comparison.ResourceID); err != nil {
			return nil, err
		}
	}
	seen := map[string]bool{}
	if result.AudioResourceID != "" {
		seen[result.AudioResourceID] = true
	}
	for _, shot := range result.Shots {
		for _, f := range append([]RemakeMediaFrame{shot.First, shot.Middle, shot.Last}, shot.Samples...) {
			seen[f.ResourceID] = true
		}
	}
	ids := make([]string, 0, len(seen))
	for id := range seen {
		ids = append(ids, id)
	}
	ready, err := s.repo.RemakeMediaReady(job.UserID, ids)
	if err != nil {
		return nil, err
	}
	if !ready {
		state.Status = "failed"
		state.Stage = "部分关键帧或音频已被移除，请重新分析"
		return state, nil
	}
	state.Result = &result
	return state, nil
}

// AnalyzeRemakeMedia deduplicates on an immutable personal source resource.
// The resource service remains authoritative for ownership and upload quota.
func (s *Service) AnalyzeRemakeMedia(userID, resourceID string, audio bool) (*RemakeMediaStatus, error) {
	return s.analyzeRemakeMedia(userID, resourceID, audio, s.repo.ClaimRemakeMedia)
}

func (s *Service) AnalyzeRemakeMediaMode(userID, resourceID string, audio bool, mode, rendered string) (*RemakeMediaStatus, error) {
	switch mode {
	case "standard":
		if rendered != "" {
			return nil, BadAuthRequest("成片比较需要专业分析")
		}
		return s.AnalyzeRemakeMedia(userID, resourceID, audio)
	case "professional":
		if rendered != "" && (strings.TrimSpace(rendered) == "" || rendered != strings.TrimSpace(rendered) || rendered == strings.TrimSpace(resourceID)) {
			return nil, BadAuthRequest("请选择与原片不同的成片")
		}
		return s.startRemakeMedia(userID, resourceID, audio, true, rendered, s.repo.ClaimRemakeMedia)
	default:
		return nil, BadAuthRequest("视频分析模式无效")
	}
}

// A production step may join the native manifest claim and its receipt in
// one transaction. The worker starts only after that transaction commits.
func (s *Service) analyzeRemakeMedia(userID, resourceID string, audio bool, claim func(*model.RemakeMediaJob, *model.RemakeMediaJob) (bool, error)) (*RemakeMediaStatus, error) {
	return s.startRemakeMedia(userID, resourceID, audio, false, "", claim)
}

func (s *Service) startRemakeMedia(userID, resourceID string, audio, professional bool, rendered string, claim func(*model.RemakeMediaJob, *model.RemakeMediaJob) (bool, error)) (*RemakeMediaStatus, error) {
	resourceID = strings.TrimSpace(resourceID)
	source, err := s.remakeSourceRecord(userID, resourceID)
	if err != nil {
		return nil, err
	}
	variant := remakeVariant
	if professional {
		var other *model.Resource
		if rendered != "" {
			other, err = s.remakeSourceRecord(userID, rendered)
			if err != nil {
				return nil, err
			}
		}
		variant = professionalVariant(source, other)
	}
	if audio {
		variant += "-audio"
	}
	previous, err := s.repo.RemakeMediaSource(userID, resourceID, variant)
	if err != nil {
		return nil, err
	}
	if previous != nil {
		state, err := s.remakeStatus(previous)
		if err != nil || state.Status == "running" || state.Status == "completed" && (!professional || reusableProfessional(previous, state.Result, rendered)) {
			return state, err
		}
	}
	select {
	case remakeMediaSlots <- struct{}{}:
	default:
		return nil, RateLimited("后台视频分析繁忙，请稍后重试")
	}
	job := &model.RemakeMediaJob{
		ID: newID(), UserID: userID, ResourceID: resourceID, Variant: variant, Status: "running",
		Stage: "正在读取参考视频", LeaseUntil: time.Now().Add(remakeLease),
	}
	if rendered != "" {
		// Only while running, reserve the second source under the same lease.
		encoded, _ := json.Marshal(rendered)
		job.ResultJSON = string(encoded)
	}
	claimed, err := claim(job, previous)
	if err != nil || !claimed {
		<-remakeMediaSlots
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, NotFound("参考视频不存在或无权访问")
		}
		if err != nil {
			return nil, err
		}
		winner, err := s.repo.RemakeMediaSource(userID, resourceID, variant)
		if err != nil {
			return nil, err
		}
		if winner == nil {
			return nil, NewAppError(409, "分析状态已变化，请重新提交")
		}
		return s.remakeStatus(winner)
	}
	if !s.runWorkerLoop(func(ctx context.Context) { s.runRemakeMedia(ctx, job, audio, professional, rendered) }) {
		<-remakeMediaSlots
		_, err = s.repo.UpdateRemakeMedia(userID, job.ID, "failed", "后台正在重启，请重试", time.Now(), "")
		if err != nil {
			return nil, err
		}
		return nil, NewAppError(503, "后台正在重启，请重试")
	}
	return &RemakeMediaStatus{ID: job.ID, Status: job.Status, Stage: job.Stage}, nil
}

func (s *Service) RemakeMediaStatus(userID, id string, cancel bool) (*RemakeMediaStatus, error) {
	if userID == "" || id == "" {
		return nil, BadAuthRequest("缺少分析任务")
	}
	if cancel {
		if _, err := s.repo.UpdateRemakeMedia(userID, id, "cancelled", "已取消视频分析", time.Now(), ""); err != nil {
			return nil, err
		}
	}
	job, err := s.repo.RemakeMediaByID(userID, id)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, NotFound("找不到该分析任务，请重新提交")
	}
	if err != nil {
		return nil, err
	}
	if err := s.remakeSource(userID, job.ResourceID); err != nil {
		return nil, err
	}
	return s.remakeStatus(job)
}

// Every stage change and heartbeat checks the attempt ID. Cancelling from a
// different replica invalidates the lease and stops the local decoder.
func (s *Service) runRemakeMedia(parent context.Context, job *model.RemakeMediaJob, audio, professional bool, rendered string) {
	defer func() { <-remakeMediaSlots }()
	ctx, cancel := context.WithTimeout(parent, remakeTimeout)
	defer cancel()
	status, detail, encoded := "failed", "后台视频分析失败，请重试", ""
	var rejection *remakeQualityRejection
	var enhancement *RemakeEnhancement
	defer func() {
		if recover() != nil {
			slog.Error("remake media worker panic", "job", job.ID)
		}
		finished := time.Now()
		if owned, err := s.repo.UpdateRemakeMedia(job.UserID, job.ID, status, detail, finished, encoded); err != nil {
			slog.Error("persist remake job state failed", "job", job.ID)
		} else if owned && professional {
			s.observeRemakeQuality(parent, job, rendered, rejection, enhancement, finished)
		}
		if err := s.repo.PruneRemakeMedia(time.Now()); err != nil {
			slog.Warn("prune expired remake manifests failed")
		}
	}()
	stages := make(chan string)
	done := make(chan struct{})
	go func() {
		defer close(done)
		stage := job.Stage
		ticker := time.NewTicker(3 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case stage = <-stages:
			case <-ticker.C:
			}
			owned, err := s.repo.UpdateRemakeMedia(job.UserID, job.ID, "running", stage, time.Now().Add(remakeLease), "")
			if err != nil || !owned {
				cancel()
				return
			}
		}
	}()
	defer func() { cancel(); <-done }()
	report := func(stage string) {
		select {
		case stages <- stage:
		case <-ctx.Done():
		}
	}
	result, err := s.extractRemakeEvidence(ctx, job.UserID, job.ResourceID, audio, professional, rendered, report)
	if ctx.Err() != nil {
		detail = "分析被中断或超时，请稍后重试或截取较短片段"
		return
	}
	if err != nil {
		errors.As(err, &rejection)
		var appErr *AppError
		if errors.As(err, &appErr) {
			detail = appErr.Message
		}
		return
	}
	data, err := encodeRemakeResult(job, result)
	if err != nil {
		return
	}
	status, detail, encoded = "completed", "视频分析完成", string(data)
	enhancement = result.Enhancement
}
