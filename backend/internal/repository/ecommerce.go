package repository

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
)

// Recover the durable receipt even if the browser left before saving the task ID.
// Direction tasks are always created after their project, so the created_at lower
// bound lets the database skip the owner's older tasks before matching input_json.
func (r *Repository) EcommerceDirectionsTask(userID, projectID string, since time.Time) (*model.Task, error) {
	var tasks []model.Task
	query := r.db.Where("user_id = ? AND type = ?", userID, "canvas_text")
	if !since.IsZero() {
		query = query.Where("created_at >= ?", since.Add(-time.Minute))
	}
	if err := query.Where("input_json LIKE ? AND input_json LIKE ?", `%"stage":"creative-directions"%`, `%"ecommerceProjectId":"`+projectID+`"%`).Order("created_at desc, id desc").Limit(10).Find(&tasks).Error; err != nil {
		return nil, err
	}
	for _, task := range tasks {
		var input struct {
			Metadata struct {
				ProjectID string `json:"ecommerceProjectId"`
				Stage     string `json:"stage"`
				Source    string `json:"source"`
			} `json:"metadata"`
		}
		if json.Unmarshal([]byte(task.InputJSON), &input) == nil && input.Metadata.ProjectID == projectID && input.Metadata.Stage == "creative-directions" && input.Metadata.Source == "ecommerce-agent" {
			return &task, nil
		}
	}
	return nil, gorm.ErrRecordNotFound
}

var ErrEcommerceProjectSelectionChanged = errors.New("ecommerce project selection changed")

func (r *Repository) CreateEcommerceProject(project *model.EcommerceProject) error {
	return r.db.Create(project).Error
}

func (r *Repository) EcommerceProject(userID, id string) (*model.EcommerceProject, error) {
	var project model.EcommerceProject
	if err := r.db.Omit("MCPScriptJSON").Where("user_id = ? AND id = ?", userID, id).First(&project).Error; err != nil {
		return nil, err
	}
	return &project, nil
}

// Search only the current product and its variants. A broken historical draft
// may still match the project name and must not prevent searching other rows.
func (r *Repository) ecommerceProjectFilter(userID, keyword string) *gorm.DB {
	query := r.db.Model(&model.EcommerceProject{}).Where("user_id = ?", userID)
	if keyword == "" {
		return query
	}
	if r.Dialect() == "postgres" {
		return query.Where(`(strpos(lower(name), lower(?)) > 0 OR EXISTS (
			SELECT 1 FROM (SELECT CASE WHEN pg_input_is_valid(draft_json, 'jsonb') THEN draft_json::jsonb END AS doc) AS draft
			WHERE strpos(lower(doc->>'productName'), lower(?)) > 0
				OR strpos(lower(doc->>'productCode'), lower(?)) > 0
				OR EXISTS (
					SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(doc->'skus') = 'array' THEN doc->'skus' ELSE '[]'::jsonb END) AS sku
					WHERE strpos(lower(sku->>'name'), lower(?)) > 0 OR strpos(lower(sku->>'skuCode'), lower(?)) > 0
				)
		))`, keyword, keyword, keyword, keyword, keyword)
	}
	return query.Where(`(instr(lower(name), lower(?)) > 0 OR CASE WHEN json_valid(draft_json) THEN
		instr(lower(json_extract(draft_json, '$.productName')), lower(?)) > 0
		OR instr(lower(json_extract(draft_json, '$.productCode')), lower(?)) > 0
		OR EXISTS (
			SELECT 1 FROM json_each(draft_json, '$.skus') AS sku WHERE CASE WHEN sku.type = 'object' THEN
				instr(lower(json_extract(sku.value, '$.name')), lower(?)) > 0
				OR instr(lower(json_extract(sku.value, '$.skuCode')), lower(?)) > 0
			END
		)
	END)`, keyword, keyword, keyword, keyword, keyword)
}

func (r *Repository) EcommerceProjectPage(userID string, page, pageSize int, keyword string) ([]model.EcommerceProject, int64, error) {
	projects := make([]model.EcommerceProject, 0)
	var total int64
	query := r.ecommerceProjectFilter(userID, keyword).Session(&gorm.Session{})
	if err := query.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	err := query.Omit("MCPScriptJSON").Order("updated_at desc, id desc").Limit(pageSize).Offset((page - 1) * pageSize).Find(&projects).Error
	return projects, total, err
}

