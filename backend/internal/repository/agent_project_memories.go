package repository

import (
	"errors"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"yingce/backend/internal/model"
)

const (
	agentProjectMemoryLimit   = 256
	agentProjectRevisionLimit = 100
)

// AgentMemoryResourcesForUserIDs resolves only objects referenced by owned
// ready resources. A missing/retired object invalidates that reference alone.
func (r *Repository) AgentMemoryResourcesForUserIDs(userID string, ids []string) (map[string]*model.Resource, error) {
	if strings.TrimSpace(userID) == "" || len(ids) > 2*agentProjectMemoryLimit {
		return nil, gorm.ErrInvalidData
	}
	resources := make(map[string]*model.Resource, len(ids))
	for chunk := range slices.Chunk(ids, 400) {
		rows, err := r.ResourcesForUserIDs(userID, chunk)
		if err != nil {
			return nil, err
		}
		var objectIDs []string
		objects := map[string]*model.ResourceObject{}
		for _, res := range rows {
			if res.UserID != userID || res.Status != model.ResourceStatusReady || res.ObjectID == "" {
				continue
			}
			if _, ok := objects[res.ObjectID]; !ok {
				objects[res.ObjectID] = nil
				objectIDs = append(objectIDs, res.ObjectID)
			}
		}
		bound, err := r.ResourceObjectsByIDs(objectIDs)
		if err != nil {
			return nil, err
		}
		for i := range bound {
			objects[bound[i].ID] = &bound[i]
		}
		for i := range rows {
			res := &rows[i]
			if res.UserID != userID || res.Status != model.ResourceStatusReady {
				continue
			}
			if res.ObjectID != "" {
				obj := objects[res.ObjectID]
				if obj == nil || applyResourceObject(res, obj) != nil {
					continue
				}
			}
			resources[res.ID] = res
		}
	}
	return resources, nil
}

func validAgentProjectScope(scope model.AgentProjectMemoryScope) bool {
	if strings.TrimSpace(scope.UserID) == "" || strings.TrimSpace(scope.ProjectID) == "" {
		return false
	}
	if _, isTeam := model.TeamIDFromContentKey(scope.UserID); isTeam {
		return false
	}
	if scope.OwnerKey != scope.UserID {
		if teamID, team := model.TeamIDFromContentKey(scope.OwnerKey); !team || strings.TrimSpace(teamID) == "" {
			return false
		}
	}
	switch scope.ProjectKind {
	case "canvas":
		return scope.CanvasID == "" || scope.CanvasID == scope.ProjectID
	case "project", "drama":
		return true
	}
	return false
}

// 显式绑定六个字段，不能用 GORM 结构体过滤器省略空画布和空分支。
func agentProjectMemoryRows(db *gorm.DB, scope model.AgentProjectMemoryScope) *gorm.DB {
	rows := db.Model(&model.AgentProjectMemory{})
	if !validAgentProjectScope(scope) {
		return rows.Where("1 = 0")
	}
	if teamID, team := model.TeamIDFromContentKey(scope.OwnerKey); team {
		member := New(db).activeTeamMemberships(scope.UserID).Select("1").Where("teams.id = ?", teamID)
		rows = rows.Where("EXISTS (?)", member)
	}
	return rows.Where("user_id = ? AND owner_key = ? AND project_kind = ? AND project_id = ? AND canvas_id = ? AND branch_id = ?",
		scope.UserID, scope.OwnerKey, scope.ProjectKind, scope.ProjectID, scope.CanvasID, scope.BranchID)
}

func (r *Repository) AgentProjectMemories(scope model.AgentProjectMemoryScope, subjects []string, limit int) ([]model.AgentProjectMemory, error) {
	return r.listAgentProjectMemories(scope, subjects, limit, false)
}

func (r *Repository) AgentProjectMemoryActive(scope model.AgentProjectMemoryScope, subjects []string, limit int) ([]model.AgentProjectMemory, error) {
	return r.listAgentProjectMemories(scope, subjects, limit, true)
}

