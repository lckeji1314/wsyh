package app

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

const dramaVisualSource = "drama-continuity"

// 同一次用户确认仅对应一份双帧请求。复用任务主键唯一约束，避免网络重送重复预占。
func dramaVisualIdentity(userID string, req CreateTaskRequest, op string) (string, string, error) {
	if req.Type != "canvas_text" || req.admission != nil || req.creationPrepare != nil || req.IdempotencyKey != op || strings.TrimSpace(op) == "" || len(op) > 128 {
		return "", "", BadAuthRequest("请先确认本次双帧对照及费用")
	}
	id, err := voiceTaskID(dramaVisualSource, userID, req.ProjectID, op)
	if err != nil {
		return "", "", err
	}
	raw, err := json.Marshal(req)
	if err != nil {
		return "", "", err
	}
	hash := sha256.Sum256(raw)
	return id, hex.EncodeToString(hash[:]), nil
}

func (s *Service) existingDramaVisualTask(userID, projectID, id, digest string) (*model.Task, error) {
	row, err := s.repo.TaskForUser(userID, id)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if row.ProjectID != projectID || row.Type != "canvas_text" || row.SubmissionHash != digest {
		return nil, NewAppError(409, "本次对照的画面或参数已变化，请重新确认")
	}
	return taskForOutput(*row), nil
}

type dramaVisualFrame struct {
	ShotUpdatedAt     time.Time `json:"shotUpdatedAt"`
	EpisodeID         string    `json:"episodeId"`
	ShotID            string    `json:"shotId"`
	SegmentID         string    `json:"segmentId"`
	Revision          *int64    `json:"revision"`
	ResourceID        string    `json:"resourceId"`
	ContentDurationMs *int64    `json:"contentDurationMs"`
	TimeMs            *int64    `json:"timeMs"`
}

// 与项目预算检查、订单预占在同一事务内执行。模型回复只供人工参考，不形成审核放行。
func checkDramaVisualTask(repo *repository.Repository, task *model.Task, order *model.BillingOrder) error {
	if task.Type != "canvas_text" || !strings.Contains(task.InputJSON, dramaVisualSource) {
		return nil
	}
	var input struct {
		Mode   string `json:"mode"`
		Images []struct {
			StorageKey string `json:"storageKey"`
		} `json:"referenceImages"`
		Videos   []json.RawMessage `json:"referenceVideos"`
		Audios   []json.RawMessage `json:"referenceAudios"`
		Metadata struct {
			Source string             `json:"source"`
			Frames []dramaVisualFrame `json:"visualFrames"`
			Limit  *int64             `json:"visualLimitMicrocredits"`
		} `json:"metadata"`
	}
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		return BadAuthRequest("无法核对画面证据")
	}
	if input.Metadata.Source != dramaVisualSource {
		return nil
	}
	frames, cap := input.Metadata.Frames, input.Metadata.Limit
	if task.UserID == "" || task.ProjectID == "" || input.Mode != "text" || len(input.Images) != 2 || len(input.Videos)+len(input.Audios) != 0 || len(frames) != 2 || cap == nil || *cap < 0 {
		return BadAuthRequest("双帧对照需要两张图片、来源版本和费用上限")
	}
	if order != nil {
		if order.UserID != task.UserID || order.TaskID != task.ID || order.AmountMicrocredits < 0 || order.AmountMicrocredits > *cap {
			return NewAppError(409, "对照费用超过确认上限，请重新报价")
		}
		order.ChargeLimitSet, order.ChargeLimitMicrocredits = true, order.AmountMicrocredits
		task.AuthorizedChargeMicrocredits = order.AmountMicrocredits
	}
	for i, frame := range frames {
		if frame.SegmentID == "" || frame.ShotID == "" || frame.EpisodeID == "" || frame.ResourceID == "" || frame.Revision == nil || *frame.Revision < 0 || frame.ContentDurationMs == nil || *frame.ContentDurationMs < 0 || frame.TimeMs == nil || *frame.TimeMs < 0 {
			return BadAuthRequest("请重新选取有效画面")
		}
		imageID, ok := strings.CutPrefix(input.Images[i].StorageKey, "resource:")
		if !ok || imageID == "" {
			return BadAuthRequest("请使用已上传的证据帧")
		}
		image, err := repo.ResourceForUser(task.UserID, imageID)
		if err != nil {
			return dramaLookupError(err)
		}
		if image.Kind != "image" || image.Status != model.ResourceStatusReady {
			return BadAuthRequest("对照图尚未就绪")
		}
	}
	if frames[0].ResourceID == frames[1].ResourceID && *frames[0].TimeMs == *frames[1].TimeMs {
		return BadAuthRequest("请选取不同画面")
	}
	// 用户可反向选择任意两镜，固定加锁顺序。
	if frames[0].SegmentID > frames[1].SegmentID {
		frames[0], frames[1] = frames[1], frames[0]
	}
	for _, frame := range frames {
		segment, err := repo.LockDramaQualitySource(&model.DramaQualityReport{
			ProjectID: task.ProjectID, EpisodeID: frame.EpisodeID, SegmentID: frame.SegmentID, Revision: *frame.Revision,
			ResourceID: frame.ResourceID, ContentDurationMs: *frame.ContentDurationMs,
		})
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return NewAppError(409, "段视频已换版，请刷新后重新选帧")
		}
		if err != nil {
			return err
		}
		shot, err := repo.DramaShot(task.ProjectID, frame.ShotID)
		if err != nil {
			return dramaLookupError(err)
		}
		if !shot.UpdatedAt.Equal(frame.ShotUpdatedAt) || shot.EpisodeID != frame.EpisodeID || shot.SegmentIndex != segment.SegmentIndex || shot.DeleteAfter != nil || segment.VideoStatus == model.DramaMediaStale {
			return NewAppError(409, "镜头来源已变化，请刷新后重新选帧")
		}
		video, err := repo.ResourceForUser(task.UserID, frame.ResourceID)
		if err != nil {
			return dramaLookupError(err)
		}
		end := video.DurationMs
		if segment.VideoContentDurationMs > 0 && (end == 0 || segment.VideoContentDurationMs < end) {
			end = segment.VideoContentDurationMs
		}
		if video.Kind != "video" || video.Status != model.ResourceStatusReady || (end > 0 && *frame.TimeMs >= end) {
			return BadAuthRequest("视频不可用或取帧时间超出正片")
		}
	}
	return nil
}
