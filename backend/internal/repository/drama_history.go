package repository

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"
	"unicode/utf8"

	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

type ArchivedDramaSegment struct {
	model.DramaSegment
	Order          string `json:"referenceOrderJson"`
	PromptDuration int64  `json:"promptContentDurationMs"`
}

type ArchivedDramaCast struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	ImageResourceID string `json:"imageResourceId,omitempty"`
	VoiceResourceID string `json:"voiceResourceId,omitempty"`
}

type DramaHistoryContent struct {
	Title        string                 `json:"title,omitempty"`
	SourceText   string                 `json:"sourceText,omitempty"`
	DialogueMode string                 `json:"dialogueMode,omitempty"`
	Shots        []model.DramaShot      `json:"shots,omitempty"`
	Segments     []ArchivedDramaSegment `json:"segments,omitempty"`
	Casts        []ArchivedDramaCast    `json:"casts,omitempty"`
}

func (c DramaHistoryContent) CastIDs() map[string]bool {
	ids := map[string]bool{}
	add := func(raw string) {
		for _, id := range decodeDramaIDs(raw) {
			ids[id] = true
		}
	}
	for _, shot := range c.Shots {
		ids[shot.SceneCastID] = true
		add(shot.CastIDsJSON)
		add(shot.PropIDsJSON)
		add(shot.LookCastIDsJSON)
	}
	for _, seg := range c.Segments {
		add(seg.ReferenceCastIDsJSON)
		add(seg.AudioCastIDsJSON)
	}
	delete(ids, "")
	return ids
}

func (c DramaHistoryContent) Resources() []string {
	ids := map[string]bool{}
	for _, cast := range c.Casts {
		ids[cast.ImageResourceID], ids[cast.VoiceResourceID] = true, true
	}
	for _, segment := range c.Segments {
		ids[segment.VideoResourceID], ids[segment.TailFrameResourceID] = true, true
		var images []model.DramaReferenceImage
		if json.Unmarshal([]byte(segment.ReferenceImagesJSON), &images) == nil {
			for _, image := range images {
				ids[image.ResourceID] = true
			}
		}
	}
	delete(ids, "")
	out := make([]string, 0, len(ids))
	for id := range ids {
		out = append(out, id)
	}
	slices.Sort(out)
	return out
}

func (c DramaHistoryContent) Fingerprint() string {
	// 任务状态、乐观锁和时间戳不应制造内容相同的版本。
	c.Segments = slices.Clone(c.Segments)
	for i := range c.Segments {
		seg := &c.Segments[i]
		seg.Revision, seg.PromptStatus, seg.VideoStatus = 0, "", ""
	}
	data, _ := json.Marshal(c)
	return fmt.Sprintf("%x", sha256.Sum256(data))
}

func (r *Repository) DramaHistorySource(projectID, chapterID string, lock bool) (DramaHistoryContent, error) {
	query := r.db
	if lock {
		query = query.Clauses(clause.Locking{Strength: "UPDATE"})
	}
	var unit model.ProjectUnit
	err := query.First(&unit, "project_id = ? AND id = ? AND kind = ?", projectID, chapterID, model.ProjectUnitKindChapter).Error
	return DramaHistoryContent{Title: unit.Title, SourceText: unit.SourceText}, err
}

