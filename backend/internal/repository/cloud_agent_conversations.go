package repository

import (
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"yingce/backend/internal/model"
)

type CloudAgentHistoryCursor struct {
	CreatedAt time.Time `json:"createdAt"`
	ID        string    `json:"id"`
}

const cloudAgentConversationIdentity = "COALESCE(NULLIF(conversation_id, ''), id)"

// Only control columns are needed for directory polling; never hydrate journals.
const cloudAgentHistoryColumns = "id, user_id, conversation_id, parent_id, title, canvas_id, status, revision, cleanup_pending, created_at, updated_at"

// CloudAgentViewRow is an owned, repeatable-read snapshot. A cold journal is
// retained only for a single detail/stream request, never in a shared cache.
type CloudAgentViewRow struct {
	Run            model.CloudAgentExecution
	Task           model.Task
	ArchivedEvents []model.CloudAgentEventRecord
}

// CloudAgentViewRows loads a bounded slice of already-authorized conversation
// IDs. Recheck ownership and conversation membership inside the same snapshot
// as the event tails. Missing IDs must not be re-created by history browsing.
func (r *Repository) CloudAgentViewRows(userID, conversationID string, ids []string) ([]CloudAgentViewRow, error) {
	if userID == "" || len(ids) == 0 || len(ids) > 16 || (conversationID == "" && len(ids) != 1) {
		return nil, gorm.ErrInvalidData
	}
	var runs []model.CloudAgentExecution
	var tasks []model.Task
	var cold map[string][]model.CloudAgentEventRecord
	if conversationID == "" {
		cold = make(map[string][]model.CloudAgentEventRecord)
	}
	err := r.db.Transaction(func(tx *gorm.DB) error {
		q := tx.Where("user_id = ? AND id IN ?", userID, ids)
		if conversationID != "" {
			q = q.Where(cloudAgentConversationIdentity+" = ?", conversationID)
		}
		if err := q.Order("created_at, id").Find(&runs).Error; err != nil {
			return err
		}
		if len(runs) != len(ids) {
			return gorm.ErrRecordNotFound
		}
		columns := []string{"id", "user_id", "project_id", "operation", "model", "status", "created_at", "updated_at"}
		if conversationID == "" {
			// Continuation may use the previous turn's final reply.
			columns = append(columns, "prompt", "result_json")
		}
		for i := range runs {
			// A validated v2 checkpoint owns its request snapshot. Skip the
			// duplicate, potentially much larger Pi handoff in the root task.
			// Keep legacy carriers in the same repeatable-read batch.
			if runs[i].CheckpointVersion != 2 {
				columns = append(columns, "input_json")
				break
			}
		}
		if err := tx.Select(columns).
			Where("user_id = ? AND id IN ? AND operation = ?", userID, ids, "cloud_agent").Find(&tasks).Error; err != nil {
			return err
		}
		if len(tasks) != len(ids) {
			return gorm.ErrRecordNotFound
		}
		return hydrateAgentPage(tx, runs, cold)
	}, &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true})
	if err != nil {
		return nil, err
	}
	byID := make(map[string]int, len(tasks))
	for i := range tasks {
		byID[tasks[i].ID] = i
	}
	rows := make([]CloudAgentViewRow, len(runs))
	for i, run := range runs {
		index, ok := byID[run.ID]
		if !ok {
			return nil, gorm.ErrRecordNotFound
		}
		rows[i] = CloudAgentViewRow{Run: run, Task: tasks[index], ArchivedEvents: cold[run.ID]}
	}
	return rows, nil
}

