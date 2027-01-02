package app

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"unicode/utf8"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
)

type cloudAgentDramaProjectCreateArgs struct {
	Title              string `json:"title"`
	SourceText         string `json:"sourceText"`
	SourceFormat       string `json:"sourceFormat"`
	Start              bool   `json:"start"`
	EpisodeMode        string `json:"episodeMode"`
	ChaptersPerEpisode int    `json:"chaptersPerEpisode"`
}

var cloudAgentDramaChapterHeading = regexp.MustCompile(`(?m)^[ \t]*(第[ \t]*[0-9０-９零一二三四五六七八九十百千万两]+[ \t]*(?:章|节|回|集)[^\n]*|Chapter[ \t]+[0-9]+[^\n]*)[ \t]*$`)

func parseCloudAgentDramaProjectCreate(call cloudAgentCall) (cloudAgentDramaProjectCreateArgs, error) {
	var args cloudAgentDramaProjectCreateArgs
	if err := decodeCloudAgentJSONObject(call.Function.Arguments, &args); err != nil {
		return args, cloudAgentJSONArgumentError(err)
	}
	args.Title = strings.TrimSpace(args.Title)
	args.SourceText = strings.TrimSpace(strings.ReplaceAll(args.SourceText, "\r\n", "\n"))
	args.SourceFormat = strings.ToLower(strings.TrimSpace(args.SourceFormat))
	if args.Title == "" || utf8.RuneCountInString(args.Title) > 80 {
		return args, cloudAgentFieldError("title", "invalid_value", "短剧作品名称需为 1 到 80 字")
	}
	if args.SourceText == "" {
		return args, cloudAgentFieldError("sourceText", "required", "要写入短剧制作台的原作正文不能为空")
	}
	if utf8.RuneCountInString(args.SourceText) > 6_000_000 {
		return args, cloudAgentFieldError("sourceText", "too_long", "原作正文不能超过 600 万字")
	}
	if args.SourceFormat != production.SourceNovel && args.SourceFormat != production.SourceScript && args.SourceFormat != production.SourceStoryboard {
		return args, cloudAgentFieldError("sourceFormat", "invalid_value", "内容类型仅支持 novel、script 或 storyboard")
	}
	if args.EpisodeMode == "" {
		args.EpisodeMode = DramaEpisodeModeChapter
	}
	if args.EpisodeMode != DramaEpisodeModeChapter && args.EpisodeMode != DramaEpisodeModeAuto {
		return args, cloudAgentFieldError("episodeMode", "invalid_value", "分集方式仅支持 chapter 或 auto")
	}
	if args.SourceFormat != production.SourceNovel {
		args.EpisodeMode = DramaEpisodeModeChapter
	}
	if args.ChaptersPerEpisode == 0 {
		args.ChaptersPerEpisode = 1
	}
	if args.ChaptersPerEpisode < 1 || args.ChaptersPerEpisode > dramaMaxChaptersPerEpisode {
		return args, cloudAgentFieldError("chaptersPerEpisode", "invalid_value", "每集合并章节数需为 1 到 12")
	}
	return args, nil
}

func splitCloudAgentDramaChapters(source string) []DramaChapterInput {
	matches := cloudAgentDramaChapterHeading.FindAllStringIndex(source, -1)
	if len(matches) == 0 {
		return []DramaChapterInput{{Title: "第一章", Text: source}}
	}
	chapters := make([]DramaChapterInput, 0, len(matches)+1)
	appendChapter := func(title, text string) {
		text = strings.TrimSpace(text)
		if text == "" {
			return
		}
		chapters = append(chapters, DramaChapterInput{Title: strings.TrimSpace(title), Text: text})
	}
	if prefix := strings.TrimSpace(source[:matches[0][0]]); prefix != "" {
		appendChapter("序章", prefix)
	}
	for index, match := range matches {
		end := len(source)
		if index+1 < len(matches) {
			end = matches[index+1][0]
		}
		heading := strings.TrimSpace(source[match[0]:match[1]])
		appendChapter(heading, source[match[1]:end])
	}
	return chapters
}

func cloudAgentDramaProjectCreateRequest(args cloudAgentDramaProjectCreateArgs, preset DramaRecommendedSettingsPreset) CreateDramaRequest {
	request := preset.NewCreationRequest()
	request.Name = args.Title
	request.Chapters = splitCloudAgentDramaChapters(args.SourceText)
	request.SourceFormat = args.SourceFormat
	request.Start = args.Start
	request.Settings.EpisodeMode = args.EpisodeMode
	request.Settings.ChaptersPerEpisode = args.ChaptersPerEpisode
	if !args.Start {
		request.Draft = &DramaDraftForm{SourceText: args.SourceText}
	}
	return request
}

