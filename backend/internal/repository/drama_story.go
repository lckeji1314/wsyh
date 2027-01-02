package repository

import (
	"cmp"
	"encoding/json"
	"errors"
	"slices"

	"yingce/backend/internal/model"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// 事实校验持有作品锁后还要核对镜头、段和公共任务。人工编辑、撤单可能已持有
// 这些行，不能持作品锁一直等待。仅限制本次写入，不改变连接或更严格的数据库配置。
func (r *Repository) DramaStoryWrite(fn func(*Repository) error) error {
	err := r.Transaction(func(tx *Repository) error {
		if tx.db.Dialector.Name() == "postgres" {
			if err := tx.db.Exec(`SELECT set_config('lock_timeout', '350ms', true)
				WHERE current_setting('lock_timeout')::interval = interval '0'
				   OR current_setting('lock_timeout')::interval > interval '350 ms'`).Error; err != nil {
				return err
			}
		}
		return fn(tx)
	})
	var state interface{ SQLState() string }
	if errors.As(err, &state) && (state.SQLState() == "55P03" || state.SQLState() == "40P01") {
		return ErrDramaSegmentChanged
	}
	return err
}

// 与 DramaChapterSummaries 的游标顺序一致。每轮仅加载规划批次的正文。
func (r *Repository) DramaStoryChapterBatch(projectID string, start, count int) ([]model.ProjectUnit, error) {
	var rows []model.ProjectUnit
	err := r.db.Where("project_id = ? AND kind = ? AND status <> ?", projectID, model.ProjectUnitKindChapter, model.ProjectUnitStatusReserved).
		Order("position asc").Offset(start).Limit(count).Find(&rows).Error
	return rows, err
}

func (r *Repository) DramaStoryFacts(projectID string, confirmedOnly bool) ([]model.DramaStoryFact, error) {
	query := r.db.Where("project_id = ?", projectID)
	if confirmedOnly {
		query = query.Where("status = ?", "confirmed")
	}
	var facts []model.DramaStoryFact
	err := query.Order("episode_number, shot_number, id").Find(&facts).Error
	return facts, err
}

// DramaStoryFactsInScope 保留本集明确写入的事实、全局事件，以及本次出镜及发声主体的历史。
// 不读取其他集无关角色的原始证据。极端群戏避免超出 SQLite 参数上限。
func (r *Repository) DramaStoryFactsInScope(projectID, episodeID string, subjects []string) ([]model.DramaStoryFact, error) {
	var facts []model.DramaStoryFact
	inEpisode := r.db.Model(&model.DramaStoryFact{}).Select("subject_id").
		Where("project_id = ? AND episode_id = ? AND status = ?", projectID, episodeID, "confirmed")
	// 第一批同时读取集内与全局记录。超大群戏只追加缺少的主体，避免退回全剧读取。
	const batchSize = 800
	first := min(len(subjects), batchSize)
	err := r.db.Where("project_id = ? AND status = ?", projectID, "confirmed").
		Where("subject_id IN (?) OR subject_id = '' OR subject_id IN ?", inEpisode, subjects[:first]).
		Order("episode_number, shot_number, id").Find(&facts).Error
	if err != nil || first == len(subjects) {
		return facts, err
	}
	seen := make(map[string]bool, len(facts))
	for _, f := range facts {
		seen[f.SubjectID] = true
	}
	var extra []string
	for _, id := range subjects[first:] {
		if id != "" && !seen[id] {
			extra = append(extra, id)
			seen[id] = true
		}
	}
	for batch := range slices.Chunk(extra, batchSize) {
		var more []model.DramaStoryFact
		if err := r.db.Where("project_id = ? AND status = ? AND subject_id IN ?", projectID, "confirmed", batch).Find(&more).Error; err != nil {
			return nil, err
		}
		facts = append(facts, more...)
	}
	slices.SortFunc(facts, func(a, b model.DramaStoryFact) int {
		return cmp.Or(cmp.Compare(a.EpisodeNumber, b.EpisodeNumber), cmp.Compare(a.ShotNumber, b.ShotNumber), cmp.Compare(a.ID, b.ID))
	})
	return facts, nil
}

func (r *Repository) DramaStoryCastIndex(projectID string) ([]model.DramaCast, error) {
	var casts []model.DramaCast
	err := r.db.Select("id", "parent_id", "kind", "name", "look_name", "aliases_json").
		Where("project_id = ?", projectID).Order("id").Find(&casts).Error
	return casts, err
}

// 当前采用的视频及本版在途任务才参与事实失效。历史候选、其他项目和其他用户均排除。
func (r *Repository) DramaStoryBoundSegments(userID, projectID, factID string) ([]model.DramaSegment, error) {
	var rows []model.DramaSegment
	refs := r.db.Table("drama_dependency_snapshots AS dep").Select("dep.segment_id").
		Where("dep.project_id = ? AND dep.user_id = ? AND dep.kind = 'fact' AND dep.fact_id = ?", projectID, userID, factID).
		Where("dep.episode_id = drama_segments.episode_id AND dep.segment_id = drama_segments.id").
		Where("(EXISTS (SELECT 1 FROM drama_takes AS t WHERE t.project_id = dep.project_id AND t.owner_id = dep.segment_id AND t.task_id = dep.task_id AND t.resource_id = drama_segments.video_resource_id AND t.kind = 'video' AND drama_segments.video_resource_id <> '') OR EXISTS (SELECT 1 FROM drama_jobs AS j WHERE j.project_id = dep.project_id AND j.shot_id = dep.segment_id AND j.task_id = dep.task_id AND j.kind = ? AND j.status = ? AND dep.revision = drama_segments.revision))", model.DramaJobSegmentVideo, model.DramaJobRunning)
	err := r.db.Clauses(clause.Locking{Strength: "UPDATE"}).Select("id", "episode_id", "segment_index").
		Where("project_id = ? AND EXISTS (?)", projectID, refs).Order("episode_id, segment_index").Find(&rows).Error
	return rows, err
}

type DramaRenderFact struct {
	SegmentID, FactID string
	InputRevision     int64
	PayloadJSON       string
}

// 只读取当前采用版本的剧情依据。被修正的时间标注需按生成时的记录还原，防止
// 旧版快照携带的、已被后续锚点覆盖的时序使整集误报过期。
func (r *Repository) DramaRenderStoryDependencies(userID, projectID, episodeID string) ([]DramaRenderFact, error) {
	var rows []DramaRenderFact
	err := r.db.Table("drama_dependency_snapshots AS dep").Select("dep.segment_id, dep.fact_id, dep.input_revision, v.payload_json").
		Joins("JOIN drama_segments AS seg ON seg.project_id = dep.project_id AND seg.episode_id = dep.episode_id AND seg.id = dep.segment_id").
		Joins("JOIN drama_takes AS t ON t.project_id = dep.project_id AND t.owner_id = dep.segment_id AND t.task_id = dep.task_id AND t.resource_id = seg.video_resource_id AND t.kind = 'video'").
		Joins("LEFT JOIN drama_story_fact_versions AS v ON v.project_id = dep.project_id AND v.fact_id = dep.fact_id AND v.revision = dep.input_revision").
		Where("dep.user_id = ? AND dep.project_id = ? AND dep.episode_id = ? AND dep.kind = 'fact' AND seg.video_resource_id <> ''", userID, projectID, episodeID).Scan(&rows).Error
	return rows, err
}

// 同一段可以有多次尝试。只以当前采用或同修订在途的请求判断实际首帧来源。
func (r *Repository) DramaTimelineVideoInputs(userID, projectID, episodeID string) ([]model.DramaDependencySnapshot, error) {
	var rows []model.DramaDependencySnapshot
	err := r.db.Table("drama_dependency_snapshots AS dep").
		Select("dep.segment_id, dep.kind, dep.resource_id").
		Joins("JOIN drama_segments AS seg ON seg.project_id = dep.project_id AND seg.episode_id = dep.episode_id AND seg.id = dep.segment_id").
		Where("dep.user_id = ? AND dep.project_id = ? AND dep.episode_id = ? AND dep.kind IN ?", userID, projectID, episodeID, []string{"shot", "first_frame"}).
		Where("(EXISTS (SELECT 1 FROM drama_takes AS t WHERE t.project_id = dep.project_id AND t.owner_id = dep.segment_id AND t.kind = 'video' AND t.task_id = dep.task_id AND t.resource_id = seg.video_resource_id AND seg.video_resource_id <> '') OR EXISTS (SELECT 1 FROM drama_jobs AS j WHERE j.project_id = dep.project_id AND j.episode_id = seg.episode_id AND j.shot_id = seg.id AND j.task_id = dep.task_id AND j.kind = ? AND j.status = ? AND dep.revision = seg.revision))", model.DramaJobSegmentVideo, model.DramaJobRunning).
		Find(&rows).Error
	return rows, err
}

// 事实写入事务内按固定顺序锁定本集受影响对象。作业表中 ShotID 是段 ID。
func (r *Repository) DramaTimelineWork(projectID, episodeID string) ([]model.DramaSegment, []model.DramaShot, []model.DramaJob, error) {
	var segments []model.DramaSegment
	var shots []model.DramaShot
	var jobs []model.DramaJob
	lock := func() *gorm.DB {
		return r.db.Clauses(clause.Locking{Strength: "UPDATE"}).Where("project_id = ? AND episode_id = ?", projectID, episodeID)
	}
	if err := lock().Order("segment_index").Find(&segments).Error; err != nil {
		return nil, nil, nil, err
	}
	if err := lock().Where("delete_after IS NULL").Order("position").Find(&shots).Error; err != nil {
		return nil, nil, nil, err
	}
	err := lock().Select("id", "kind", "shot_id", "status").
		Where("status IN ? AND kind IN ?", []string{model.DramaJobQueued, model.DramaJobRunning},
			[]string{model.DramaJobScript, model.DramaJobSegmentVideo, model.DramaJobSegmentPrompt}).
		Find(&jobs).Error
	return segments, shots, jobs, err
}

func (r *Repository) CancelDramaTimelineJobs(projectID, episodeID string, ids []string) error {
	for batch := range slices.Chunk(ids, 400) {
		if err := r.CancelQueuedDramaJobs(projectID, func(q *gorm.DB) *gorm.DB {
			return q.Where("episode_id = ? AND id IN ?", episodeID, batch)
		}); err != nil {
			return err
		}
	}
	return nil
}

func (r *Repository) DramaStoryFactsByIDs(projectID string, ids []string) ([]model.DramaStoryFact, error) {
	var facts []model.DramaStoryFact
	for batch := range slices.Chunk(ids, 400) {
		var rows []model.DramaStoryFact
		if err := r.db.Where("project_id = ? AND id IN ? AND status = ?", projectID, batch, "confirmed").Find(&rows).Error; err != nil {
			return nil, err
		}
		facts = append(facts, rows...)
	}
	return facts, nil
}

func (r *Repository) DramaStoryFactForUpdate(projectID, id string) (model.DramaStoryFact, error) {
	var row model.DramaStoryFact
	err := r.db.Clauses(clause.Locking{Strength: "UPDATE"}).
		Where("project_id = ? AND id = ?", projectID, id).Take(&row).Error
	return row, err
}

// LoadDramaStorySources 读取当前事实引用的证据。无需拉取整本小说、历史媒体或分镜提示词。
func (r *Repository) LoadDramaStorySources(projectID string, episodeIDs, shotIDs []string, lock bool) ([]model.DramaEpisode, []model.DramaShot, error) {
	query := func(ids []string) *gorm.DB {
		q := r.db.Where("project_id = ? AND id IN ?", projectID, ids)
		if lock {
			q = q.Clauses(clause.Locking{Strength: "UPDATE"})
		}
		return q
	}
	var episodes []model.DramaEpisode
	for ids := range slices.Chunk(episodeIDs, 400) {
		var rows []model.DramaEpisode
		if err := query(ids).Select("id", "number", "revision", "title", "synopsis", "hook", "cliffhanger", "chapter_ids_json").Find(&rows).Error; err != nil {
			return nil, nil, err
		}
		episodes = append(episodes, rows...)
	}
	var shots []model.DramaShot
	for ids := range slices.Chunk(shotIDs, 400) {
		var rows []model.DramaShot
		if err := query(ids).Where("delete_after IS NULL").Select("id", "episode_id", "position", "scene", "scene_cast_id", "cast_ids_json", "prop_ids_json", "look_cast_ids_json", "action", "speaker", "dialogue", "source_quote").Find(&rows).Error; err != nil {
			return nil, nil, err
		}
		shots = append(shots, rows...)
	}
	return episodes, shots, nil
}

// 持有项目锁的同一事务内执行。重复确认相同来源时避免产生两个有效事实。
func (r *Repository) ExistingDramaStoryFact(row model.DramaStoryFact) (*model.DramaStoryFact, error) {
	var prior model.DramaStoryFact
	result := r.db.Where("project_id = ? AND episode_id = ? AND shot_id = ? AND subject_id = ? AND predicate = ? AND topic = ? AND value = ? AND story_order = ? AND until_order = ? AND source_hash = ? AND status = ?",
		row.ProjectID, row.EpisodeID, row.ShotID, row.SubjectID, row.Predicate, row.Topic, row.Value, row.StoryOrder, row.UntilOrder, row.SourceHash, row.Status).Limit(1).Find(&prior)
	if result.Error != nil || result.RowsAffected == 0 {
		return nil, result.Error
	}
	return &prior, nil
}

// SaveDramaStoryFact 只由持有事实和来源锁的事务调用，旧修订不能提交到新版本。
func (r *Repository) SaveDramaStoryFact(row model.DramaStoryFact) error {
	if row.Revision == 1 {
		if err := r.db.Create(&row).Error; err != nil {
			return err
		}
	} else {
		result := r.db.Model(&model.DramaStoryFact{}).
			Where("project_id = ? AND id = ? AND revision = ?", row.ProjectID, row.ID, row.Revision-1).
			Select("*").Omit("id", "project_id").UpdateColumns(&row)
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return ErrTaskStateConflict
		}
	}
	raw, err := json.Marshal(row)
	if err != nil {
		return err
	}
	return r.db.Create(&model.DramaStoryFactVersion{
		ProjectID: row.ProjectID, FactID: row.ID, Revision: row.Revision,
		PayloadJSON: string(raw), CreatedAt: row.UpdatedAt,
	}).Error
}

func (r *Repository) DramaStoryHistory(projectID, factID string) ([]model.DramaStoryFact, error) {
	var rows []model.DramaStoryFactVersion
	if err := r.db.Where("project_id = ? AND fact_id = ?", projectID, factID).Order("revision DESC").Find(&rows).Error; err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, gorm.ErrRecordNotFound
	}
	facts := make([]model.DramaStoryFact, len(rows))
	for i, row := range rows {
		if err := json.Unmarshal([]byte(row.PayloadJSON), &facts[i]); err != nil {
			return nil, err
		}
		facts[i].ProjectID = projectID
	}
	return facts, nil
}
