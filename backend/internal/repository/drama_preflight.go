package repository

import (
	"strings"

	"gorm.io/gorm/clause"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
)

// 一次载入指定集的核对凭据，按时间升序，撤回也保留历史。
func (r *Repository) DramaPreflightReviews(userID, projectID, episodeID, segmentID string) ([]model.DramaPreflightReview, error) {
	var rows []model.DramaPreflightReview
	q := r.db.Where("user_id = ? AND project_id = ? AND episode_id = ?", userID, projectID, episodeID)
	if segmentID != "" {
		q = q.Where("segment_id = ?", segmentID)
	}
	err := q.Order("created_at, id").Find(&rows).Error
	return rows, err
}

func (r *Repository) DramaPreflightSegmentForUpdate(projectID, episodeID, segmentID string) (*model.DramaSegment, error) {
	var seg model.DramaSegment
	err := r.db.Clauses(clause.Locking{Strength: "UPDATE"}).
		Where("project_id = ? AND episode_id = ? AND id = ?", projectID, episodeID, segmentID).First(&seg).Error
	return &seg, err
}

func (r *Repository) SaveDramaPreflightReview(item *model.DramaPreflightReview) error {
	return r.db.Create(item).Error
}

// 仅更新未派发作业的展示说明，不改变计费、重试次数和租约。
func (r *Repository) SetDramaPreflightWait(job *model.DramaJob, wait string) error {
	return r.db.Model(&model.DramaJob{}).Where("project_id = ? AND id = ? AND shot_id = ? AND status = ? AND COALESCE(task_id, '') = ? AND COALESCE(error, '') = ?", job.ProjectID, job.ID, job.ShotID, model.DramaJobQueued, job.TaskID, job.Error).UpdateColumn("error", wait).Error
}

func (r *Repository) DramaPreflightShots(projectID, episodeID string, index int) ([]model.DramaShot, error) {
	var shots []model.DramaShot
	err := r.db.Where("project_id = ? AND episode_id = ? AND segment_index = ?", projectID, episodeID, index).Order("position").Find(&shots).Error
	return shots, err
}

func (r *Repository) DramaPreflightCasts(projectID string, ids []string) (map[string]model.DramaCast, error) {
	byID := make(map[string]model.DramaCast, len(ids))
	if len(ids) == 0 {
		return byID, nil
	}
	var rows []model.DramaCast
	if err := r.db.Where("project_id = ? AND id IN ?", projectID, ids).Find(&rows).Error; err != nil {
		return nil, err
	}
	for _, row := range rows {
		byID[row.ID] = row
	}
	return byID, nil
}

func (r *Repository) SaveDramaDependencies(rows []model.DramaDependencySnapshot) error {
	if len(rows) == 0 {
		return nil
	}
	return r.db.CreateInBatches(&rows, 50).Error
}

func (r *Repository) DramaDependencies(userID, projectID, episodeID, segmentID string) ([]model.DramaDependencySnapshot, error) {
	var rows []model.DramaDependencySnapshot
	err := r.db.Where("user_id = ? AND project_id = ? AND episode_id = ? AND segment_id = ?", userID, projectID, episodeID, segmentID).
		Order("created_at DESC, task_id, position").Find(&rows).Error
	return rows, err
}

// 当前采用的视频或在途作业才参与失效传播，旧版引用只作历史证据。
// 显式关闭音色或模型未送出音色时，不能按对白再次推断为已发送。
func (r *Repository) dramaAutomaticVoiceShots(projectID, castID string) ([]model.DramaShot, error) {
	casts, err := r.DramaCasts(projectID)
	if err != nil {
		return nil, err
	}
	speakers := production.NewCastIndex()
	isCharacter := false
	for _, cast := range casts {
		if cast.Kind == "character" && cast.ParentID == "" {
			speakers.Add(cast.ID, append([]string{cast.Name}, decodeDramaIDs(cast.AliasesJSON)...)...)
			if cast.ID == castID {
				isCharacter = true
			}
		}
	}
	if !isCharacter {
		return nil, nil
	}

	// 关联当前版本（含恢复的历史 take）。仅在有可用回执的情况下依赖回执判断。
	type binding struct {
		SegmentID string
		Voice     int
	}
	var bindings []binding
	err = r.db.Table("drama_dependency_snapshots AS dep").
		Select("dep.segment_id, MAX(CASE WHEN dep.kind = 'audio' AND dep.cast_id = ? THEN 1 ELSE 0 END) AS voice", castID).
		Joins("JOIN drama_segments AS seg ON seg.id = dep.segment_id AND seg.project_id = dep.project_id").
		Where("dep.project_id = ? AND (EXISTS (SELECT 1 FROM drama_takes AS t WHERE t.project_id = dep.project_id AND t.owner_id = seg.id AND t.task_id = dep.task_id AND t.resource_id = seg.video_resource_id AND t.kind = 'video') OR EXISTS (SELECT 1 FROM drama_jobs AS j WHERE j.project_id = dep.project_id AND j.shot_id = seg.id AND j.task_id = dep.task_id AND j.kind = ? AND j.status = ? AND dep.revision = seg.revision))", projectID, model.DramaJobSegmentVideo, model.DramaJobRunning).
		Group("dep.segment_id").Scan(&bindings).Error
	if err != nil {
		return nil, err
	}
	hasVoice := make(map[string]bool, len(bindings))
	for _, row := range bindings {
		hasVoice[row.SegmentID] = row.Voice == 1
	}
	// 尚未派发或历史上没有快照的段沿用制作时的说话人/别名规则，排除手动清空的 []。
	type candidate struct {
		model.DramaShot
		VoiceSegmentID string
	}
	var candidates []candidate
	err = r.db.Table("drama_shots AS sh").
		Select("sh.*, seg.id AS voice_segment_id").
		Joins("JOIN drama_segments AS seg ON seg.project_id = sh.project_id AND seg.episode_id = sh.episode_id AND seg.segment_index = sh.segment_index").
		Where("sh.project_id = ? AND COALESCE(seg.audio_cast_ids_json, '') = '' AND TRIM(sh.dialogue) <> '' AND TRIM(sh.speaker) <> ''", projectID).
		Order("sh.episode_id, sh.position").Scan(&candidates).Error
	if err != nil {
		return nil, err
	}
	var shots []model.DramaShot
	seen := map[string]bool{}
	for _, shot := range candidates {
		if seen[shot.VoiceSegmentID] {
			continue
		}
		sent, known := hasVoice[shot.VoiceSegmentID]
		name, _ := production.SpeakerIdentity(strings.TrimSpace(shot.Speaker))
		id, _ := speakers.Lookup(name)
		if (known && sent) || (!known && id == castID) {
			shots = append(shots, shot.DramaShot)
			seen[shot.VoiceSegmentID] = true
		}
	}
	return shots, nil
}
