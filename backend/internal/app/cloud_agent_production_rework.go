package app

import (
	"context"
	"errors"
	"strings"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// Model-supplied IDs never stand in for the server's frozen approval. Read
// actions have no binding and cannot opt into this path through their params.
func validateProductionReworkBinding(a productionAction, version string, amount int64) error {
	b := a.Binding
	if a.Mode != "execute" || b == nil || a.UserID == "" || b.UserID != a.UserID ||
		a.RunID == "" || b.RunID != a.RunID || a.ProductionID == "" || b.ProductionID != a.ProductionID ||
		a.StepID == "" || b.StepID != a.StepID || a.OperationKey == "" || b.OperationKey != a.OperationKey ||
		a.ApprovalID == "" || b.ApprovalID != a.ApprovalID || b.Action != a.Action || b.Domain != a.Domain ||
		b.ProjectID != a.ProjectID || b.ObjectID != a.ObjectID {
		return Forbidden("未找到本次操作的有效授权")
	}
	if version == "" || b.ObjectVersion != version || amount < 0 || b.AuthorizedMicrocredits != amount {
		return creationConflict("原操作版本或费用已改变，请重新确认")
	}
	return nil
}

// Called under the same native transaction as the write. In particular, a
// delayed approval cannot mutate the work after a pause or a lease takeover.
func checkProductionReworkWrite(ctx context.Context, tx *repository.Repository, a productionAction) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if a.State == nil || a.Binding == nil {
		return Forbidden("缺少当前制作授权")
	}
	guard := tx.WithCloudAgentRunnerContext(a.State.runnerCtx).WithCloudAgentRunnerContext(ctx)
	if err := guard.CheckCloudAgentRunner(a.UserID, a.RunID); err != nil {
		return err
	}
	header, err := guard.AgentProduction(a.UserID, a.ProductionID, true)
	if err != nil {
		return err
	}
	if header.PauseRequested || header.StopRequested {
		return creationConflict("当前制作已暂停或停止")
	}
	current, err := guard.AgentProductionBinding(a.UserID, a.OperationKey)
	if err != nil {
		return err
	}
	p, err := decodeProductionPayload(current)
	if err != nil {
		return err
	}
	// Some native read/prepare handlers normalize absent optional params.
	if len(p.Action.Params) == 0 && string(a.Params) == "{}" {
		a.Params = nil
	}
	if current.ID != a.Binding.ID || current.InputDigest != a.Binding.InputDigest || current.PlanRevision != a.Binding.PlanRevision || current.Generation != a.Binding.Generation ||
		p.AuthorizationRevision != header.AuthorizationRevision || creationHash(a) != creationHash(p.Action) {
		return creationConflict("当前步骤对应的原始计划已变化")
	}
	version, amount := a.Binding.ObjectVersion, a.Binding.AuthorizedMicrocredits
	a.Binding = current
	if err := validateProductionReworkBinding(a, version, amount); err != nil {
		return err
	}
	return verifyProductionGrant(guard, current)
}

type productionAssetAdoption struct {
	ShotID       string `json:"shotId"`
	RevisionID   string `json:"revisionId"`
	ReferenceID  string `json:"referenceId"`
	OldVersionID string `json:"oldVersionId"`
	NewVersionID string `json:"newVersionId"`
	Restore      bool   `json:"restore,omitempty"`
}

