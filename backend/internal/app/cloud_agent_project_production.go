package app

import (
	"strings"
	"unicode/utf8"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
)

// 每次都回到当前授权的业务对象读取。版本由服务端计算，客户端的资源编号
// 只用于从实际绑定中选取或核对，不能直接作为查询素材库的凭据。
func (s *Service) resolveProductionMemory(scope model.AgentProjectMemoryScope, subjectKind, subjectID, facet string, src AgentMemorySource) (agentMemoryResolution, error) {
	return s.resolveProductionMemoryCached(scope, subjectKind, subjectID, facet, src, nil)
}

func (s *Service) resolveProductionMemoryCached(scope model.AgentProjectMemoryScope, subjectKind, subjectID, facet string, src AgentMemorySource, cache *productionMemoryCache) (agentMemoryResolution, error) {
	var result agentMemoryResolution
	var err error
	if scope.UserID == "" || scope.OwnerKey != scope.UserID || scope.ProjectID == "" || src.ID == "" || subjectID == "" || src.TimeMS != 0 {
		return result, BadAuthRequest("缺少创作记忆来源或归属")
	}
	switch src.Type {
	case "drama":
		result, err = s.resolveDramaMemory(scope, subjectKind, subjectID, facet, src)
	case "canvas", "previs":
		result, err = s.resolveCanvasMemory(scope, subjectKind, subjectID, facet, src, cache)
	default:
		err = BadAuthRequest("未知创作记忆来源")
	}
	if err != nil {
		return agentMemoryResolution{}, err
	}
	if src.ResourceID != "" && src.ResourceID != result.ResourceID {
		return agentMemoryResolution{}, BadAuthRequest("素材已变化或不属于指定来源")
	}
	value := agentMemoryNormalizeText(result.Value)
	if mcpRecordPrivate(value) || !agentMemoryProposalTextSafe(value) || strings.ContainsAny(value, "{}") {
		return agentMemoryResolution{}, BadAuthRequest("来源含有链接、敏感内容或结构化数据")
	}
	result.Value = truncateRunes(value, agentMemoryEntryMaxRunes-3)
	if result.Version == "" || result.Value == "" || (facet == "reference" && result.ResourceID == "") {
		return agentMemoryResolution{}, BadAuthRequest("来源没有该属性的有效记录")
	}
	return result, nil
}

func (s *Service) resolveDramaMemory(scope model.AgentProjectMemoryScope, kind, id, facet string, src AgentMemorySource) (agentMemoryResolution, error) {
	var result agentMemoryResolution
	if scope.ProjectKind != "drama" && scope.ProjectKind != "project" {
		return result, BadAuthRequest("短剧来源必须属于当前个人作品")
	}
	page := &CloudAgentPageContext{Kind: "drama", ProjectID: scope.ProjectID}
	if kind == "shot" {
		if src.SubID != id || (facet != "continuity" && (facet != "description" || src.VariantID != "")) {
			return result, BadAuthRequest("请指定当前集内的镜头，剧情事实仅用于连续性")
		}
		page.EpisodeID, page.ShotID = src.ID, src.SubID
	}
	target, err := cloudAgentDramaPageTarget(s.repo, scope.UserID, page, "", "")
	if err != nil {
		return result, err
	}
	if target.Project.Status == model.ProjectStatusArchived {
		return result, BadAuthRequest("短剧项目已归档")
	}
	if kind == "shot" {
		return s.resolveDramaShotMemory(target, facet, src.VariantID)
	}
	if (kind != "character" && kind != "scene") || id != src.ID || src.VariantID != "" {
		return result, BadAuthRequest("短剧设定与记忆对象不匹配")
	}
	cast, err := s.repo.DramaCast(scope.ProjectID, id)
	if err != nil {
		return result, dramaLookupError(err)
	}
	if cast.Kind != kind || cast.ParentID != "" {
		return result, BadAuthRequest("请从角色本体或场景设定读取")
	}
	selected := cast
	if src.SubID != "" {
		selected, err = s.repo.DramaCast(scope.ProjectID, src.SubID)
		if err != nil {
			return result, dramaLookupError(err)
		}
		if kind != "character" || selected.Kind != kind || selected.ParentID != cast.ID {
			return result, BadAuthRequest("该造型不属于指定角色")
		}
	}
	switch facet {
	case "description":
		result.Value = strings.Join(nonEmpty(cast.Name, selected.LookName, selected.Description, selected.Appearance), " · ")
	case "appearance":
		result.Value = selected.Appearance
	case "layout":
		if kind == "scene" {
			result.Value = strings.Join(nonEmpty(selected.Description, selected.Appearance), " · ")
		}
	case "clothing":
		if selected.ParentID != "" {
			result.Value = strings.Join(nonEmpty(selected.LookName, selected.Appearance), " · ")
		}
	case "voice":
		if kind != "character" {
			return result, BadAuthRequest("场景没有角色声音")
		}
		result.Value, result.ResourceID = cast.VoiceInstructions, cast.VoiceSampleResourceID
		if cast.VoiceProfileID != "" {
			profile, err := s.repo.VoiceProfileForUser(scope.OwnerKey, cast.VoiceProfileID)
			if err != nil {
				return result, dramaLookupError(err)
			}
			if profile.Status != "active" || profile.SampleResourceID != cast.VoiceSampleResourceID {
				return result, BadAuthRequest("短剧声音档案已变化")
			}
			result.Value = strings.Join(nonEmpty(profile.Name, profile.Language, profile.Timbre, result.Value), " · ")
		}
	case "reference":
		if selected.ImageStatus == model.DramaMediaReady && selected.ImageResourceID != "" {
			result.ResourceID = selected.ImageResourceID
			result.Value = strings.Join(nonEmpty(cast.Name, selected.LookName, "短剧当前参考图"), " · ")
			// 自动生成也可能进入 ready 槽位。只有锁定的当前图可标记采用。
			result.Adopted = selected.Locked
		}
	}
	if result.ResourceID != "" {
		resource, err := s.repo.ResourceForUser(scope.OwnerKey, result.ResourceID)
		if err != nil {
			return result, dramaLookupError(err)
		}
		mediaType := "image/"
		if facet == "voice" {
			mediaType = "audio/"
		}
		if resource.Status != model.ResourceStatusReady || !strings.HasPrefix(strings.ToLower(resource.MimeType), mediaType) {
			return result, BadAuthRequest("短剧素材已失效或媒体类型不匹配")
		}
	}
	result.Version = creationHash([]any{cast.Revision, selected.Revision, selected.ImageVersion, selected.Locked, cast.VoiceProfileID, result.Value, result.ResourceID})
	return result, nil
}