func (r *Repository) DramaHistoryBoard(episode *model.DramaEpisode, lock bool) (DramaHistoryContent, error) {
	c := DramaHistoryContent{DialogueMode: episode.NovelDialogueMode}
	// 段编辑也有独立的修订号。写入时先锁段，再锁镜头，避免读取与覆盖之间丢失并发手写稿。
	if lock {
		r = New(r.db.Clauses(clause.Locking{Strength: "UPDATE"}).Session(&gorm.Session{}))
	}
	segments, err := r.DramaSegments(episode.ID)
	if err != nil {
		return c, err
	}
	shots, err := r.DramaShots(episode.ID)
	if err != nil {
		return c, err
	}
	for i := range shots {
		shots[i].CreatedAt, shots[i].UpdatedAt = time.Time{}, time.Time{}
	}
	c.Shots = shots
	for _, seg := range segments {
		seg.CreatedAt, seg.UpdatedAt = time.Time{}, time.Time{}
		seg.PromptError, seg.VideoError = "", ""
		c.Segments = append(c.Segments, ArchivedDramaSegment{DramaSegment: seg, Order: seg.ReferenceOrderJSON, PromptDuration: seg.PromptContentDurationMs})
	}
	ids := c.CastIDs()
	if len(ids) > 0 {
		selected := make([]string, 0, len(ids))
		for id := range ids {
			selected = append(selected, id)
		}
		var casts []model.DramaCast
		if err := r.db.Select("id", "name", "image_resource_id", "voice_sample_resource_id").Where("project_id = ? AND id IN ?", episode.ProjectID, selected).Order("id").Find(&casts).Error; err != nil {
			return c, err
		}
		for _, cast := range casts {
			c.Casts = append(c.Casts, ArchivedDramaCast{cast.ID, cast.Name, cast.ImageResourceID, cast.VoiceSampleResourceID})
		}
	}
	return c, nil
}

func (r *Repository) dramaRevisions(projectID, kind, targetID string) *gorm.DB {
	return r.db.Model(&model.DramaRevision{}).Where("project_id = ? AND kind = ? AND target_id = ?", projectID, kind, targetID)
}

func (r *Repository) DramaRevisions(projectID, kind, targetID string) ([]model.DramaRevision, error) {
	rows := []model.DramaRevision{}
	err := r.dramaRevisions(projectID, kind, targetID).Omit("payload_json").Order("number DESC").Find(&rows).Error
	return rows, err
}

func (r *Repository) DramaRevision(projectID, kind, targetID, versionID string) (model.DramaRevision, DramaHistoryContent, error) {
	var row model.DramaRevision
	var content DramaHistoryContent
	err := r.dramaRevisions(projectID, kind, targetID).First(&row, "id = ?", versionID).Error
	if err == nil {
		err = json.Unmarshal([]byte(row.PayloadJSON), &content)
	}
	if err == nil && content.Fingerprint() != row.Fingerprint {
		err = errors.New("分镜或原文版本校验失败")
	}
	return row, content, err
}

// 调用方在同一事务内锁定章节或集，保证留稿、资源引用、写入新稿一并提交或回滚。
func (r *Repository) SaveDramaRevision(projectID, kind, targetID, label, origin string, content DramaHistoryContent) (model.DramaRevision, error) {
	var prev model.DramaRevision
	err := r.dramaRevisions(projectID, kind, targetID).Omit("payload_json").Order("number DESC").Take(&prev).Error
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return prev, err
	}
	hash := content.Fingerprint()
	if prev.Fingerprint == hash {
		if origin == "manual" && (prev.Label != label || prev.Origin != origin) {
			prev.Label, prev.Origin = label, origin
			err = r.db.Model(&prev).Updates(map[string]any{"label": label, "origin": origin}).Error
		}
		return prev, err
	}
	data, err := json.Marshal(content)
	if err != nil {
		return prev, err
	}
	row := model.DramaRevision{ID: kernel.NewID(), ProjectID: projectID, Kind: kind, TargetID: targetID, Number: prev.Number + 1, Origin: origin, Label: label,
		ShotCount: len(content.Shots), SegmentCount: len(content.Segments), WordCount: utf8.RuneCountInString(content.SourceText), Fingerprint: hash, PayloadJSON: string(data)}
	for _, shot := range content.Shots {
		row.DurationMs += shot.DurationMs
	}
	if err := r.db.Create(&row).Error; err != nil {
		return row, err
	}
	ids := content.Resources()
	if len(ids) > 0 && r.Dialect() == "postgres" {
		// 与资源删除按相同顺序加锁，直到引用索引和版本一并提交。
		var resources []model.Resource
		if err := r.db.Select("id").Where("id IN ?", ids).Order("id").Clauses(clause.Locking{Strength: "UPDATE"}).Find(&resources).Error; err != nil {
			return row, err
		}
	}
	refs := []model.DramaRevisionResource{}
	for _, id := range ids {
		refs = append(refs, model.DramaRevisionResource{RevisionID: row.ID, ResourceID: id})
	}
	if len(refs) > 0 {
		err = r.db.CreateInBatches(&refs, 100).Error
	}
	return row, err
}

