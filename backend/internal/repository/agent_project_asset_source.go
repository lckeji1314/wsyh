package repository

import (
	"errors"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"yingce/backend/internal/model"
)

// AgentProjectAssetVersion restricts the lookup to the linked asset's current
// version. A draft or review version leaves the last confirmed version in force.
func (r *Repository) AgentProjectAssetVersion(ownerKey, projectID, assetID, primaryID string) (*model.AssetVersion, error) {
	var version model.AssetVersion
	err := r.db.Table("asset_versions AS v").
		Select("v.id, v.asset_id, v.version, v.status, v.definition_json, v.updated_at").
		Joins("JOIN assets AS a ON a.id = v.asset_id").
		Joins("JOIN project_asset_links AS l ON l.asset_id = a.id").
		Joins("JOIN asset_versions AS p ON p.id = a.primary_version_id AND p.asset_id = a.id").
		Where("a.user_id = ? AND l.project_id = ? AND a.id = ? AND p.id = ?", ownerKey, projectID, assetID, primaryID).
		Where("a.status <> ? AND v.status = ?", model.AssetVersionStatusArchived, model.AssetVersionStatusConfirmed).
		Where("(p.id = v.id OR (p.status IN ? AND v.version < p.version))", []model.AssetVersionStatus{model.AssetVersionStatusDraft, model.AssetVersionStatusReview}).
		Order("v.version DESC").Take(&version).Error
	if err != nil {
		return nil, err
	}
	return &version, nil
}

// AgentSelectedShotArtifacts returns at most two rows so a caller can detect
// ambiguous selections (for example, both a storyboard and a final video).
func (r *Repository) AgentSelectedShotArtifacts(shot *model.Shot, artifactID, resourceID string) ([]model.ShotArtifact, error) {
	query := r.db.Model(&model.ShotArtifact{}).
		Select("id, version, type, resource_id").
		Where("project_id = ? AND unit_id = ? AND shot_id = ? AND revision_id = ?", shot.ProjectID, shot.UnitID, shot.ID, shot.CurrentRevisionID).
		Where("selected = ? AND status = ? AND resource_id <> ''", true, "ready")
	if artifactID != "" {
		query = query.Where("id = ?", artifactID)
	}
	if resourceID != "" {
		query = query.Where("resource_id = ?", resourceID)
	}
	var rows []model.ShotArtifact
	err := query.Limit(2).Find(&rows).Error
	return rows, err
}

// Only earlier confirmed versions of the same linked asset may be offered
// for a user-selected rollback. Never expose notes, payloads or prompts.
func (r *Repository) AgentConfirmedAssetHistory(userID, projectID, assetID string, before, limit int) ([]model.AssetVersion, error) {
	var rows []model.AssetVersion
	err := r.db.Table("asset_versions AS v").Select("v.id, v.version, v.updated_at").
		Joins("JOIN assets AS a ON a.id = v.asset_id").
		Joins("JOIN project_asset_links AS l ON l.asset_id = a.id").
		Joins("JOIN projects AS p ON p.id = l.project_id AND p.user_id = a.user_id").
		Where("p.id = ? AND a.id = ? AND a.user_id = ? AND v.version < ? AND v.status = ?", projectID, assetID, userID, before, model.AssetVersionStatusConfirmed).
		Order("v.version DESC, v.id").Limit(limit).Scan(&rows).Error
	return rows, err
}

// This projection deliberately excludes prompts, task bodies and candidate
// files. Only selected outputs of the current shot revision are exposed.
type AgentAssetShotLink struct {
	ReferenceID, ShotID, UnitID, RevisionID, AssetVersionID, Role, ShotStatus string
	ArtifactID, ArtifactType, ResourceID                                      string
	ArtifactVersion                                                           int
	InFlight                                                                  bool
}

