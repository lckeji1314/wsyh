package app

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"time"

	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
)

// The page pins the complete projected set, never a snapshot supplied by the
// model. At most one compact page enters the model's context. For very large
// projects ask for a unit rather than silently returning a partial graph.
const productionImpactLimit = 4096

type productionAssetQuery struct {
	Kind   string `json:"kind"`
	Facet  string `json:"facet,omitempty"`
	UnitID string `json:"unitId,omitempty"`
	Offset int    `json:"offset,omitempty"`
	Limit  int    `json:"limit,omitempty"`
}

func (s *Service) productionAssets(ctx context.Context, a productionAction) (productionResult, error) {
	if a.Action == "adopt" {
		return s.adoptProductionAsset(ctx, a)
	}
	var result productionResult
	if err := ctx.Err(); err != nil {
		return result, err
	}
	if a.Mode != "read" || a.Domain != "assets" || (a.Action != "impact" && a.Action != "read") || a.UserID == "" || strings.HasPrefix(a.UserID, "t:") || a.State == nil || a.State.Request.Production == nil || a.State.Request.TargetScope != nil || a.ProductionID == "" || a.ProductionID != a.State.Request.Production.ID {
		return result, Forbidden("当前制作未授权读取资产影响范围")
	}
	var q productionAssetQuery
	if len(a.Params) > 0 {
		if err := decodeCloudAgentJSONObject(string(a.Params), &q); err != nil {
			return result, cloudAgentJSONArgumentError(err)
		}
	}
	if q.Kind == "" && a.SourceIndex != nil {
		q.Kind = "source"
	}
	if q.Facet == "" {
		q.Facet = "all"
	}
	if q.Limit == 0 {
		q.Limit = 12
	}
	if q.Limit < 1 || q.Limit > 20 || q.Offset < 0 || q.Offset > productionImpactLimit || q.Offset > 0 && a.Version == "" ||
		!slices.Contains([]string{"all", "appearance", "voice"}, q.Facet) || len(q.UnitID) > 80 {
		return result, BadAuthRequest("请指定有效的影响类别，续页沿用前页版本，每页最多 20 条")
	}
	if q.Kind == "source" {
		return s.productionSourceImpact(ctx, a, q)
	}
	req := a.State.Request
	if a.SourceIndex != nil || a.ProjectID == "" || !s.productionAssetProjectBound(a) || a.ObjectID == "" ||
		(req.PageContext != nil && req.PageContext.Kind == "drama" && req.PageContext.ProjectID != a.ProjectID) {
		return result, Forbidden("只可核对已指定项目内的资产")
	}
	repo := s.runnerRepo(a.State).WithContext(ctx)
	if err := s.checkProductionAssetContext(ctx, a); err != nil {
		return result, err
	}
	project, err := repo.ProjectForUser(a.UserID, a.ProjectID)
	if err != nil {
		return result, projectMemoryLookup(err)
	}
	if project.Status != model.ProjectStatusActive {
		return result, BadAuthRequest("项目已归档")
	}
	switch q.Kind {
	case "drama":
		if err := s.RequireFeature(FeatureShortDrama); err != nil {
			return result, err
		}
		if project.Type != "short-drama" {
			return result, BadAuthRequest("请选择短剧项目")
		}
		return productionDramaImpact(repo, a, q)
	case "project":
		return productionProjectImpact(repo, a, q, project.Revision)
	default:
		return result, BadAuthRequest("请指定 drama、project 或 source 来源")
	}
}

func (s *Service) productionAssetProjectBound(a productionAction) bool {
	if a.State == nil || a.State.Request.Production == nil || a.ProductionID == "" || a.ProductionID != a.State.Request.Production.ID {
		return false
	}
	id := a.State.Request.Production.ProjectID
	return id == a.ProjectID || id == "" && a.ProjectID != "" && s.directorDramaProjectAllowed(a.UserID, a.ProductionID, a.ProjectID)
}

func (s *Service) checkProductionAssetContext(ctx context.Context, a productionAction) error {
	req := a.State.Request
	if req.PageContext != nil {
		if req.PageContext.Kind == "drama" && req.PageContext.ProjectID != a.ProjectID {
			return Forbidden("当前页面已切换短剧项目")
		}
		if err := s.authorizeAgentPage(a.UserID, req.PageContext); err != nil {
			return err
		}
	}
	if req.CanvasID != "" {
		canvas, err := s.repo.WithContext(ctx).CanvasProjectMetadataForUser(a.UserID, req.CanvasID)
		if err != nil {
			return projectMemoryLookup(err)
		}
		if req.MemoryScope != "" && req.MemoryScope != cloudAgentMemoryScope(req, canvas) {
			return creationConflict("画布绑定已变化，请重新确认制作范围")
		}
	}
	return ctx.Err()
}