// hydrateAgentPage is also used by the legacy scheduler, whose page can
// contain multiple owners. Never associate a journal with a different owner.
func hydrateAgentPage(tx *gorm.DB, runs []model.CloudAgentExecution, cold map[string][]model.CloudAgentEventRecord) error {
	byID := make(map[string]*model.CloudAgentExecution, len(runs))
	var hotIDs, coldIDs []string
	for i := range runs {
		run := &runs[i]
		byID[run.ID] = run
		if run.HistoryCompacted {
			coldIDs = append(coldIDs, run.ID)
		} else if run.CheckpointVersion >= 2 {
			hotIDs = append(hotIDs, run.ID)
		}
	}
	if len(hotIDs) != 0 {
		var events []model.CloudAgentEventRecord
		err := tx.Table("cloud_agent_event_records AS j").Select("j.*").
			Joins("JOIN cloud_agent_executions AS e ON e.id = j.run_id AND e.user_id = j.user_id").
			Where("j.run_id IN ? AND j.sequence BETWEEN e.event_count - ? AND e.event_count", hotIDs, CloudAgentJournalWindow-1).
			Order("j.run_id, j.sequence").Find(&events).Error
		if err != nil {
			return err
		}
		for _, event := range events {
			run := byID[event.RunID]
			run.Journal = append(run.Journal, event)
		}
		var messages []model.CloudAgentMessageRecord
		if err := tx.Table("cloud_agent_message_records AS m").Select("m.*").
			Joins("JOIN cloud_agent_executions AS e ON e.id = m.run_id AND e.user_id = m.user_id").
			Where("m.run_id IN ?", hotIDs).Order("m.run_id, m.kind, m.sequence").Find(&messages).Error; err != nil {
			return err
		}
		for _, message := range messages {
			run := byID[message.RunID]
			run.Transcript = append(run.Transcript, message)
		}
	}
	if len(coldIDs) == 0 {
		return nil
	}
	// Stream compressed records so simultaneous history opens cannot hold a
	// full page of large compressed archives while decompressing each one.
	archives, err := tx.Model(&model.CloudAgentHistoryArchive{}).Where("run_id IN ?", coldIDs).Rows()
	if err != nil {
		return err
	}
	defer archives.Close()
	found := 0
	for archives.Next() {
		var archive model.CloudAgentHistoryArchive
		if err := tx.ScanRows(archives, &archive); err != nil {
			return err
		}
		run := byID[archive.RunID]
		if run == nil || run.UserID != archive.UserID {
			return gorm.ErrRecordNotFound
		}
		payload, err := decodeAgentHistoryView(&archive, false)
		if err != nil {
			return err
		}
		if cold != nil {
			cold[run.ID] = payload.Events
		}
		if payload.StateJSON != "" {
			run.StateJSON = payload.StateJSON
		}
		run.Transcript = payload.Messages
		start := max(0, len(payload.Events)-CloudAgentJournalWindow)
		run.Journal = append([]model.CloudAgentEventRecord(nil), payload.Events[start:]...)
		found++
	}
	if err := archives.Err(); err != nil {
		return err
	}
	if found != len(coldIDs) {
		return errors.New("Agent 运行已归档，但暂时无法读取归档")
	}
	return nil
}

func (r *Repository) CloudAgentConversations(userID, canvasID string, before *CloudAgentHistoryCursor, limit int) ([]model.CloudAgentExecution, error) {
	rows := []model.CloudAgentExecution{}
	query := r.db.Table("cloud_agent_executions e").Select("e.id, e.user_id, e.conversation_id, e.parent_id, e.title, e.canvas_id, e.status, e.revision, e.cleanup_pending, e.created_at, e.updated_at").
		Where("e.user_id = ?", userID)
	query = query.Where(`EXISTS (SELECT 1 FROM cloud_agent_executions c WHERE c.user_id = e.user_id AND c.canvas_id = ?
		AND COALESCE(NULLIF(c.conversation_id, ''), c.id) = COALESCE(NULLIF(e.conversation_id, ''), e.id))`, canvasID)
	query = query.
		Where(`NOT EXISTS (SELECT 1 FROM cloud_agent_executions n WHERE n.user_id = e.user_id
			AND COALESCE(NULLIF(n.conversation_id, ''), n.id) = COALESCE(NULLIF(e.conversation_id, ''), e.id)
			AND (n.created_at > e.created_at OR (n.created_at = e.created_at AND n.id > e.id)))`)
	if before != nil {
		query = query.Where("e.created_at < ? OR (e.created_at = ? AND e.id < ?)", before.CreatedAt, before.CreatedAt, before.ID)
	}
	err := query.Order("e.created_at DESC, e.id DESC").Limit(limit).Find(&rows).Error
	return rows, err
}