func (r *Repository) EcommerceMCPScript(userID, projectID string) (string, error) {
	var project model.EcommerceProject
	err := r.db.Select("mcp_script_json").Where("user_id = ? AND id = ?", userID, projectID).Take(&project).Error
	return project.MCPScriptJSON, err
}

// This snapshot has an independent compare-and-swap so sharing doesn't change
// project order, invalidate a quote, or conflict with an autosave of the draft.
func (r *Repository) ReplaceEcommerceMCPScript(userID, projectID, before, after string) error {
	result := r.db.Model(&model.EcommerceProject{}).Where("user_id = ? AND id = ? AND mcp_script_json = ?", userID, projectID, before).UpdateColumn("mcp_script_json", after)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrEcommerceRoundConflict
	}
	return nil
}

func (r *Repository) MCPEcommerceProjects(userID string, page, limit int) ([]model.EcommerceProject, error) {
	var rows []model.EcommerceProject
	err := r.db.Select("id", "name", "status", "revision", "updated_at").Where("user_id = ?", userID).
		Order("updated_at DESC, id DESC").Offset((page - 1) * limit).Limit(limit + 1).Find(&rows).Error
	return rows, err
}

func (r *Repository) MCPEcommerceResults(userID, projectID string, kinds []string, page, limit int) ([]model.Task, error) {
	var rows []model.Task
	err := r.db.Select("id", "type", "result_json", "updated_at").Where("user_id = ? AND project_id = ? AND status = ? AND type IN ?", userID, projectID, model.TaskStatusSucceeded, kinds).
		Order("created_at DESC, id DESC").Offset((page - 1) * limit).Limit(limit + 1).Find(&rows).Error
	return rows, err
}

// EcommerceTask keeps generation payloads and results out of list and ownership checks.
type EcommerceTask struct {
	ID, Type, ProjectID string
	Status              model.TaskStatus
}

// SQLite 在缺少统计信息时可能按 user_id 扫完整个账号。给优化器提示，优先按给定主键查找，仍逐项校验归属。
func (r *Repository) ecommerceOwnedIDs(userID string, ids []string) *gorm.DB {
	query := r.db.Where("id IN ?", ids)
	if r.db.Dialector.Name() == "sqlite" {
		return query.Where("likely(user_id = ?)", userID)
	}
	return query.Where("user_id = ?", userID)
}

func (r *Repository) EcommerceTasks(userID string, ids []string) (map[string]EcommerceTask, error) {
	tasks := make(map[string]EcommerceTask, len(ids))
	// Keep each query under SQLite's parameter limit even for large version histories.
	for batch := range slices.Chunk(ids, 500) {
		var rows []EcommerceTask
		err := r.ecommerceOwnedIDs(userID, batch).Model(&model.Task{}).Select("id, type, project_id, status").Find(&rows).Error
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			tasks[row.ID] = row
		}
	}
	return tasks, nil
}

// EcommerceDownloadResources fetches metadata only. OpenResource rechecks each file when streaming it.
func (r *Repository) EcommerceDownloadResources(userID string, ids []string) (map[string]*model.Resource, error) {
	var rows []model.Resource
	err := r.ecommerceOwnedIDs(userID, ids).Select("id, kind, status, size, object_key, mime_type").Find(&rows).Error
	if err != nil {
		return nil, err
	}
	images := make(map[string]*model.Resource, len(rows))
	for i := range rows {
		images[rows[i].ID] = &rows[i]
	}
	return images, nil
}

