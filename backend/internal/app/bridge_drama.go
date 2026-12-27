package app

import (
	"bytes"
	"encoding/json"
	"fmt"
	"maps"
	"strings"
	"unicode/utf8"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
)

// Bridge 与 HTTP MCP 校验同一份 JSON 小数。先检查原始数字，再确认转成
// 通用工作单的 float64 后没有舍入到另一微积分金额。
type bridgeDramaCredits float64

func (c *bridgeDramaCredits) UnmarshalJSON(raw []byte) error {
	exact, err := mcpGenerationBudget(raw)
	if err != nil {
		return err
	}
	var amount float64
	if err = json.Unmarshal(raw, &amount); err != nil {
		return err
	}
	parsed, err := mcpWorkCap(map[string]any{"maxCredits": amount})
	if err != nil || parsed != exact {
		return BadAuthRequest("积分上限精度超出范围")
	}
	*c = bridgeDramaCredits(amount)
	return nil
}

// 只有省略 scope 才使用默认范围，显式传入空值不能扩大到全部失败项。
type bridgeDramaScope string

func (s *bridgeDramaScope) UnmarshalJSON(raw []byte) error {
	var scope string
	if err := json.Unmarshal(raw, &scope); err != nil {
		return err
	}
	switch strings.TrimSpace(scope) {
	case "all", "images", "videos":
		*s = bridgeDramaScope(strings.TrimSpace(scope))
		return nil
	default:
		return BadAuthRequest("重试范围仅支持 all、images 或 videos")
	}
}

// 保留网站原生参数的字段存在性，待加载账号推荐设置后再做严格解码。
type BridgeDramaPayload map[string]any

func (p *BridgeDramaPayload) UnmarshalJSON(raw []byte) error {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		return err
	}
	args := make(BridgeDramaPayload, len(fields))
	for field, data := range fields {
		if field == "maxCredits" {
			var amount bridgeDramaCredits
			if err := amount.UnmarshalJSON(data); err != nil {
				return err
			}
			args[field] = float64(amount)
			continue
		}
		var value any
		if err := json.Unmarshal(data, &value); err != nil {
			return err
		}
		args[field] = value
	}
	*p = args
	return nil
}

func (s *Service) requireBridgeDrama(device *model.BridgeDevice) error {
	if err := s.requireActiveBridgeDevice(device); err != nil {
		return err
	}
	if device.Paused || device.RevokedAt != nil || strings.TrimSpace(device.UserID) == "" || strings.TrimSpace(device.ID) == "" {
		return Unauthorized("设备未授权")
	}
	return s.RequireFeature(FeatureShortDrama)
}

// 只返回当前用户仍可读取的资源标识。短剧阅读权限本身不包含素材授权。
func (s *Service) externalDramaResources(userID string, authorized bool, ids []string) (map[string]string, error) {
	if !authorized || len(ids) == 0 {
		return nil, nil
	}
	rows, err := s.repo.ResourcesForUserIDs(userID, ids)
	if err != nil {
		return nil, err
	}
	files := make(map[string]string, len(rows))
	for _, row := range rows {
		if row.Status == model.ResourceStatusReady {
			files[row.ID] = row.ID
		}
	}
	return files, nil
}

// model_catalog 的系统型号字段为 model，短剧制作台使用 modelKey。
// 仅转换完整的目录选择，不修改工作单原参数或接受混用的模型身份。
func externalDramaModelFields(args map[string]any) (map[string]any, error) {
	settings, ok := args["settings"].(map[string]any)
	if !ok {
		return args, nil
	}
	args, settings = maps.Clone(args), maps.Clone(settings)
	args["settings"] = settings
	for _, field := range []string{"models", "fallbackModels"} {
		choices, ok := settings[field].(map[string]any)
		if !ok {
			continue
		}
		choices = maps.Clone(choices)
		settings[field] = choices
		for step, item := range choices {
			selection, _ := item.(map[string]any)
			if _, supplied := selection["model"]; !supplied {
				continue
			}
			modelKey, channelID, _, err := mcpParseModelSelection(map[string]any{"selection": selection})
			if err != nil {
				return nil, BadAuthRequest("请传入完整的模型目录 selection 或短剧使用的 channelId 和 modelKey，不能混合填写")
			}
			choices[step] = map[string]any{"channelId": channelID, "modelKey": modelKey}
		}
	}
	return args, nil
}