func (r *Repository) listAgentProjectMemories(scope model.AgentProjectMemoryScope, subjects []string, limit int, confirmed bool) ([]model.AgentProjectMemory, error) {
	rows := []model.AgentProjectMemory{}
	if limit <= 0 {
		return rows, nil
	}
	if len(subjects) > agentProjectMemoryLimit {
		return nil, gorm.ErrInvalidData
	}
	q := agentProjectMemoryRows(r.db, scope)
	if confirmed {
		q = q.Where("state = ? AND confirmed_revision_id <> ''", "active")
	} else {
		q = q.Where("state <> ?", "deleted")
	}
	if len(subjects) != 0 {
		q = q.Where("subject_id IN ?", subjects)
	}
	err := q.Order("updated_at DESC, id DESC").Limit(min(limit, agentProjectMemoryLimit)).Find(&rows).Error
	return rows, err
}

func (r *Repository) AgentProjectMemory(scope model.AgentProjectMemoryScope, id string) (*model.AgentProjectMemory, error) {
	var row model.AgentProjectMemory
	if err := agentProjectMemoryRows(r.db, scope).Where("id = ?", id).Take(&row).Error; err != nil {
		return nil, err
	}
	return &row, nil
}

func (r *Repository) AgentProjectMemoryBySubject(scope model.AgentProjectMemoryScope, subjectKind, subjectID, facet string) (*model.AgentProjectMemory, error) {
	var row model.AgentProjectMemory
	q := agentProjectMemoryRows(r.db, scope).Where("subject_kind = ? AND subject_id = ? AND facet = ?", subjectKind, subjectID, facet)
	if err := q.Take(&row).Error; err != nil {
		return nil, err
	}
	return &row, nil
}

func (r *Repository) agentProjectRevisions(scope model.AgentProjectMemoryScope, id string) *gorm.DB {
	owner := agentProjectMemoryRows(r.db, scope).Select("id").Where("id = ?", id)
	return r.db.Model(&model.AgentProjectMemoryRevision{}).Where("memory_id IN (?)", owner)
}

func (r *Repository) AgentProjectMemoryRevisions(scope model.AgentProjectMemoryScope, id string, limit int) ([]model.AgentProjectMemoryRevision, error) {
	rows := []model.AgentProjectMemoryRevision{}
	if limit <= 0 {
		return rows, nil
	}
	err := r.agentProjectRevisions(scope, id).Order("sequence DESC").Limit(min(limit, agentProjectRevisionLimit)).Find(&rows).Error
	return rows, err
}

func (r *Repository) AgentProjectMemoryRevision(scope model.AgentProjectMemoryScope, id, revisionID string) (*model.AgentProjectMemoryRevision, error) {
	var row model.AgentProjectMemoryRevision
	if err := r.agentProjectRevisions(scope, id).Where("id = ?", revisionID).Take(&row).Error; err != nil {
		return nil, err
	}
	return &row, nil
}

func (r *Repository) AgentProjectMemoryOperation(scope model.AgentProjectMemoryScope, id, operationKey string) (*model.AgentProjectMemoryRevision, error) {
	var row model.AgentProjectMemoryRevision
	if err := r.agentProjectRevisions(scope, id).Where("operation_key = ?", operationKey).Take(&row).Error; err != nil {
		return nil, err
	}
	return &row, nil
}

func (r *Repository) AgentProjectMemoryVersions(scope model.AgentProjectMemoryScope, ids []string) ([]model.AgentProjectMemoryRevision, error) {
	rows := []model.AgentProjectMemoryRevision{}
	if len(ids) == 0 {
		return rows, nil
	}
	if len(ids) > agentProjectMemoryLimit {
		return nil, gorm.ErrInvalidData
	}
	owner := agentProjectMemoryRows(r.db, scope).Select("id").Where("state <> ?", "deleted")
	err := r.db.Where("id IN ? AND memory_id IN (?)", ids, owner).Find(&rows).Error
	return rows, err
}

func (r *Repository) AgentProjectMemoryLatest(scope model.AgentProjectMemoryScope, ids []string) ([]model.AgentProjectMemoryRevision, error) {
	rows := []model.AgentProjectMemoryRevision{}
	if len(ids) == 0 {
		return rows, nil
	}
	if len(ids) > agentProjectMemoryLimit {
		return nil, gorm.ErrInvalidData
	}
	heads := agentProjectMemoryRows(r.db, scope).Select("id, sequence").Where("id IN ? AND state <> ?", ids, "deleted")
	err := r.db.Where("(memory_id, sequence) IN (?)", heads).Find(&rows).Error
	return rows, err
}