// DeleteEcommerceProjects removes only the owner's project records. Referenced
// resources and generation tasks have their own lifecycles and remain intact.
func (r *Repository) DeleteEcommerceProjects(userID string, ids []string, all bool, expectedTotal int64) (int64, error) {
	var deleted int64
	err := r.db.Transaction(func(tx *gorm.DB) error {
		query := tx.Model(&model.EcommerceProject{}).Where("user_id = ?", userID)
		if !all {
			query = query.Where("id IN ?", ids)
		}
		var matchedIDs []string
		if err := query.Order("id").Clauses(clause.Locking{Strength: "UPDATE"}).Pluck("id", &matchedIDs).Error; err != nil {
			return err
		}
		if int64(len(matchedIDs)) != expectedTotal {
			return ErrEcommerceProjectSelectionChanged
		}
		owner := New(tx)
		inUse, err := owner.EcommerceQueueProjectsInUse(userID, matchedIDs, all)
		if err != nil {
			return err
		}
		if inUse {
			return ErrEcommerceProjectInBatch
		}
		if err := owner.releaseEcommerceProjectLinks(userID, matchedIDs); err != nil {
			return err
		}
		result := tx.Where("user_id = ? AND id IN ?", userID, matchedIDs).Delete(&model.EcommerceProject{})
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != expectedTotal {
			return ErrEcommerceProjectSelectionChanged
		}
		// Rounds belong to the deleted projects only; tasks and resources keep
		// their own lifecycle and are never touched here.
		if err := tx.Where("user_id = ? AND project_id IN ?", userID, matchedIDs).Delete(&model.EcommerceRound{}).Error; err != nil {
			return err
		}
		deleted = result.RowsAffected
		return nil
	})
	return deleted, err
}
func sameEcommerceDraft(a, b *model.EcommerceProject) bool {
	return a.Name == b.Name && a.Status == b.Status && a.DraftJSON == b.DraftJSON && a.PlanJSON == b.PlanJSON
}

func (r *Repository) SaveEcommerceProject(project *model.EcommerceProject, expectedRevision int64) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		stored, err := lockEcommerceProject(tx, project.UserID, project.ID)
		if err != nil {
			return err
		}
		if stored.Revision != expectedRevision {
			return ErrEcommerceRoundConflict
		}
		if sameEcommerceDraft(project, stored) {
			*project = *stored
			return nil
		}
		if stored.ActiveRoundID != "" {
			// An older client can still send inline history. Split it into round
			// rows (deduplicated) instead of writing it back onto the project row.
			var plan model.EcommercePlan
			if json.Unmarshal([]byte(project.PlanJSON), &plan) == nil && len(plan.PreviousImages) > 0 {
				legacy := *project
				if _, err := convertEcommerceLegacyRounds(tx, &legacy); err != nil {
					return err
				}
				project.PlanJSON = legacy.PlanJSON
			}
			project.ActiveRoundID = stored.ActiveRoundID
		}
		result := tx.Model(&model.EcommerceProject{}).
			Where("id = ? AND user_id = ? AND revision = ?", project.ID, project.UserID, expectedRevision).
			Updates(map[string]any{"name": project.Name, "status": project.Status, "draft_json": project.DraftJSON, "plan_json": project.PlanJSON, "revision": expectedRevision + 1})
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return ErrEcommerceRoundConflict
		}
		project.Revision = expectedRevision + 1
		return nil
	})
}

// ErrEcommerceRoundConflict reports a stale revision, a stale active round, or
// an edited history image whose version changed. Callers must reload and retry
// explicitly; nothing is overwritten silently.
var ErrEcommerceRoundConflict = errors.New("ecommerce round conflict")

type EcommerceRoundsSaveOptions struct {
	RoundMode     bool
	AdvanceRound  bool
	ActiveRoundID string
}

// SaveEcommerceProjectRounds stores the bounded active draft/plan. In round
// mode it first converts legacy inline history, then optionally archives the
// current active round and allocates the next active round. All of this happens
// in one transaction guarded by the project revision.
func (r *Repository) SaveEcommerceProjectRounds(project *model.EcommerceProject, expectedRevision int64, opts EcommerceRoundsSaveOptions) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		stored, err := lockEcommerceProject(tx, project.UserID, project.ID)
		if err != nil {
			return err
		}
		if stored.Revision != expectedRevision {
			return ErrEcommerceRoundConflict
		}
		// Conversion can allocate a round and strip inline history in memory.
		// Compare against the persisted row, not the converted copy.
		original := *stored
		activeID := stored.ActiveRoundID
		if opts.RoundMode {
			if _, err := convertEcommerceLegacyRounds(tx, stored); err != nil {
				return err
			}
			activeID = stored.ActiveRoundID
			if opts.ActiveRoundID != "" && activeID != "" && opts.ActiveRoundID != activeID {
				return ErrEcommerceRoundConflict
			}
			if opts.AdvanceRound {
				if hasEcommercePlanImages(stored.PlanJSON) {
					archived, err := archiveEcommerceRound(tx, stored.UserID, stored.ID, activeID, stored.DraftJSON, stored.PlanJSON)
					if err != nil {
						return err
					}
					if archived {
						activeID = kernel.NewID()
					}
				}
			}
			if activeID == "" {
				activeID = kernel.NewID()
			}
			project.ActiveRoundID = activeID
		}
		// Reopening video creation must not invalidate the frozen project revision.
		if !opts.AdvanceRound && activeID == original.ActiveRoundID && stored.PlanJSON == original.PlanJSON && sameEcommerceDraft(project, &original) {
			*project = *stored
			return nil
		}
		updates := map[string]any{"name": project.Name, "status": project.Status, "draft_json": project.DraftJSON, "plan_json": project.PlanJSON, "revision": expectedRevision + 1}
		if opts.RoundMode {
			updates["active_round_id"] = project.ActiveRoundID
		}
		result := tx.Model(&model.EcommerceProject{}).
			Where("id = ? AND user_id = ? AND revision = ?", project.ID, project.UserID, expectedRevision).
			Updates(updates)
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return ErrEcommerceRoundConflict
		}
		project.Revision = expectedRevision + 1
		return nil
	})
}