func (r *Repository) AgentAssetShotLinks(userID, projectID, assetID, unitID string, limit int) ([]AgentAssetShotLink, error) {
	q := r.db.Table("shot_asset_references AS ref").
		Select(`ref.id AS reference_id, sh.id AS shot_id, sh.unit_id, sh.current_revision_id AS revision_id,
			ref.asset_version_id, ref.role, sh.status AS shot_status, art.id AS artifact_id,
			art.type AS artifact_type, art.version AS artifact_version, res.id AS resource_id,
			EXISTS (SELECT 1 FROM shot_artifacts AS busy WHERE busy.project_id = sh.project_id
				AND busy.shot_id = sh.id AND busy.status IN ('queued','running','pending','generating')) AS in_flight`).
		Joins("JOIN shots AS sh ON sh.id = ref.shot_id").
		Joins("JOIN projects AS p ON p.id = sh.project_id AND p.user_id = ?", userID).
		Joins("JOIN asset_versions AS v ON v.id = ref.asset_version_id").
		Joins("JOIN assets AS a ON a.id = v.asset_id AND a.user_id = p.user_id").
		Joins("JOIN project_asset_links AS link ON link.project_id = p.id AND link.asset_id = a.id").
		Joins("LEFT JOIN shot_artifacts AS art ON art.project_id = p.id AND art.unit_id = sh.unit_id AND art.shot_id = sh.id AND art.revision_id = sh.current_revision_id AND art.selected = ? AND art.status = ?", true, "ready").
		Joins("LEFT JOIN resources AS res ON res.id = art.resource_id AND res.user_id = p.user_id AND res.status = ?", model.ResourceStatusReady).
		Where("p.id = ? AND a.id = ? AND ref.status = ?", projectID, assetID, "linked")
	if unitID != "" {
		q = q.Where("sh.unit_id = ?", unitID)
	}
	var rows []AgentAssetShotLink
	err := q.Order("sh.unit_id, sh.position, sh.id, ref.id, art.id").Limit(limit).Scan(&rows).Error
	return rows, err
}

func (r *Repository) AgentShotAssetReference(userID, projectID, shotID, referenceID string) (*model.ShotAssetReference, error) {
	var row model.ShotAssetReference
	err := r.db.Table("shot_asset_references AS ref").Select("ref.*").
		Joins("JOIN shots AS sh ON sh.id = ref.shot_id").
		Joins("JOIN projects AS p ON p.id = sh.project_id AND p.user_id = ?", userID).
		Joins("JOIN asset_versions AS v ON v.id = ref.asset_version_id").
		Joins("JOIN assets AS a ON a.id = v.asset_id AND a.user_id = p.user_id").
		Joins("JOIN project_asset_links AS l ON l.project_id = p.id AND l.asset_id = a.id").
		Where("p.id = ? AND sh.id = ? AND ref.id = ? AND ref.status = ?", projectID, shotID, referenceID, "linked").
		Take(&row).Error
	return &row, err
}