func productionImpactPage(a productionAction, q productionAssetQuery, header map[string]any, rows []map[string]any) (productionResult, error) {
	if len(rows) > productionImpactLimit {
		return productionResult{}, productionImpactTooLarge()
	}
	version := creationHash([]any{"asset-impact-v1", a.UserID, a.ProductionID, a.ProjectID, a.ObjectID, a.Action, q.Kind, q.Facet, q.UnitID, header, rows})
	if a.Version != "" && a.Version != version {
		return productionResult{}, creationConflict("关联版本或影响范围已变化，请重新读取第一页")
	}
	if q.Offset > len(rows) {
		return productionResult{}, BadAuthRequest("页码超出当前影响范围")
	}
	header["evidence"] = "business_references"
	header["kind"], header["facet"] = q.Kind, q.Facet
	header["impactVersion"] = version
	if a.Action == "impact" || q.Kind == "project" {
		end := min(q.Offset+q.Limit, len(rows))
		if a.Action == "read" {
			header["confirmedHistory"] = rows[q.Offset:end]
		} else {
			header["items"] = rows[q.Offset:end]
			header["requiresQuote"] = len(rows) > 0
		}
		header["total"] = len(rows)
		header["offset"] = q.Offset
		header["hasMore"] = end < len(rows)
		if end < len(rows) {
			header["nextOffset"] = end
		}
	}
	return productionResult{Data: header, Version: version}, nil
}

func productionImpactTooLarge() error {
	return BadAuthRequest("关联范围过大，请按单集或章节分段核对")
}

func productionProjectImpact(repo *repository.Repository, a productionAction, q productionAssetQuery, revision int64) (productionResult, error) {
	asset, err := repo.AssetForUser(a.UserID, a.ObjectID)
	if err != nil {
		return productionResult{}, projectMemoryLookup(err)
	}
	v, err := repo.AgentProjectAssetVersion(a.UserID, a.ProjectID, asset.ID, asset.PrimaryVersionID)
	if err != nil {
		return productionResult{}, projectMemoryLookup(err)
	}
	if q.Facet == "voice" && asset.Category != model.AssetCategoryCharacter {
		return productionResult{}, BadAuthRequest("所选项目资产不是角色")
	}
	header := map[string]any{"projectId": a.ProjectID, "projectRevision": revision, "objectId": asset.ID, "version": v.ID, "confirmedVersionId": v.ID, "confirmedUpdatedAt": v.UpdatedAt.UTC().Format(time.RFC3339Nano), "primaryVersionId": asset.PrimaryVersionID, "category": asset.Category}
	rows := make([]map[string]any, 0)
	if a.Action == "impact" {
		links, err := repo.AgentAssetShotLinks(a.UserID, a.ProjectID, asset.ID, q.UnitID, productionImpactLimit+1)
		if err != nil {
			return productionResult{}, err
		}
		if len(links) > productionImpactLimit {
			return productionResult{}, productionImpactTooLarge()
		}
		for _, link := range links {
			protected := link.ArtifactID != "" || link.InFlight || link.Role == "output" || slices.Contains([]string{"locked", "approved", "confirmed"}, link.ShotStatus)
			row := map[string]any{"referenceId": link.ReferenceID, "role": link.Role, "shotId": link.ShotID, "revisionId": link.RevisionID, "unitId": link.UnitID, "assetVersionId": link.AssetVersionID, "confirmedVersionId": v.ID, "versionDiffers": link.AssetVersionID != v.ID, "protected": protected, "inFlight": link.InFlight, "evidence": "linked_version"}
			if link.ArtifactID != "" {
				row["artifactId"], row["artifactVersion"], row["artifactType"] = link.ArtifactID, link.ArtifactVersion, link.ArtifactType
				row["resourceId"], row["selected"] = link.ResourceID, true
			}
			rows = append(rows, row)
		}
		// A project reference identifies a version, not the set of pixels
		// or individual voice tracks actually sent to the provider.
		header["coverage"] = "shot_version_links"
	} else {
		history, err := repo.AgentConfirmedAssetHistory(a.UserID, a.ProjectID, asset.ID, v.Version, productionImpactLimit+1)
		if err != nil {
			return productionResult{}, err
		}
		for _, old := range history {
			rows = append(rows, map[string]any{"versionId": old.ID, "version": old.Version, "updatedAt": old.UpdatedAt.UTC().Format(time.RFC3339Nano)})
		}
	}
	return productionImpactPage(a, q, header, rows)
}