// ConvertEcommerceProjectRounds is the explicit, idempotent legacy conversion.
// It bumps the revision so an old client holding the pre-conversion plan cannot
// write the whole history back afterwards.
func (r *Repository) ConvertEcommerceProjectRounds(userID, projectID string, expectedRevision int64) (*model.EcommerceProject, int, error) {
	created := 0
	err := r.db.Transaction(func(tx *gorm.DB) error {
		stored, err := lockEcommerceProject(tx, userID, projectID)
		if err != nil {
			return err
		}
		if stored.Revision != expectedRevision {
			return ErrEcommerceRoundConflict
		}
		var before model.EcommercePlan
		hadPrevious := json.Unmarshal([]byte(stored.PlanJSON), &before) == nil && len(before.PreviousImages) > 0
		alreadyConverted := stored.ActiveRoundID != ""
		created, err = convertEcommerceLegacyRounds(tx, stored)
		if err != nil {
			return err
		}
		if !hadPrevious && alreadyConverted {
			return nil
		}
		if stored.ActiveRoundID == "" {
			stored.ActiveRoundID = kernel.NewID()
		}
		if err := tx.Model(&model.EcommerceProject{}).
			Where("id = ? AND user_id = ? AND revision = ?", stored.ID, stored.UserID, stored.Revision).
			Updates(map[string]any{"plan_json": stored.PlanJSON, "active_round_id": stored.ActiveRoundID, "revision": stored.Revision + 1}).Error; err != nil {
			return err
		}
		stored.Revision++
		return nil
	})
	if err != nil {
		return nil, 0, err
	}
	project, err := r.EcommerceProject(userID, projectID)
	if err != nil {
		return nil, 0, err
	}
	return project, created, nil
}

func lockEcommerceProject(tx *gorm.DB, userID, projectID string) (*model.EcommerceProject, error) {
	var stored model.EcommerceProject
	query := tx
	if tx.Dialector.Name() == "postgres" {
		query = query.Clauses(clause.Locking{Strength: "UPDATE"})
	}
	if err := query.Where("user_id = ? AND id = ?", userID, projectID).First(&stored).Error; err != nil {
		return nil, err
	}
	return &stored, nil
}

func hasEcommercePlanImages(planJSON string) bool {
	var plan model.EcommercePlan
	if json.Unmarshal([]byte(planJSON), &plan) != nil {
		return false
	}
	return len(plan.Images) > 0
}