// Bridge 旧客户端发送整段正文。与网站一样先载入推荐方案，再按字段覆盖，
// 保留显式设置的选章、审阅和手动放行等选项。此处仅构造请求，不启动制作。
func (s *Service) externalDramaRequest(userID string, args map[string]any) (CreateDramaRequest, error) {
	preset, err := s.RecommendedDramaSettingsPreset(userID)
	if err != nil {
		return CreateDramaRequest{}, err
	}
	input := struct {
		CreateDramaRequest
		SourceText         string  `json:"sourceText"`
		InputFormat        string  `json:"inputFormat"`
		StylePrompt        string  `json:"stylePrompt"`
		AutoStart          *bool   `json:"autoStart"`
		ChaptersPerEpisode *int    `json:"chaptersPerEpisode"`
		IdempotencyKey     string  `json:"idempotencyKey"`
		MaxCredits         float64 `json:"maxCredits"`
	}{CreateDramaRequest: preset.NewCreationRequest()}
	args, err = externalDramaModelFields(args)
	if err != nil {
		return CreateDramaRequest{}, err
	}
	raw, err := json.Marshal(args)
	if err != nil || !mcpSafeNumbers(args) {
		return CreateDramaRequest{}, BadAuthRequest("短剧参数格式无效或数值超出范围")
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&input); err != nil {
		return CreateDramaRequest{}, BadAuthRequest("短剧创建参数格式无效，请检查字段名和类型")
	}
	req := input.CreateDramaRequest
	if input.AutoStart != nil {
		if _, ok := args["start"]; ok && req.Start != *input.AutoStart {
			return req, BadAuthRequest("start 与 autoStart 不一致")
		}
		req.Start = *input.AutoStart
	}
	if _, ok := args["maxCredits"]; ok && !req.Start {
		return req, BadAuthRequest("仅在同时申请开工时填写本次积分上限")
	}
	req.Name = strings.TrimSpace(req.Name)
	format := strings.ToLower(strings.TrimSpace(input.InputFormat))
	req.SourceFormat = strings.ToLower(strings.TrimSpace(req.SourceFormat))
	if format != "" && req.SourceFormat != "" && format != req.SourceFormat {
		return req, BadAuthRequest("inputFormat 与 sourceFormat 不一致")
	}
	req.SourceFormat = firstNonEmpty(req.SourceFormat, format, production.SourceNovel)
	switch req.SourceFormat {
	case production.SourceNovel, production.SourceScript, production.SourceStoryboard:
	default:
		return req, BadAuthRequest("正文类型仅支持 novel、script 或 storyboard")
	}
	source := strings.TrimSpace(strings.ReplaceAll(input.SourceText, "\r\n", "\n"))
	if source != "" {
		if len(req.Chapters) > 0 {
			return req, BadAuthRequest("整段正文和章节数组只能选择一种")
		}
		if utf8.RuneCountInString(source) > dramaMaxNovelRunes {
			return req, BadAuthRequest("原文不能超过 600 万字")
		}
		req.Chapters = splitCloudAgentDramaChapters(source)
	}
	if len(req.Chapters) == 0 || len(req.Chapters) > dramaMaxChapters {
		return req, BadAuthRequest("请传入有效的 sourceText 或 1 到 3000 章 chapters")
	}
	if !req.Start {
		if req.Draft == nil {
			req.Draft = &DramaDraftForm{}
		}
		if source != "" {
			req.Draft.SourceText = source
		} else if strings.TrimSpace(req.Draft.SourceText) == "" {
			// 按章节提交且未附原稿时，生成创建页能重新识别的章节标题。
			var text strings.Builder
			for i, ch := range req.Chapters {
				title := strings.TrimSpace(ch.Title)
				if !cloudAgentDramaChapterHeading.MatchString(title) {
					title = strings.TrimSpace(fmt.Sprintf("第%d章 %s", i+1, title))
				}
				fmt.Fprintf(&text, "%s\n%s\n\n", title, ch.Text)
			}
			req.Draft.SourceText = strings.TrimSpace(text.String())
		}
	}
	settings := &req.Settings
	if style := strings.TrimSpace(input.StylePrompt); style != "" {
		settings.StylePrompt = style
	}
	if utf8.RuneCountInString(settings.StylePrompt) > 1200 {
		return req, BadAuthRequest("画风提示词不能超过 1200 字")
	}
	settings.EpisodeMode = firstNonEmpty(settings.EpisodeMode, req.EpisodeMode, DramaEpisodeModeChapter)
	if input.ChaptersPerEpisode != nil {
		settings.ChaptersPerEpisode = *input.ChaptersPerEpisode
	}
	if settings.EpisodeMode != DramaEpisodeModeChapter && settings.EpisodeMode != DramaEpisodeModeAuto ||
		settings.ChaptersPerEpisode < 0 || settings.ChaptersPerEpisode > dramaMaxChaptersPerEpisode {
		return req, BadAuthRequest("分集方式须为 chapter 或 auto，每集合并章节数最多 12")
	}
	if settings.MediaMode != "" && settings.MediaMode != DramaMediaManual && settings.MediaMode != DramaMediaAuto {
		return req, BadAuthRequest("生成节奏仅支持 manual 或 auto")
	}
	if req.SourceFormat != production.SourceNovel {
		settings.EpisodeMode, settings.ChaptersPerEpisode = DramaEpisodeModeChapter, 1
	}
	return req, nil
}