// 在读取数量和 CAS 之前串行化同一操作人的写入。父记录的共享锁与删除事务互斥，
// 防止通过旧页面、迟到的模型结果或旧会话重放把已删除范围的内容写回来。
func lockAgentProjectMemoryScope(tx *gorm.DB, scope model.AgentProjectMemoryScope) error {
	switch tx.Dialector.Name() {
	case "postgres":
		if err := tx.Exec("SELECT pg_advisory_xact_lock(hashtext(?)::bigint)", "agent-memory:"+scope.UserID).Error; err != nil {
			return err
		}
	case "sqlite":
		if err := tx.Exec("UPDATE agent_project_memories SET sequence = sequence WHERE 1 = 0").Error; err != nil {
			return err
		}
	default:
		return gorm.ErrInvalidData
	}
	if teamID, team := model.TeamIDFromContentKey(scope.OwnerKey); team {
		repo := New(tx)
		if _, err := repo.LockTeam(teamID); err != nil {
			return err
		}
		if _, err := repo.TeamMembershipForUser(teamID, scope.UserID); err != nil {
			return err
		}
	}
	lock := clause.Locking{Strength: "SHARE"}
	canvasID, projectID := scope.CanvasID, scope.ProjectID
	if scope.ProjectKind == "canvas" {
		canvasID, projectID = scope.ProjectID, ""
	}
	if canvasID != "" {
		err := tx.Clauses(lock).Select("id").Where("id = ? AND user_id = ? AND COALESCE(project_id, '') = ?", canvasID, scope.OwnerKey, projectID).Take(&model.CanvasProject{}).Error
		if err != nil {
			return err
		}
	}
	if projectID != "" {
		if err := tx.Clauses(lock).Select("id").Where("id = ? AND user_id = ?", projectID, scope.OwnerKey).Take(&model.Project{}).Error; err != nil {
			return err
		}
	}
	if scope.BranchID != "" {
		return tx.Clauses(lock).Select("id").Where("user_id = ? AND "+cloudAgentConversationIdentity+" = ?", scope.UserID, scope.BranchID).Take(&model.CloudAgentExecution{}).Error
	}
	return nil
}