// convertEcommerceLegacyRounds moves inline previousImages into round rows,
// grouped by their original draft snapshot. Repeated calls are no-ops because
// the stored plan no longer carries previousImages afterwards.
func convertEcommerceLegacyRounds(tx *gorm.DB, project *model.EcommerceProject) (int, error) {
	var plan model.EcommercePlan
	if json.Unmarshal([]byte(project.PlanJSON), &plan) != nil {
		plan = model.EcommercePlan{}
	}
	if len(plan.PreviousImages) == 0 {
		if project.ActiveRoundID == "" {
			project.ActiveRoundID = kernel.NewID()
		}
		return 0, nil
	}
	type group struct {
		draft  string
		images []model.EcommercePlanTask
	}
	// Only adjacent images sharing a draft form one round. Grouping by draft
	// globally would merge a later round back into an earlier one whenever the
	// same product draft reappears, losing the chronological round boundaries.
	groups := make([]group, 0, 4)
	for _, image := range plan.PreviousImages {
		draftJSON := "{}"
		if len(image.SourceDraft) > 0 && json.Valid(image.SourceDraft) {
			draftJSON = string(image.SourceDraft)
		}
		image.RoundID = ""
		if len(groups) == 0 || groups[len(groups)-1].draft != draftJSON {
			groups = append(groups, group{draft: draftJSON})
		}
		groups[len(groups)-1].images = append(groups[len(groups)-1].images, image)
	}
	var existingRounds []model.EcommerceRound
	if err := tx.Model(&model.EcommerceRound{}).Where("project_id = ?", project.ID).Select("plan_json").Find(&existingRounds).Error; err != nil {
		return 0, err
	}
	archivedTasks := make(map[string]struct{})
	for _, round := range existingRounds {
		var archived model.EcommercePlan
		if json.Unmarshal([]byte(round.PlanJSON), &archived) != nil {
			continue
		}
		for _, image := range archived.Images {
			if image.TaskID != "" {
				archivedTasks[image.TaskID] = struct{}{}
			}
		}
	}
	var maxOrdinal int
	if err := tx.Model(&model.EcommerceRound{}).Where("project_id = ?", project.ID).Select("COALESCE(MAX(ordinal), 0)").Scan(&maxOrdinal).Error; err != nil {
		return 0, err
	}
	created := 0
	ordinal := maxOrdinal
	for _, item := range groups {
		// A legacy client can replay the same artwork with a new draft snapshot
		// stamped on it (and with locally edited/removed images). Tasks are unique
		// per generated artwork, so any overlap means this group was already
		// archived; re-inserting it would duplicate or resurrect edited history.
		replayed := false
		for _, image := range item.images {
			if _, ok := archivedTasks[image.TaskID]; ok && image.TaskID != "" {
				replayed = true
				break
			}
		}
		if replayed {
			continue
		}
		dedup := ecommerceRoundKey(item.draft, item.images)
		var existing int64
		if err := tx.Model(&model.EcommerceRound{}).Where("project_id = ? AND dedup_key = ?", project.ID, dedup).Count(&existing).Error; err != nil {
			return 0, err
		}
		if existing > 0 {
			continue
		}
		ordinal++
		roundPlan, err := json.Marshal(model.EcommercePlan{Images: item.images})
		if err != nil {
			return 0, err
		}
		round := model.EcommerceRound{
			ID:         kernel.NewID(),
			UserID:     project.UserID,
			ProjectID:  project.ID,
			Ordinal:    ordinal,
			DedupKey:   dedup,
			DraftJSON:  item.draft,
			PlanJSON:   string(roundPlan),
			ImageCount: len(item.images),
			Version:    1,
		}
		if err := tx.Create(&round).Error; err != nil {
			return 0, err
		}
		for _, image := range item.images {
			if image.TaskID != "" {
				archivedTasks[image.TaskID] = struct{}{}
			}
		}
		created++
	}
	plan.PreviousImages = nil
	raw, err := json.Marshal(plan)
	if err != nil {
		return 0, err
	}
	project.PlanJSON = string(raw)
	if project.ActiveRoundID == "" {
		project.ActiveRoundID = kernel.NewID()
	}
	return created, nil
}

// archiveEcommerceRound snapshots the stored active plan as one round. The
// dedup key makes retries idempotent even if the caller's revision handling
// failed and the same round is archived twice.
func archiveEcommerceRound(tx *gorm.DB, userID, projectID, activeID, draftJSON, planJSON string) (bool, error) {
	var plan model.EcommercePlan
	if json.Unmarshal([]byte(planJSON), &plan) != nil {
		return false, nil
	}
	// Only admitted tasks become history, matching the client archive rule;
	// pending sketches are discarded when the round advances.
	admitted := make([]model.EcommercePlanTask, 0, len(plan.Images))
	for _, image := range plan.Images {
		if image.TaskID == "" {
			continue
		}
		image.RoundID = ""
		admitted = append(admitted, image)
	}
	if len(admitted) == 0 {
		return false, nil
	}
	plan.Images = admitted
	draft := "{}"
	if json.Valid([]byte(draftJSON)) {
		draft = draftJSON
	}
	// Reuse the lifetime ID that batch items and approvals already reference.
	// The same adopted image may intentionally appear in two different rounds.
	if activeID == "" {
		return false, ErrEcommerceRoundConflict
	}
	fingerprint := sha256.Sum256([]byte(activeID + "\x00" + ecommerceRoundKey(draft, plan.Images)))
	dedup := hex.EncodeToString(fingerprint[:])
	var existing int64
	if err := tx.Model(&model.EcommerceRound{}).Where("project_id = ? AND dedup_key = ?", projectID, dedup).Count(&existing).Error; err != nil {
		return false, err
	}
	if existing > 0 {
		return true, nil
	}
	var maxOrdinal int
	if err := tx.Model(&model.EcommerceRound{}).Where("project_id = ?", projectID).Select("COALESCE(MAX(ordinal), 0)").Scan(&maxOrdinal).Error; err != nil {
		return false, err
	}
	plan.PreviousImages = nil
	roundPlan, err := json.Marshal(plan)
	if err != nil {
		return false, err
	}
	round := model.EcommerceRound{
		ID:         activeID,
		UserID:     userID,
		ProjectID:  projectID,
		Ordinal:    maxOrdinal + 1,
		DedupKey:   dedup,
		DraftJSON:  draft,
		PlanJSON:   string(roundPlan),
		ImageCount: len(plan.Images),
		Version:    1,
	}
	return true, tx.Create(&round).Error
}

