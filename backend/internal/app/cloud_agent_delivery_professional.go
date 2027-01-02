package app

import (
	"strings"

	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
)

// Business evidence comes from the module that owns the object. Neither
// tool text nor assistant statements can promote a candidate to an adoption.
func professionalDeliveryStatus(item CloudAgentDeliveryItem, status, reason, detail string) CloudAgentDeliveryItem {
	item.Status, item.Reason, item.Detail = status, reason, detail
	if status != "verified" {
		item.Adopted = false
	}
	return item
}

func staleProfessionalDelivery(item CloudAgentDeliveryItem) CloudAgentDeliveryItem {
	return professionalDeliveryStatus(item, "unknown", "source_unavailable", "来源已变化、不可用或无权读取，请重新核对原记录")
}

func verifiedProfessionalDelivery(item CloudAgentDeliveryItem, version, detail string) CloudAgentDeliveryItem {
	if version == "" || (item.SourceVersion != "" && item.SourceVersion != version) {
		return staleProfessionalDelivery(item)
	}
	item.SourceVersion = version
	return professionalDeliveryStatus(item, "verified", "", detail)
}

func (s *Service) checkProfessionalDelivery(repo *repository.Repository, userID string, req CloudAgentRequest, call cloudAgentCall, fields map[string]any) (CloudAgentDeliveryItem, bool) {
	item := CloudAgentDeliveryItem{CallID: call.ID, Tool: call.Function.Name}
	switch item.Tool {
	case agenttool.PersonaGetProfile, agenttool.EcommerceGetProduct, agenttool.EcommerceGetDelivery, agenttool.EcommerceQualityCheck, agenttool.RemakeGetAnalysis:
		args, err := parseAgentProfessionalArgs(call)
		if err != nil || fields == nil || fields["sourceIndex"] == nil || intValue(fields["sourceIndex"]) != *args.SourceIndex {
			return staleProfessionalDelivery(item), true
		}
		item.SourceIndex, item.Mode = args.SourceIndex, args.Mode
		if item.Tool == agenttool.EcommerceQualityCheck {
			item.TaskID, item.ReviewID = stringField(fields, "qualityTaskId"), stringField(fields, "reviewId")
		}
	case agenttool.DramaProjectCreate, agenttool.DramaEpisodeCreate, agenttool.DramaShotUpdate, agenttool.DramaChapterUpdate, agenttool.DramaSettingsUpdate:
		item.ProjectID, item.EpisodeID, item.ShotID = stringField(fields, "projectId"), stringField(fields, "episodeId"), stringField(fields, "shotId")
		if item.Tool == agenttool.DramaChapterUpdate {
			args, err := parseCloudAgentDramaChapterUpdate(call)
			if err != nil {
				return staleProfessionalDelivery(item), true
			}
			item.SourceID = args.ChapterID
		}
	case agenttool.DramaAdoptCanvasMedia:
		item.ProjectID, item.NodeID = stringField(fields, "dramaProjectId"), stringField(fields, "nodeId")
		item.SourceID, item.EpisodeID = stringField(fields, "castId"), stringField(fields, "episodeId")
		if fields["segmentIndex"] != nil {
			index := intValue(fields["segmentIndex"])
			item.SegmentIndex = &index
		}
	default:
		return CloudAgentDeliveryItem{}, false
	}
	if fields == nil || fields["skipped"] == true || fields["isError"] == true || fields["error"] != nil {
		return staleProfessionalDelivery(item), true
	}
	local := cloudAgentDramaPageService(repo, s)
	if s != nil {
		local.dataDir = s.dataDir
	}
	return local.verifyProfessionalObject(userID, req, item, &call, fields), true
}