func (r *Repository) CloudAgentConversationRuns(userID, conversationID string, after *CloudAgentHistoryCursor, limit int) ([]model.CloudAgentExecution, error) {
	rows := []model.CloudAgentExecution{}
	query := r.db.Model(&model.CloudAgentExecution{}).Select(cloudAgentHistoryColumns).
		Where("user_id = ? AND "+cloudAgentConversationIdentity+" = ?", userID, conversationID)
	if after != nil {
		query = query.Where("created_at > ? OR (created_at = ? AND id > ?)", after.CreatedAt, after.CreatedAt, after.ID)
	}
	err := query.Order("created_at ASC, id ASC").Limit(limit).Find(&rows).Error
	return rows, err
}

// CloudAgentConversationLatest 只读控制列，供客户端按 revision 判断对话是否变化，不载入事件。
func (r *Repository) CloudAgentConversationLatest(userID, conversationID string) (model.CloudAgentExecution, error) {
	var row model.CloudAgentExecution
	err := r.db.Model(&model.CloudAgentExecution{}).Select(cloudAgentHistoryColumns).
		Where("user_id = ? AND "+cloudAgentConversationIdentity+" = ?", userID, conversationID).
		Order("created_at DESC, id DESC").First(&row).Error
	return row, err
}

func (r *Repository) CloudAgentConversationExists(userID, conversationID string) (bool, error) {
	var row model.CloudAgentExecution
	err := r.db.Select("id").Where("user_id = ? AND "+cloudAgentConversationIdentity+" = ?", userID, conversationID).First(&row).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return false, nil
	}
	return err == nil, err
}

func (r *Repository) CloudAgentConversationRunIDs(userID, conversationID string) ([]string, error) {
	var ids []string
	err := r.db.Model(&model.CloudAgentExecution{}).
		Where("user_id = ? AND "+cloudAgentConversationIdentity+" = ?", userID, conversationID).
		Order("created_at ASC, id ASC").Pluck("id", &ids).Error
	return ids, err
}

var ErrCloudAgentStaleParent = errors.New("对话已有更新，请同步最新一轮后再发送")
var ErrCloudAgentBranchSource = errors.New("分支来源尚未完成或已变化，请重新选择已完成的轮次")
var ErrCloudAgentBranchScope = errors.New("分支必须保留来源项目、画布、页面及上下文范围")

type cloudAgentAdmission struct {
	ParentID              string `json:"parentId"`
	BranchCanvasProjectID string `json:"branchCanvasProjectId"`
	Request               struct {
		BranchID    string `json:"branchId"`
		MemoryScope string `json:"memoryScope"`
		BranchFrom  *struct {
			RunID    string `json:"runId"`
			Revision int64  `json:"revision"`
		} `json:"branchFrom"`
	} `json:"request"`
}

// 首轮快照已经由业务层校验并生成。准入持有用户级锁，SQLite 已取得写锁，
// PostgreSQL 再锁定来源行，保证审批、删除、撤销和版本变更不会越过准入检查。
func (r *Repository) requireCloudAgentBranch(task *model.Task, input cloudAgentAdmission) error {
	req := input.Request
	if req.BranchID == "" && req.BranchFrom == nil {
		return nil
	}
	if req.BranchID == "" || req.MemoryScope == "" || req.BranchFrom == nil || req.BranchFrom.RunID == "" || req.BranchFrom.Revision < 1 {
		return ErrCloudAgentBranchSource
	}
	if input.ParentID == "" {
		if req.BranchID != task.ID || req.BranchFrom.RunID == task.ID {
			return ErrCloudAgentBranchSource
		}
		var source model.CloudAgentExecution
		err := r.db.Clauses(clause.Locking{Strength: "UPDATE"}).Select("id", "canvas_id", "status", "revision", "cleanup_pending").
			First(&source, "id = ? AND user_id = ?", req.BranchFrom.RunID, task.UserID).Error
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		if err != nil || source.Revision != req.BranchFrom.Revision || source.Status != "completed" || source.CleanupPending {
			return ErrCloudAgentBranchSource
		}
		if source.CanvasID != task.ProjectID {
			return ErrCloudAgentBranchScope
		}
	}
	if task.ProjectID != "" {
		var canvas model.CanvasProject
		err := r.db.Clauses(clause.Locking{Strength: "UPDATE"}).Select("project_id").
			First(&canvas, "id = ? AND user_id = ?", task.ProjectID, task.UserID).Error
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		if err != nil || canvas.ProjectID != input.BranchCanvasProjectID {
			return ErrCloudAgentBranchScope
		}
	}
	return nil
}