func ecommerceRoundKey(draftJSON string, images []model.EcommercePlanTask) string {
	if !json.Valid([]byte(draftJSON)) {
		draftJSON = "{}"
	}
	payload, err := json.Marshal(struct {
		Draft  json.RawMessage           `json:"draft"`
		Images []model.EcommercePlanTask `json:"images"`
	}{Draft: json.RawMessage(draftJSON), Images: images})
	if err != nil {
		payload = []byte(draftJSON)
	}
	sum := sha256.Sum256(payload)
	return hex.EncodeToString(sum[:])
}

func (r *Repository) EcommerceRoundPage(userID, projectID string, limit, before int) ([]model.EcommerceRound, int64, error) {
	rounds := make([]model.EcommerceRound, 0)
	var total int64
	if err := r.db.Model(&model.EcommerceRound{}).Where("user_id = ? AND project_id = ?", userID, projectID).Count(&total).Error; err != nil {
		return nil, 0, err
	}
	query := r.db.Where("user_id = ? AND project_id = ?", userID, projectID)
	if before > 0 {
		query = query.Where("ordinal < ?", before)
	}
	err := query.Order("ordinal desc").Limit(limit).Find(&rounds).Error
	return rounds, total, err
}

func (r *Repository) EcommerceRound(userID, projectID, roundID string) (*model.EcommerceRound, error) {
	var round model.EcommerceRound
	if err := r.db.Where("user_id = ? AND project_id = ? AND id = ?", userID, projectID, roundID).First(&round).Error; err != nil {
		return nil, err
	}
	return &round, nil
}