func (s *Service) recheckProfessionalDelivery(userID string, req CloudAgentRequest, prior CloudAgentDeliveryItem) (CloudAgentDeliveryItem, bool) {
	switch prior.Tool {
	case agenttool.PersonaGetProfile, agenttool.EcommerceGetProduct, agenttool.EcommerceGetDelivery, agenttool.EcommerceQualityCheck, agenttool.RemakeGetAnalysis,
		agenttool.DramaProjectCreate, agenttool.DramaEpisodeCreate, agenttool.DramaShotUpdate, agenttool.DramaChapterUpdate, agenttool.DramaSettingsUpdate, agenttool.DramaAdoptCanvasMedia:
		return s.verifyProfessionalObject(userID, req, prior, nil, nil), true
	default:
		return CloudAgentDeliveryItem{}, false
	}
}

func (s *Service) verifyProfessionalObject(userID string, req CloudAgentRequest, item CloudAgentDeliveryItem, call *cloudAgentCall, fields map[string]any) CloudAgentDeliveryItem {
	if s == nil || s.repo == nil || userID == "" || strings.HasPrefix(userID, "t:") {
		return staleProfessionalDelivery(item)
	}
	if item.SourceIndex != nil {
		return s.verifyBoundSourceDelivery(userID, req, item, fields)
	}
	if item.ProjectID == "" || s.RequireFeature(FeatureShortDrama) != nil {
		return staleProfessionalDelivery(item)
	}
	project, row, err := s.dramaForUser(userID, item.ProjectID)
	if err != nil || row.UserID != userID || project.Status == model.ProjectStatusArchived {
		return staleProfessionalDelivery(item)
	}
	if item.Tool == agenttool.DramaAdoptCanvasMedia {
		return s.verifyDramaAdoption(userID, req, item)
	}
	if item.Tool == agenttool.DramaProjectCreate {
		if call != nil && (fields["status"] != "applied" || project.Name != stringField(fields, "title") || row.Status != stringField(fields, "productionStatus")) {
			return staleProfessionalDelivery(item)
		}
		return verifiedProfessionalDelivery(item, creationHash([]any{project.ID, project.Name, project.SourceType, project.CreatedAt}), "短剧项目已建立，尚未据此确认分镜或成片")
	}
	if req.PageContext == nil || req.PageContext.Kind != "drama" || req.PageContext.ProjectID != project.ID {
		return staleProfessionalDelivery(item)
	}
	switch item.Tool {
	case agenttool.DramaEpisodeCreate:
		return s.verifyDramaEpisodeDelivery(project, row, item, call)
	case agenttool.DramaShotUpdate:
		target, e := cloudAgentDramaPageTarget(s.repo, userID, req.PageContext, item.EpisodeID, item.ShotID)
		if e != nil || target.Shot == nil || target.Episode == nil || target.Shot.ID != item.ShotID || target.Episode.ID != item.EpisodeID {
			return staleProfessionalDelivery(item)
		}
		version := creationHash(target.Shot)
		if call != nil && (fields["shot"] == nil || creationHash(fields["shot"]) != version || int64(intValue(fields["revision"])) != target.Episode.Revision) {
			return staleProfessionalDelivery(item)
		}
		return verifiedProfessionalDelivery(item, version, "已重新读取本集指定镜头的写入结果")
	case agenttool.DramaChapterUpdate:
		if item.SourceID == "" {
			return staleProfessionalDelivery(item)
		}
		chapters, e := s.repo.DramaChaptersByIDs(project.ID, []string{item.SourceID})
		if e != nil || len(chapters) != 1 {
			return staleProfessionalDelivery(item)
		}
		chapter := chapters[0]
		if call != nil {
			args, e := parseCloudAgentDramaChapterUpdate(*call)
			if e != nil || (args.Title != nil && *args.Title != chapter.Title) || (args.Text != nil && *args.Text != chapter.SourceText) {
				return staleProfessionalDelivery(item)
			}
		}
		return verifiedProfessionalDelivery(item, creationHash([]any{chapter.ID, chapter.Title, chapter.SourceText, chapter.UpdatedAt}), "已重新读取章节正文和修改版本")
	case agenttool.DramaSettingsUpdate:
		if call != nil && int64(intValue(fields["settingsRevision"])) != row.Revision {
			return staleProfessionalDelivery(item)
		}
		return verifiedProfessionalDelivery(item, creationHash(row.SettingsJSON), "已读取短剧制作设置的保存版本")
	}
	return staleProfessionalDelivery(item)
}