// Adoption changes a single shot's binding. Never rewrite the canonical
// asset, bulk-upgrade siblings or promote a draft while choosing a take.
func (s *Service) adoptProductionAsset(ctx context.Context, a productionAction) (productionResult, error) {
	var result productionResult
	if err := ctx.Err(); err != nil {
		return result, err
	}
	if a.Domain != "assets" || a.Action != "adopt" || (a.Mode != "prepare" && a.Mode != "execute") ||
		a.UserID == "" || a.State == nil || a.State.Request.TargetScope != nil || a.State.Request.Production == nil || a.ProjectID == "" ||
		a.ProductionID == "" || a.ProductionID != a.State.Request.Production.ID || strings.HasPrefix(a.UserID, "t:") ||
		!s.productionAssetProjectBound(a) || a.ObjectID == "" || a.SourceIndex != nil {
		return result, Forbidden("请先指定当前作品及其绑定的项目资产")
	}
	if err := s.checkProductionAssetContext(ctx, a); err != nil {
		return result, err
	}
	var p productionAssetAdoption
	if err := decodeCloudAgentJSONObject(string(a.Params), &p); err != nil {
		return result, cloudAgentJSONArgumentError(err)
	}
	if p.ShotID == "" || p.ReferenceID == "" || p.RevisionID == "" || p.OldVersionID == "" || p.NewVersionID == "" || p.OldVersionID == p.NewVersionID {
		return result, BadAuthRequest("请选择单一镜头、当前引用和两个不同的资产版本")
	}
	repo := s.runnerRepo(a.State).WithContext(ctx)
	if _, err := s.activeProjectForUser(a.UserID, a.ProjectID); err != nil {
		return result, err
	}
	shot, err := repo.ShotForProject(a.ProjectID, p.ShotID)
	if err != nil {
		return result, err
	}
	if shot.CurrentRevisionID != p.RevisionID || shot.Status == "locked" || shot.Status == "approved" || shot.Status == "confirmed" {
		return result, creationConflict("镜头已变化或已锁定，请先核对当前版本")
	}
	ref, err := repo.AgentShotAssetReference(a.UserID, a.ProjectID, p.ShotID, p.ReferenceID)
	if err != nil {
		return result, err
	}
	if ref.Role == "output" || ref.AssetVersionID != p.OldVersionID && !(a.Mode == "execute" && ref.AssetVersionID == p.NewVersionID) {
		return result, creationConflict("镜头引用已变化，请重新选择")
	}
	asset, err := repo.AssetForUser(a.UserID, a.ObjectID)
	if err != nil {
		return result, err
	}
	current, err := repo.AgentProjectAssetVersion(a.UserID, a.ProjectID, asset.ID, asset.PrimaryVersionID)
	if err != nil {
		return result, err
	}
	old, err := repo.AssetVersionForProject(a.ProjectID, p.OldVersionID)
	if err != nil {
		return result, err
	}
	next, err := repo.AssetVersionForProject(a.ProjectID, p.NewVersionID)
	if err != nil {
		return result, err
	}
	if old.AssetID != asset.ID || next.AssetID != asset.ID || next.Status != model.AssetVersionStatusConfirmed ||
		!p.Restore && next.ID != current.ID || p.Restore && next.Version >= current.Version ||
		a.Version != "" && a.Version != current.ID {
		return result, creationConflict("仅支持同一资产的正式版本，恢复历史版需要明确选择")
	}
	selected, err := repo.AgentSelectedShotArtifacts(shot, "", "")
	if err != nil {
		return result, err
	}
	if len(selected) != 0 {
		return result, creationConflict("此镜头已有正式成果，请保留原版并另行选择未锁定的镜头")
	}
	version := retakeHash(a.ProjectID, asset.ID, p, ref.Role, current.ID, current.UpdatedAt.UTC(), next.UpdatedAt.UTC())
	result.Version = version
	receipt := map[string]any{"assetId": asset.ID, "shotId": shot.ID, "revisionId": p.RevisionID, "referenceId": p.ReferenceID,
		"role": ref.Role, "oldVersionId": old.ID, "newVersionId": next.ID, "restore": p.Restore,
		"confirmedVersionId": current.ID, "adopted": false, "effect": "仅替换本镜头这一条引用，保留原版本，相关未采用制品标为过期"}
	result.Data = receipt
	if a.Mode == "prepare" {
		return result, nil
	}
	if err := validateProductionReworkBinding(a, version, 0); err != nil {
		return result, err
	}
	var restore []string
	if p.Restore {
		restore = []string{current.ID, current.UpdatedAt.UTC().Format(time.RFC3339Nano)}
	}
	err = repo.Transaction(func(tx *repository.Repository) error {
		if err := checkProductionReworkWrite(ctx, tx, a); err != nil {
			return err
		}
		if err := tx.AdoptProductionShotAsset(a.UserID, a.ProjectID, p.ShotID, p.RevisionID, p.ReferenceID, old.ID, next.ID, time.Now(), restore...); err != nil {
			return err
		}
		saved, err := tx.AgentShotAssetReference(a.UserID, a.ProjectID, p.ShotID, p.ReferenceID)
		if err != nil {
			return err
		}
		if saved.AssetVersionID != next.ID || saved.Role != ref.Role {
			return repository.ErrProjectAssetVersionChanged
		}
		return tx.CheckCloudAgentRunner(a.UserID, a.RunID)
	})
	if errors.Is(err, repository.ErrProjectAssetVersionChanged) || errors.Is(err, gorm.ErrRecordNotFound) {
		return productionResult{}, creationConflict("引用、采用状态或资产版本已改变，请重新核对")
	}
	if err != nil {
		return productionResult{}, err
	}
	receipt["adopted"] = true
	result.ReceiptRef = p.ReferenceID
	return result, nil
}