// ResolveEcommerceRoundID requires the exact image/attempt binding. A v8
// active ID that disappeared at archive time can only be resolved from a
// persisted receipt belonging to this user, slot and task in the same lifetime.
func (r *Repository) ResolveEcommerceRoundID(userID, projectID, roundID, imageID, taskID string) (string, error) {
	if userID == "" || projectID == "" || imageID == "" || taskID == "" {
		return "", gorm.ErrRecordNotFound
	}
	matches := func(raw string) bool {
		var plan model.EcommercePlan
		if json.Unmarshal([]byte(raw), &plan) != nil {
			return false
		}
		hits := 0
		for _, image := range plan.Images {
			if image.ID == imageID && (image.TaskID == taskID || slices.ContainsFunc(image.Versions, func(v model.EcommerceImageVersion) bool { return v.ID == taskID && v.TaskID == taskID })) {
				hits++
			}
		}
		return hits == 1
	}
	var project model.EcommerceProject
	if err := r.db.Select("active_round_id", "plan_json").Where("user_id = ? AND id = ?", userID, projectID).Take(&project).Error; err != nil {
		return "", err
	}
	if roundID == "" || roundID == project.ActiveRoundID {
		if matches(project.PlanJSON) {
			return project.ActiveRoundID, nil
		}
		return "", gorm.ErrRecordNotFound
	}
	var exact model.EcommerceRound
	rounds := func() *gorm.DB {
		return r.db.Model(&model.EcommerceRound{}).Where("user_id = ? AND project_id = ?", userID, projectID)
	}
	if err := rounds().Select("id", "plan_json").Where("id = ?", roundID).Limit(1).Find(&exact).Error; err != nil {
		return "", err
	}
	if exact.ID != "" {
		if !matches(exact.PlanJSON) {
			return "", gorm.ErrRecordNotFound
		}
		return exact.ID, nil
	}

	// Bound the search by the archived timeline, rather than accepting an
	// arbitrary obsolete ID or guessing from the currently adopted task.
	var batch model.EcommerceBatchItem
	identity := "user_id = ? AND project_id = ? AND round_id = ? AND image_id = ?"
	if err := r.db.Select("created_at").Where(identity, userID, projectID, roundID, imageID).Where("task_id = ?", taskID).Order("created_at").Limit(1).Find(&batch).Error; err != nil {
		return "", err
	}
	when := batch.CreatedAt
	if when.IsZero() {
		var review model.EcommerceQualityReview
		if err := r.db.Select("created_at").Where(identity, userID, projectID, roundID, imageID).Where("source_task_id = ? AND was_active = ?", taskID, true).Order("created_at").Limit(1).Find(&review).Error; err != nil {
			return "", err
		}
		when = review.CreatedAt
	}
	if when.IsZero() {
		return "", gorm.ErrRecordNotFound
	}
	var candidate model.EcommerceRound
	if err := rounds().Select("id", "ordinal", "created_at", "plan_json").Where("created_at >= ?", when).Order("ordinal").Take(&candidate).Error; err != nil {
		return "", err
	}
	if !candidate.CreatedAt.After(when) || !matches(candidate.PlanJSON) {
		return "", gorm.ErrRecordNotFound
	}
	if candidate.Ordinal > 1 {
		var previous model.EcommerceRound
		if err := rounds().Select("created_at").Where("ordinal = ?", candidate.Ordinal-1).Take(&previous).Error; err != nil {
			return "", err
		}
		if previous.CreatedAt.IsZero() || !previous.CreatedAt.Before(when) {
			return "", gorm.ErrRecordNotFound
		}
	}
	return candidate.ID, nil
}

// Legacy untagged image tasks may still be attached on receipt recovery.
// If any already belongs to history, only the explicit reuse flow may bind it
// again. Read one bounded page at a time and never load binary task outputs.
func (r *Repository) EcommerceArchivedTasksUsed(userID, projectID, exceptRound string, ids map[string]bool) (bool, error) {
	if len(ids) == 0 {
		return false, nil
	}
	before := 0
	for {
		var list []model.EcommerceRound
		q := r.db.Select("ordinal", "plan_json").Where("user_id = ? AND project_id = ? AND id <> ?", userID, projectID, exceptRound)
		if before != 0 {
			q = q.Where("ordinal < ?", before)
		}
		if err := q.Order("ordinal DESC").Limit(20).Find(&list).Error; err != nil {
			return false, err
		}
		for _, row := range list {
			var plan model.EcommercePlan
			if err := json.Unmarshal([]byte(row.PlanJSON), &plan); err != nil {
				return false, err
			}
			for _, image := range plan.Images {
				if ids[image.TaskID] || slices.ContainsFunc(image.Versions, func(v model.EcommerceImageVersion) bool { return ids[v.TaskID] }) {
					return true, nil
				}
			}
			before = row.Ordinal
		}
		if len(list) < 20 {
			return false, nil
		}
	}
}

func (r *Repository) EcommerceRoundCount(userID, projectID string) (int64, error) {
	total, _, err := r.EcommerceRoundStats(userID, projectID)
	return total, err
}

func (r *Repository) EcommerceRoundStats(userID, projectID string) (int64, int64, error) {
	var count, images int64
	err := r.db.Model(&model.EcommerceRound{}).
		Where("user_id = ? AND project_id = ?", userID, projectID).
		Select("COUNT(*), COALESCE(SUM(image_count), 0)").
		Row().Scan(&count, &images)
	return count, images, err
}

func (r *Repository) EcommerceRoundCounts(userID string, projectIDs []string) (map[string]int64, error) {
	var rows []struct {
		ProjectID string
		Total     int64
	}
	err := r.db.Model(&model.EcommerceRound{}).Select("project_id, COUNT(*) AS total").
		Where("user_id = ? AND project_id IN ?", userID, projectIDs).Group("project_id").Find(&rows).Error
	if err != nil {
		return nil, err
	}
	counts := make(map[string]int64, len(rows))
	for _, row := range rows {
		counts[row.ProjectID] = row.Total
	}
	return counts, nil
}

