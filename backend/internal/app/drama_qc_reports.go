package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type DramaQualityReviewRequest struct {
	Revision      *int64 `json:"revision"`
	ResourceID    string `json:"resourceId"`
	RuleVersion   string `json:"ruleVersion"`
	ReviewVersion int64  `json:"reviewVersion"`
	Decision      string `json:"decision"`
	Note          string `json:"note"`
}

type DramaQualityView struct {
	model.DramaQualityReport
	Issues []DramaQualityIssue `json:"issues"`
}

type DramaQualityPage struct {
	Items []DramaQualityView `json:"items"`
	Total int64              `json:"total"`
}

type DramaQualityScanRequest struct {
	EpisodeID string `json:"episodeId"`
	Revision  *int64 `json:"revision"`
}

type DramaQualityScanResult struct {
	Started   int64 `json:"started"`
	Remaining int64 `json:"remaining"`
}

// 本地按需补检仅使用现有尾帧 worker 和解码配额，不创建新的生成作业或订单。
func (s *Service) ScanDramaQuality(userID, projectID string, req DramaQualityScanRequest) (DramaQualityScanResult, error) {
	var result DramaQualityScanResult
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return result, err
	}
	if strings.TrimSpace(req.EpisodeID) == "" || req.Revision == nil || *req.Revision < 0 {
		return result, BadAuthRequest("请提供要检测的分集与当前版本")
	}
	episode, err := s.repo.DramaEpisode(project.ID, req.EpisodeID)
	if err != nil {
		return result, dramaLookupError(err)
	}
	if episode.Revision != *req.Revision {
		return result, NewAppError(409, "本集已更新，请刷新后再检测")
	}
	rows, total, err := s.repo.MissingDramaQuality(userID, project.ID, episode.ID, dramaQCRuleVersion, 2)
	if err != nil {
		return result, err
	}
	for _, row := range rows {
		if s.startDramaQualityScan(userID, row) {
			result.Started++
		}
	}
	result.Remaining = max(0, total-result.Started)
	return result, nil
}

func (s *Service) startDramaQualityScan(userID string, source model.DramaSegment) bool {
	if source.VideoStatus != model.DramaMediaReady || source.VideoResourceID == "" || source.ID == "" || userID == "" {
		return false
	}
	return s.startDramaTail(dramaQCWorkKey(source), func() error {
		// 跨实例取得租约后再次核对目标和先前结果，避开换版、重复点击及已完成的检测。
		current, err := s.repo.DramaSegment(source.ProjectID, source.ID)
		if err != nil || current.VideoStatus != model.DramaMediaReady || current.Revision != source.Revision ||
			current.VideoResourceID != source.VideoResourceID || current.VideoContentDurationMs != source.VideoContentDurationMs {
			return nil
		}
		report, err := s.repo.DramaQualityBySource(userID, *current, dramaQCRuleVersion)
		if err == nil && (report.Status != "unavailable" || report.Decision != "") {
			return nil
		}
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			slog.Warn("drama quality read failed", "segment", source.ID)
			return nil
		}
		opened := false
		err = s.withDramaVideoFile(userID, current.VideoResourceID, func(_ *model.Resource, input string) error {
			opened = true
			return s.checkDramaSegmentVideo(userID, input, *current, 0, "")
		})
		if err != nil && !opened {
			status, issues := dramaQCUnavailable("无法读取当前视频，请核实素材后重试")
			err = s.persistDramaQC(userID, *current, status, issues)
		}
		var issue *dramaVideoQCIssue
		var review *dramaResultIssue
		if err != nil && !errors.As(err, &issue) && !errors.As(err, &review) && !errors.Is(err, gorm.ErrRecordNotFound) {
			slog.Warn("drama quality scan failed", "segment", source.ID)
		}
		// 结果只用于审片，不允许后台失败缓存触发其他作业的收费流程。
		return nil
	})
}

func ensureDramaRenderQuality(repo *repository.Repository, userID, projectID, episodeID string) error {
	report, err := repo.DramaQualityBlocker(userID, projectID, episodeID, dramaQCRuleVersion)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	return BadAuthRequest(fmt.Sprintf("第 %d 段需要复核，请先到审片中确认视频或完成返工", report.SegmentIndex+1))
}

func dramaQCView(row model.DramaQualityReport) (DramaQualityView, error) {
	view := DramaQualityView{DramaQualityReport: row}
	if err := json.Unmarshal([]byte(row.IssuesJSON), &view.Issues); err != nil {
		return DramaQualityView{}, err
	}
	if view.Issues == nil {
		return DramaQualityView{}, errors.New("质检证据无效")
	}
	return view, nil
}