func (s *Service) productionRework(ctx context.Context, a productionAction) (productionResult, error) {
	var result productionResult
	if err := ctx.Err(); err != nil {
		return result, err
	}
	if a.Domain != "rework" || a.UserID == "" || a.ProjectID == "" || a.ObjectID == "" || a.SourceIndex != nil ||
		a.State == nil || a.State.Request.TargetScope != nil || a.State.Request.Production == nil || !s.productionAssetProjectBound(a) ||
		a.ProductionID == "" || a.ProductionID != a.State.Request.Production.ID || strings.HasPrefix(a.UserID, "t:") {
		return result, BadAuthRequest("请先明确本次制作的短剧项目和剧情段或候选")
	}
	if err := s.checkProductionAssetContext(ctx, a); err != nil {
		return result, err
	}
	if err := s.RequireFeature(FeatureShortDrama); err != nil {
		return result, err
	}
	project, prod, err := s.dramaForUser(a.UserID, a.ProjectID)
	if err != nil {
		return result, err
	}
	if prod.UserID != a.UserID || project.ID != a.ProjectID || project.Type != "short-drama" || project.Status != model.ProjectStatusActive {
		return result, BadAuthRequest("当前短剧不可补拍")
	}
	switch a.Action {
	case "list":
		if a.Mode != "read" || len(a.Params) != 0 && decodeCloudAgentJSONObject(string(a.Params), &struct{}{}) != nil {
			return result, BadAuthRequest("查询补拍候选仅需选择剧情段")
		}
		seg, e := s.repo.DramaSegment(a.ProjectID, a.ObjectID)
		if e != nil {
			return result, dramaLookupError(e)
		}
		rows, e := s.repo.DramaRetakes(a.UserID, a.ProjectID, seg.ID)
		if e != nil {
			return result, e
		}
		items := make([]map[string]any, 0, min(20, len(rows)))
		for _, row := range rows[:min(20, len(rows))] {
			items = append(items, productionRetakeReceipt(&row, seg))
		}
		result.Data = map[string]any{"items": items, "more": len(rows) > len(items), "segmentId": seg.ID,
			"episodeId": seg.EpisodeID, "expectedRevision": seg.Revision, "sourceResourceId": seg.VideoResourceID}
		result.Version = retakeHash(seg.ID, seg.Revision, seg.VideoResourceID, items)
		return result, nil
	case "adopt":
		return s.adoptProductionRetake(ctx, a)
	case "estimate", "create":
		if (a.Action == "estimate" && a.Mode != "read") || (a.Action == "create" && a.Mode != "prepare" && a.Mode != "execute") {
			return result, Forbidden("补拍估价和执行授权不能互换")
		}
	default:
		return result, BadAuthRequest("不支持的局部返工操作")
	}
	var draft DramaRetakeDraft
	if err := decodeCloudAgentJSONObject(string(a.Params), &draft); err != nil {
		return result, cloudAgentJSONArgumentError(err)
	}
	if draft.SegmentID != "" && draft.SegmentID != a.ObjectID || draft.PatchResourceID != "" && strings.TrimSpace(draft.Prompt) != "" {
		return result, BadAuthRequest("请选择同一剧情段，已有补片和重新生成不可混用")
	}
	draft.SegmentID = a.ObjectID
	if a.Mode != "execute" {
		quote, e := s.EstimateDramaRetake(a.UserID, a.ProjectID, draft)
		if e != nil {
			return result, e
		}
		if quote.Blocked != "" {
			return result, BadAuthRequest(quote.Blocked)
		}
		if a.Action == "create" && (quote.QuoteRevision == "" || a.Version != quote.QuoteRevision) {
			return result, creationConflict("请先按当前视频和时段重新估价")
		}
		if a.Action == "create" {
			if a.OperationKey == "" {
				return result, BadAuthRequest("本次补拍缺少操作身份")
			}
			result.NativeJobID = productionRetakeOperation(a.UserID, a.ProductionID, a.OperationKey)
		}
		result.Version, result.Data, result.QuoteMicrocredits = quote.QuoteRevision, quote, quote.CostMicrocredits
		if a.Action == "create" {
			result.Version, err = productionRetakeMediaProof(s.repo.WithContext(ctx), a.UserID, quote.QuoteRevision, draft.SourceResourceID, draft.PatchResourceID)
			if err != nil {
				return productionResult{}, err
			}
		}
		return result, nil
	}
	// Replay with the original signed quote. CreateDramaRetake first checks
	// the operation receipt, and only reprices when no such purchase exists.
	if a.Binding == nil {
		return result, Forbidden("缺少局部补拍审批")
	}
	price := a.Binding.AuthorizedMicrocredits
	if err := validateProductionReworkBinding(a, a.Binding.ObjectVersion, price); err != nil {
		return result, err
	}
	op := productionRetakeOperation(a.UserID, a.ProductionID, a.OperationKey)
	req := CreateDramaRetakeRequest{DramaRetakeDraft: draft, OperationID: op, QuoteRevision: a.Version, MaxMicrocredits: &price}
	row, err := s.createDramaRetakeWithBinding(a.UserID, a.ProjectID, req, func(tx *repository.Repository) error {
		if err := checkProductionReworkWrite(ctx, tx, a); err != nil {
			return err
		}
		proof, err := productionRetakeMediaProof(tx, a.UserID, a.Version, draft.SourceResourceID, draft.PatchResourceID)
		if err != nil {
			return err
		}
		if proof != a.Binding.ObjectVersion {
			return creationConflict("补拍原片或补片发生变化，请重新确认")
		}
		return bindProductionJob(tx.WithCloudAgentRunnerContext(a.State.runnerCtx), a, op)
	})
	if err != nil {
		return result, err
	}
	return s.readProductionRetake(ctx, a.Binding, row.OperationID)
}