func (s *Service) resolveDramaShotMemory(target *cloudAgentDramaPageSelection, facet, factID string) (agentMemoryResolution, error) {
	var result agentMemoryResolution
	shot := target.Shot
	if target.Episode == nil || shot == nil || shot.DeleteAfter != nil {
		return result, BadAuthRequest("镜头已移除")
	}
	version := []any{target.Episode.Revision, shot}
	if facet == "description" {
		result.Value = strings.Join(nonEmpty(shot.Scene, shot.ShotSize, shot.Camera, shot.Action), " · ")
		result.Version = creationHash(version)
		return result, nil
	}
	snapshot, err := s.loadDramaStorySnapshot(target.Project.ID, target.Episode.ID, *shot)
	if err != nil {
		return result, err
	}
	shots := []model.DramaShot{*shot}
	if snapshot.timelineConflict(shots) != nil {
		return result, BadAuthRequest("镜头时序冲突，请在短剧工坊核对后再引用")
	}
	// 沿用短剧生成中的时序与相关主体过滤。只保留整条事实，避免截断否定词。
	if snapshot.segmentContext(shots) == "" {
		return result, BadAuthRequest("该镜头没有时序明确、证据有效的连续性记录")
	}
	at := snapshot.point(shot.Position + 1)
	version = append(version, snapshot.timelineDigest(shots))
	const limit = agentMemoryEntryMaxRunes - 3
	clock := snapshot.storyContext(nil, shots, nil, limit)
	if factID != "" {
		// 时序事实按播放镜序生效，不参与普通事实按故事时间的筛选。
		for _, mark := range snapshot.timeline.Resolve(shot.Position + 1).Facts {
			if mark.ID == factID {
				result.Value, result.Adopted = clock, true
				result.Version = creationHash(append(version, mark.ID, mark.Revision, mark.SourceHash))
				return result, nil
			}
		}
	}
	relevant := map[string]bool{shot.SceneCastID: true}
	for _, id := range append(decodeStringList(shot.CastIDsJSON), decodeStringList(shot.PropIDsJSON)...) {
		relevant[id] = true
	}
	if shot.Dialogue != "" && !production.IsNarrator(shot.Speaker) {
		name, _ := production.SpeakerIdentity(shot.Speaker)
		if id, ok := snapshot.speakers.Lookup(name); ok {
			relevant[id] = true
		}
	}
	conflicts := make(map[string]bool)
	for _, issue := range snapshot.issues {
		if issue.Code == "story_conflict" {
			for _, id := range issue.FactIDs {
				conflicts[id] = true
			}
		}
	}
	var current []model.DramaStoryFact
	for _, f := range production.StoryFactsAt(snapshot.active, at) {
		if factID != "" && f.ID != factID {
			continue
		}
		if f.SubjectID == "" && f.Predicate != "audience" && f.EpisodeID != shot.EpisodeID {
			continue
		}
		if f.SubjectID != "" && !relevant[f.SubjectID] {
			continue
		}
		if conflicts[f.ID] {
			return result, BadAuthRequest("剧情事实存在冲突，请先核对")
		}
		current = append(current, f)
		version = append(version, f.ID, f.Revision, f.SourceHash)
	}
	records := production.StoryContext(current, at, relevant, limit-utf8.RuneCountInString(clock))
	if factID != "" && records == "" {
		return result, BadAuthRequest("事实未确认、已失效或不适用于当前镜头")
	}
	result.Value = clock + records
	result.Adopted = factID != ""
	result.Version = creationHash(append(version, result.Value))
	return result, nil
}
