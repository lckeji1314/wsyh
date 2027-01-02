package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"

	"gorm.io/gorm"
)

func (r *dramaRun) applyScript(job *model.DramaJob, task *model.Task) error {
	episode, err := r.s.repo.DramaEpisode(r.project.ID, job.EpisodeID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return errDramaTargetRemoved
	}
	if err != nil {
		return err
	}
	var payload dramaRevisionPayload
	if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
		return &dramaResultIssue{message: "读取分镜任务版本失败：" + err.Error()}
	}
	if episode.Stage != model.DramaEpisodeScript || episode.Revision != payload.Revision {
		return nil
	}
	if payload.TimingFailed && production.NormalizeSourceFormat(episode.SourceFormat) != production.SourceNovel {
		return &dramaResultIssue{message: "本集素材类型已修改，无法沿用已有分镜，请确认后重新改编本集"}
	}
	// 首稿和已付费结果重放都要核对来源。原文变化后保留任务结果，不触发格式修复或重新购买。
	if err := checkDramaScriptSource(r.s.repo, episode, payload.ScriptSourceHash, task.CreatedAt, false); err != nil {
		return err
	}
	text, err := dramaTaskText(task)
	if err != nil {
		return &dramaTextOutputIssue{message: err.Error(), rawText: text}
	}
	parsed, err := production.ParseScriptWithDiagnostics(text)
	if err != nil {
		return &dramaTextOutputIssue{message: "分镜脚本解析失败：" + err.Error(), rawText: text, jsonMalformed: true}
	}
	episode.NovelDialogueMode = payload.NovelDialogueMode
	if episode.NovelDialogueMode == production.NovelDialogueAdapted {
		chapters, err := r.loadEpisodeSources(episode)
		if err != nil {
			return err
		}
		texts := make([]string, len(chapters))
		for index, chapter := range chapters {
			texts[index] = chapter.Text
		}
		if _, missing := production.CheckAdaptedDialogueSources(texts, parsed.Shots); len(missing) > 0 {
			parsed.Warnings = append(parsed.Warnings, "改编台词出处待复核："+strings.Join(missing[:min(3, len(missing))], "、"))
		}
	}
	if payload.Rewrite != nil {
		payload.Rewrite.runWhilePaused = job.RunWhilePaused
		if episode.ShotCount > 0 {
			candidate, err := r.prepareScriptShots(episode, parsed, false)
			if err != nil {
				return err
			}
			payload.Rewrite.Candidate = candidate
			encoded, err := json.Marshal(payload)
			if err != nil {
				return err
			}
			// 与作业成功在同一次 SaveDramaJob 中写入，未采用前不创建新设定或提示词作业。
			job.PayloadJSON = string(encoded)
			return nil
		}
	}
	board, err := r.prepareScriptShots(episode, parsed, false)
	if err != nil {
		return err
	}
	return r.s.repo.Transaction(func(repo *repository.Repository) error {
		if _, err := repo.DramaBillingProductionForUpdate(r.project.UserID, r.project.ID); err != nil {
			return err
		}
		if err := verifyDramaResultTimeline(repo, job); err != nil {
			return err
		}
		if err := checkDramaScriptSource(repo, episode, payload.ScriptSourceHash, task.CreatedAt, true); err != nil {
			return err
		}
		return r.storeDramaStoryboard(repo, episode, board, payload.Rewrite)
	})
}

// applyDirectStoryboard 用户上传的分镜能直接解析时跳过文本模型，镜头与台词原样入库。返回是否已处理。
func (r *dramaRun) applyDirectStoryboard(e *model.DramaEpisode) (bool, error) {
	scripted, err := r.readDirectStoryboard(e)
	if err == nil {
		if scripted == nil {
			return false, nil
		}
		e.NovelDialogueMode = ""
		err = r.applyScriptShots(e, production.ScriptParseResult{Shots: scripted}, true, nil)
	}
	if err != nil {
		var issue *dramaResultIssue
		var textIssue *dramaTextOutputIssue
		if !errors.As(err, &issue) && !errors.As(err, &textIssue) {
			// 读库、模型配置等未分类错误不是分镜内容的问题：写进 episode.error 会让
			// advanceEpisode 的 Script 分支永久跳过本集；返回给调度器下一轮重试导入。
			return true, err
		}
		_, saveErr := r.s.repo.UpdateDramaEpisodeIfRevision(e.ID, e.Revision, map[string]any{"error": "分镜导入失败：" + err.Error()})
		return true, saveErr
	}
	return true, nil
}

