package repository

import (
	"bytes"
	"encoding/json"
	"slices"
	"strconv"
	"strings"
	"time"

	"yingce/backend/internal/model"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// ResourceReferenceDocument 是资源删除校验使用的只读业务文档快照。
// repository 只按用户范围读取记录；JSON 中的资源引用合同由 service 统一解释。
type ResourceReferenceDocument struct {
	Kind          string
	ID            string
	Title         string
	PrimaryJSON   string
	SecondaryJSON string
	TaskStatus    model.TaskStatus
}

type ResourceDirectReference struct {
	Kind       string
	ID         string
	Title      string
	ResourceID string
}

type ResourceReferenceSnapshot struct {
	Documents []ResourceReferenceDocument
	Direct    []ResourceDirectReference
}

func (r *Repository) AssetResourceRecords(assetID string) ([]model.AssetVersion, []model.AssetRepresentation, error) {
	return r.AssetsResourceRecords([]string{assetID})
}

func (r *Repository) AssetVersionsForAssets(assetIDs []string) ([]model.AssetVersion, error) {
	var versions []model.AssetVersion
	err := r.db.Where("asset_id IN ?", assetIDs).Find(&versions).Error
	return versions, err
}

func (r *Repository) AssetsResourceRecords(assetIDs []string) ([]model.AssetVersion, []model.AssetRepresentation, error) {
	versions, err := r.AssetVersionsForAssets(assetIDs)
	if err != nil {
		return nil, nil, err
	}
	if len(versions) == 0 {
		return versions, nil, nil
	}
	versionIDs := make([]string, 0, len(versions))
	for _, version := range versions {
		versionIDs = append(versionIDs, version.ID)
	}
	var representations []model.AssetRepresentation
	if err := r.db.Where("asset_version_id IN ?", versionIDs).Find(&representations).Error; err != nil {
		return nil, nil, err
	}
	return versions, representations, nil
}

// OtherAssetResourceReferences 只查询整批删除范围之外的素材，不扫描任务和画布。
func (r *Repository) OtherAssetResourceReferences(userID string, excludedAssetIDs []string) (ResourceReferenceSnapshot, error) {
	snapshot := ResourceReferenceSnapshot{}
	var assets []model.Asset
	if err := r.db.Where("user_id = ? AND id NOT IN ?", userID, excludedAssetIDs).Find(&assets).Error; err != nil {
		return snapshot, err
	}
	ids := make([]string, 0, len(assets))
	for _, asset := range assets {
		ids = append(ids, asset.ID)
		snapshot.Documents = append(snapshot.Documents, ResourceReferenceDocument{Kind: "素材", ID: asset.ID, PrimaryJSON: asset.PayloadJSON})
	}
	if len(ids) == 0 {
		return snapshot, nil
	}
	versions, representations, err := r.AssetsResourceRecords(ids)
	if err != nil {
		return snapshot, err
	}
	for _, version := range versions {
		snapshot.Documents = append(snapshot.Documents, ResourceReferenceDocument{Kind: "素材", ID: version.ID, PrimaryJSON: version.DefinitionJSON})
	}
	for _, representation := range representations {
		snapshot.Direct = append(snapshot.Direct, ResourceDirectReference{Kind: "素材", ID: representation.ID, ResourceID: representation.ResourceID})
		snapshot.Documents = append(snapshot.Documents, ResourceReferenceDocument{Kind: "素材", ID: representation.ID, PrimaryJSON: representation.MetadataJSON})
	}
	return snapshot, nil
}

func (r *Repository) ResourcesForUserIDs(userID string, resourceIDs []string) ([]model.Resource, error) {
	if len(resourceIDs) == 0 {
		return []model.Resource{}, nil
	}
	var resources []model.Resource
	err := r.db.Where("user_id = ? AND id IN ?", userID, resourceIDs).Find(&resources).Error
	return resources, err
}

func (r *Repository) ResourcesByIDs(resourceIDs []string) ([]model.Resource, error) {
	if len(resourceIDs) == 0 {
		return []model.Resource{}, nil
	}
	var resources []model.Resource
	err := r.db.Where("id IN ?", resourceIDs).Find(&resources).Error
	return resources, err
}

// ResourceStorageReferenceCount 返回未包含在 excludedResourceIDs 中、但指向同一物理对象的资源记录数。
// 这用于兼容历史数据中多个 Resource 行复用一个对象路径的情况。
func (r *Repository) ResourceStorageReferenceCount(resource *model.Resource, excludedResourceIDs []string) (int64, error) {
	if resource == nil {
		return 0, nil
	}
	query := r.db.Model(&model.Resource{}).
		Where("endpoint = ? AND bucket = ? AND object_key = ?", resource.Endpoint, resource.Bucket, resource.ObjectKey)
	if strings.TrimSpace(resource.Provider) == "" || strings.EqualFold(strings.TrimSpace(resource.Provider), "local") {
		query = query.Where("provider IN ?", []string{"", "local"})
	} else {
		query = query.Where("provider = ?", resource.Provider)
	}
	if len(excludedResourceIDs) > 0 {
		query = query.Where("id NOT IN ?", excludedResourceIDs)
	}
	var count int64
	err := query.Count(&count).Error
	return count, err
}

func (r *Repository) ResourceReferenceSnapshot(userID string, excludingAssetID string, resourceIDs []string) (ResourceReferenceSnapshot, error) {
	return r.ResourceReferenceSnapshotExcludingAssets(userID, []string{excludingAssetID}, resourceIDs)
}

func (r *Repository) resourceReferenceTasks(userID string, resourceIDs []string, team bool) ([]model.Task, error) {
	query := r.db.Model(&model.Task{}).Select("id", "prompt", "status", "input_json", "result_json").Where("user_id = ?", userID)
	var tasks []model.Task
	// 团队还要按 assetId 检查引用。超过原有批量上限时同样保留完整任务快照。
	filter := !team && len(resourceIDs) > 0 && len(resourceIDs) <= 100
	if filter {
		// SQLite 对每个 %ID% 都要重新扫描两列 JSON。小批量直接查更快，含通配符时保留 LIKE 语义。
		if r.Dialect() == "sqlite" && len(resourceIDs) >= 8 && !slices.ContainsFunc(resourceIDs, func(id string) bool {
			return strings.ContainsAny(id, "%_")
		}) {
			return r.scanSQLiteReferenceTasks(query, resourceIDs)
		}
		conditions := make([]string, 0, len(resourceIDs))
		args := make([]any, 0, 2*len(resourceIDs))
		for _, id := range resourceIDs {
			conditions = append(conditions, "input_json LIKE ? OR result_json LIKE ?")
			args = append(args, "%"+id+"%", "%"+id+"%")
		}
		query = query.Where(strings.Join(conditions, " OR "), args...)
	}
	err := query.Find(&tasks).Error
	return tasks, err
}

func (r *Repository) scanSQLiteReferenceTasks(query *gorm.DB, resourceIDs []string) ([]model.Task, error) {
	rows, err := query.Rows()
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	// SQLite 默认 LIKE 只折叠 ASCII 大小写。复用缓冲区，保留原始 JSON 供上层精确判定引用。
	ids := make([][]byte, len(resourceIDs))
	for i, id := range resourceIDs {
		ids[i] = []byte(strings.ToLower(id))
	}
	var buf []byte
	matches := func(raw string) bool {
		buf = append(buf[:0], raw...)
		for i, c := range buf {
			if c >= 'A' && c <= 'Z' {
				buf[i] = c + ('a' - 'A')
			}
		}
		for _, id := range ids {
			if bytes.Contains(buf, id) {
				return true
			}
		}
		return false
	}

	var tasks []model.Task
	for rows.Next() {
		var task model.Task
		if err := r.db.ScanRows(rows, &task); err != nil {
			return nil, err
		}
		if matches(task.InputJSON) || matches(task.ResultJSON) {
			tasks = append(tasks, task)
		}
	}
	return tasks, rows.Err()
}

func (r *Repository) ResourceReferenceSnapshotExcludingAssets(userID string, excludingAssetIDs []string, resourceIDs []string) (ResourceReferenceSnapshot, error) {
	snapshot := ResourceReferenceSnapshot{Documents: []ResourceReferenceDocument{}, Direct: []ResourceDirectReference{}}
	_, team := model.TeamIDFromContentKey(userID)
	if len(resourceIDs) == 0 && (!team || len(excludingAssetIDs) == 0) {
		return snapshot, nil
	}
	history, err := r.CanvasHistoryResourceReferences(resourceIDs)
	if err != nil {
		return snapshot, err
	}
	snapshot.Direct = append(snapshot.Direct, history...)
	creative, err := r.creativeResourceReferences(userID, resourceIDs)
	if err != nil {
		return snapshot, err
	}
	snapshot.Direct = append(snapshot.Direct, creative...)
	var links []model.CreationConversationResource
	if err := r.db.Where("user_id = ? AND resource_id IN ?", userID, resourceIDs).Find(&links).Error; err != nil {
		return snapshot, err
	}
	for _, link := range links {
		snapshot.Direct = append(snapshot.Direct, ResourceDirectReference{Kind: "创作对话", ID: link.ConversationID, Title: "创作历史中的媒体", ResourceID: link.ResourceID})
	}
	dramaReferences, err := r.DramaResourceReferences(userID, resourceIDs)
	if err != nil {
		return snapshot, err
	}
	snapshot.Direct = append(snapshot.Direct, dramaReferences...)
	logReferences, err := r.APICallLogResourceReferences(userID, resourceIDs)
	if err != nil {
		return snapshot, err
	}
	snapshot.Direct = append(snapshot.Direct, logReferences...)
	var inspirations []model.UserInspiration
	if err := r.db.Find(&inspirations).Error; err != nil {
		return snapshot, err
	}
	for _, entry := range inspirations {
		for _, resourceID := range append([]string{entry.CoverResourceID, entry.WorkResourceID}, entry.CanvasResources...) {
			if resourceID != "" && slices.Contains(resourceIDs, resourceID) {
				snapshot.Direct = append(snapshot.Direct, ResourceDirectReference{Kind: "灵感作品或画布快照", ID: entry.ID, Title: entry.Title, ResourceID: resourceID})
			}
		}
		payload, err := json.Marshal(entry.References)
		if err != nil {
			return snapshot, err
		}
		snapshot.Documents = append(snapshot.Documents, ResourceReferenceDocument{Kind: "灵感", ID: entry.ID, Title: entry.Title, PrimaryJSON: string(payload)})
	}
	var leases []model.CloudAgentResourceLease
	if err := r.db.Where("user_id = ? AND resource_id IN ? AND expires_at > ?", userID, resourceIDs, time.Now()).Find(&leases).Error; err != nil {
		return snapshot, err
	}
	for _, lease := range leases {
		snapshot.Direct = append(snapshot.Direct, ResourceDirectReference{Kind: "Agent 待执行引用", ID: lease.OwnerID, Title: "已准备的生成输入", ResourceID: lease.ResourceID})
	}

	var toolRecords []model.Tool
	if err := r.db.Where("owner_id = ?", userID).Find(&toolRecords).Error; err != nil {
		return snapshot, err
	}
	for _, tool := range toolRecords {
		var extra []string
		if tool.ExtraInfoJSON != "" {
			if err := json.Unmarshal([]byte(tool.ExtraInfoJSON), &extra); err != nil {
				return snapshot, err
			}
		}
		payload, err := json.Marshal(map[string]any{"coverUrl": tool.Cover, "url": tool.MediaURL, "referenceUrls": extra})
		if err != nil {
			return snapshot, err
		}
		snapshot.Documents = append(snapshot.Documents, ResourceReferenceDocument{Kind: "工具", ID: strconv.FormatInt(tool.ID, 10), Title: tool.Label, PrimaryJSON: string(payload)})
	}
	var workbenchTools []model.WorkbenchTool
	if err := r.db.Where("enabled = ?", true).Find(&workbenchTools).Error; err != nil {
		return snapshot, err
	}
	for _, tool := range workbenchTools {
		// Tool samples and output examples are public resources stored in catalog JSON.
		for _, raw := range []string{tool.CapabilityJSON, tool.GuideJSON} {
			var document any
			if json.Unmarshal([]byte(raw), &document) != nil {
				continue
			}
			var visit func(any)
			visit = func(value any) {
				switch node := value.(type) {
				case map[string]any:
					for key, child := range node {
						if key == "sampleResourceId" || key == "coverResourceId" || key == "videoResourceId" || key == "audioResourceId" {
							if id, ok := child.(string); ok && slices.Contains(resourceIDs, id) {
								snapshot.Direct = append(snapshot.Direct, ResourceDirectReference{Kind: "工作台工具素材", ID: tool.ID, Title: tool.Name, ResourceID: id})
							}
						}
						if key == "imageResourceIds" {
							if ids, ok := child.([]any); ok {
								for _, childID := range ids {
									if id, ok := childID.(string); ok && slices.Contains(resourceIDs, id) {
										snapshot.Direct = append(snapshot.Direct, ResourceDirectReference{Kind: "工作台工具示例", ID: tool.ID, Title: tool.Name, ResourceID: id})
									}
								}
							}
						}
						visit(child)
					}
				case []any:
					for _, child := range node {
						visit(child)
					}
				}
			}
			visit(document)
		}
		if tool.IconResourceID != "" && slices.Contains(resourceIDs, tool.IconResourceID) {
			snapshot.Direct = append(snapshot.Direct, ResourceDirectReference{Kind: "工作台工具图标", ID: tool.ID, Title: tool.Name, ResourceID: tool.IconResourceID})
		}
		if tool.CoverResourceID != "" && slices.Contains(resourceIDs, tool.CoverResourceID) {
			snapshot.Direct = append(snapshot.Direct, ResourceDirectReference{Kind: "工作台工具封面", ID: tool.ID, Title: tool.Name, ResourceID: tool.CoverResourceID})
		}
	}

	var assets []model.Asset
	assetQuery := r.db.Where("user_id = ?", userID)
	if len(excludingAssetIDs) > 0 {
		assetQuery = assetQuery.Where("id NOT IN ?", excludingAssetIDs)
	}
	if err := assetQuery.Find(&assets).Error; err != nil {
		return snapshot, err
	}
	for _, asset := range assets {
		snapshot.Documents = append(snapshot.Documents, ResourceReferenceDocument{Kind: "素材", ID: asset.ID, Title: asset.Title, PrimaryJSON: asset.PayloadJSON})
	}

	var canvases []model.CanvasProject
	if err := r.db.Where("user_id = ?", userID).Find(&canvases).Error; err != nil {
		return snapshot, err
	}
	for _, canvas := range canvases {
		snapshot.Documents = append(snapshot.Documents, ResourceReferenceDocument{Kind: "画布", ID: canvas.ID, Title: canvas.Title, PrimaryJSON: canvas.PayloadJSON})
	}
	if team && len(excludingAssetIDs) != 0 {
		var snapshots []model.CanvasSnapshot
		if err := r.db.Select("id, title, payload_json").Where("user_id = ? AND payload_json LIKE ?", userID, `%"assetId"%`).Find(&snapshots).Error; err != nil {
			return snapshot, err
		}
		for _, row := range snapshots {
			snapshot.Documents = append(snapshot.Documents, ResourceReferenceDocument{Kind: "画布历史", ID: row.ID, Title: row.Title, PrimaryJSON: row.PayloadJSON})
		}
		var messages []ResourceReferenceDocument
		err := r.db.Table("creation_conversation_messages AS m").Select("m.conversation_id AS id, c.title, m.payload_json AS primary_json").
			Joins("JOIN creation_conversations AS c ON c.user_id = m.user_id AND c.id = m.conversation_id").
			Where("m.user_id = ? AND c.deleted = ? AND m.deleted = ? AND m.payload_json LIKE ?", userID, false, false, `%"assetId"%`).Scan(&messages).Error
		if err != nil {
			return snapshot, err
		}
		for _, message := range messages {
			message.Kind = "创作对话"
			snapshot.Documents = append(snapshot.Documents, message)
		}
	}

	tasks, err := r.resourceReferenceTasks(userID, resourceIDs, team)
	if err != nil {
		return snapshot, err
	}
	taskStatuses := make(map[string]model.TaskStatus, len(tasks))
	for _, task := range tasks {
		taskStatuses[task.ID] = task.Status
		snapshot.Documents = append(snapshot.Documents, ResourceReferenceDocument{Kind: "任务", ID: task.ID, Title: task.Prompt, PrimaryJSON: task.InputJSON, SecondaryJSON: task.ResultJSON, TaskStatus: task.Status})
	}

	var runs []model.CreationRun
	if err := r.db.Where("user_id = ?", userID).Find(&runs).Error; err != nil {
		return snapshot, err
	}
	for _, run := range runs {
		snapshot.Documents = append(snapshot.Documents, ResourceReferenceDocument{Kind: "创作会话", ID: run.ID, Title: "智能创作", PrimaryJSON: run.StateJSON, SecondaryJSON: run.ApprovedOperationsJSON})
	}
	var submissions []model.CreationSubmission
	if err := r.db.Where("user_id = ? AND revoked_at IS NULL", userID).Find(&submissions).Error; err != nil {
		return snapshot, err
	}
	for _, submission := range submissions {
		snapshot.Documents = append(snapshot.Documents, ResourceReferenceDocument{Kind: "创作执行项", ID: submission.ID, Title: submission.ItemKey, PrimaryJSON: submission.RequestJSON})
	}

	var taskLogs []model.TaskLog
	taskLogQuery := r.db.Select("id", "task_id", "message", "payload").Where("user_id = ?", userID)
	if len(resourceIDs) <= 100 {
		var conditions []string
		var args []interface{}
		for _, rid := range resourceIDs {
			conditions = append(conditions, "payload LIKE ?")
			args = append(args, "%"+rid+"%")
		}
		if len(conditions) > 0 {
			taskLogQuery = taskLogQuery.Where(strings.Join(conditions, " OR "), args...)
		}
	}
	if err := taskLogQuery.Find(&taskLogs).Error; err != nil {
		return snapshot, err
	}
	for _, taskLog := range taskLogs {
		snapshot.Documents = append(snapshot.Documents, ResourceReferenceDocument{Kind: "任务日志", ID: taskLog.ID, Title: taskLog.Message, PrimaryJSON: taskLog.Payload, TaskStatus: taskStatuses[taskLog.TaskID]})
	}

	var results []model.Result
	if err := r.db.Select("id", "task_id", "kind", "url", "payload").Where("user_id = ?", userID).Find(&results).Error; err != nil {
		return snapshot, err
	}
	for _, result := range results {
		snapshot.Documents = append(snapshot.Documents, ResourceReferenceDocument{Kind: "任务结果", ID: result.ID, Title: result.Kind, PrimaryJSON: result.URL, SecondaryJSON: result.Payload, TaskStatus: taskStatuses[result.TaskID]})
	}

	var projects []model.Project
	if err := r.db.Where("user_id = ?", userID).Find(&projects).Error; err != nil {
		return snapshot, err
	}
	for _, project := range projects {
		snapshot.Documents = append(snapshot.Documents, ResourceReferenceDocument{Kind: "项目", ID: project.ID, Title: project.Name, PrimaryJSON: project.StyleProfileJSON})
		if project.CoverResourceID != "" && slices.Contains(resourceIDs, project.CoverResourceID) {
			snapshot.Direct = append(snapshot.Direct, ResourceDirectReference{Kind: "项目主图", ID: project.ID, Title: project.Name, ResourceID: project.CoverResourceID})
		}
	}

	ecommerceDocuments, err := r.EcommerceResourceReferenceDocuments(userID)
	if err != nil {
		return snapshot, err
	}
	snapshot.Documents = append(snapshot.Documents, ecommerceDocuments...)
	var styles []model.StyleProfile
	if err := r.db.Where("user_id = ?", userID).Find(&styles).Error; err != nil {
		return snapshot, err
	}
	for _, style := range styles {
		snapshot.Documents = append(snapshot.Documents, ResourceReferenceDocument{Kind: "风格", ID: style.ID, Title: style.Name, PrimaryJSON: style.CoverURL, SecondaryJSON: style.ProfileJSON})
	}

	type joinedDocument struct {
		ID            string
		Title         string
		PrimaryJSON   string
		SecondaryJSON string
	}
	var versions []joinedDocument
	versionQuery := r.db.Table("asset_versions").
		Select("asset_versions.id, assets.title, asset_versions.definition_json AS primary_json").
		Joins("JOIN assets ON assets.id = asset_versions.asset_id").
		Where("assets.user_id = ?", userID)
	if len(excludingAssetIDs) > 0 {
		versionQuery = versionQuery.Where("assets.id NOT IN ?", excludingAssetIDs)
	}
	if err := versionQuery.Scan(&versions).Error; err != nil {
		return snapshot, err
	}
	for _, version := range versions {
		snapshot.Documents = append(snapshot.Documents, ResourceReferenceDocument{Kind: "素材", ID: version.ID, Title: version.Title, PrimaryJSON: version.PrimaryJSON})
	}

	var candidates []joinedDocument
	candidateQuery := r.db.Table("project_asset_candidates").
		Select("project_asset_candidates.id, projects.name AS title, project_asset_candidates.details_json AS primary_json").
		Joins("JOIN projects ON projects.id = project_asset_candidates.project_id").
		Where("projects.user_id = ?", userID)
	if err := candidateQuery.Scan(&candidates).Error; err != nil {
		return snapshot, err
	}
	for _, candidate := range candidates {
		snapshot.Documents = append(snapshot.Documents, ResourceReferenceDocument{Kind: "项目", ID: candidate.ID, Title: candidate.Title, PrimaryJSON: candidate.PrimaryJSON})
	}

	var steps []joinedDocument
	stepQuery := r.db.Table("workflow_step_instances").
		Select("workflow_step_instances.id, workflow_step_instances.name AS title, workflow_step_instances.input_json AS primary_json, workflow_step_instances.output_json AS secondary_json").
		Joins("JOIN workflow_instances ON workflow_instances.id = workflow_step_instances.workflow_instance_id").
		Joins("JOIN projects ON projects.id = workflow_instances.project_id").
		Where("projects.user_id = ?", userID)
	if err := stepQuery.Scan(&steps).Error; err != nil {
		return snapshot, err
	}
	for _, step := range steps {
		snapshot.Documents = append(snapshot.Documents, ResourceReferenceDocument{Kind: "工作流", ID: step.ID, Title: step.Title, PrimaryJSON: step.PrimaryJSON, SecondaryJSON: step.SecondaryJSON})
	}

	var shotArtifacts []joinedDocument
	artifactDocumentQuery := r.db.Table("shot_artifacts").
		Select("shot_artifacts.id, shots.title, shot_artifacts.metadata_json AS primary_json").
		Joins("JOIN shots ON shots.id = shot_artifacts.shot_id").
		Joins("JOIN projects ON projects.id = shots.project_id").
		Where("projects.user_id = ?", userID)
	if err := artifactDocumentQuery.Scan(&shotArtifacts).Error; err != nil {
		return snapshot, err
	}
	for _, artifact := range shotArtifacts {
		snapshot.Documents = append(snapshot.Documents, ResourceReferenceDocument{Kind: "镜头产物", ID: artifact.ID, Title: artifact.Title, PrimaryJSON: artifact.PrimaryJSON})
	}

	type joinedRepresentation struct {
		ID           string
		Title        string
		ResourceID   string
		MetadataJSON string
	}
	var representations []joinedRepresentation
	representationQuery := r.db.Table("asset_representations").
		Select("asset_representations.id, assets.title, asset_representations.resource_id, asset_representations.metadata_json").
		Joins("JOIN asset_versions ON asset_versions.id = asset_representations.asset_version_id").
		Joins("JOIN assets ON assets.id = asset_versions.asset_id").
		Where("assets.user_id = ?", userID)
	if len(excludingAssetIDs) > 0 {
		representationQuery = representationQuery.Where("assets.id NOT IN ?", excludingAssetIDs)
	}
	if err := representationQuery.Scan(&representations).Error; err != nil {
		return snapshot, err
	}
	for _, representation := range representations {
		snapshot.Direct = append(snapshot.Direct, ResourceDirectReference{Kind: "素材", ID: representation.ID, Title: representation.Title, ResourceID: representation.ResourceID})
		snapshot.Documents = append(snapshot.Documents, ResourceReferenceDocument{Kind: "素材", ID: representation.ID, Title: representation.Title, PrimaryJSON: representation.MetadataJSON})
	}

	var voices []model.VoiceProfile
	if err := r.db.Where("user_id = ? AND sample_resource_id IN ?", userID, resourceIDs).Find(&voices).Error; err != nil {
		return snapshot, err
	}
	for _, voice := range voices {
		snapshot.Direct = append(snapshot.Direct, ResourceDirectReference{Kind: "声音", ID: voice.ID, Title: voice.Name, ResourceID: voice.SampleResourceID})
	}

	type joinedShotArtifact struct {
		ID         string
		Title      string
		ResourceID string
	}
	var artifacts []joinedShotArtifact
	if err := r.db.Table("shot_artifacts").
		Select("shot_artifacts.id, shots.title, shot_artifacts.resource_id").
		Joins("JOIN shots ON shots.id = shot_artifacts.shot_id").
		Joins("JOIN projects ON projects.id = shots.project_id").
		Where("projects.user_id = ? AND shot_artifacts.resource_id IN ?", userID, resourceIDs).
		Scan(&artifacts).Error; err != nil {
		return snapshot, err
	}
	for _, artifact := range artifacts {
		snapshot.Direct = append(snapshot.Direct, ResourceDirectReference{Kind: "镜头产物", ID: artifact.ID, Title: artifact.Title, ResourceID: artifact.ResourceID})
	}

	var announcements []model.Announcement
	if err := r.db.Where("created_by = ? AND image_resource_id IN ?", userID, resourceIDs).Find(&announcements).Error; err != nil {
		return snapshot, err
	}
	for _, announcement := range announcements {
		snapshot.Direct = append(snapshot.Direct, ResourceDirectReference{Kind: "公告", ID: announcement.ID, Title: announcement.Title, ResourceID: announcement.ImageResourceID})
	}

	var announcementDrafts []model.AnnouncementImageDraft
	if err := r.db.Where("user_id = ? AND resource_id IN ?", userID, resourceIDs).Find(&announcementDrafts).Error; err != nil {
		return snapshot, err
	}
	for _, draft := range announcementDrafts {
		snapshot.Direct = append(snapshot.Direct, ResourceDirectReference{Kind: "公告草稿", ID: draft.ResourceID, ResourceID: draft.ResourceID})
	}

	// 反馈附件只记录在 user_feedbacks.attachments 中，不进入素材或画布；漏掉会被孤儿清理删除，后台收件箱无法查看。
	var feedbacks []model.UserFeedback
	if err := r.db.Select("id", "title", "attachments").Where("user_id = ? AND attachments <> ? AND attachments <> ?", userID, "", "[]").Find(&feedbacks).Error; err != nil {
		return snapshot, err
	}
	for _, feedback := range feedbacks {
		snapshot.Documents = append(snapshot.Documents, ResourceReferenceDocument{Kind: FeedbackResourceReferenceKind, ID: feedback.ID, Title: feedback.Title, PrimaryJSON: feedback.Attachments})
	}
	return snapshot, nil
}

// Version links may be saved while generation is still pending. Resolve their
// current task outputs at deletion time so a later result is protected too.
func (r *Repository) EcommerceResourceReferenceDocuments(userID string) ([]ResourceReferenceDocument, error) {
	var projects []model.EcommerceProject
	if err := r.db.Where("user_id = ?", userID).Find(&projects).Error; err != nil {
		return nil, err
	}
	var rounds []model.EcommerceRound
	if err := r.db.Where("user_id = ?", userID).Find(&rounds).Error; err != nil {
		return nil, err
	}
	documents := make([]ResourceReferenceDocument, 0, len(projects)+len(rounds))
	linkedTasks := map[string]ResourceReferenceDocument{}
	taskIDs := make([]string, 0)
	appendPlan := func(kind, id, title, draftJSON, planJSON string) error {
		document := ResourceReferenceDocument{Kind: kind, ID: id, Title: title, PrimaryJSON: draftJSON, SecondaryJSON: planJSON}
		documents = append(documents, document)
		var plan model.EcommercePlan
		if strings.TrimSpace(planJSON) == "" {
			return nil
		}
		if err := json.Unmarshal([]byte(planJSON), &plan); err != nil {
			return err
		}
		for _, image := range append(plan.Images, plan.PreviousImages...) {
			ids := []string{image.TaskID}
			for _, version := range image.Versions {
				ids = append(ids, version.TaskID)
			}
			for _, taskID := range ids {
				if taskID != "" {
					if _, exists := linkedTasks[taskID]; !exists {
						taskIDs = append(taskIDs, taskID)
						linkedTasks[taskID] = document
					}
				}
			}
		}
		return nil
	}
	titles := make(map[string]string, len(projects))
	for _, project := range projects {
		titles[project.ID] = project.Name
		if err := appendPlan("电商项目", project.ID, project.Name, project.DraftJSON, project.PlanJSON); err != nil {
			return nil, err
		}
	}
	for _, round := range rounds {
		if err := appendPlan("电商历史轮次", round.ID, titles[round.ProjectID], round.DraftJSON, round.PlanJSON); err != nil {
			return nil, err
		}
	}
	for offset := 0; offset < len(taskIDs); offset += 400 {
		var tasks []model.Task
		if err := r.db.Select("id", "result_json").Where("user_id = ? AND type = ? AND id IN ?", userID, "canvas_image", taskIDs[offset:min(offset+400, len(taskIDs))]).Find(&tasks).Error; err != nil {
			return nil, err
		}
		for _, task := range tasks {
			document := linkedTasks[task.ID]
			document.Kind = "电商作品版本"
			document.PrimaryJSON = task.ResultJSON
			document.SecondaryJSON = ""
			documents = append(documents, document)
		}
	}
	return documents, nil
}

func (r *Repository) AssetBusinessReferences(userID string, assetID string) ([]ResourceDirectReference, error) {
	type projectReference struct {
		ID    string
		Title string
	}
	var projects []projectReference
	if err := r.db.Table("project_asset_links").
		Distinct("projects.id, projects.name AS title").
		Joins("JOIN projects ON projects.id = project_asset_links.project_id").
		Where("projects.user_id = ? AND project_asset_links.asset_id = ?", userID, assetID).
		Scan(&projects).Error; err != nil {
		return nil, err
	}
	var shotProjects []projectReference
	if err := r.db.Table("shot_asset_references").
		Distinct("projects.id, projects.name AS title").
		Joins("JOIN asset_versions ON asset_versions.id = shot_asset_references.asset_version_id").
		Joins("JOIN shots ON shots.id = shot_asset_references.shot_id").
		Joins("JOIN projects ON projects.id = shots.project_id").
		Where("projects.user_id = ? AND asset_versions.asset_id = ?", userID, assetID).
		Scan(&shotProjects).Error; err != nil {
		return nil, err
	}
	var candidateProjects []projectReference
	if err := r.db.Table("project_asset_candidates").
		Distinct("projects.id, projects.name AS title").
		Joins("JOIN projects ON projects.id = project_asset_candidates.project_id").
		Where("projects.user_id = ? AND project_asset_candidates.resolved_asset_id = ?", userID, assetID).
		Scan(&candidateProjects).Error; err != nil {
		return nil, err
	}
	result := make([]ResourceDirectReference, 0, len(projects)+len(shotProjects)+len(candidateProjects))
	for _, project := range append(append(projects, shotProjects...), candidateProjects...) {
		result = append(result, ResourceDirectReference{Kind: "项目", ID: project.ID, Title: project.Title})
	}
	return result, nil
}

func (r *Repository) DeleteAssetAndResources(userID string, assetID string, resourceIDs []string, deletionJobs []model.ResourceDeletionJob, deleteReferencedResources bool) error {
	return r.DeleteAssetsAndResources(userID, []string{assetID}, resourceIDs, deletionJobs, deleteReferencedResources)
}

func (r *Repository) DeleteAssetsAndResources(userID string, assetIDs []string, resourceIDs []string, deletionJobs []model.ResourceDeletionJob, deleteReferencedResources bool) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		logReferences, err := New(tx).APICallLogResourceReferences(userID, resourceIDs)
		if err != nil {
			return err
		}
		if len(logReferences) > 0 {
			return ErrAdminResourceStillReferenced
		}
		var ownedAssets []model.Asset
		query := tx.Where("user_id = ? AND id IN ?", userID, assetIDs).Order("id")
		if r.Dialect() == "postgres" {
			query = query.Clauses(clause.Locking{Strength: "UPDATE"})
		}
		if err := query.Find(&ownedAssets).Error; err != nil {
			return err
		}
		if len(assetIDs) == 0 || len(ownedAssets) != len(assetIDs) {
			return gorm.ErrRecordNotFound
		}
		retained, err := New(tx).OfficialRecommendationResourceIDs()
		if err != nil {
			return err
		}
		for _, resourceID := range resourceIDs {
			if _, exists := retained[resourceID]; exists {
				return ErrOfficialResourceReferenced
			}
		}
		if deleteReferencedResources {
			// 彻底删除：移除被删资源的画布历史索引，让删除 worker 可以释放物理对象；
			// 历史快照正文保留，恢复该版本时由画布断链修复处理失效媒体。
			if len(resourceIDs) > 0 {
				// 与历史快照写入串行化，避免清除索引后又插入外键引用。
				if r.Dialect() == "postgres" {
					var resources []model.Resource
					if err := tx.Select("id").Where("id IN ?", resourceIDs).Order("id").Clauses(clause.Locking{Strength: "UPDATE"}).Find(&resources).Error; err != nil {
						return err
					}
				}
				if err := tx.Where("resource_id IN ?", resourceIDs).Delete(&model.CanvasSnapshotResource{}).Error; err != nil {
					return err
				}
			}
		} else if err := New(tx).RequireNoCanvasHistoryReferences(resourceIDs); err != nil {
			// 受保护删除不得让任何画布历史快照失效。
			return err
		}
		if protected, err := New(tx).HasDramaHistoryReferences(resourceIDs); err != nil {
			return err
		} else if protected {
			return ErrDramaHistoryResourceReferenced
		}
		versionIDs := tx.Model(&model.AssetVersion{}).Select("id").Where("asset_id IN ?", assetIDs)
		if err := tx.Where("asset_version_id IN (?)", versionIDs).Delete(&model.ShotAssetReference{}).Error; err != nil {
			return err
		}
		if err := tx.Where("asset_version_id IN (?)", versionIDs).Delete(&model.CharacterVoiceBinding{}).Error; err != nil {
			return err
		}
		if err := tx.Where("asset_version_id IN (?)", versionIDs).Delete(&model.AssetRepresentation{}).Error; err != nil {
			return err
		}
		if err := tx.Where("asset_id IN ?", assetIDs).Delete(&model.ProjectAssetLink{}).Error; err != nil {
			return err
		}
		if err := tx.Where("resolved_asset_id IN ?", assetIDs).Delete(&model.ProjectAssetCandidate{}).Error; err != nil {
			return err
		}
		if err := tx.Where("asset_id IN ?", assetIDs).Delete(&model.AssetVersion{}).Error; err != nil {
			return err
		}
		if err := tx.Delete(&model.Asset{}, "id IN ? AND user_id = ?", assetIDs, userID).Error; err != nil {
			return err
		}
		if len(deletionJobs) > 0 {
			if err := tx.Create(&deletionJobs).Error; err != nil {
				return err
			}
		}
		if len(resourceIDs) == 0 {
			return nil
		}
		if err := tx.Where("resource_id IN ?", resourceIDs).Delete(&model.ArkPrivateAssetBinding{}).Error; err != nil {
			return err
		}
		return tx.Where("user_id = ? AND id IN ?", userID, resourceIDs).Delete(&model.Resource{}).Error
	})
}