// Read at most the four newest round plans per project, newest image first.
func (r *Repository) EcommerceRoundCoverTaskIDs(userID string, projectIDs []string) (map[string][]string, error) {
	ids := make(map[string][]string)
	if len(projectIDs) == 0 {
		return ids, nil
	}
	query := r.db.Model(&model.EcommerceRound{}).Where("user_id = ?", userID)
	if len(projectIDs) == 1 {
		query = query.Where("project_id = ?", projectIDs[0]).Limit(4)
	} else {
		ranked := r.db.Model(&model.EcommerceRound{}).
			Select("id, ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY ordinal DESC) AS pos").
			Where("user_id = ? AND project_id IN ?", userID, projectIDs)
		query = query.Where("id IN (?)", r.db.Table("(?) AS ranked", ranked).Select("id").Where("pos <= 4"))
	}
	var rounds []model.EcommerceRound
	if err := query.Select("project_id, plan_json").Order("ordinal DESC").Find(&rounds).Error; err != nil {
		return nil, err
	}
	for _, round := range rounds {
		covers := ids[round.ProjectID]
		var plan model.EcommercePlan
		if len(covers) >= 4 || json.Unmarshal([]byte(round.PlanJSON), &plan) != nil {
			continue
		}
		for i := len(plan.Images) - 1; i >= 0 && len(covers) < 4; i-- {
			if id := plan.Images[i].TaskID; id != "" {
				covers = append(covers, id)
			}
		}
		ids[round.ProjectID] = covers
	}
	return ids, nil
}

type EcommerceRoundImageUpdate struct {
	ExpectedVersion int64
	Image           *model.EcommercePlanTask
	Remove          bool
}

// UpdateEcommerceRoundImage edits exactly one image of one archived round.
// Identical content is an idempotent success; otherwise the round version must
// match. Removing a missing image is also an idempotent success.
func (r *Repository) UpdateEcommerceRoundImage(userID, projectID, roundID, imageID string, update EcommerceRoundImageUpdate) (*model.EcommerceRound, bool, error) {
	var result model.EcommerceRound
	changed := false
	err := r.db.Transaction(func(tx *gorm.DB) error {
		query := tx
		if tx.Dialector.Name() == "postgres" {
			query = query.Clauses(clause.Locking{Strength: "UPDATE"})
		}
		if err := query.Where("user_id = ? AND project_id = ? AND id = ?", userID, projectID, roundID).First(&result).Error; err != nil {
			return err
		}
		var plan model.EcommercePlan
		if err := json.Unmarshal([]byte(result.PlanJSON), &plan); err != nil {
			return err
		}
		next := plan
		next.Images = append([]model.EcommercePlanTask{}, plan.Images...)
		found := false
		for i := range next.Images {
			if next.Images[i].ID != imageID {
				continue
			}
			found = true
			if update.Remove {
				next.Images = append(next.Images[:i], next.Images[i+1:]...)
			} else {
				image := *update.Image
				image.ID = imageID
				image.RoundID = ""
				next.Images[i] = image
			}
			break
		}
		if update.Remove && !found {
			return nil
		}
		if !update.Remove && !found {
			return gorm.ErrRecordNotFound
		}
		currentJSON, _ := json.Marshal(plan.Images)
		nextJSON, _ := json.Marshal(next.Images)
		if string(currentJSON) == string(nextJSON) {
			// The retried edit already landed (or the image was already gone);
			// report success without another write or version bump.
			return nil
		}
		if result.Version != update.ExpectedVersion {
			return ErrEcommerceRoundConflict
		}
		nextJSONFull, err := json.Marshal(next)
		if err != nil {
			return err
		}
		updated := tx.Model(&model.EcommerceRound{}).
			Where("user_id = ? AND project_id = ? AND id = ? AND version = ?", userID, projectID, roundID, update.ExpectedVersion).
			Updates(map[string]any{"plan_json": string(nextJSONFull), "image_count": len(next.Images), "version": update.ExpectedVersion + 1})
		if updated.Error != nil {
			return updated.Error
		}
		if updated.RowsAffected != 1 {
			return ErrEcommerceRoundConflict
		}
		result.PlanJSON = string(nextJSONFull)
		result.ImageCount = len(next.Images)
		result.Version = update.ExpectedVersion + 1
		changed = true
		return nil
	})
	if err != nil {
		return nil, false, err
	}
	return &result, changed, nil
}