func (r *dramaRun) applyScriptShots(episode *model.DramaEpisode, parsed production.ScriptParseResult, imported bool, rewrite *dramaRewriteSteps) error {
	board, err := r.prepareScriptShots(episode, parsed, imported)
	if err != nil {
		return err
	}
	return r.storeDramaStoryboard(r.s.repo, episode, board, rewrite)
}

type dramaScriptShotResolver struct {
	run              *dramaRun
	characterByID    map[string]model.DramaCast
	characters       *production.CastIndex
	props            *production.CastIndex
	scenes           *production.CastIndex
	hintByKey        map[string]production.ScriptCast
	lookHints        map[string]production.ScriptCast
	looksByCharacter map[string][]model.DramaCast
	chapterNumbers   []int
	now              time.Time
	created          []model.DramaCast
	position         int
}

func (r *dramaRun) newScriptShotResolver(repo *repository.Repository, episode *model.DramaEpisode, hints []production.ScriptCast) (*dramaScriptShotResolver, error) {
	casts, err := repo.DramaCasts(r.project.ID)
	if err != nil {
		return nil, fmt.Errorf("load drama casts: %w", err)
	}
	// 本集对应的原著章节序号（从 1 起），用于按章节选默认造型。
	chapterNumbers, err := r.dramaEpisodeChapterNumbers(repo, episode)
	if err != nil {
		return nil, fmt.Errorf("load episode chapter numbers: %w", err)
	}
	resolver := &dramaScriptShotResolver{
		run: r, characterByID: map[string]model.DramaCast{},
		characters: dramaKindIndex(casts, "character"), props: dramaKindIndex(casts, "prop"), scenes: dramaKindIndex(casts, "scene"),
		hintByKey: map[string]production.ScriptCast{}, lookHints: map[string]production.ScriptCast{},
		looksByCharacter: map[string][]model.DramaCast{}, chapterNumbers: chapterNumbers, now: time.Now(), position: len(casts),
	}
	// 角色索引与造型索引同时接收已入库和本集即时创建的记录，首镜即可指定新装。
	for _, cast := range casts {
		if cast.Kind != "character" {
			continue
		}
		if cast.ParentID == "" {
			resolver.characterByID[cast.ID] = cast
		} else {
			resolver.looksByCharacter[cast.ParentID] = append(resolver.looksByCharacter[cast.ParentID], cast)
		}
	}
	for _, hint := range hints {
		if hint.Kind == "look" {
			name := hint.Name
			if id, ok := resolver.characters.Lookup(name); ok {
				name = resolver.characterByID[id].Name
			}
			resolver.lookHints[production.NormalizeName(name)+"|"+production.NormalizeName(hint.Look)] = hint
			continue
		}
		resolver.hintByKey[hint.Kind+"|"+production.NormalizeName(hint.Name)] = hint
	}
	return resolver, nil
}