// 通过账号当前可用的模型目录核对外部选模，展示名称和报价标签不采信调用方输入。
func (s *Service) externalDramaModels(userID string, settings *DramaSettings) error {
	models, fallback := &settings.Models, &settings.FallbackModels
	for _, group := range []struct {
		capability string
		choices    []*DramaModelChoice
	}{
		{"text", []*DramaModelChoice{&models.Text, &models.BibleText, &models.ScriptText, &models.PromptText, &fallback.Text}},
		{"image", []*DramaModelChoice{&models.Image, &models.CharacterImage, &models.PropImage, &models.SceneImage, &fallback.Image}},
		{"video", []*DramaModelChoice{&models.Video, &fallback.Video}},
	} {
		var options []DramaModelOption
		for _, choice := range group.choices {
			if choice.LogicalModelID == "" && choice.ChannelID == "" && choice.ModelKey == "" {
				*choice = DramaModelChoice{}
				continue
			}
			if choice.Empty() || choice.LogicalModelID != "" && (choice.ChannelID != "" || choice.ModelKey != "") {
				return BadAuthRequest("模型须指定逻辑模型或完整的渠道型号")
			}
			if options == nil {
				var err error
				options, _, err = s.dramaModelOptions(userID, group.capability)
				if err != nil {
					return err
				}
			}
			found := false
			for _, option := range options {
				if dramaSameChoice(*choice, option.Choice) {
					*choice, found = option.Choice, true
					break
				}
			}
			if !found {
				return BadAuthRequest("所选模型当前不可用于短剧，请重新选择")
			}
		}
	}
	return nil
}

type externalDramaPlan struct {
	request                   *CreateDramaRequest
	creation                  *dramaCreation
	project                   *model.Project
	production                *model.DramaProduction
	settings                  DramaSettings
	chapters, words, episodes int
	spent, held               int64
	estimate                  DramaEstimate
}

func (s *Service) requireExternalDramaBilling() error {
	enabled, err := s.FeatureEnabled(FeatureCredits)
	if err != nil {
		return err
	}
	if !enabled {
		return Forbidden("站点未启用积分计费，无法核对每笔费用，暂不能从外部申请短剧开工或重试")
	}
	return nil
}

func (s *Service) planExternalDramaCreation(userID string, args map[string]any) (*externalDramaPlan, error) {
	req, err := s.externalDramaRequest(userID, args)
	if err != nil {
		return nil, err
	}
	if req.Start {
		if err := s.requireExternalDramaBilling(); err != nil {
			return nil, err
		}
	}
	if err := s.externalDramaModels(userID, &req.Settings); err != nil {
		return nil, err
	}
	creation, err := s.prepareDramaCreation(userID, newID(), req)
	if err != nil {
		return nil, err
	}
	settings, err := parseDramaSettingsStrict(creation.production.SettingsJSON)
	if err != nil {
		return nil, err
	}
	// 固定已解析的推荐模型。提交时不再依赖可能刚好发生变化的默认选项。
	req.Settings = settings
	plan := &externalDramaPlan{request: &req, creation: creation, project: &creation.project, production: &creation.production, settings: settings, episodes: len(creation.episodes)}
	plan.countChapters(creation.chapters)
	return plan, nil
}

func (p *externalDramaPlan) countChapters(chapters []model.ProjectUnit) {
	for _, ch := range chapters {
		if ch.Status != model.ProjectUnitStatusReserved {
			p.chapters++
			p.words += ch.WordCount
		}
	}
}