func (r *Repository) ApplyAgentProjectMemory(m *model.AgentProjectMemory, rev *model.AgentProjectMemoryRevision, expected int64) error {
	if m == nil || rev == nil || expected < 0 || !validAgentProjectScope(m.AgentProjectMemoryScope) ||
		m.ID == "" || m.SubjectKind == "" || m.SubjectID == "" || m.Facet == "" || m.State == "" ||
		rev.ID == "" || (rev.MemoryID != "" && rev.MemoryID != m.ID) || rev.Action == "" ||
		strings.TrimSpace(rev.OperationKey) == "" || strings.TrimSpace(rev.RequestHash) == "" ||
		!utf8.ValidString(rev.Value) || utf8.RuneCountInString(rev.Value) > 400 || len(rev.EvidenceJSON) > 4096 ||
		(rev.Action == "delete") != (m.State == "deleted") {
		return gorm.ErrInvalidData
	}
	next, change := *m, *rev
	err := r.db.Transaction(func(tx *gorm.DB) error {
		scope := next.AgentProjectMemoryScope
		if err := lockAgentProjectMemoryScope(tx, scope); err != nil {
			return err
		}
		var current model.AgentProjectMemory
		find := agentProjectMemoryRows(tx, scope).Where("subject_kind = ? AND subject_id = ? AND facet = ?", next.SubjectKind, next.SubjectID, next.Facet).Limit(1).Find(&current)
		if find.Error != nil {
			return find.Error
		}
		if find.RowsAffected > 0 {
			if expected > 0 && current.ID != next.ID {
				return ErrCreationConflict
			}
			// 新建重放可能已重新分配 ID。先按自然键找回原记录，再判断修订号。
			prior, err := New(tx).AgentProjectMemoryOperation(scope, current.ID, change.OperationKey)
			if err == nil {
				if prior.RequestHash != change.RequestHash {
					return ErrCreationConflict
				}
				next, change = current, *prior
				return nil
			}
			if !errors.Is(err, gorm.ErrRecordNotFound) {
				return err
			}
			if current.Sequence != expected || expected == 0 {
				return ErrCreationConflict
			}
			if current.State == "deleted" && (next.State != "candidate" || next.ConfirmedRevisionID != "" || change.TargetRevisionID != "") {
				return ErrCreationConflict
			}
			if expected-current.DeletedThrough >= agentProjectRevisionLimit && next.State != "deleted" && !(next.State == "invalid" && current.State != "invalid") {
				return ErrCreationConflict
			}
		} else if expected != 0 || next.State == "deleted" {
			return ErrCreationConflict
		}
		if expected == 0 || current.State == "deleted" {
			var count int64
			if err := agentProjectMemoryRows(tx, scope).Where("state <> ?", "deleted").Count(&count).Error; err != nil {
				return err
			}
			if count >= agentProjectMemoryLimit {
				return ErrCreationConflict
			}
		}
		if change.TargetRevisionID == change.ID {
			return ErrCreationConflict
		}
		for _, ref := range []string{change.TargetRevisionID, next.ConfirmedRevisionID} {
			if ref == "" || ref == current.ConfirmedRevisionID || ref == change.ID {
				continue
			}
			target, err := New(tx).AgentProjectMemoryRevision(scope, next.ID, ref)
			if errors.Is(err, gorm.ErrRecordNotFound) || (err == nil && target.Sequence <= current.DeletedThrough) {
				return ErrCreationConflict
			}
			if err != nil {
				return err
			}
		}
		next.Sequence, next.UpdatedAt = expected+1, time.Now().UTC()
		next.DeletedThrough = current.DeletedThrough
		if next.State == "deleted" {
			next.ConfirmedRevisionID, next.DeletedThrough = "", next.Sequence
			if err := eraseAgentProjectMemory(tx, next.ID, &change); err != nil {
				return err
			}
		}
		change.MemoryID, change.Sequence, change.CreatedAt = next.ID, next.Sequence, next.UpdatedAt
		change.PreviousConfirmedRevisionID = current.ConfirmedRevisionID
		change.PayloadBytes = int64(len(change.Value) + len(change.EvidenceJSON))
		var result *gorm.DB
		if expected == 0 {
			result = tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&next)
		} else {
			result = agentProjectMemoryRows(tx, scope).Where("id = ? AND sequence = ?", next.ID, expected).
				Updates(map[string]any{
					"state": next.State, "confirmed_revision_id": next.ConfirmedRevisionID, "sequence": next.Sequence,
					"deleted_through": next.DeletedThrough, "updated_at": next.UpdatedAt,
				})
		}
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return ErrCreationConflict
		}
		insert := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&change)
		if insert.Error != nil {
			return insert.Error
		}
		if insert.RowsAffected != 1 {
			return ErrCreationConflict
		}
		return nil
	})
	if err == nil {
		*m, *rev = next, change
	}
	return err
}

// 删除只保留版本链和幂等摘要。重复提交旧操作也不能返回原文或视觉证据。
func eraseAgentProjectMemory(tx *gorm.DB, id string, deletion *model.AgentProjectMemoryRevision) error {
	deletion.Value, deletion.SourceType, deletion.SourceID, deletion.SourceVersion = "", "", "", ""
	deletion.ResourceID, deletion.EvidenceKind, deletion.EvidenceJSON, deletion.RunID = "", "", "", ""
	return tx.Model(&model.AgentProjectMemoryRevision{}).Where("memory_id = ?", id).Updates(map[string]any{
		"value": "", "source_type": "", "source_id": "", "source_version": "", "resource_id": "",
		"evidence_kind": "", "evidence_json": "", "run_id": "", "payload_bytes": 0,
	}).Error
}

// 仅在拥有者的项目、画布或分支删除事务内调用。
func purgeAgentProjectMemories(tx *gorm.DB, condition string, args ...any) error {
	ids := tx.Model(&model.AgentProjectMemory{}).Select("id").Where(condition, args...)
	if err := tx.Where("memory_id IN (?)", ids).Delete(&model.AgentProjectMemoryRevision{}).Error; err != nil {
		return err
	}
	return tx.Where(condition, args...).Delete(&model.AgentProjectMemory{}).Error
}