func (s *Service) productionSourceImpact(ctx context.Context, a productionAction, q productionAssetQuery) (productionResult, error) {
	req := a.State.Request
	if a.SourceIndex == nil || *a.SourceIndex < 0 || *a.SourceIndex >= len(req.ProfessionalSources) || a.ObjectID != "" || q.UnitID != "" || a.ProductionID == "" ||
		(a.ProjectID != "" && !s.productionAssetProjectBound(a)) {
		return productionResult{}, Forbidden("专业引用限定为本轮已绑定的来源")
	}
	i := *a.SourceIndex
	tool := map[string]string{"persona": agenttool.PersonaGetProfile, "ecommerce": agenttool.EcommerceGetProduct, "remake": agenttool.RemakeGetAnalysis}[req.ProfessionalSources[i].Type]
	if tool == "" || !cloudAgentToolAllowed(req, tool) {
		return productionResult{}, Forbidden("专业资料权限已失效")
	}
	bound, err := s.boundProfessionalSource(a.UserID, req, i, tool)
	if err != nil {
		return productionResult{}, err
	}
	header := bound.summary(i)
	delete(header, "description")
	header["nativeVersion"], header["version"] = bound.version, bound.source.Version
	header["coverage"] = "current_production_input_resource_only"
	rows := make([]map[string]any, 0)
	if bound.source.ResourceID == "" || q.Facet == "voice" {
		header["coverage"] = "insufficient_resource_evidence"
	} else if a.Action == "impact" {
		links, err := s.runnerRepo(a.State).WithContext(ctx).AgentProductionResourceLinks(a.UserID, a.ProductionID, bound.source.ResourceID, productionImpactLimit+1)
		if err != nil {
			return productionResult{}, err
		}
		for _, link := range links {
			rows = append(rows, map[string]any{"stepId": link.StepID, "shotId": link.ShotID, "unitId": link.UnitID, "taskId": link.TaskID, "status": link.Status, "outputResourceId": link.ResourceID, "evidence": "input_resource", "protected": true})
		}
	}
	return productionImpactPage(a, q, header, rows)
}

func productionDramaImpact(repo *repository.Repository, a productionAction, q productionAssetQuery) (productionResult, error) {
	prod, err := repo.DramaProduction(a.ProjectID)
	if err != nil {
		return productionResult{}, dramaLookupError(err)
	}
	if prod.UserID != a.UserID {
		return productionResult{}, Forbidden("短剧作品归属不匹配")
	}
	cast, err := repo.DramaCast(a.ProjectID, a.ObjectID)
	if err != nil {
		return productionResult{}, dramaLookupError(err)
	}
	if q.Facet == "voice" && (cast.Kind != "character" || cast.ParentID != "") {
		return productionResult{}, BadAuthRequest("声音影响请从角色本体读取")
	}
	header := map[string]any{"projectId": a.ProjectID, "projectRevision": prod.Revision, "objectId": cast.ID, "version": fmt.Sprint(cast.Revision), "revision": cast.Revision, "castKind": cast.Kind, "parentId": cast.ParentID, "locked": cast.Locked, "imageResourceId": cast.ImageResourceID, "imageVersion": cast.ImageVersion}
	rows := make([]map[string]any, 0)
	if a.Action == "read" {
		return productionImpactPage(a, q, header, rows)
	}
	shots, err := repo.AgentDramaShotLinks(a.UserID, a.ProjectID, q.UnitID, productionImpactLimit+1)
	if err != nil {
		return productionResult{}, err
	}
	if len(shots) > productionImpactLimit {
		return productionResult{}, productionImpactTooLarge()
	}
	deps, err := repo.AgentDramaDependencies(a.UserID, a.ProjectID, q.UnitID, cast.ID, 4*productionImpactLimit+1)
	if err != nil {
		return productionResult{}, err
	}
	if len(deps) > 4*productionImpactLimit {
		return productionResult{}, productionImpactTooLarge()
	}
	casts, err := repo.DramaCasts(a.ProjectID)
	if err != nil {
		return productionResult{}, err
	}
	rows, err = productionDramaLinks(*cast, casts, shots, deps, q.Facet)
	if err != nil {
		return productionResult{}, err
	}
	header["coverage"] = "script_and_current_tasks"
	header["unitId"] = q.UnitID
	return productionImpactPage(a, q, header, rows)
}