func (s *Service) DramaQualityIssues(userID, projectID, episodeID string, offset, limit int) (DramaQualityPage, error) {
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return DramaQualityPage{}, err
	}
	if offset < 0 || limit < 1 || limit > 100 {
		return DramaQualityPage{}, BadAuthRequest("质检分页无效")
	}
	if episodeID != "" {
		if _, err = s.repo.DramaEpisode(project.ID, episodeID); err != nil {
			return DramaQualityPage{}, dramaLookupError(err)
		}
	}
	rows, total, err := s.repo.CurrentDramaQuality(userID, project.ID, episodeID, dramaQCRuleVersion, offset, limit)
	if err != nil {
		return DramaQualityPage{}, err
	}
	page := DramaQualityPage{Items: make([]DramaQualityView, 0, len(rows)), Total: total}
	for _, row := range rows {
		view, err := dramaQCView(row)
		if err != nil {
			return DramaQualityPage{}, err
		}
		page.Items = append(page.Items, view)
	}
	return page, nil
}

// 仅记录审片结论，不能直接改动生成范围、审批或预算，也不触发重购。
func (s *Service) ReviewDramaQuality(userID, projectID, reportID string, req DramaQualityReviewRequest) (DramaQualityView, error) {
	return s.reviewDramaQuality(userID, projectID, reportID, req, nil)
}

// The assistant's approval and lease must remain valid in the transaction
// that commits a review. The studio still follows its own user-facing path.
func (s *Service) reviewDramaQuality(userID, projectID, reportID string, req DramaQualityReviewRequest, guard func(*repository.Repository) error) (DramaQualityView, error) {
	var result DramaQualityView
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return result, err
	}
	req.Note = strings.TrimSpace(req.Note)
	if req.Revision == nil || *req.Revision < 0 || req.ResourceID == "" || req.RuleVersion == "" || req.ReviewVersion <= 0 ||
		(req.Decision != "accept" && req.Decision != "retake") || utf8.RuneCountInString(req.Note) > 500 {
		return result, BadAuthRequest("须提供当前质检版本和审片决定，备注最多 500 字")
	}
	conflict := NewAppError(409, "视频、规则或审片状态已更新，请刷新后重新核对")
	err = s.repo.Transaction(func(tx *repository.Repository) error {
		if guard != nil {
			if err := guard(tx); err != nil {
				return err
			}
		}
		row, err := tx.DramaQualityByID(userID, project.ID, reportID)
		if err != nil {
			return dramaLookupError(err)
		}
		if row.Revision != *req.Revision || row.ResourceID != req.ResourceID || row.RuleVersion != dramaQCRuleVersion ||
			row.RuleVersion != req.RuleVersion || row.ReviewVersion != req.ReviewVersion {
			return conflict
		}
		source, err := tx.LockDramaQualitySource(row)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return conflict
		}
		if err != nil {
			return err
		}
		if source.VideoStatus != model.DramaMediaReady && source.VideoStatus != model.DramaMediaFailed {
			return conflict
		}
		resource, err := tx.ResourceForUser(userID, row.ResourceID)
		if err != nil {
			return dramaLookupError(err)
		}
		if dramaResourceMediaKind(*resource) != "video" || resource.Status != model.ResourceStatusReady {
			return conflict
		}
		changed, err := tx.ReviewDramaQuality(row, req.Decision, req.Note)
		if err != nil {
			return err
		}
		if !changed {
			return conflict
		}
		row, err = tx.DramaQualityByID(userID, project.ID, reportID)
		if err != nil {
			return err
		}
		row.SegmentIndex = source.SegmentIndex
		result, err = dramaQCView(*row)
		if err == nil && guard != nil {
			return guard(tx)
		}
		return err
	})
	return result, err
}

func dramaQCFailure(report *model.DramaQualityReport) error {
	if report.Decision == "accept" {
		return nil
	}
	if report.Decision == "retake" {
		return &dramaResultIssue{message: "已标记返工，请核对原视频后选择处理范围"}
	}
	if report.Status == "passed" || report.Status == "warning" {
		return nil
	}
	if report.Status == "unavailable" {
		return &dramaResultIssue{message: "视频质检未完成，可重新处理原视频或人工审片"}
	}
	view, err := dramaQCView(*report)
	if err != nil {
		return err
	}
	for _, issue := range view.Issues {
		if issue.Severity == "error" {
			return &dramaVideoQCIssue{message: issue.Message}
		}
	}
	return &dramaResultIssue{message: "质检异常，请人工核对视频"}
}

func dramaQCWorkKey(segment model.DramaSegment) string {
	return fmt.Sprintf("qc:%s:%s:%d:%s", dramaQCRuleVersion, segment.ID, segment.Revision, dramaTailSourceKey(segment.VideoResourceID, segment.VideoContentDurationMs))
}