// Adding an episode persists a chapter immediately. A supplied storyboard is
// a separate deliverable: wait for the existing drama scheduler to import it.
func (s *Service) verifyDramaEpisodeDelivery(project *model.Project, row *model.DramaProduction, item CloudAgentDeliveryItem, call *cloudAgentCall) CloudAgentDeliveryItem {
	if item.EpisodeID == "" {
		return staleProfessionalDelivery(item)
	}
	episode, err := s.repo.DramaEpisode(project.ID, item.EpisodeID)
	if err != nil {
		return staleProfessionalDelivery(item)
	}
	run := dramaRun{s: s, project: project, production: row, settings: parseDramaSettings(row.SettingsJSON)}
	source, err := run.loadEpisodeSources(episode)
	if err != nil || len(source) != 1 || source[0].Text == "" {
		return staleProfessionalDelivery(item)
	}
	if call != nil {
		args, parseErr := parseCloudAgentDramaEpisodeCreate(*call)
		if parseErr != nil || args.Text != source[0].Text || args.SourceFormat != episode.SourceFormat || (args.Title != "" && args.Title != episode.Title) || (args.Passthrough != nil && *args.Passthrough != episode.Passthrough) {
			return staleProfessionalDelivery(item)
		}
	}
	sourceHash := creationHash([]any{episode.ID, episode.SourceFormat, episode.Passthrough, source[0].ID, source[0].Text})
	item.SourceID = source[0].ID
	if episode.SourceFormat != production.SourceStoryboard {
		return verifiedProfessionalDelivery(item, sourceHash, "本集正文已保存，未据此确认分镜或成片")
	}
	if item.Mode != "storyboard" {
		if item.SourceVersion != "" && item.SourceVersion != sourceHash {
			return staleProfessionalDelivery(item)
		}
		item.SourceVersion = sourceHash
	}
	if episode.ShotCount == 0 {
		if item.Mode == "storyboard" {
			return staleProfessionalDelivery(item)
		}
		if episode.Error != "" {
			return professionalDeliveryStatus(item, "failed", "storyboard_import_failed", "本集正文保留，分镜导入失败，请核对原集")
		}
		return professionalDeliveryStatus(item, "pending", "storyboard_pending", "本集正文已保存，待分镜实际导入后再核验")
	}
	if episode.ShotCount > production.MaxScriptShots || episode.DurationMs <= 0 {
		return staleProfessionalDelivery(item)
	}
	shots, err := s.repo.DramaShots(episode.ID)
	if err != nil || len(shots) != episode.ShotCount {
		return staleProfessionalDelivery(item)
	}
	segments, err := s.repo.DramaSegments(episode.ID)
	if err != nil || len(segments) == 0 {
		return staleProfessionalDelivery(item)
	}
	scripted, err := run.readDirectStoryboard(episode)
	if err != nil || len(scripted) != len(shots) {
		return staleProfessionalDelivery(item)
	}
	// Use the same read-only preparation as the importer, including its timing,
	// chapter-specific cast selection and normalization. Never apply the board.
	expected, err := run.prepareScriptShots(episode, production.ScriptParseResult{Shots: scripted}, true)
	if err != nil || len(expected.Shots) != len(shots) || len(expected.Segments) != len(segments) {
		return staleProfessionalDelivery(item)
	}
	var total int64
	for i, shot := range shots {
		if shot.ProjectID != project.ID || shot.EpisodeID != episode.ID || shot.Position != i || shot.DurationMs <= 0 || shot.SegmentIndex < 0 || shot.SegmentIndex >= len(segments) {
			return staleProfessionalDelivery(item)
		}
		segment, group := segments[shot.SegmentIndex], expected.Segments[shot.SegmentIndex]
		if segment.ProjectID != project.ID || segment.EpisodeID != episode.ID || segment.SegmentIndex != shot.SegmentIndex || i < group.Start || i >= group.End {
			return staleProfessionalDelivery(item)
		}
		want := expected.Shots[i]
		want.ID, want.CreatedAt, want.UpdatedAt = shot.ID, shot.CreatedAt, shot.UpdatedAt
		if shot.ID == "" || shot != want {
			return professionalDeliveryStatus(item, "failed", "storyboard_mismatch", "现有分镜与原始分镜不一致，已保留现有版本")
		}
		total += shot.DurationMs
	}
	current, err := s.repo.DramaEpisode(project.ID, episode.ID)
	if err != nil || current.Revision != episode.Revision || total != episode.DurationMs {
		return staleProfessionalDelivery(item)
	}
	version := creationHash([]any{sourceHash, shots})
	if item.Mode != "storyboard" {
		item.SourceVersion = ""
	}
	item.Mode, item.OutputCount, item.DurationMS = "storyboard", len(shots), total
	return verifiedProfessionalDelivery(item, version, "已回读短剧分镜，核实镜头顺序、内容、时长和剧情段")
}