func productionRetakeOperation(userID, productionID, operationKey string) string {
	return "agret-" + retakeHash(userID, productionID, operationKey)[:56]
}

// Keep the studio's quote opaque. The additional Agent proof pins both
// media objects, so even an in-place replacement invalidates the grant.
func productionRetakeMediaProof(repo *repository.Repository, userID, version, sourceID, replacementID string) (string, error) {
	signatures := []string{version}
	for _, id := range []string{sourceID, replacementID} {
		if id == "" {
			continue
		}
		media, err := repo.ResourceForUser(userID, id)
		if err != nil {
			return "", dramaLookupError(err)
		}
		if media.Kind != "video" || media.Status != model.ResourceStatusReady || media.Size <= 0 {
			return "", creationConflict("视频资源已失效，请重新选择")
		}
		signatures = append(signatures, projectVisionImageSignature(media))
	}
	return creationHash(signatures), nil
}

func productionRetakeReceipt(row *model.DramaRetake, segment *model.DramaSegment) map[string]any {
	current := row.Status == "adopted" && row.ResourceID != "" && row.ResourceID == segment.VideoResourceID
	return map[string]any{
		"id": row.ID, "episodeId": row.EpisodeID, "segmentId": row.SegmentID, "expectedRevision": row.Revision,
		"sourceResourceId": row.SourceResourceID, "resourceId": row.ResourceID, "fromMs": row.FromMs, "toMs": row.ToMs,
		"durationMs": row.SourceDurationMs, "keepAudio": row.KeepAudio, "costMicrocredits": row.CostMicrocredits,
		"status": row.Status, "adopted": current, "affectsTail": row.ToMs == row.SourceDurationMs,
		"currentSource": row.Revision == segment.Revision && row.SourceResourceID == segment.VideoResourceID,
		"version":       productionRetakeVersion(row), "renderTaskId": row.RenderTaskID, "generateTaskId": row.GenerateTaskID,
	}
}