// 已有尾帧的历史作业只能补做检测。恢复期间即便检出问题，也不允许变成新的付费请求。
func (s *Service) checkCachedDramaTail(userID string, source model.DramaSegment, expectedSeconds int, taskInput string) error {
	key := dramaQCWorkKey(source)
	if err := s.takeDramaTailFailure(key); err != nil {
		return &dramaResultIssue{message: "缓存视频待核对：" + err.Error()}
	}
	report, err := s.repo.DramaQualityBySource(userID, source, dramaQCRuleVersion)
	if err == nil && (report.Status != "unavailable" || report.Decision != "") {
		if issue := dramaQCFailure(report); issue != nil {
			return &dramaResultIssue{message: "缓存视频待核对：" + issue.Error()}
		}
		return nil
	}
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return &dramaSyncDeferred{err: err}
	}
	s.startDramaTail(key, func() error {
		return s.withDramaVideoFile(userID, source.VideoResourceID, func(_ *model.Resource, input string) error {
			return s.checkDramaSegmentVideo(userID, input, source, expectedSeconds, taskInput)
		})
	})
	return &dramaSyncDeferred{err: &dramaPendingTail{resourceID: source.VideoResourceID}}
}

// 运行在尾帧 worker 内，复用同一个下载文件。已确认报告和已完成的扫描可重放，绝不在此调用付费模型。
func (s *Service) checkDramaSegmentVideo(userID, input string, source model.DramaSegment, expectedSeconds int, taskInput string) error {
	prior, err := s.repo.DramaQualityBySource(userID, source, dramaQCRuleVersion)
	if err == nil && (prior.Status != "unavailable" || prior.Decision != "") {
		return dramaQCFailure(prior)
	}
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return err
	}
	shots, err := s.repo.DramaQualityShotIntents(source)
	if err != nil {
		return err
	}
	plan := dramaQCIntentFor(source, expectedSeconds, taskInput, shots)
	status, issues := dramaQCUnavailable("未找到 FFmpeg")
	if bin, binErr := renderFfmpegBinary(); binErr == nil {
		status, issues = scanDramaVideoQC(bin, input, plan)
	}
	return s.persistDramaQC(userID, source, status, issues)
}

func (s *Service) persistDramaQC(userID string, source model.DramaSegment, status string, issues []DramaQualityIssue) error {
	raw, err := json.Marshal(issues)
	if err != nil {
		return err
	}
	row := &model.DramaQualityReport{
		ID: newID(), UserID: userID, ProjectID: source.ProjectID, EpisodeID: source.EpisodeID, SegmentID: source.ID,
		Revision: source.Revision, SegmentIndex: source.SegmentIndex, ResourceID: source.VideoResourceID,
		ContentDurationMs: source.VideoContentDurationMs, RuleVersion: dramaQCRuleVersion, CreatedAt: time.Now(),
		ReviewVersion: 1, Status: status, IssuesJSON: string(raw),
	}
	observedAt := row.CreatedAt
	var changed bool
	err = s.repo.Transaction(func(tx *repository.Repository) error {
		if _, err := tx.LockDramaQualitySource(row); err != nil {
			return err
		}
		// 只把新检测或补检计为复核证据，不能用并发请求读到的旧报告证明修复生效。
		prior, err := tx.DramaQualityBySource(userID, source, dramaQCRuleVersion)
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		if err == nil && (prior.Status != "unavailable" || prior.Decision != "" || status == "unavailable") {
			row = prior
			return nil
		}
		if err := tx.StoreDramaQuality(row); err != nil {
			return err
		}
		var loadErr error
		row, loadErr = tx.DramaQualityBySource(userID, source, dramaQCRuleVersion)
		changed = loadErr == nil && row.Status == status && row.Decision == ""
		return loadErr
	})
	if err != nil {
		return err
	}
	if changed {
		s.observeDramaQuality(row, issues, observedAt)
	}
	return dramaQCFailure(row)
}

func (s *Service) observeDramaQuality(row *model.DramaQualityReport, issues []DramaQualityIssue, at time.Time) {
	signal := qualitySignal{
		Source: "drama", UserID: row.UserID, ProjectID: row.ProjectID,
		RefType: "drama_segment", RefID: row.SegmentID, EvidenceRefID: row.ID,
		EventID: row.ID + ":" + row.Status, ObservedAt: at,
	}
	switch row.Status {
	case "passed":
		signal.Clean = true
	case "unavailable":
		signal.Code, signal.Severity = "qc_unavailable", "warning"
		signal.Summary = "短剧正片质检未完成，请核对素材与媒体处理环境。"
	case "warning", "failed":
		signal.Code, signal.Severity = "video_qc", "warning"
		signal.Summary = "短剧正片需要复核"
		if row.Status == "failed" {
			signal.Severity, signal.Summary = "error", "短剧正片质检未通过"
		}
		// 同一报告只提醒一次。使用已知规则的名称，不转发原片信息和用户备注。
		labels := map[string]string{
			"short": "正片过短", "audio_missing": "缺少音轨", "audio_short": "音轨过短",
			"black": "黑场", "white": "白场", "freeze": "定格", "flicker": "闪烁", "jump": "画面跳变",
		}
		var reasons []string
		for _, issue := range issues {
			if label := labels[issue.Code]; label != "" {
				reasons = append(reasons, label)
				delete(labels, issue.Code)
			}
		}
		if len(reasons) > 0 {
			signal.Summary += "，请核对" + strings.Join(reasons, "、")
		}
	default:
		return
	}
	s.observeQuality(context.Background(), signal)
}