func cloudAgentDramaProjectCreateService(repo *repository.Repository, source *Service) *Service {
	service := cloudAgentDramaPageService(repo, source)
	return service
}

func prepareCloudAgentDramaProjectCreate(repo *repository.Repository, userID string, page *CloudAgentPageContext, call cloudAgentCall, source *Service) (cloudAgentDramaProjectCreateArgs, CreateDramaRequest, cloudAgentApprovalPreview, error) {
	if page != nil {
		if page.Kind != "workspace" {
			return cloudAgentDramaProjectCreateArgs{}, CreateDramaRequest{}, cloudAgentApprovalPreview{}, BadAuthRequest("当前页面不能创建短剧作品")
		}
		if err := validateCloudAgentPageContextShape(*page); err != nil {
			return cloudAgentDramaProjectCreateArgs{}, CreateDramaRequest{}, cloudAgentApprovalPreview{}, err
		}
	}
	args, err := parseCloudAgentDramaProjectCreate(call)
	if err != nil {
		return args, CreateDramaRequest{}, cloudAgentApprovalPreview{}, err
	}
	actor, err := agentWorkspaceActor(repo, userID)
	if err != nil {
		return args, CreateDramaRequest{}, cloudAgentApprovalPreview{}, err
	}
	service := cloudAgentDramaProjectCreateService(repo, source)
	if err := service.RequireFeature(FeatureShortDrama); err != nil {
		return args, CreateDramaRequest{}, cloudAgentApprovalPreview{}, err
	}
	preset, err := service.RecommendedDramaSettingsPreset(userID)
	if err != nil {
		return args, CreateDramaRequest{}, cloudAgentApprovalPreview{}, err
	}
	request := cloudAgentDramaProjectCreateRequest(args, preset)
	creation, err := service.prepareDramaCreation(userID, newID(), request)
	if err != nil {
		return args, request, cloudAgentApprovalPreview{}, err
	}
	wordCount := 0
	for _, chapter := range creation.chapters {
		wordCount += chapter.WordCount
	}
	format := map[string]string{production.SourceNovel: "小说原文", production.SourceScript: "剧本正文", production.SourceStoryboard: "已有分镜"}[args.SourceFormat]
	status := "先保存为草稿"
	if args.Start {
		status = "创建后立即开始制作"
	}
	actorName := strings.TrimSpace(actor.DisplayName)
	if actorName == "" {
		actorName = actor.Username
	}
	description := fmt.Sprintf("为 %s 创建短剧作品《%s》，写入 %d 章、%d 字%s。%s。正文会保存到短剧制作台，之后可继续拆集、改剧本和做分镜。", actorName, args.Title, len(creation.chapters), wordCount, format, status)
	preview := cloudAgentApprovalPreview{
		Kind:        "drama_project_create",
		Title:       "创建短剧作品",
		Description: description,
		Items: []cloudAgentApprovalPreviewItem{{
			Operation:     "create_drama_project",
			NodeTitle:     args.Title,
			NodeTypeLabel: "短剧作品",
			Fields:        []string{"作品名称", "原作正文", "内容类型", "分集方式"},
			Details:       []string{fmt.Sprintf("%d 章 · %d 字", len(creation.chapters), wordCount), format, status},
			Summary:       description,
		}},
	}
	return args, request, preview, nil
}

func previewCloudAgentDramaProjectCreate(repo *repository.Repository, userID string, page *CloudAgentPageContext, call cloudAgentCall, source *Service) (cloudAgentApprovalPreview, error) {
	_, _, preview, err := prepareCloudAgentDramaProjectCreate(repo, userID, page, call, source)
	return preview, err
}

func applyCloudAgentDramaProjectCreate(repo *repository.Repository, userID string, page *CloudAgentPageContext, call cloudAgentCall, source *Service) (any, error) {
	args, request, preview, err := prepareCloudAgentDramaProjectCreate(repo, userID, page, call, source)
	if err != nil {
		return nil, err
	}
	service := cloudAgentDramaProjectCreateService(repo, source)
	summary, err := service.CreateDrama(userID, request)
	if err != nil {
		return nil, err
	}
	preview.Status = "applied"
	return map[string]any{
		"status":           "applied",
		"projectId":        summary.Project.ID,
		"title":            summary.Project.Name,
		"sourceFormat":     args.SourceFormat,
		"chapterCount":     summary.Production.ChapterCount + summary.Production.ReservedChapterCount,
		"wordCount":        summary.Production.WordCount + summary.Production.ReservedWordCount,
		"productionStatus": summary.Production.Status,
		"destination": CloudAgentPageContext{
			Kind:      "drama",
			ProjectID: summary.Project.ID,
			View:      "overview",
		},
		"preview": preview,
	}, nil
}