func productionRetakeVersion(row *model.DramaRetake) string {
	return retakeHash(row.ID, row.ProjectID, row.EpisodeID, row.SegmentID, row.Revision, row.SourceResourceID, row.ResourceID, row.RenderTaskID, row.FromMs, row.ToMs)
}

func (s *Service) adoptProductionRetake(ctx context.Context, a productionAction) (productionResult, error) {
	var result productionResult
	if a.Mode != "prepare" && a.Mode != "execute" {
		return result, Forbidden("正式采用需要单独确认")
	}
	var req AdoptDramaRetakeRequest
	if err := decodeCloudAgentJSONObject(string(a.Params), &req); err != nil {
		return result, cloudAgentJSONArgumentError(err)
	}
	row, err := s.repo.DramaRetake(a.UserID, a.ProjectID, a.ObjectID)
	if err != nil {
		return result, dramaLookupError(err)
	}
	version := productionRetakeVersion(row)
	if req.ExpectedRevision == nil || *req.ExpectedRevision != row.Revision || req.ResourceID == "" || req.ResourceID != row.ResourceID ||
		req.SourceResourceID == "" || req.SourceResourceID != row.SourceResourceID || (a.Version != "" && a.Version != version) {
		return result, dramaSegmentChangedError()
	}
	seg, err := s.repo.DramaSegment(a.ProjectID, row.SegmentID)
	if err != nil {
		return result, dramaLookupError(err)
	}
	if row.Status == "adopted" && a.Mode == "execute" {
		if seg.VideoResourceID != row.ResourceID {
			return result, dramaSegmentChangedError()
		}
	} else if row.Status != "ready" || seg.VideoResourceID != row.SourceResourceID || seg.Revision != row.Revision {
		return result, creationConflict("候选尚未就绪，或原版已更新")
	}
	proof, err := productionRetakeMediaProof(s.repo.WithContext(ctx), a.UserID, version, row.SourceResourceID, row.ResourceID)
	if err != nil {
		return result, err
	}
	result.Version = proof
	if a.Mode == "prepare" {
		result.Data = productionRetakeReceipt(row, seg)
		return result, nil
	}
	if err := validateProductionReworkBinding(a, proof, 0); err != nil {
		return result, err
	}
	row, err = s.adoptDramaRetakeWithBinding(a.UserID, a.ProjectID, a.ObjectID, req, func(tx *repository.Repository) error {
		current, err := productionRetakeMediaProof(tx, a.UserID, version, req.SourceResourceID, req.ResourceID)
		if err != nil {
			return err
		}
		if current != proof {
			return creationConflict("补拍候选版本变化，请重新预览")
		}
		return checkProductionReworkWrite(ctx, tx, a)
	})
	if err != nil {
		return result, err
	}
	seg, err = s.repo.DramaSegment(a.ProjectID, row.SegmentID)
	if err != nil {
		return result, dramaLookupError(err)
	}
	if seg.VideoResourceID != req.ResourceID || seg.EpisodeID != row.EpisodeID || row.Status != "adopted" {
		return result, dramaSegmentChangedError()
	}
	result.ReceiptRef = row.ID
	result.Data = productionRetakeReceipt(row, seg)
	return result, nil
}