func (s *Service) planExternalDramaProject(userID, id string, start bool) (*externalDramaPlan, error) {
	if start {
		if err := s.requireExternalDramaBilling(); err != nil {
			return nil, err
		}
	}
	project, row, err := s.dramaForUser(userID, id)
	if err != nil {
		return nil, err
	}
	if row.UserID != userID {
		return nil, NotFound("短剧作品不存在")
	}
	settings, err := parseDramaSettingsStrict(row.SettingsJSON)
	if err != nil {
		return nil, BadAuthRequest("短剧制作设置损坏，请在网站重新保存")
	}
	if err := s.externalDramaModels(userID, &settings); err != nil {
		return nil, err
	}
	if err := s.validateDramaCreateModels(userID, &settings, start); err != nil {
		return nil, err
	}
	chapters, err := s.repo.DramaChapterSummaries(project.ID)
	if err != nil {
		return nil, err
	}
	episodes, err := s.repo.DramaEpisodeCounts([]string{project.ID})
	if err != nil {
		return nil, err
	}
	totals, err := s.dramaBillingTotals(row)
	if err != nil {
		return nil, err
	}
	plan := &externalDramaPlan{project: project, production: row, settings: settings, episodes: int(episodes[project.ID][0]),
		spent: totals.ChargedMicrocredits(), held: totals.HeldMicrocredits()}
	plan.countChapters(chapters)
	return plan, nil
}

// 按章分集时，非连续选章不能合并。使用建档实际分组数，与创建页的估价口径一致。
func (p *externalDramaPlan) quote(s *Service) error {
	request := DramaEstimateRequest{ChapterCount: p.chapters, WordCount: p.words, Settings: p.settings, EpisodeMode: p.settings.EpisodeMode}
	if p.settings.EpisodeMode == DramaEpisodeModeChapter && p.episodes > 0 {
		request.ChapterCount, request.Settings.ChaptersPerEpisode = p.episodes, 1
	}
	if p.settings.Models.Video.Empty() {
		p.estimate.Episodes = p.episodes
		p.estimate.Note = "没有可用的视频模型，暂时无法估算整剧费用"
		return nil
	}
	estimate, err := s.EstimateDrama(p.project.UserID, request)
	if err != nil {
		return err
	}
	p.estimate = estimate
	return nil
}

func (p *externalDramaPlan) details() map[string]any {
	details := map[string]any{
		"name": p.project.Name, "sourceFormat": p.project.SourceType, "chapterCount": p.chapters, "wordCount": p.words,
		"budgetMicrocredits": p.production.BudgetMicrocredits, "spentMicrocredits": p.spent, "heldMicrocredits": p.held,
		"episodeMode": p.settings.EpisodeMode, "chaptersPerEpisode": p.settings.ChaptersPerEpisode,
		"mediaMode": p.settings.MediaMode, "reviewMode": p.settings.ReviewMode, "models": p.settings.Models,
		"autoFallbackModel": p.settings.AutoFallbackModel, "autoSafeRewrite": p.settings.AutoSafeRewrite,
	}
	if p.request == nil {
		details["projectId"], details["status"] = p.project.ID, p.production.Status
	}
	return details
}

func (s *Service) externalDramaQuote(userID string, args map[string]any) (any, error) {
	var plan *externalDramaPlan
	var err error
	if id, ok := args["projectId"]; ok {
		if len(args) != 1 || strings.TrimSpace(stringValue(id)) == "" {
			return nil, BadAuthRequest("已有作品估价只需传入 projectId")
		}
		plan, err = s.planExternalDramaProject(userID, stringValue(id), false)
	} else {
		plan, err = s.planExternalDramaCreation(userID, args)
	}
	if err != nil {
		return nil, err
	}
	enabled, err := s.FeatureEnabled(FeatureCredits)
	if err != nil {
		return nil, err
	}
	if !enabled {
		plan.estimate = DramaEstimate{Episodes: plan.episodes, Note: "站点未启用积分计费，无法提供有效报价或从外部申请短剧开工和重试"}
	} else if err = plan.quote(s); err != nil {
		return nil, err
	}
	details := plan.details()
	details["creditsEnabled"] = enabled
	details["estimate"] = plan.estimate
	details["estimateScope"] = "按整剧估算，可能仅涵盖部分模型，非本次开工或重试的实际扣费。"
	return details, nil
}