// Adoption is authoritative only when the selected slot still matches the
// canvas source. An automatically generated take is not an adoption receipt.
func (s *Service) verifyDramaAdoption(userID string, req CloudAgentRequest, item CloudAgentDeliveryItem) CloudAgentDeliveryItem {
	if req.CanvasID == "" || !req.DramaLinked || len(req.ContextScope) == 0 || item.NodeID == "" {
		return staleProfessionalDelivery(item)
	}
	canvas, nodes, err := cloudAgentDramaCanvas(s.repo, userID, req.CanvasID)
	if err != nil || canvas.ProjectID != item.ProjectID || (req.MemoryScope != "" && req.MemoryScope != cloudAgentMemoryScope(req, canvas)) {
		return staleProfessionalDelivery(item)
	}
	node := nodes[item.NodeID]
	meta, _ := node["metadata"].(map[string]any)
	id := canvasResourceID(stringField(meta, "storageKey"))
	if id == "" || (item.ResourceID != "" && item.ResourceID != id) {
		return staleProfessionalDelivery(item)
	}
	res, err := s.repo.ResourceForUser(userID, id)
	if err != nil || res.Status != model.ResourceStatusReady || node["type"] != res.Kind {
		return staleProfessionalDelivery(item)
	}
	item.ResourceID = id
	var identity any
	switch {
	case item.SourceID != "" && res.Kind == "image":
		cast, err := s.repo.DramaCast(item.ProjectID, item.SourceID)
		if err != nil || !cast.Locked || cast.ImageStatus != model.DramaMediaReady || cast.ImageResourceID != id {
			return staleProfessionalDelivery(item)
		}
		identity = []any{cast.ID, cast.ImageVersion}
	case item.SegmentIndex != nil && item.EpisodeID != "" && res.Kind == "video":
		episode, err := s.repo.DramaEpisode(item.ProjectID, item.EpisodeID)
		if err != nil {
			return staleProfessionalDelivery(item)
		}
		segments, err := s.repo.DramaSegments(episode.ID)
		if err != nil {
			return staleProfessionalDelivery(item)
		}
		for _, segment := range segments {
			if segment.ProjectID == item.ProjectID && segment.SegmentIndex == *item.SegmentIndex && segment.VideoResourceID == id && segment.VideoStatus == model.DramaMediaReady {
				identity = []any{segment.ID, segment.Revision}
				break
			}
		}
	}
	if identity == nil {
		return staleProfessionalDelivery(item)
	}
	item.Adopted = true
	return verifiedProfessionalDelivery(item, creationHash([]any{identity, projectVisionImageSignature(res)}), "已回读短剧当前采用版本及其素材")
}