func (s *Service) pollProductionQuality(ctx context.Context, a productionAction) (productionResult, error) {
	b := a.Binding
	if b == nil || b.UserID == "" || b.UserID != a.UserID || b.ProductionID == "" || b.ProductionID != a.ProductionID {
		return productionResult{}, Forbidden("缺少当前制作的核验回执")
	}
	if b.Domain == "quality" && b.Action == "scan" {
		return s.pollProductionInspection(ctx, a)
	}
	if b.Domain != "rework" || b.Action != "create" || b.NativeJobID == "" {
		return productionResult{}, BadAuthRequest("此操作没有可接管的后台任务")
	}
	if err := s.RequireFeature(FeatureShortDrama); err != nil {
		return productionResult{}, err
	}
	return s.readProductionRetake(ctx, b, b.NativeJobID)
}

func (s *Service) readProductionRetake(ctx context.Context, b *model.AgentProductionBinding, op string) (productionResult, error) {
	var result productionResult
	if op != productionRetakeOperation(b.UserID, b.ProductionID, b.OperationKey) || (b.NativeJobID != "" && b.NativeJobID != op) {
		return result, creationConflict("补拍回执与原授权不匹配")
	}
	repo := s.repo.WithContext(ctx)
	row, err := repo.DramaRetakeForOperation(b.UserID, b.ProjectID, op)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return result, creationConflict("缺少原补拍记录，请核对原任务，不可重复购买")
	}
	if err != nil {
		return result, err
	}
	p, err := decodeProductionPayload(b)
	if err != nil {
		return result, err
	}
	if b.ObjectID != row.SegmentID || p.Action.Version != row.QuoteRevision || b.AuthorizedMicrocredits != row.CostMicrocredits ||
		b.ReceiptRef != "" && b.ReceiptRef != row.ID {
		return result, creationConflict("补拍原始记录与授权版本不一致")
	}
	seg, err := repo.DramaSegment(b.ProjectID, row.SegmentID)
	if err != nil {
		return result, dramaLookupError(err)
	}
	if seg.EpisodeID != row.EpisodeID {
		return result, dramaSegmentChangedError()
	}
	taskID := firstNonEmpty(row.GenerateTaskID, row.RenderTaskID)
	if taskID == "" || b.TaskID != "" && b.TaskID != taskID {
		return result, creationConflict("缺少匹配的原补拍任务")
	}
	task, err := repo.TaskForUser(b.UserID, taskID)
	if err != nil {
		return result, err
	}
	if task.ProjectID != row.ProjectID || b.OrderID != "" && b.OrderID != task.BillingOrderID ||
		row.GenerateTaskID != "" && (task.Type != "canvas_video" || task.BillingOrderID == "") ||
		row.GenerateTaskID == "" && task.Operation != dramaRetakeRenderOperation {
		return result, creationConflict("补拍任务或原订单归属已变化")
	}
	result.NativeJobID, result.TaskID, result.OrderID, result.ReceiptRef = op, task.ID, task.BillingOrderID, row.ID
	result.Version, result.QuoteMicrocredits = b.ObjectVersion, row.CostMicrocredits
	result.Data = productionRetakeReceipt(row, seg)
	switch row.Status {
	case "rendering", "generating":
		result.Pending = true
	case "ready", "adopted":
		media, err := repo.ResourceForUser(b.UserID, row.ResourceID)
		if err != nil || media.Status != model.ResourceStatusReady || media.Kind != "video" || media.Size <= 0 {
			return result, creationConflict("补拍成品尚未通过资源回读，请核对原任务")
		}
		if row.Status == "ready" && (seg.VideoResourceID != row.SourceResourceID || seg.Revision != row.Revision) ||
			row.Status == "adopted" && seg.VideoResourceID != row.ResourceID {
			return result, dramaSegmentChangedError()
		}
	case "failed":
		return result, BadAuthRequest(firstNonEmpty(row.Error, "本次补拍未通过核验，请保留原片并核对原任务"))
	default:
		return result, creationConflict("补拍状态不明，请核对原任务")
	}
	return result, nil
}