// AdoptProductionShotAsset changes exactly one existing reference. It never
// switches the asset's primary pointer or reselects any historical artifact.
func (r *Repository) AdoptProductionShotAsset(userID, projectID, shotID, revisionID, refID, oldVersionID, newVersionID string, now time.Time, restoreFromConfirmed ...string) error {
	if userID == "" || projectID == "" || shotID == "" || revisionID == "" || refID == "" ||
		oldVersionID == "" || newVersionID == "" || oldVersionID == newVersionID {
		return ErrProjectAssetVersionChanged
	}
	err := r.db.Transaction(func(tx *gorm.DB) error {
		locked := func() *gorm.DB { return tx.Clauses(clause.Locking{Strength: "UPDATE"}) }
		var project model.Project
		if err := locked().Select("id").Where("id = ? AND user_id = ? AND status = ?", projectID, userID, model.ProjectStatusActive).Take(&project).Error; err != nil {
			return err
		}
		var shot model.Shot
		if err := locked().Where("project_id = ? AND id = ? AND current_revision_id = ?", projectID, shotID, revisionID).Take(&shot).Error; err != nil {
			return err
		}
		var ref model.ShotAssetReference
		if err := locked().Where("shot_id = ? AND id = ? AND status = ?", shotID, refID, "linked").Take(&ref).Error; err != nil {
			return err
		}
		var old model.AssetVersion
		if err := tx.Select("id", "asset_id").Where("id = ?", oldVersionID).Take(&old).Error; err != nil {
			return err
		}
		var asset model.Asset
		if err := locked().Select("id", "primary_version_id").Where("user_id = ? AND id = ?", userID, old.AssetID).Take(&asset).Error; err != nil {
			return err
		}
		var link model.ProjectAssetLink
		if err := locked().Select("id").Where("project_id = ? AND asset_id = ?", projectID, asset.ID).Take(&link).Error; err != nil {
			return err
		}
		confirmed, err := New(tx).AgentProjectAssetVersion(userID, projectID, asset.ID, asset.PrimaryVersionID)
		if err != nil {
			return err
		}
		// Switching back is a distinct, explicitly approved request. It must
		// match the current confirmed version and its exact update time.
		if len(restoreFromConfirmed) != 0 {
			if len(restoreFromConfirmed) != 2 || restoreFromConfirmed[0] != confirmed.ID || restoreFromConfirmed[1] != confirmed.UpdatedAt.UTC().Format(time.RFC3339Nano) {
				return ErrProjectAssetVersionChanged
			}
			var historical model.AssetVersion
			if err := locked().Select("id").Where("id = ? AND asset_id = ? AND version < ? AND status = ?", newVersionID, asset.ID, confirmed.Version, model.AssetVersionStatusConfirmed).Take(&historical).Error; err != nil {
				return err
			}
		} else if confirmed.ID != newVersionID {
			return ErrProjectAssetVersionChanged
		}
		if ref.AssetVersionID == newVersionID {
			return nil
		}
		if ref.AssetVersionID != oldVersionID || shot.Status == "locked" || shot.Status == "approved" || shot.Status == "confirmed" || ref.Role == "output" {
			return ErrProjectAssetVersionChanged
		}
		var artifacts []model.ShotArtifact
		if err := locked().Select("id", "status", "selected").Where("project_id = ? AND unit_id = ? AND shot_id = ? AND revision_id = ?", projectID, shot.UnitID, shotID, revisionID).Order("id").Find(&artifacts).Error; err != nil {
			return err
		}
		for _, art := range artifacts {
			if art.Selected || art.Status == "queued" || art.Status == "running" || art.Status == "pending" || art.Status == "generating" {
				return ErrProjectAssetVersionChanged
			}
		}
		var duplicate int64
		if err := tx.Model(&model.ShotAssetReference{}).Where("shot_id = ? AND role = ? AND asset_version_id = ?", shotID, ref.Role, newVersionID).Count(&duplicate).Error; err != nil {
			return err
		}
		if duplicate != 0 {
			return ErrProjectAssetVersionChanged
		}
		result := tx.Model(&model.ShotAssetReference{}).Where("id = ? AND shot_id = ? AND asset_version_id = ?", refID, shotID, oldVersionID).UpdateColumn("asset_version_id", newVersionID)
		if result.Error != nil {
			if errors.Is(result.Error, gorm.ErrDuplicatedKey) {
				return ErrProjectAssetVersionChanged
			}
			return result.Error
		}
		if result.RowsAffected != 1 {
			return ErrProjectAssetVersionChanged
		}
		if err := tx.Model(&model.ShotArtifact{}).Where("project_id = ? AND unit_id = ? AND shot_id = ? AND revision_id = ? AND selected = ? AND status NOT IN ?", projectID, shot.UnitID, shotID, revisionID, false, []string{"failed", "stale"}).
			Updates(map[string]any{"status": "stale", "updated_at": now}).Error; err != nil {
			return err
		}
		if err := invalidateUnitWorkflowTx(tx, projectID, shot.UnitID, "storyboard", now); err != nil {
			return err
		}
		return tx.Model(&model.Project{}).Where("id = ? AND user_id = ?", projectID, userID).Updates(map[string]any{"revision": gorm.Expr("revision + 1"), "updated_at": now}).Error
	})
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return ErrProjectAssetVersionChanged
	}
	return err
}

// Compact, read-only view of a show's current shot and segment identities.
// Do not read scripts, generated prompts, task bodies or historical takes.
type AgentDramaShotLink struct {
	Speaker                                                            string
	HasDialogue                                                        bool
	EpisodeID, ShotID, SegmentID, SceneCastID                          string
	CastIDsJSON, LookCastIDsJSON, PropIDsJSON                          string
	ReferenceCastIDsJSON, AudioCastIDsJSON                             string
	VideoResourceID, VideoStatus, TailFrameResourceID, FinalResourceID string
	EpisodeRevision, SegmentRevision                                   int64
	EpisodeNumber, SegmentIndex, Position                              int
	Approved, Manual, FinalStale                                       bool
	ShotUpdated                                                        time.Time
}

func (r *Repository) AgentDramaShotLinks(userID, projectID, episodeID string, limit int) ([]AgentDramaShotLink, error) {
	q := r.db.Table("drama_shots AS sh").
		Select(`ep.id AS episode_id, ep.number AS episode_number, ep.revision AS episode_revision, ep.approved,
			ep.final_resource_id, ep.final_stale, sh.id AS shot_id, sh.position, sh.updated_at AS shot_updated,
			sh.scene_cast_id, sh.cast_ids_json, sh.look_cast_ids_json, sh.prop_ids_json, sh.segment_index,
			sh.speaker, (TRIM(COALESCE(sh.dialogue, '')) <> '') AS has_dialogue,
			seg.id AS segment_id, seg.revision AS segment_revision, seg.reference_cast_ids_json, seg.audio_cast_ids_json,
			seg.video_resource_id, seg.video_status, seg.tail_frame_resource_id,
			(COALESCE(seg.video_prompt_override, '') <> '' OR COALESCE(seg.reference_cast_ids_json, '') <> ''
			OR COALESCE(seg.audio_cast_ids_json, '') <> '') AS manual`).
		Joins("JOIN drama_episodes AS ep ON ep.project_id = sh.project_id AND ep.id = sh.episode_id").
		Joins("JOIN drama_productions AS p ON p.project_id = ep.project_id AND p.user_id = ?", userID).
		Joins("LEFT JOIN drama_segments AS seg ON seg.project_id = sh.project_id AND seg.episode_id = sh.episode_id AND seg.segment_index = sh.segment_index").
		Where("sh.project_id = ?", projectID)
	if episodeID != "" {
		q = q.Where("ep.id = ?", episodeID)
	}
	var links []AgentDramaShotLink
	err := q.Order("ep.number, ep.id, sh.segment_index, sh.position, sh.id").Limit(limit).Scan(&links).Error
	return links, err
}