func (s *Service) verifyBoundSourceDelivery(userID string, req CloudAgentRequest, item CloudAgentDeliveryItem, fields map[string]any) CloudAgentDeliveryItem {
	i := *item.SourceIndex
	if i < 0 || i >= len(req.ProfessionalSources) {
		return staleProfessionalDelivery(item)
	}
	// A quality poll is a read of the same selected output. Never run a quote,
	// a submission or a new inspection during verification.
	var result map[string]any
	if item.Tool == agenttool.EcommerceQualityCheck {
		current, err := s.professionalSourceResult(userID, req, i, agenttool.EcommerceGetDelivery, item.Mode)
		if err != nil {
			return staleProfessionalDelivery(item)
		}
		result = current
	} else {
		binding, err := s.boundProfessionalSource(userID, req, i, item.Tool)
		if err != nil {
			return staleProfessionalDelivery(item)
		}
		result = binding.summary(i)
	}
	source := req.ProfessionalSources[i]
	if source.Version == "" || (item.SourceVersion != "" && item.SourceVersion != source.Version) || result["verified"] != true || stringField(result, "id") != source.ID {
		return staleProfessionalDelivery(item)
	}
	if fields != nil {
		// For quality_check the tool's verified flag describes the verdict,
		// while get_delivery verifies the business selection itself.
		if item.Tool != agenttool.EcommerceQualityCheck && fields["verified"] != true {
			return staleProfessionalDelivery(item)
		}
		for _, key := range []string{"sourceIndex", "type", "id", "version", "evidence", "resourceId", "skuId", "taskId", "roundId", "imageId", "outputIndex", "sourceResourceId", "routeRun", "selectionRevision", "deliverableId", "deliverableVersion", "subId", "variantId", "frameTimeMs", "adopted"} {
			if creationHash(fields[key]) != creationHash(result[key]) {
				return staleProfessionalDelivery(item)
			}
		}
	}
	item.SourceID, item.SourceVersion = source.ID, source.Version
	item.OutputIndex, item.ResourceID = source.OutputIndex, source.ResourceID
	item.Adopted = result["adopted"] == true
	if item.Tool != agenttool.EcommerceQualityCheck {
		item.TaskID = stringField(result, "taskId")
		return verifiedProfessionalDelivery(item, source.Version, "已核实所选业务资料及当前版本，仅代表资料读取")
	}
	if item.TaskID == "" || item.ReviewID == "" || item.TaskID != stringField(result, "qualityTaskId") || item.ReviewID != stringField(result, "reviewId") {
		return staleProfessionalDelivery(item)
	}
	switch stringField(result, "qualityStatus") {
	case "queued", "running", "pending":
		return professionalDeliveryStatus(item, "pending", "quality_pending", "商品一致性检查尚未完成，请查询原质检任务")
	case "succeeded":
		switch stringField(result, "qualityVerdict") {
		case "pass":
			if result["qualityVerified"] == true {
				return verifiedProfessionalDelivery(item, source.Version, "已核实原质检任务与所选成品，一致性检查通过")
			}
		case "mismatch":
			return professionalDeliveryStatus(item, "failed", "quality_mismatch", "商品一致性检查存在明确冲突，原作品与报告已保留")
		case "risk":
			return professionalDeliveryStatus(item, "unknown", "quality_risk", "商品一致性检查存在疑点，请人工复核")
		}
	case "failed", "cancelled":
		return professionalDeliveryStatus(item, "failed", "quality_incomplete", "原质检任务未成功，未重新提交")
	}
	return professionalDeliveryStatus(item, "unknown", "quality_unknown", "当前没有可确认通过的商品一致性报告")
}