func (resolver *dramaScriptShotResolver) resolveCast(index *production.CastIndex, kind string, name string) string {
	name = strings.TrimSpace(name)
	if name == "" || production.IsNarrator(name) {
		return ""
	}
	if id, ok := index.Lookup(name); ok {
		return id
	}
	// 剧本里首次出现的人物或地点即时建档，后续集通过别名归并复用；剧本给了外观就一并写入，参考图才有依据。
	cast := model.DramaCast{ID: newID(), ProjectID: resolver.run.project.ID, Kind: kind, Name: truncateRunes(name, 60), AliasesJSON: "[]", Position: resolver.position, CreatedAt: resolver.now, UpdatedAt: resolver.now}
	if hint, ok := resolver.hintByKey[kind+"|"+production.NormalizeName(name)]; ok {
		cast.Appearance = truncateRunes(hint.Appearance, 1000)
		if kind == "character" {
			cast.VoiceInstructions = truncateRunes(hint.Voice, 500)
		}
	}
	resolver.position++
	resolver.created = append(resolver.created, cast)
	if kind == "character" {
		resolver.characterByID[cast.ID] = cast
	}
	index.Add(cast.ID, cast.Name)
	return cast.ID
}

// resolveLook 为出镜角色挑出本镜造型行 ID：先看镜头指定的造型名，再看本集默认造型；
// 剧本给了新造型名（looks 里有、设定表没有）时即时建一行造型。
func (resolver *dramaScriptShotResolver) resolveLook(characterID, chosen string) string {
	character, ok := resolver.characterByID[characterID]
	if !ok {
		return ""
	}
	existing := resolver.looksByCharacter[characterID]
	if id := dramaResolveShotLook(character, existing, chosen, resolver.chapterNumbers); id != "" {
		return id
	}
	name := strings.TrimSpace(chosen)
	if name == "" || production.IsBaseLookName(name) {
		return ""
	}
	hint, ok := resolver.lookHints[production.NormalizeName(character.Name)+"|"+production.NormalizeName(name)]
	if !ok || strings.TrimSpace(hint.Appearance) == "" {
		return ""
	}
	appearanceKey := production.NormalizeName(hint.Appearance)
	if production.NormalizeName(character.Appearance) == appearanceKey {
		return ""
	}
	for _, cast := range existing {
		if production.NormalizeName(cast.Appearance) == appearanceKey {
			return cast.ID
		}
	}
	if len(existing) >= production.MaxCharacterLooks {
		return ""
	}
	look := model.DramaCast{ID: newID(), ProjectID: resolver.run.project.ID, Kind: "character", ParentID: characterID, Name: character.Name, LookName: truncateRunes(name, 60), Appearance: truncateRunes(hint.Appearance, 1000), Position: resolver.position, CreatedAt: resolver.now, UpdatedAt: resolver.now}
	resolver.position++
	resolver.created = append(resolver.created, look)
	resolver.looksByCharacter[characterID] = append(resolver.looksByCharacter[characterID], look)
	return look.ID
}

func (resolver *dramaScriptShotResolver) resolveCharacters(item dramaShotAssetNames) (castIDs, lookIDs []string) {
	castIDs, lookIDs = []string{}, []string{}
	for _, name := range item.Characters {
		id := resolver.resolveCast(resolver.characters, "character", name)
		if id == "" || containsString(castIDs, id) {
			continue
		}
		castIDs = append(castIDs, id)
		chosen := firstNonEmpty(item.Looks[strings.TrimSpace(name)], item.Looks[resolver.characterByID[id].Name])
		if lookID := resolver.resolveLook(id, chosen); lookID != "" && !containsString(lookIDs, lookID) {
			lookIDs = append(lookIDs, lookID)
		}
	}
	return castIDs, lookIDs
}

func (resolver *dramaScriptShotResolver) resolveProps(item dramaShotAssetNames) []string {
	propIDs := []string{}
	for _, name := range item.Props {
		if id := resolver.resolveCast(resolver.props, "prop", name); id != "" && !containsString(propIDs, id) {
			propIDs = append(propIDs, id)
		}
	}
	return propIDs
}

