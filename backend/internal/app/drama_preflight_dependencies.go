package app

import (
	"slices"
	"strings"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type DramaTaskDependencies struct {
	TaskID       string                          `json:"taskId"`
	Revision     int64                           `json:"revision"`
	Fingerprint  string                          `json:"fingerprint"`
	CreatedAt    time.Time                       `json:"createdAt"`
	Dependencies []model.DramaDependencySnapshot `json:"dependencies"`
}

type DramaDependencyHistory struct {
	Snapshots []DramaTaskDependencies `json:"snapshots"`
}

func (s *Service) DramaDependencies(userID, projectID, episodeID, segmentID string) (DramaDependencyHistory, error) {
	result := DramaDependencyHistory{Snapshots: []DramaTaskDependencies{}}
	if strings.TrimSpace(episodeID) == "" || strings.TrimSpace(segmentID) == "" {
		return result, BadAuthRequest("需要分集和剧情段")
	}
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return result, err
	}
	seg, err := s.repo.DramaSegment(project.ID, segmentID)
	if err != nil {
		return result, dramaLookupError(err)
	}
	if seg.EpisodeID != episodeID {
		return result, NotFound("未找到该集的剧情段")
	}
	rows, err := s.repo.DramaDependencies(userID, project.ID, episodeID, segmentID)
	if err != nil {
		return result, err
	}
	for _, row := range rows {
		if n := len(result.Snapshots); n == 0 || result.Snapshots[n-1].TaskID != row.TaskID {
			result.Snapshots = append(result.Snapshots, DramaTaskDependencies{TaskID: row.TaskID, Revision: row.Revision, Fingerprint: row.Fingerprint, CreatedAt: row.CreatedAt})
		}
		item := &result.Snapshots[len(result.Snapshots)-1]
		item.Dependencies = append(item.Dependencies, row)
	}
	return result, nil
}

func preflightInputs(shots []model.DramaShot, req DramaSegmentRequest, casts map[string]model.DramaCast, facts map[string]int64) []model.DramaDependencySnapshot {
	var rows []model.DramaDependencySnapshot
	addAsset := func(id, shotID string) {
		if id == "" {
			return
		}
		cast, ok := casts[id]
		if !ok {
			return
		}
		rows = append(rows, model.DramaDependencySnapshot{Kind: "asset", ShotID: shotID, CastID: id, InputRevision: cast.Revision, Label: cast.Name + lookLabel(cast)})
	}
	for _, shot := range shots {
		rows = append(rows, model.DramaDependencySnapshot{Kind: "shot", ShotID: shot.ID, InputRevision: shot.UpdatedAt.UnixMilli(), Label: "镜头 " + firstNonEmpty(shot.SourceNumber, itoa(shot.Position+1))})
		for _, id := range dramaShotCastIDs(shot) {
			addAsset(id, shot.ID)
		}
	}
	for _, id := range preflightFactIDs(facts) {
		rows = append(rows, model.DramaDependencySnapshot{Kind: "fact", FactID: id, InputRevision: facts[id], Label: "剧情事实"})
	}
	if req.FirstFrameResourceID != "" {
		rows = append(rows, model.DramaDependencySnapshot{Kind: "first_frame", ResourceID: req.FirstFrameResourceID, Label: "实际首帧"})
	}
	for _, ref := range req.References {
		if ref.Sent {
			rows = append(rows, model.DramaDependencySnapshot{Kind: "image", CastID: ref.CastID, ResourceID: ref.ResourceID, InputRevision: casts[ref.CastID].Revision, Label: ref.Label + " · " + ref.Name})
		} else if ref.CastID != "" {
			addAsset(ref.CastID, "")
		}
	}
	for _, ref := range req.AudioReferences {
		if ref.Sent {
			rows = append(rows, model.DramaDependencySnapshot{Kind: "audio", CastID: ref.CastID, ResourceID: ref.ResourceID, InputRevision: casts[ref.CastID].Revision, Label: ref.Label + " · " + ref.Name})
		}
	}
	return rows
}

func lookLabel(cast model.DramaCast) string {
	if cast.LookName == "" {
		return ""
	}
	return " · " + cast.LookName
}