// A recovered take may not be the newest attempt. Derive input evidence only
// from the current video or the current generation under the same revision.
func (r *Repository) AgentDramaDependencies(userID, projectID, episodeID, castID string, limit int) ([]model.DramaDependencySnapshot, error) {
	q := r.db.Table("drama_dependency_snapshots AS d").
		Select("d.segment_id, d.shot_id, d.task_id, d.kind, d.resource_id, d.input_revision, d.revision").
		Joins("JOIN drama_segments AS seg ON seg.id = d.segment_id AND seg.episode_id = d.episode_id AND seg.project_id = d.project_id").
		Where("d.user_id = ? AND d.project_id = ?", userID, projectID).
		Where("(d.kind IN ('first_frame','shot') OR (d.cast_id = ? AND d.kind IN ('asset','image','audio')))", castID).
		Where(`(EXISTS (SELECT 1 FROM drama_takes AS t WHERE t.project_id = d.project_id AND t.owner_id = seg.id
			AND t.task_id = d.task_id AND t.resource_id = seg.video_resource_id AND t.kind = 'video' AND t.resource_id <> '')
			OR EXISTS (SELECT 1 FROM drama_jobs AS j WHERE j.project_id = d.project_id AND j.episode_id = d.episode_id
			AND j.shot_id = seg.id AND j.task_id = d.task_id AND j.kind = ? AND j.status = ? AND d.revision = seg.revision))`,
			model.DramaJobSegmentVideo, model.DramaJobRunning)
	if episodeID != "" {
		q = q.Where("d.episode_id = ?", episodeID)
	}
	var rows []model.DramaDependencySnapshot
	err := q.Order("d.segment_id,d.task_id,d.position,d.id").Limit(limit).Scan(&rows).Error
	return rows, err
}

type AgentProductionResourceLink struct {
	StepID, ShotID, UnitID, TaskID, Status, ResourceID string
}

// A reference by resource ID only proves that the task used this file. It
// cannot establish visual consistency or the identity of a different SKU.
func (r *Repository) AgentProductionResourceLinks(userID, productionID, resourceID string, limit int) ([]AgentProductionResourceLink, error) {
	var rows []AgentProductionResourceLink
	// One approved batch can create many native jobs. Their transactional
	// order bindings are authoritative, but only for the exact order still
	// attached to this task. Prefer the business receipt if both exist.
	err := r.db.Table("agent_production_bindings AS b").
		Select("b.step_id, b.shot_id,b.unit_id,b.task_id,t.status, output.id AS resource_id").
		Joins("JOIN tasks AS t ON t.id = b.task_id AND t.user_id = b.user_id").
		Joins("JOIN task_resource_references AS src ON src.task_id = t.id AND src.role = ? AND src.resource_id = ?", model.TaskResourceInput, resourceID).
		Joins("JOIN resources AS original ON original.id = src.resource_id AND original.user_id = b.user_id AND original.status = ?", model.ResourceStatusReady).
		Joins("LEFT JOIN task_resource_references AS dst ON dst.task_id = t.id AND dst.role = ?", model.TaskResourceResult).
		Joins("LEFT JOIN resources AS output ON output.user_id = t.user_id AND output.id = dst.resource_id AND output.status = ?", model.ResourceStatusReady).
		Where("b.user_id = ? AND b.production_id = ?", userID, productionID).
		Where(`((b.domain NOT IN ('budget','control') AND (b.order_id = '' OR b.order_id = t.billing_order_id))
			OR (b.domain = 'budget' AND b.action IN ('debit','allocation') AND b.order_id <> ''
			AND b.order_id = t.billing_order_id AND NOT EXISTS (
				SELECT 1 FROM agent_production_bindings AS business
				WHERE business.user_id = b.user_id AND business.production_id = b.production_id
				AND business.task_id = b.task_id AND business.domain NOT IN ('budget','control')
				AND (business.order_id = '' OR business.order_id = b.order_id))))`).
		Order("b.id, dst.resource_id").Limit(limit).Scan(&rows).Error
	return rows, err
}