func dramaScriptShotWarnings(index int, item production.ScriptShot) []string {
	var warnings []string
	if utf8.RuneCountInString(item.Dialogue) > dramaMaxDialogueRunes {
		warnings = append(warnings, fmt.Sprintf("第 %d 镜台词超过 %d 字，已截断", index+1, dramaMaxDialogueRunes))
	}
	if utf8.RuneCountInString(item.Action) > 1000 {
		warnings = append(warnings, fmt.Sprintf("第 %d 镜动作超过 1000 字，已截断", index+1))
	}
	if utf8.RuneCountInString(item.ImagePrompt) > 2000 {
		warnings = append(warnings, fmt.Sprintf("第 %d 镜画面提示词超过 2000 字，已截断", index+1))
	}
	if utf8.RuneCountInString(item.VideoPrompt) > 2000 {
		warnings = append(warnings, fmt.Sprintf("第 %d 镜视频提示词超过 2000 字，已截断", index+1))
	}
	return warnings
}

func (r *dramaRun) scriptShotTiming(episode *model.DramaEpisode, scripted []production.ScriptShot, imported bool) ([]int64, []production.Segment, bool, error) {
	locked := imported && episode.Passthrough
	if locked {
		durations, segments := production.PassthroughTiming(scripted)
		return durations, segments, true, nil
	}
	profile, err := r.s.dramaVideoProfile(r.settings.Models.Video)
	if err != nil {
		return nil, nil, false, fmt.Errorf("resolve drama video profile: %w", err)
	}
	durations, segments, timingErr := dramaScriptTiming(r.settings, scripted, episode.SourceFormat, imported, profile)
	if timingErr != nil {
		var modelTiming *production.EpisodeModelTimingError
		return nil, nil, false, &dramaTextOutputIssue{message: timingErr.Error(), timingConflict: errors.As(timingErr, &modelTiming)}
	}
	return durations, segments, false, nil
}

func applyScriptTiming(shots []model.DramaShot, segments []production.Segment, durations []int64, locked bool) int64 {
	var total int64
	for index, segment := range segments {
		for position := segment.Start; position < segment.End; position++ {
			shots[position].SegmentIndex = index
			if locked {
				shots[position].SegmentTitle = segment.Title
			} else {
				shots[position].SegmentTitle = truncateRunes(segment.Title, 120)
			}
			shots[position].DurationMs = durations[position]
			total += durations[position]
		}
	}
	return total
}

func dramaScriptShotFields(episode *model.DramaEpisode, info production.ScriptEpisode, warnings []string, shotCount int, total int64) map[string]any {
	fields := map[string]any{"shot_count": shotCount, "duration_ms": total, "stage": model.DramaEpisodePrompts, "error": "", "warning": strings.Join(warnings, "；"), "approved": false, "novel_dialogue_mode": episode.NovelDialogueMode}
	if strings.TrimSpace(episode.Synopsis) == "" && info.Synopsis != "" {
		fields["synopsis"] = truncateRunes(info.Synopsis, 1000)
	}
	if strings.TrimSpace(episode.Hook) == "" && info.Hook != "" {
		fields["hook"] = truncateRunes(info.Hook, 300)
	}
	if strings.TrimSpace(episode.Cliffhanger) == "" && info.Cliffhanger != "" {
		fields["cliffhanger"] = truncateRunes(info.Cliffhanger, 300)
	}
	return fields
}

func syncPassthroughSegments(repo *repository.Repository, episodeID string, shots []model.DramaShot, segments []production.Segment) error {
	rows, err := repo.DramaSegments(episodeID)
	if err != nil {
		return fmt.Errorf("load passthrough segments: %w", err)
	}
	for _, row := range rows {
		group := segments[row.SegmentIndex]
		var parts []string
		var span int64
		for _, shot := range shots[group.Start:group.End] {
			body := shot.VideoPrompt
			if body == "" {
				body = strings.Join(nonEmpty(shot.Scene, shot.ShotSize, shot.Camera, shot.ImagePrompt, shot.Action), "\n")
			}
			if shot.Dialogue != "" && !strings.Contains(body, shot.Dialogue) {
				body = strings.Join(nonEmpty(body, strings.Join(nonEmpty(shot.Speaker, shot.Dialogue), "：")), "\n")
			}
			parts = append(parts, body)
			span += shot.DurationMs
		}
		if err := repo.UpdateDramaSegmentFields(row.ID, map[string]any{"video_prompt_override": strings.Join(parts, "\n"), "prompt_status": model.DramaMediaReady, "prompt_content_duration_ms": span}); err != nil {
			return fmt.Errorf("update passthrough segment %s: %w", row.ID, err)
		}
	}
	return nil
}