// Compare role-specific references. A named outfit suppresses the actor's
// base appearance on that shot, but does not replace the actor's voice.
// Never extend a tail chain just because two shots are adjacent.
func productionDramaLinks(cast model.DramaCast, casts []model.DramaCast, shots []repository.AgentDramaShotLink, deps []model.DramaDependencySnapshot, facet string) ([]map[string]any, error) {
	parents := map[string]string{}
	speakers := production.NewCastIndex()
	for _, c := range casts {
		if c.ParentID != "" {
			parents[c.ID] = c.ParentID
		} else if c.Kind == "character" {
			speakers.Add(c.ID, append([]string{c.Name}, decodeStringList(c.AliasesJSON)...)...)
		}
	}
	bySegment := map[string][]model.DramaDependencySnapshot{}
	for _, d := range deps {
		bySegment[d.SegmentID] = append(bySegment[d.SegmentID], d)
	}
	rows := []map[string]any{}
	var previous repository.AgentDramaShotLink
	previousAffected := false
	for len(shots) > 0 {
		seg := shots[0]
		count := 1
		for count < len(shots) && shots[count].EpisodeID == seg.EpisodeID && shots[count].SegmentIndex == seg.SegmentIndex {
			count++
		}
		group := shots[:count]
		shots = shots[count:]
		// No segment yet is a valid script-only reference, never a video.
		recorded := bySegment[seg.SegmentID]
		hasInput, changed, tail := false, false, false
		firstFrame, taskID := "", ""
		for _, d := range recorded {
			if d.Kind == "first_frame" && previousAffected && previous.EpisodeID == seg.EpisodeID && previous.SegmentIndex+1 == seg.SegmentIndex && d.ResourceID != "" && d.ResourceID == previous.TailFrameResourceID {
				tail, firstFrame = true, d.ResourceID
			}
			if d.Kind == "image" && facet != "voice" || d.Kind == "audio" && facet != "appearance" {
				taskID = d.TaskID
				hasInput = true
				changed = changed || d.InputRevision != cast.Revision || d.Revision != seg.SegmentRevision
			}
		}
		base := func(reason string) map[string]any {
			m := map[string]any{"episodeId": seg.EpisodeID, "episodeNumber": seg.EpisodeNumber, "episodeRevision": seg.EpisodeRevision, "segmentId": seg.SegmentID, "segmentIndex": seg.SegmentIndex, "segmentRevision": seg.SegmentRevision, "evidence": reason, "approved": seg.Approved, "manual": seg.Manual, "protected": cast.Locked || seg.Approved || seg.Manual || seg.VideoResourceID != "" || seg.FinalResourceID != "", "inputVersionDiffers": changed}
			if seg.VideoResourceID != "" {
				m["resourceId"], m["videoStatus"] = seg.VideoResourceID, seg.VideoStatus
			}
			if seg.FinalResourceID != "" {
				m["finalResourceId"], m["finalStale"] = seg.FinalResourceID, seg.FinalStale
			}
			if hasInput {
				m["inputTaskId"] = taskID
			}
			if tail {
				m["dependsOnSegmentId"], m["firstFrameResourceId"] = previous.SegmentID, firstFrame
			}
			return m
		}
		start := len(rows)
		for _, sh := range group {
			looks := decodeStringList(sh.LookCastIDsJSON)
			visual := sh.SceneCastID == cast.ID || slices.Contains(decodeStringList(sh.PropIDsJSON), cast.ID) ||
				slices.Contains(looks, cast.ID) || slices.Contains(decodeStringList(sh.CastIDsJSON), cast.ID) && !slices.ContainsFunc(looks, func(id string) bool { return parents[id] == cast.ID })
			voice := false
			if cast.Kind == "character" && cast.ParentID == "" && sh.HasDialogue && sh.AudioCastIDsJSON == "" && len(recorded) == 0 {
				name, _ := production.SpeakerIdentity(strings.TrimSpace(sh.Speaker))
				id, ok := speakers.Lookup(name)
				voice = ok && id == cast.ID
			}
			if !(visual && facet != "voice" || voice && facet != "appearance") {
				continue
			}
			item := base("script")
			item["shotId"], item["position"], item["shotVersion"] = sh.ShotID, sh.Position, sh.ShotUpdated.UTC().Format(time.RFC3339Nano)
			rows = append(rows, item)
		}
		selected := facet != "voice" && slices.Contains(decodeStringList(seg.ReferenceCastIDsJSON), cast.ID) ||
			facet != "appearance" && slices.Contains(decodeStringList(seg.AudioCastIDsJSON), cast.ID)
		// A segment-level input does not prove that an asset appeared in
		// every shot. Use one segment row for an input-only dependency.
		if start == len(rows) {
			switch {
			case hasInput:
				rows = append(rows, base("task_input"))
			case selected:
				rows = append(rows, base("manual_reference"))
			case tail:
				rows = append(rows, base("tail_frame"))
			}
		}
		previous, previousAffected = seg, start != len(rows)
	}
	return rows, nil
}