// 同一父轮的接续先取得数据库行锁，再检查最新轮次与未落检查点的预留任务。
// 该检查和任务、积分预留同事务提交，浏览器不能用旧上下文另开收费分支。
func (r *Repository) requireCurrentCloudAgentParent(task *model.Task) error {
	if task.Operation != "cloud_agent" || task.InputJSON == "" {
		return nil
	}
	var input struct {
		Agent cloudAgentAdmission `json:"cloudAgent"`
	}
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		return err
	}
	parentID := input.Agent.ParentID
	if parentID == "" {
		return r.requireCloudAgentBranch(task, input.Agent)
	}
	locked := r.db.Model(&model.CloudAgentExecution{}).Where("id = ? AND user_id = ?", parentID, task.UserID).
		UpdateColumn("revision", gorm.Expr("revision"))
	if locked.Error != nil {
		return locked.Error
	}
	if locked.RowsAffected != 1 {
		return gorm.ErrRecordNotFound
	}
	var parent model.CloudAgentExecution
	if err := r.db.Select(cloudAgentHistoryColumns+", memory_scope").First(&parent, "id = ? AND user_id = ?", parentID, task.UserID).Error; err != nil {
		return err
	}
	conversationID := parent.ConversationID
	if conversationID == "" {
		conversationID = parent.ID
	}
	if req := input.Agent.Request; req.BranchID != "" && (req.BranchID != conversationID || req.MemoryScope != parent.MemoryScope || parent.CanvasID != task.ProjectID) {
		return ErrCloudAgentBranchScope
	}
	// 与普通续轮及撤销一样，先锁执行行，再核对并锁定画布。
	if err := r.requireCloudAgentBranch(task, input.Agent); err != nil {
		return err
	}
	var latest model.CloudAgentExecution
	if err := r.db.Select("id").Where("user_id = ? AND "+cloudAgentConversationIdentity+" = ?", task.UserID, conversationID).
		Order("created_at DESC, id DESC").First(&latest).Error; err != nil {
		return err
	}
	if latest.ID != parentID || !cloudAgentHistoryTerminal(parent.Status) || parent.CleanupPending {
		return ErrCloudAgentStaleParent
	}
	// A newly admitted child may not have an execution checkpoint yet. Its
	// immutable task input already records the parent, so this gap cannot admit
	// another child, including when the conversation moves to another canvas.
	var reservations []model.Task
	if err := r.db.Select("id", "input_json").Where(`user_id = ? AND operation = 'cloud_agent' AND agent_execution_ready = false
		AND status NOT IN ('succeeded', 'failed', 'cancelled')
		AND NOT EXISTS (SELECT 1 FROM cloud_agent_executions e WHERE e.id = tasks.id AND e.user_id = tasks.user_id)`, task.UserID).
		Find(&reservations).Error; err != nil {
		return err
	}
	for _, reservation := range reservations {
		if reservation.ID == task.ID {
			continue
		}
		var pending struct {
			Agent struct {
				ParentID string `json:"parentId"`
			} `json:"cloudAgent"`
		}
		if json.Unmarshal([]byte(reservation.InputJSON), &pending) == nil && pending.Agent.ParentID == parentID {
			return ErrCloudAgentStaleParent
		}
	}
	return nil
}