// dramaMaxDialogueRunes 是单镜台词的存储上限；远高于分镜规则的单镜字数，只防异常输入，不用于裁剪正常台词。
const dramaMaxDialogueRunes = 500

// dramaEpisodeChapterNumbers 返回本集引用的原著章节序号（从 1 起，即 position+1），按序号升序去重。
func (r *dramaRun) dramaEpisodeChapterNumbers(repo *repository.Repository, episode *model.DramaEpisode) ([]int, error) {
	ids := decodeStringList(episode.ChapterIDsJSON)
	if len(ids) == 0 {
		return nil, nil
	}
	units, err := repo.DramaChaptersByIDs(r.project.ID, ids)
	if err != nil {
		return nil, err
	}
	numbers := make([]int, 0, len(units))
	for _, unit := range units {
		numbers = append(numbers, unit.Position+1)
	}
	return numbers, nil
}

func dramaKindIndex(casts []model.DramaCast, kind string) *production.CastIndex {
	index := production.NewCastIndex()
	for _, cast := range casts {
		if cast.Kind == kind && cast.ParentID == "" {
			index.Add(cast.ID, append([]string{cast.Name}, decodeStringList(cast.AliasesJSON)...)...)
		}
	}
	return index
}

func dramaScriptTiming(settings DramaSettings, shots []production.ScriptShot, sourceFormat string, imported bool, profile dramaVideoProfile) ([]int64, []production.Segment, error) {
	format := production.NormalizeSourceFormat(sourceFormat)
	if !imported && format == production.SourceNovel {
		return settings.Storyboard.PlanEpisodeTiming(shots, settings.EpisodeSeconds, profile.Durations)
	}
	return settings.Storyboard.PlanWrittenTiming(shots, imported || format == production.SourceStoryboard, profile.Durations)
}

// prepareScriptShots 按分镜规则计时并切分剧情段。导入分镜按原时长执行，模型剧本才按节奏夹紧。
func (r *dramaRun) prepareScriptShots(episode *model.DramaEpisode, parsed production.ScriptParseResult, imported bool) (*dramaPreparedStoryboard, error) {
	scripted, info, warnings := parsed.Shots, parsed.Episode, parsed.Warnings
	if episode.ShotCount == 0 && episode.Warning != "" {
		warnings = append([]string{episode.Warning}, warnings...)
	}
	now := time.Now()
	shots := make([]model.DramaShot, len(scripted))
	names := make([]dramaShotAssetNames, len(scripted))
	for index, item := range scripted {
		if !imported || !episode.Passthrough {
			warnings = append(warnings, dramaScriptShotWarnings(index, item)...)
		}
		// 只在没有出镜名单时从说话人推断，显式空名单和画外声都不增加出镜人物。
		characters := item.Characters
		if speaker, offscreen := production.SpeakerIdentity(item.Speaker); characters == nil && !offscreen && speaker != "" {
			characters = []string{speaker}
		}
		names[index] = dramaShotAssetNames{Scene: item.Scene, Characters: characters, Props: item.Props, Looks: item.Looks}
		shot := model.DramaShot{ID: newID(), ProjectID: r.project.ID, EpisodeID: episode.ID, Position: index, Scene: truncateRunes(item.Scene, 120), Speaker: truncateRunes(item.Speaker, 60), Dialogue: truncateRunes(item.Dialogue, dramaMaxDialogueRunes), Action: truncateRunes(item.Action, 1000), ShotSize: truncateRunes(item.ShotSize, 30), Camera: truncateRunes(item.Camera, 60), ImagePrompt: truncateRunes(item.ImagePrompt, 2000), VideoPrompt: truncateRunes(item.VideoPrompt, 2000), SourceQuote: truncateRunes(item.SourceQuote, 300), Transition: production.NormalizeTransition(item.Transition), CreatedAt: now, UpdatedAt: now}
		if imported && episode.Passthrough {
			shot.SourceNumber, shot.Dialogue, shot.Action = item.SourceNumber, item.Dialogue, item.Action
			shot.ImagePrompt, shot.VideoPrompt = item.ImagePrompt, item.VideoPrompt
			shot.Scene, shot.Speaker, shot.ShotSize, shot.Camera, shot.SourceQuote = item.Scene, item.Speaker, item.ShotSize, item.Camera, item.SourceQuote
		}
		shots[index] = shot
	}
	created, err := r.bindStoryboardAssets(r.s.repo, episode, shots, names, parsed.Cast)
	if err != nil {
		return nil, err
	}
	for index := range scripted {
		scripted[index].SceneCastID = shots[index].SceneCastID
	}
	durations, segments, locked, err := r.scriptShotTiming(episode, scripted, imported)
	if err != nil {
		return nil, err
	}
	total := applyScriptTiming(shots, segments, durations, locked)
	return &dramaPreparedStoryboard{
		DramaStoryboardCandidate: DramaStoryboardCandidate{Shots: shots, DurationMs: total},
		Created:                  created, Segments: segments, Info: info, Warnings: warnings, Locked: locked, SourceFormat: episode.SourceFormat,
		NovelDialogueMode: episode.NovelDialogueMode, Assets: names, Hints: parsed.Cast,
	}, nil
}