func (r *Repository) CaptureDramaStoryboardRevision(projectID, episodeID, label string) error {
	ep, err := r.DramaEpisode(projectID, episodeID)
	if err != nil {
		return err
	}
	return r.captureDramaBoard(ep, label)
}

func (r *Repository) captureDramaBoard(ep *model.DramaEpisode, label string) error {
	content, err := r.DramaHistoryBoard(ep, true)
	if err != nil || len(content.Shots) == 0 {
		return err
	}
	_, err = r.SaveDramaRevision(ep.ProjectID, model.DramaHistoryBoard, ep.ID, label, "automatic", content)
	return err
}

var ErrDramaHistoryResourceReferenced = errors.New("resource referenced by drama history")

func (r *Repository) HasDramaHistoryReferences(resourceIDs []string) (bool, error) {
	if len(resourceIDs) == 0 {
		return false, nil
	}
	if hit, err := dramaReferenceExists(r.db.Model(&model.DramaRevisionResource{}).Where("resource_id IN ?", resourceIDs)); hit || err != nil {
		return hit, err
	}
	return dramaReferenceExists(dramaWorkResourceRefs(r.db).Where("resource_id IN ?", resourceIDs))
}

func (r *Repository) DramaHistoryReferencesObject(resource *model.Resource) (bool, error) {
	aliases := r.db.Model(&model.Resource{}).Select("id").Where("endpoint = ? AND bucket = ? AND object_key = ?", resource.Endpoint, resource.Bucket, resource.ObjectKey)
	for _, query := range []*gorm.DB{r.db.Model(&model.DramaRevisionResource{}), dramaWorkResourceRefs(r.db)} {
		if hit, err := dramaReferenceExists(query.Where("resource_id = ? OR resource_id IN (?)", resource.ID, aliases)); hit || err != nil {
			return hit, err
		}
	}
	return false, nil
}

func deleteDramaRevisions(tx *gorm.DB, projectID, episodeID string) error {
	query := tx.Model(&model.DramaRevision{}).Where("project_id = ?", projectID)
	if episodeID != "" {
		query = query.Where("kind = ? AND target_id = ?", model.DramaHistoryBoard, episodeID)
	}
	if err := tx.Where("revision_id IN (?)", query.Session(&gorm.Session{}).Select("id")).Delete(&model.DramaRevisionResource{}).Error; err != nil {
		return err
	}
	return query.Delete(&model.DramaRevision{}).Error
}

// 整集回退使用快照里的镜头、段 ID 和引用顺序；段号只属于当时的快照。
func (r *Repository) RestoreDramaBoard(episode *model.DramaEpisode, shots []model.DramaShot, segments []model.DramaSegment, fields map[string]any) error {
	if err := r.UpdateDramaEpisodeUser(episode.ID, fields); err != nil {
		return err
	}
	for _, entity := range []any{&model.DramaShot{}, &model.DramaSegment{}} {
		if err := r.db.Where("episode_id = ? AND project_id = ?", episode.ID, episode.ProjectID).Delete(entity).Error; err != nil {
			return err
		}
	}
	if err := r.db.CreateInBatches(&shots, 100).Error; err != nil {
		return err
	}
	return r.db.CreateInBatches(&segments, 100).Error
}
