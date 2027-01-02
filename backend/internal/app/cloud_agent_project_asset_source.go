package app

import (
	"encoding/json"
	"strings"

	"yingce/backend/internal/model"
)

func (s *Service) resolveAssetMemory(scope model.AgentProjectMemoryScope, subjectKind, subjectID, facet string, src AgentMemorySource) (agentMemoryResolution, error) {
	if scope.UserID == "" || (scope.ProjectKind != "project" && scope.ProjectKind != "drama") || scope.ProjectID == "" || subjectID == "" || src.ID == "" || src.TimeMS != 0 {
		return agentMemoryResolution{}, BadAuthRequest("请选择当前项目内的资产或镜头")
	}
	if scope.OwnerKey != scope.UserID {
		teamID, team := model.TeamIDFromContentKey(scope.OwnerKey)
		if !team || teamID == "" {
			return agentMemoryResolution{}, BadAuthRequest("项目归属不匹配")
		}
		if _, err := s.requireTeamMember(scope.UserID, teamID, false); err != nil {
			return agentMemoryResolution{}, err
		}
	}
	project, err := s.repo.ProjectForUser(scope.OwnerKey, scope.ProjectID)
	if err != nil {
		return agentMemoryResolution{}, err
	}
	if project.Status != model.ProjectStatusActive {
		return agentMemoryResolution{}, BadAuthRequest("项目已归档")
	}
	if src.Type == "shot" && subjectKind == "shot" {
		return s.resolveProjectShotMemory(scope.ProjectID, facet, src)
	}
	if src.Type != "asset" {
		return agentMemoryResolution{}, BadAuthRequest("记忆对象与来源类别不匹配")
	}
	asset, err := s.repo.AssetForUser(scope.OwnerKey, src.ID)
	if err != nil {
		return agentMemoryResolution{}, err
	}
	if !projectMemoryAssetMatches(asset.Category, subjectKind, facet) {
		return agentMemoryResolution{}, BadAuthRequest("项目资产类别与记忆属性不匹配")
	}
	version, err := s.repo.AgentProjectAssetVersion(scope.OwnerKey, scope.ProjectID, asset.ID, asset.PrimaryVersionID)
	if err != nil {
		return agentMemoryResolution{}, err
	}
	if src.SubID != "" && src.SubID != version.ID {
		return agentMemoryResolution{}, BadAuthRequest("资产已换用其他正式版本")
	}
	if facet == "voice" {
		return s.resolveProjectVoiceMemory(scope.OwnerKey, version.ID, src)
	}
	var definition map[string]any
	if version.DefinitionJSON != "" && json.Unmarshal([]byte(version.DefinitionJSON), &definition) != nil {
		return agentMemoryResolution{}, BadAuthRequest("项目资产定义无效")
	}
	reps, err := s.repo.AssetRepresentations(version.ID)
	if err != nil {
		return agentMemoryResolution{}, err
	}
	rep, value := projectAssetMemoryDetail(reps, definition, facet, src)
	// 直接从上传文件加入项目的首版没有表示项，资源身份与资产 ID 一致。
	if len(reps) == 0 && version.Version == 1 && src.VariantID == "" {
		if storage, _, _, _ := projectAssetPreview(asset.PayloadJSON); storage == "resource:"+asset.ID {
			rep.ResourceID = asset.ID
		}
	}
	if (src.VariantID != "" && rep.ID != src.VariantID) || (src.ResourceID != "" && rep.ResourceID != src.ResourceID) ||
		(facet == "reference" && rep.ResourceID == "") {
		return agentMemoryResolution{}, BadAuthRequest("所选资源不属于当前正式版本")
	}
	if value == "" {
		switch {
		case facet == "description":
			value = asset.Title
		case rep.ResourceID != "":
			value = "资产参考素材 " + asset.Title + "，仅有素材信息"
		default:
			return agentMemoryResolution{}, BadAuthRequest("资产中未记录该属性")
		}
	}
	return projectAssetMemoryResult([]any{version.ID, version.Version, rep.ID, rep.Role}, value, rep.ResourceID, true)
}

func projectMemoryAssetMatches(category model.AssetCategory, kind, facet string) bool {
	basic := facet == "description" || facet == "reference"
	switch kind {
	case "character":
		return category == model.AssetCategoryCharacter && (basic || facet == "appearance" || facet == "clothing" || facet == "hair" || facet == "voice")
	case "product":
		return (category == model.AssetCategoryMaterial || category == model.AssetCategoryProp) && (basic || facet == "appearance" || facet == "packaging" || facet == "material")
	case "scene":
		return category == model.AssetCategoryEnvironment && (basic || facet == "layout" || facet == "appearance")
	case "project":
		return basic && category != model.AssetCategoryArk
	}
	return false
}