func (r *dramaRun) storeDramaStoryboard(repo *repository.Repository, episode *model.DramaEpisode, board *dramaPreparedStoryboard, rewrite *dramaRewriteSteps) error {
	shots, created := board.Shots, board.Created
	fields := dramaScriptShotFields(episode, board.Info, board.Warnings, len(shots), board.DurationMs)
	fields["novel_dialogue_mode"] = board.NovelDialogueMode
	if rewrite != nil && board.Locked {
		fields["stage"] = model.DramaEpisodeReview
	}
	if rewrite != nil {
		fields["final_stale"] = episode.FinalResourceID != ""
		for index := range created {
			if r.assetsReleased() {
				created[index].ImageStatus = model.DramaMediaQueued
			} else {
				created[index].ImageStatus = model.DramaMediaDraft
			}
		}
	}
	var applied bool
	extract := lateAssetExtractJob(episode, created)
	err := repo.Transaction(func(repo *repository.Repository) error {
		var saveErr error
		applied, saveErr = repo.ApplyDramaScript(episode, fields, shots)
		if saveErr != nil || !applied {
			return saveErr
		}
		if err := repo.CreateDramaCasts(created); err != nil {
			return fmt.Errorf("create drama casts: %w", err)
		}
		if board.Locked {
			if err := syncPassthroughSegments(repo, episode.ID, shots, board.Segments); err != nil {
				return err
			}
		}
		if extract != nil {
			if err := repo.CreateDramaJobs([]model.DramaJob{*extract}); err != nil {
				return fmt.Errorf("create late asset extract job: %w", err)
			}
		}
		if rewrite == nil || board.Locked {
			return nil
		}
		rows, err := repo.DramaSegments(episode.ID)
		if err != nil {
			return fmt.Errorf("load drama segments for rewrite: %w", err)
		}
		return queueEpisodeRewritePrompts(repo, episode, rows, rewrite)
	})
	if err == nil && !applied && rewrite != nil && rewrite.Candidate != nil {
		return repository.ErrDramaEpisodeRevisionConflict
	}
	if err == nil && applied && extract != nil {
		if r.active == nil {
			r.active = map[string]bool{}
		}
		r.active[dramaJobKey(extract.Kind, episode.ID, "", extract.CastID)] = true
	}
	return err
}