// A director run must reserve a production budget before a native pipeline
// starts or an existing adoption cascades into new paid work.
func validateDirectorDramaLegacyCall(call cloudAgentCall) error {
	switch call.Function.Name {
	case "drama_project_create":
		args, err := parseCloudAgentDramaProjectCreate(call)
		if err != nil {
			return err
		}
		if args.Start {
			return BadAuthRequest("请先建立短剧草稿，再按制作集数和费用上限单独申请开工")
		}
	case "drama_adopt_canvas_media":
		var args cloudAgentDramaAdoptArgs
		if err := decodeCloudAgentJSONObject(call.Function.Arguments, &args); err != nil {
			return cloudAgentJSONArgumentError(err)
		}
		if args.Cascade {
			return BadAuthRequest("采用视频与重做后续剧情段须分开确认，请先只采用本段")
		}
	}
	return nil
}

func directorDramaDraftKey(userID, productionID string) string {
	return "director-draft-" + creationHash([]string{userID, productionID})
}

// Only the native create handler may issue this capability, in the same
// transaction as the draft, approval receipt and Agent checkpoint.
func (s *Service) bindDirectorDramaDraft(tx *repository.Repository, userID string, state *cloudAgentRuntime, call cloudAgentCall, result any) error {
	if state == nil || state.Request.Production == nil || state.Approval == nil || state.Approval.Decision != "approve" || state.Decisions[state.Approval.ID] != "approve" || call.Function.Name != "drama_project_create" || !cloudAgentToolCallsEquivalent(state.Approval.Call, call) {
		return Forbidden("请先批准本次短剧草稿创建")
	}
	p := state.Request.Production
	if p.ID == "" || p.ProjectID != "" || state.RuntimeRunID == "" || userID == "" {
		return Forbidden("本轮已有绑定作品或缺少导演任务")
	}
	native, ok := result.(map[string]any)
	projectID := stringField(native, "projectId")
	if !ok || stringField(native, "status") != "applied" || projectID == "" || stringField(native, "productionStatus") != model.DramaStatusDraft {
		return creationConflict("尚未取得已保存的短剧草稿")
	}
	head, err := activeProduction(tx, userID, state)
	if err != nil {
		return err
	}
	project, err := tx.ProjectForUser(userID, projectID)
	if err != nil {
		return err
	}
	row, err := tx.DramaProduction(projectID)
	if err != nil {
		return err
	}
	if project.Type != "short-drama" || project.Status != model.ProjectStatusActive || row.UserID != userID || row.Status != model.DramaStatusDraft {
		return creationConflict("短剧草稿状态已变化")
	}
	action := productionAction{Domain: "drama", Action: "draft_created", ProjectID: projectID, ObjectID: projectID, StepID: "native-draft"}
	evidence := productionResult{Version: creationHash([]any{state.RuntimeRunID, state.Approval.ID, call, projectID, row.Revision}), ReceiptRef: projectID}
	payload := productionPayload{Action: action, Prepared: evidence, Result: evidence, AuthorizationRevision: head.AuthorizationRevision}
	data, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	return tx.CreateAgentProductionBinding(&model.AgentProductionBinding{ID: newID(), UserID: userID, ProductionID: p.ID, RunID: state.RuntimeRunID, StepID: action.StepID, OperationKey: directorDramaDraftKey(userID, p.ID), Domain: action.Domain, Action: action.Action, ProjectID: projectID, ObjectID: projectID, ObjectVersion: evidence.Version, ReceiptRef: projectID, InputDigest: productionInputDigest(payload), ApprovalID: state.Approval.ID, PayloadJSON: string(data), Generation: 1, PlanRevision: state.PlanRevision})
}

func (s *Service) directorDramaProjectAllowed(userID, productionID, projectID string) bool {
	if s == nil || s.repo == nil || userID == "" || productionID == "" || projectID == "" {
		return false
	}
	b, err := s.repo.AgentProductionBinding(userID, directorDramaDraftKey(userID, productionID))
	if err != nil || b.ProductionID != productionID || b.Domain != "drama" || b.Action != "draft_created" || b.ApprovalID == "" || b.ProjectID != projectID || b.ObjectID != projectID || b.ReceiptRef != projectID {
		return false
	}
	payload, err := decodeProductionPayload(b)
	if err != nil || payload.Result.ReceiptRef != projectID || payload.Failure != "" {
		return false
	}
	project, err := s.repo.ProjectForUser(userID, projectID)
	return err == nil && project.Type == "short-drama" && project.Status == model.ProjectStatusActive
}