// 只摘要实际使用的设定。图片和声音资源可在同一个设定 ID 下换版，不能只比 ID。
func preflightSource(seg model.DramaSegment, shots []model.DramaShot, deps []model.DramaDependencySnapshot, casts map[string]model.DramaCast, findings []dramaStoryFinding, facts map[string]int64) string {
	inputs := map[string]any{}
	for _, d := range deps {
		if d.CastID == "" {
			continue
		}
		c := casts[d.CastID]
		inputs[d.CastID] = []any{c.Revision, c.ParentID, c.Name, c.Appearance, c.Description, c.LookName, c.ImageResourceID, c.ImageStatus, c.Locked, c.VoiceSampleResourceID, c.VoiceInstructions}
	}
	return preflightDigest(seg.ProjectID, seg.EpisodeID, seg.ID, seg.Revision, seg.SegmentIndex, seg.VideoPrompt, seg.VideoPromptOverride, seg.VideoModelJSON, seg.ReferenceCastIDsJSON, seg.ReferenceImagesJSON, seg.ReferenceOrderJSON, seg.AudioCastIDsJSON, shots, inputs, findings, facts)
}

// 核对按钮与任务绑定共用同一份事务内复核。即使作业已选入本轮，用户换图、修改事实或撤回放行仍可阻止落单。
func verifyDramaPreflight(tx *repository.Repository, projectID, episodeID, segmentID string, proof *model.DramaPreflightGuard) error {
	seg, err := tx.DramaPreflightSegmentForUpdate(projectID, episodeID, segmentID)
	if err != nil {
		return err
	}
	if seg.Revision != proof.Revision {
		return repository.ErrDramaJobChanged
	}
	sh, err := tx.DramaPreflightShots(projectID, episodeID, seg.SegmentIndex)
	if err != nil {
		return err
	}
	ids := []string{}
	for _, d := range proof.Dependencies {
		if d.CastID != "" {
			ids = append(ids, d.CastID)
		}
	}
	slices.Sort(ids)
	casts, err := tx.DramaPreflightCasts(projectID, slices.Compact(ids))
	if err != nil {
		return err
	}
	ss, err := (&Service{repo: tx}).loadDramaStorySnapshot(projectID, episodeID, sh...)
	if err != nil {
		return err
	}
	findings, facts := ss.preflight(sh)
	if preflightSource(*seg, sh, proof.Dependencies, casts, findings, facts) != proof.SourceDigest {
		return repository.ErrDramaJobChanged
	}
	reviews, err := tx.DramaPreflightReviews(proof.UserID, projectID, episodeID, segmentID)
	if err != nil {
		return err
	}
	last := ""
	for _, review := range reviews {
		if review.Fingerprint == proof.Fingerprint {
			last = review.ID
		}
	}
	if last != proof.LastReviewID {
		return repository.ErrDramaJobChanged
	}
	return nil
}

func bindDramaPreflight(tx *repository.Repository, job *model.DramaJob, taskID string) error {
	proof := job.Preflight
	if proof == nil {
		// 段提示词、剧本和后续自动修复没有视频请求凭据，仍须在落单事务核对时序。
		if err := verifyDramaJobTimeline(tx, job); err == errDramaTimelineChanged {
			return repository.ErrDramaJobChanged
		} else {
			return err
		}
	}
	if job.Kind != model.DramaJobSegmentVideo || taskID == "" || proof.UserID == "" || job.ShotID == "" || len(proof.Dependencies) == 0 {
		return repository.ErrDramaJobChanged
	}
	if err := verifyDramaPreflight(tx, job.ProjectID, job.EpisodeID, job.ShotID, proof); err != nil {
		return err
	}
	now := time.Now().UTC()
	rows := slices.Clone(proof.Dependencies)
	for i := range rows {
		d := &rows[i]
		d.ID, d.TaskID, d.Position, d.CreatedAt = newID(), taskID, i, now
		d.ProjectID, d.EpisodeID, d.SegmentID, d.UserID = job.ProjectID, job.EpisodeID, job.ShotID, proof.UserID
		d.Revision, d.Fingerprint = proof.Revision, proof.Fingerprint
	}
	return tx.SaveDramaDependencies(rows)
}