func projectAssetMemoryDetail(reps []model.AssetRepresentation, definition map[string]any, facet string, src AgentMemorySource) (model.AssetRepresentation, string) {
	var rep model.AssetRepresentation
	active := stringField(definition, "activeOutfitId")
	// 同一张图可能同时是主图、三视图和造型图。回读已冻结的资源 ID
	// 时仍按原优先级选择表示项，避免被第一条同图记录误判为换版。
	for _, item := range reps {
		if item.ResourceID == "" || (src.VariantID != "" && item.ID != src.VariantID) ||
			(src.ResourceID != "" && item.ResourceID != src.ResourceID) {
			continue
		}
		switch {
		case src.VariantID != "":
			rep = item
		case facet == "clothing" && active != "" && projectAssetOutfitID(item) == active:
			rep = item
		case item.Role == "primary" || (src.ResourceID != "" && rep.ID == ""):
			rep = item
			continue
		default:
			continue
		}
		break
	}
	if facet == "clothing" && strings.HasPrefix(rep.Role, "outfit:") {
		outfitID := projectAssetOutfitID(rep)
		outfits, _ := definition["outfits"].([]any)
		for _, raw := range outfits {
			outfit, _ := raw.(map[string]any)
			if outfitID != "" && stringField(outfit, "id") == outfitID && stringField(outfit, "resourceId") == rep.ResourceID {
				return rep, stringField(outfit, "clothing")
			}
		}
		return rep, ""
	}
	if facet == "reference" {
		return rep, ""
	}
	value := stringField(definition, facet)
	if facet == "hair" {
		value = firstNonEmpty(value, stringField(definition, "hairstyle"), stringField(definition, "hairStyle"))
	}
	return rep, value
}

func projectAssetOutfitID(rep model.AssetRepresentation) string {
	if !strings.HasPrefix(rep.Role, "outfit:") {
		return ""
	}
	var meta struct {
		OutfitID string `json:"outfitId"`
	}
	if json.Unmarshal([]byte(rep.MetadataJSON), &meta) == nil && meta.OutfitID != "" {
		return meta.OutfitID
	}
	return strings.TrimPrefix(rep.Role, "outfit:")
}

func (s *Service) resolveProjectVoiceMemory(ownerKey, versionID string, src AgentMemorySource) (agentMemoryResolution, error) {
	// 音色身份来自绑定档案。试听文件、供应商标识和使用授权不随记忆传递。
	if src.ResourceID != "" || src.VariantID != "" {
		return agentMemoryResolution{}, BadAuthRequest("声音档案不接受图片或试听资源")
	}
	binding, err := s.repo.CharacterVoiceBinding(versionID)
	if err != nil {
		return agentMemoryResolution{}, err
	}
	profile, err := s.repo.VoiceProfileForUser(ownerKey, binding.VoiceProfileID)
	if err != nil {
		return agentMemoryResolution{}, err
	}
	if profile.Status != "active" {
		return agentMemoryResolution{}, BadAuthRequest("声音档案已停用")
	}
	return projectAssetMemoryResult([]any{versionID, binding.ID, binding.UpdatedAt, profile.ID, profile.UpdatedAt},
		strings.Join([]string{profile.Name, profile.Language, profile.Timbre}, " "), "", true)
}

func (s *Service) resolveProjectShotMemory(projectID, facet string, src AgentMemorySource) (agentMemoryResolution, error) {
	shot, err := s.repo.ShotForProject(projectID, src.ID)
	if err != nil {
		return agentMemoryResolution{}, err
	}
	if shot.CurrentRevisionID == "" || (src.SubID != "" && shot.CurrentRevisionID != src.SubID) {
		return agentMemoryResolution{}, BadAuthRequest("镜头修订已变更")
	}
	revision, err := s.repo.ShotRevisionForShot(shot.ID, shot.CurrentRevisionID)
	if err != nil {
		return agentMemoryResolution{}, err
	}
	var value string
	switch facet {
	case "continuity":
		value = strings.Join([]string{revision.ContinuityNotes, revision.ShotSize, revision.CameraAngle, revision.CameraMovement, revision.Action}, " ")
	case "description":
		value = strings.Join([]string{shot.Title, revision.PlotDescription, revision.Action}, " ")
	case "reference":
		value = "镜头参考素材 " + shot.Title + "，仅有素材信息"
	default:
		return agentMemoryResolution{}, BadAuthRequest("镜头不支持该属性")
	}
	var artifact model.ShotArtifact
	if facet == "reference" || src.VariantID != "" || src.ResourceID != "" {
		rows, err := s.repo.AgentSelectedShotArtifacts(shot, src.VariantID, src.ResourceID)
		if err != nil {
			return agentMemoryResolution{}, err
		}
		if len(rows) != 1 {
			return agentMemoryResolution{}, BadAuthRequest("请指定本镜当前修订中唯一已选的有效产物")
		}
		artifact = rows[0]
	}
	// 工作流登记产物时也会自动 selected，不能据此宣称用户已采纳。
	return projectAssetMemoryResult([]any{shot.ID, revision.ID, artifact.ID, artifact.Version}, value, artifact.ResourceID, false)
}

func projectAssetMemoryResult(identity []any, raw, resourceID string, adopted bool) (agentMemoryResolution, error) {
	value, err := agentMemoryValidateText(truncateRunes(agentMemoryNormalizeText(raw), agentMemoryEntryMaxRunes-3), "项目来源")
	if err != nil {
		return agentMemoryResolution{}, err
	}
	return agentMemoryResolution{
		Version: creationHash([]any{identity, resourceID, value}), Value: value,
		ResourceID: resourceID, Adopted: adopted,
	}, nil
}
