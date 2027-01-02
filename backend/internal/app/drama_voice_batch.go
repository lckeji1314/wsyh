package app

import (
	"context"
	"encoding/json"
	"regexp"
	"strconv"
	"strings"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
)

type DramaVoiceBatchInput struct {
	OperationID string            `json:"operationId"`
	LineID      string            `json:"lineId"`
	ShotID      string            `json:"shotId"`
	Signature   string            `json:"signature"`
	Text        string            `json:"text"`
	Model       string            `json:"model"`
	StartMs     *int64            `json:"startMs"`
	Task        CreateTaskRequest `json:"task"`
}

type DramaVoiceBatchRequest struct {
	director         *dramaDirectorApproval
	OperationID      string                 `json:"operationId"`
	EpisodeID        string                 `json:"episodeId"`
	ExpectedRevision *int64                 `json:"expectedRevision"`
	Lines            []DramaVoiceBatchInput `json:"lines"`
	QuoteRevision    string                 `json:"quoteRevision"`
	MaxMicrocredits  *int64                 `json:"maxMicrocredits"`
}

type DramaVoiceAdoption struct {
	director            *dramaDirectorApproval
	OperationID         string  `json:"operationId"`
	PreviousOperationID *string `json:"previousOperationId"`
	ExpectedRevision    *int64  `json:"expectedRevision"`
	Adopted             *bool   `json:"adopted"`
}

type DramaVoiceBatchView struct {
	Lines []model.DramaVoiceBatchLine `json:"lines"`
}

var (
	dramaVoiceLabel      = regexp.MustCompile(`^([^，。！？：“”\n]{1,24})[：:](.*)$`)
	dramaVoiceShortLabel = regexp.MustCompile(`旁白|画外音|独白|心声|解说|^[\p{L}·]{1,5}$`)
	dramaVoiceNextLabel  = regexp.MustCompile(`^\s*[^，。！？：“”\n]{1,16}[：:]`)
)

// 与配音间的镜头 ID + 句序号对应。保留句末标点，处理引号、画外音和同一镜头的多位说话人。
func dramaVoiceSentences(shot model.DramaShot, speakers *production.CastIndex) []production.DialogueLine {
	var out []production.DialogueLine
	current := strings.TrimSpace(shot.Speaker)
	appendLine := func(raw string) {
		content := strings.TrimSpace(raw)
		if parts := dramaVoiceLabel.FindStringSubmatch(content); parts != nil {
			label := strings.TrimSpace(parts[1])
			_, known := speakers.Lookup(label)
			if (parts[2] == "" || parts[2][0] < '0' || parts[2][0] > '9') && (label == current || known || dramaVoiceShortLabel.MatchString(label)) {
				current, content = label, strings.TrimSpace(parts[2])
			}
		}
		chars := []rune(content)
		if len(chars) > 2 && strings.ContainsRune("「“\"", chars[0]) && strings.ContainsRune("」”\"", chars[len(chars)-1]) {
			chars = chars[1 : len(chars)-1]
		}
		start := 0
		for i, ch := range chars {
			if i+1 != len(chars) && (!strings.ContainsRune("。！？!?", ch) || strings.ContainsRune("。！？!?」”", chars[i+1])) {
				continue
			}
			if text := strings.TrimSpace(string(chars[start : i+1])); text != "" {
				out = append(out, production.DialogueLine{Speaker: current, Text: text})
			}
			start = i + 1
		}
	}
	for _, row := range strings.Split(shot.Dialogue, "\n") {
		start := 0
		for pos, ch := range row {
			if strings.ContainsRune("。！？!?；;”」", ch) {
				next := pos + len(string(ch))
				if dramaVoiceNextLabel.MatchString(row[next:]) {
					appendLine(row[start:next])
					start = next
				}
			}
		}
		appendLine(row[start:])
	}
	return out
}

// 原文、说话者、角色声音或原片定位变化使录音待核对。逐句比较，视觉素材换版不清除声音。
func dramaVoiceSources(repo *repository.Repository, projectID, episodeID string, target ...string) (map[string]string, error) {
	return readDramaVoiceScript(repo, projectID, episodeID, nil, target...)
}

// A director can select a real sentence and a model, never supply an
// arbitrary provider request or replace the text in the saved script.
type directorVoiceSentence struct {
	LineID         string `json:"lineId"`
	ShotID         string `json:"shotId"`
	Speaker        string `json:"speaker"`
	Text           string `json:"text"`
	VoiceProfileID string `json:"voiceProfileId,omitempty"`
	HasSample      bool   `json:"hasSample"`
	DurationMs     int64  `json:"shotDurationMs"`
	sampleID       string
}

func readDramaVoiceScript(repo *repository.Repository, projectID, episodeID string, lines *[]directorVoiceSentence, target ...string) (map[string]string, error) {
	var shots []model.DramaShot
	if len(target) == 1 {
		shot, err := repo.DramaShot(projectID, target[0])
		if err != nil {
			return nil, err
		}
		shots = []model.DramaShot{*shot}
	} else {
		var err error
		shots, err = repo.DramaShots(episodeID)
		if err != nil {
			return nil, err
		}
	}
	casts, err := repo.DramaCasts(projectID)
	if err != nil {
		return nil, err
	}
	byID := make(map[string]model.DramaCast, len(casts))
	for _, c := range casts {
		byID[c.ID] = c
	}
	speakers := dramaKindIndex(casts, "character")
	sources := make(map[string]string, len(shots))
	for _, shot := range shots {
		if shot.ProjectID != projectID || shot.EpisodeID != episodeID || strings.TrimSpace(shot.Dialogue) == "" || shot.DeleteAfter != nil {
			continue
		}
		for i, sentence := range dramaVoiceSentences(shot, speakers) {
			name, _ := production.SpeakerIdentity(sentence.Speaker)
			id, _ := speakers.Lookup(name)
			actor := byID[id]
			lineID := shot.ID + ":" + strconv.Itoa(i)
			if lines != nil {
				*lines = append(*lines, directorVoiceSentence{LineID: lineID, ShotID: shot.ID, Speaker: sentence.Speaker,
					Text: sentence.Text, VoiceProfileID: actor.VoiceProfileID, HasSample: actor.VoiceSampleResourceID != "",
					DurationMs: shot.DurationMs, sampleID: actor.VoiceSampleResourceID})
			}
			sources[lineID] = creationHash([]any{lineID, shot.Position, shot.SegmentIndex, shot.DurationMs, sentence.Text, sentence.Speaker, id, actor.VoiceInstructions, actor.VoiceProfileID, actor.VoiceSampleResourceID})
		}
	}
	return sources, nil
}

func dramaVoiceSourceLines(repo *repository.Repository, userID, projectID, episodeID string, adoptedOnly bool) ([]model.DramaVoiceBatchLine, error) {
	lines, err := repo.DramaVoiceEpisodeLines(userID, projectID, episodeID, adoptedOnly)
	if err != nil || len(lines) == 0 {
		return lines, err
	}
	sources, err := dramaVoiceSources(repo, projectID, episodeID)
	if err != nil {
		return nil, err
	}
	for i := range lines {
		lines[i].Stale = lines[i].SourceHash == "" || sources[lines[i].LineID] != lines[i].SourceHash
	}
	return lines, nil
}

func (s *Service) DramaVoiceBatchList(userID, projectID, episodeID string) (DramaVoiceBatchView, error) {
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return DramaVoiceBatchView{}, err
	}
	if _, err = s.repo.DramaEpisode(project.ID, episodeID); err != nil {
		return DramaVoiceBatchView{}, dramaLookupError(err)
	}
	lines, err := dramaVoiceSourceLines(s.repo, userID, project.ID, episodeID, false)
	return DramaVoiceBatchView{Lines: lines}, err
}

type dramaRenderVoice struct {
	ShotID, LineID, ResourceID, Signature, Text string
	StartMs, DurationMs                         int64
	Stale                                       bool
}

func dramaRenderVoices(repo *repository.Repository, userID, projectID, episodeID string) ([]dramaRenderVoice, error) {
	lines, err := dramaVoiceSourceLines(repo, userID, projectID, episodeID, true)
	if err != nil {
		return nil, err
	}
	voices := make([]dramaRenderVoice, 0, len(lines))
	for _, line := range lines {
		voices = append(voices, dramaRenderVoice{
			ShotID: line.ShotID, LineID: line.LineID, ResourceID: line.ResourceID, Signature: line.Signature,
			Text: line.Text, StartMs: line.StartMs, DurationMs: line.DurationMs,
			Stale: line.Stale || line.Status != "succeeded" || line.ResourceID == "" || line.DurationMs <= 0,
		})
	}
	return voices, nil
}

func (s *Service) CancelDramaVoiceBatch(userID, projectID, batchID string) (DramaVoiceBatchView, error) {
	return s.cancelDramaVoiceBatch(userID, projectID, batchID, nil)
}

func (s *Service) cancelDramaVoiceBatch(userID, projectID, batchID string, director *dramaDirectorApproval) (DramaVoiceBatchView, error) {
	if _, _, err := s.dramaForUser(userID, projectID); err != nil {
		return DramaVoiceBatchView{}, err
	}
	lines, err := s.repo.DramaVoiceBatchRows(userID, projectID, batchID)
	if err != nil {
		return DramaVoiceBatchView{}, err
	}
	if len(lines) == 0 {
		return DramaVoiceBatchView{}, NotFound("未找到配音批次")
	}
	// 与派发的 pending → queued 比较更新互斥。已提交的任务保留原单，可在任务中心逐项取消。
	if director == nil {
		err = s.repo.CancelPendingDramaVoices(userID, projectID, batchID)
	} else {
		err = s.repo.Transaction(func(tx *repository.Repository) error {
			if err := director.check(tx); err != nil {
				return err
			}
			current, err := tx.DramaVoiceBatchRows(userID, projectID, batchID)
			if err != nil {
				return err
			}
			if len(current) == 0 {
				return NotFound("本集中没有该配音批次")
			}
			for _, line := range current {
				if line.EpisodeID != director.action.ObjectID {
					return creationConflict("配音批次与目标集不一致")
				}
			}
			return tx.CancelPendingDramaVoices(userID, projectID, batchID)
		})
	}
	if err != nil {
		return DramaVoiceBatchView{}, err
	}
	return s.DramaVoiceBatchList(userID, projectID, lines[0].EpisodeID)
}

func (s *Service) AdoptDramaVoiceLine(userID, projectID, batchID string, req DramaVoiceAdoption) (DramaVoiceBatchView, error) {
	if req.OperationID == "" || req.ExpectedRevision == nil || req.Adopted == nil || req.PreviousOperationID == nil {
		return DramaVoiceBatchView{}, BadAuthRequest("请提供当前剧集和配音版本")
	}
	if _, _, err := s.dramaForUser(userID, projectID); err != nil {
		return DramaVoiceBatchView{}, err
	}
	var episodeID string
	err := s.repo.Transaction(func(tx *repository.Repository) error {
		if err := req.director.check(tx); err != nil {
			return err
		}
		if _, err := tx.DramaBillingProductionForUpdate(userID, projectID); err != nil {
			return err
		}
		rows, err := tx.DramaVoiceBatchRows(userID, projectID, batchID)
		if err != nil {
			return err
		}
		var line model.DramaVoiceBatchLine
		for _, row := range rows {
			if row.OperationID == req.OperationID {
				line = row
				break
			}
		}
		if line.ID == "" {
			return NotFound("未找到本句录音")
		}
		episodeID = line.EpisodeID
		if req.director != nil && req.director.action.ObjectID != episodeID {
			return creationConflict("录音与目标集不一致")
		}
		ep, err := tx.DramaEpisodeForApproval(projectID, episodeID)
		if err != nil {
			return dramaLookupError(err)
		}
		if ep.Revision != *req.ExpectedRevision || ep.RewriteReviewRequired || ep.Stage == model.DramaEpisodeScript {
			return NewAppError(409, "本集已变化或正在改写，请确认后再采用配音")
		}
		used, err := tx.DramaVoiceEpisodeLines(userID, projectID, episodeID, true)
		if err != nil {
			return err
		}
		previous := ""
		for _, row := range used {
			if row.LineID == line.LineID {
				previous = row.OperationID
			}
		}
		if previous != *req.PreviousOperationID || (!*req.Adopted && previous != req.OperationID) {
			return NewAppError(409, "已采用的配音已变化，请重新核对")
		}
		if *req.Adopted {
			sources, err := dramaVoiceSources(tx, projectID, episodeID, line.ShotID)
			if err != nil {
				return err
			}
			if line.Status != "succeeded" || line.DurationMs <= 0 || line.SourceHash == "" || sources[line.LineID] != line.SourceHash {
				return NewAppError(409, "本句录音未完成或台词已变化，请重新核对")
			}
			audio, err := tx.ResourceForUser(userID, line.ResourceID)
			if err != nil {
				return dramaLookupError(err)
			}
			if audio.Kind != "audio" || audio.Status != model.ResourceStatusReady {
				return BadAuthRequest("本句配音资源不可用")
			}
			if previous == req.OperationID {
				return nil
			}
		}
		if err := tx.SelectDramaVoice(line, *req.Adopted); err != nil {
			return err
		}
		if ep.Number == 1 {
			if err := tx.InvalidateDramaSample(projectID); err != nil {
				return err
			}
		}
		return tx.UpdateDramaEpisodeUser(episodeID, map[string]any{"final_stale": ep.FinalStale || ep.FinalResourceID != ""})
	})
	if err != nil {
		return DramaVoiceBatchView{}, err
	}
	s.wakeDramaScheduler()
	return s.DramaVoiceBatchList(userID, projectID, episodeID)
}

const directorVoicePrefix = "agvoice-"

// This guard is private to server-side calls. The regular studio request
// contracts cannot carry a director authorization.
type dramaDirectorApproval struct {
	ctx    context.Context
	action productionAction
}

func (d *dramaDirectorApproval) check(tx *repository.Repository) error {
	if d == nil {
		return nil
	}
	return checkProductionReworkWrite(d.ctx, tx, d.action)
}

type directorVoiceInput struct {
	LineID            string `json:"lineId"`
	StartMs           *int64 `json:"startMs"`
	VoiceProfileID    string `json:"voiceProfileId,omitempty"`
	AudioVoice        string `json:"audioVoice,omitempty"`
	AudioInstructions string `json:"audioInstructions,omitempty"`
	AudioSpeed        string `json:"audioSpeed,omitempty"`
	UseCastSample     bool   `json:"useCastSample,omitempty"`
}

type directorVoiceSelection struct {
	LogicalModelID string               `json:"logicalModelId,omitempty"`
	ChannelID      string               `json:"channelId,omitempty"`
	ModelKey       string               `json:"modelKey,omitempty"`
	Lines          []directorVoiceInput `json:"lines"`
}

type directorVoiceEdit struct {
	BatchID     string `json:"batchId"`
	OperationID string `json:"operationId,omitempty"`
	Adopted     *bool  `json:"adopted,omitempty"`
}

func directorVoiceEditID(a productionAction) string {
	return "agvoice-edit-" + creationHash([]string{a.UserID, a.ProjectID, a.ObjectID, a.Action, a.OperationKey})
}

type directorVoiceEpisode struct {
	episode *model.DramaEpisode
	script  []directorVoiceSentence
	takes   []model.DramaVoiceBatchLine
	version string
}

func readDirectorVoices(repo *repository.Repository, a productionAction) (directorVoiceEpisode, error) {
	var d directorVoiceEpisode
	project, err := repo.ProjectForUser(a.UserID, a.ProjectID)
	if err != nil {
		return d, dramaLookupError(err)
	}
	row, err := repo.DramaProduction(a.ProjectID)
	if err != nil {
		return d, dramaLookupError(err)
	}
	if a.UserID == "" || a.ObjectID == "" || project.Type != "short-drama" || row.UserID != a.UserID || project.Status == model.ProjectStatusArchived {
		return d, NotFound("目标短剧不可用")
	}
	d.episode, err = repo.DramaEpisode(a.ProjectID, a.ObjectID)
	if err != nil {
		return d, dramaLookupError(err)
	}
	sources, err := readDramaVoiceScript(repo, a.ProjectID, a.ObjectID, &d.script)
	if err != nil {
		return d, err
	}
	d.takes, err = repo.DramaVoiceEpisodeLines(a.UserID, a.ProjectID, a.ObjectID, false)
	if err != nil {
		return d, err
	}
	adopted := make(map[string]string)
	for i := range d.takes {
		l := &d.takes[i]
		l.Stale = l.SourceHash == "" || sources[l.LineID] != l.SourceHash
		if l.Adopted {
			adopted[l.LineID] = l.OperationID
		}
	}
	d.version = creationHash([]any{a.ProjectID, a.ObjectID, d.episode.Revision, sources, adopted})
	return d, nil
}

func (d directorVoiceEpisode) batch(id string) []model.DramaVoiceBatchLine {
	var rows []model.DramaVoiceBatchLine
	for _, line := range d.takes {
		if line.BatchID == id {
			rows = append(rows, line)
		}
	}
	return rows
}

// Only return the selected page. Signature, channel payloads, other episodes
// and complete dialogue history stay in the native service.
func (d directorVoiceEpisode) list(a productionAction) (productionResult, error) {
	var p struct {
		BatchID string `json:"batchId,omitempty"`
		Offset  int    `json:"offset,omitempty"`
		Limit   int    `json:"limit,omitempty"`
	}
	if len(a.Params) > 0 {
		if err := decodeCloudAgentJSONObject(string(a.Params), &p); err != nil {
			return productionResult{}, cloudAgentJSONArgumentError(err)
		}
	}
	if p.Offset < 0 || p.Limit < 0 || p.Limit > 40 {
		return productionResult{}, BadAuthRequest("配音目录偏移量必须非负，每页最多 40 条")
	}
	if p.Limit == 0 {
		p.Limit = 20
	}
	rows := d.takes
	if p.BatchID != "" {
		rows = d.batch(p.BatchID)
		if len(rows) == 0 {
			return productionResult{}, NotFound("本集中没有该配音批次")
		}
	}
	start := min(len(rows), p.Offset)
	takes := rows[start:min(len(rows), start+p.Limit)]
	for i := range takes {
		takes[i].Signature = ""
		takes[i].Text = truncateRunes(takes[i].Text, 140)
	}
	start = min(len(d.script), p.Offset)
	lines := d.script[start:min(len(d.script), start+p.Limit)]
	for i := range lines {
		lines[i].Text = truncateRunes(lines[i].Text, 240)
	}
	if p.BatchID != "" {
		lines = nil
	}
	return productionResult{Version: d.version, Data: map[string]any{"episodeId": a.ObjectID, "revision": d.episode.Revision, "lineCount": len(d.script),
		"takeCount": len(rows), "lines": lines, "takes": takes, "offset": p.Offset}}, nil
}

func (s *Service) productionDramaVoice(ctx context.Context, a productionAction) (productionResult, error) {
	var empty productionResult
	if err := ctx.Err(); err != nil {
		return empty, err
	}
	d, err := readDirectorVoices(s.repo.WithContext(ctx), a)
	if err != nil {
		return empty, err
	}
	if a.Action == "voice_list" && a.Mode == "read" {
		return d.list(a)
	}
	if a.OperationKey == "" || (a.Mode != "prepare" && a.Mode != "execute") ||
		(a.Mode == "execute" && (a.Binding == nil || a.Binding.ObjectVersion == "" || a.ApprovalID == "")) {
		return empty, BadAuthRequest("请先核对本集配音及审批")
	}
	if a.Action == "voice_batch" {
		return s.directorSubmitVoices(ctx, a, d)
	}
	if a.Action != "voice_adopt" && a.Action != "voice_cancel" {
		return empty, BadAuthRequest("未知的配音操作")
	}
	var args directorVoiceEdit
	if err := decodeCloudAgentJSONObject(string(a.Params), &args); err != nil {
		return empty, cloudAgentJSONArgumentError(err)
	}
	cancel := a.Action == "voice_cancel"
	if args.BatchID == "" || (cancel && (args.OperationID != "" || args.Adopted != nil)) || (!cancel && (args.OperationID == "" || args.Adopted == nil)) {
		return empty, BadAuthRequest("请指定本集的批次和要切换的配音版本")
	}
	batch := d.batch(args.BatchID)
	if len(batch) == 0 {
		return empty, NotFound("本集中没有该配音批次")
	}
	var selected model.DramaVoiceBatchLine
	var pending []string
	for _, line := range batch {
		if line.Status == "pending" {
			pending = append(pending, line.OperationID)
		}
		if line.OperationID == args.OperationID {
			selected = line
		}
	}
	previous := ""
	if cancel && len(pending) == 0 {
		return empty, creationConflict("本批没有可撤销的待派发录音，已提交任务请核对原单")
	}
	if !cancel {
		if selected.ID == "" {
			return empty, NotFound("本集中没有该录音")
		}
		for _, line := range d.takes {
			if line.LineID == selected.LineID && line.Adopted {
				previous = line.OperationID
			}
		}
		if *args.Adopted && (selected.Stale || selected.Status != "succeeded" || selected.ResourceID == "") ||
			!*args.Adopted && previous != args.OperationID {
			return empty, creationConflict("当前录音状态不允许切换，请重新核对")
		}
		pending = nil
	}
	version := creationHash([]any{d.version, args, selected.ResourceID, previous, pending})
	editID := directorVoiceEditID(a)
	if a.Version != "" && a.Version != d.version || a.Mode == "execute" && (a.Binding.ObjectVersion != version || a.Binding.AuthorizedMicrocredits != 0 || a.Binding.NativeJobID != editID) {
		return empty, creationConflict("本集台词或配音版本已更改，请重新确认")
	}
	data := map[string]any{"episodeId": a.ObjectID, "batchId": args.BatchID, "lineId": selected.LineID, "resourceId": selected.ResourceID,
		"previousOperationId": previous, "requestedAdoption": args.Adopted, "pendingCount": len(pending)}
	if cancel {
		data["pendingOperations"] = pending
	}
	result := productionResult{Data: data, Version: version, NativeJobID: editID}
	if a.Mode == "prepare" {
		return result, nil
	}
	if err := ctx.Err(); err != nil {
		return empty, err
	}
	var view DramaVoiceBatchView
	if cancel {
		view, err = s.cancelDramaVoiceBatch(a.UserID, a.ProjectID, args.BatchID, &dramaDirectorApproval{ctx, a})
	} else {
		view, err = s.AdoptDramaVoiceLine(a.UserID, a.ProjectID, args.BatchID, DramaVoiceAdoption{
			director:    &dramaDirectorApproval{ctx, a},
			OperationID: args.OperationID, PreviousOperationID: &previous, ExpectedRevision: &d.episode.Revision, Adopted: args.Adopted,
		})
	}
	if err != nil {
		return empty, err
	}
	count := 0
	for _, line := range view.Lines {
		if line.EpisodeID != a.ObjectID || line.BatchID != args.BatchID {
			continue
		}
		if cancel {
			if line.Status == "pending" {
				return empty, creationConflict("该批次仍有待派发录音，请核对原任务")
			}
			if line.Status == "cancelled" {
				count++
			}
		} else if line.OperationID == args.OperationID && line.Adopted == *args.Adopted && line.ResourceID == selected.ResourceID {
			data["adopted"], result.ReceiptRef = line.Adopted, line.ResourceID
			return result, nil
		}
	}
	if !cancel {
		return empty, creationConflict("配音采用结果已变化，请重新核对")
	}
	data["cancelledTotal"], data["pendingOnly"] = count, true
	result.ReceiptRef = args.BatchID
	return result, nil
}

func (s *Service) directorSubmitVoices(ctx context.Context, a productionAction, d directorVoiceEpisode) (productionResult, error) {
	var empty productionResult
	var params directorVoiceSelection
	if err := decodeCloudAgentJSONObject(string(a.Params), &params); err != nil {
		return empty, cloudAgentJSONArgumentError(err)
	}
	if len(params.Lines) == 0 || len(params.Lines) > 100 {
		return empty, BadAuthRequest("请指定本集的 1 至 100 句台词")
	}
	op := directorVoicePrefix + creationHash([]string{a.UserID, a.ProjectID, a.ObjectID, a.OperationKey})
	batchID, err := voiceTaskID("drama-voice-batch", a.UserID, a.ProjectID, op)
	if err != nil {
		return empty, err
	}
	if a.Mode == "execute" && a.Binding.NativeJobID != "" && a.Binding.NativeJobID != batchID {
		return empty, creationConflict("配音批次与原审批不一致")
	}
	if prior := d.batch(batchID); len(prior) > 0 {
		if a.Mode != "execute" {
			return empty, creationConflict("该批次已提交，请读取已有配音")
		}
		return s.directorVoiceReceipt(ctx, a, batchID, prior)
	}
	if a.Version != "" && a.Version != d.version {
		return empty, creationConflict("剧集或录音版本已变化，请重新读取台词")
	}
	if params.LogicalModelID != "" {
		if params.ChannelID != "" || params.ModelKey != "" {
			return empty, BadAuthRequest("请选择单个音频模型")
		}
		logical, err := s.repo.LogicalModel(params.LogicalModelID)
		if err != nil || !logical.Enabled || logical.Capability != "audio" {
			return empty, InvalidModelSelection("请选择可用的音频模型")
		}
		params.ModelKey = logical.Code
	} else if strings.TrimSpace(params.ChannelID) == "" || strings.TrimSpace(params.ModelKey) == "" {
		return empty, InvalidModelSelection("请指定系统渠道和音频型号")
	}
	byID := make(map[string]directorVoiceSentence, len(d.script))
	for _, sentence := range d.script {
		byID[sentence.LineID] = sentence
	}
	request := DramaVoiceBatchRequest{OperationID: op, EpisodeID: a.ObjectID, ExpectedRevision: &d.episode.Revision}
	preview := make([]map[string]any, 0, len(params.Lines))
	for _, selection := range params.Lines {
		sentence, ok := byID[selection.LineID]
		if !ok || selection.StartMs == nil || *selection.StartMs < 0 {
			return empty, BadAuthRequest("请指定属于本集的真实台词与起始毫秒")
		}
		delete(byID, selection.LineID)
		line, err := directorVoiceRequest(s.repo.WithContext(ctx), a, params, sentence, selection, op)
		if err != nil {
			return empty, err
		}
		request.Lines = append(request.Lines, line)
		preview = append(preview, map[string]any{"lineId": selection.LineID, "speaker": sentence.Speaker, "text": truncateRunes(sentence.Text, 120), "startMs": line.StartMs, "useCastSample": selection.UseCastSample, "voiceProfileId": selection.VoiceProfileID, "audioVoice": selection.AudioVoice})
	}
	quote, err := s.EstimateDramaVoiceBatch(a.UserID, a.ProjectID, request)
	if err != nil {
		return empty, err
	}
	for i, price := range quote.Lines {
		preview[i]["amountMicrocredits"] = price.AmountMicrocredits
	}
	if a.Mode == "prepare" {
		return productionResult{NativeJobID: batchID, Version: quote.QuoteRevision, QuoteMicrocredits: quote.TotalMicrocredits,
			Data: map[string]any{"episodeId": a.ObjectID, "model": params.ModelKey, "channelId": params.ChannelID, "logicalModelId": params.LogicalModelID, "lines": preview}}, nil
	}
	if a.Binding.ObjectVersion != quote.QuoteRevision || a.Binding.AuthorizedMicrocredits != quote.TotalMicrocredits {
		return empty, creationConflict("本集台词、声音、模型或费用已变化，请重新审批")
	}
	if err := ctx.Err(); err != nil {
		return empty, err
	}
	request.QuoteRevision, request.MaxMicrocredits = quote.QuoteRevision, &quote.TotalMicrocredits
	request.director = &dramaDirectorApproval{ctx, a}
	view, err := s.CreateDramaVoiceBatch(a.UserID, a.ProjectID, request)
	if err != nil {
		return empty, err
	}
	d.takes = view.Lines
	return s.directorVoiceReceipt(ctx, a, batchID, d.batch(batchID))
}

func directorVoiceRequest(repo *repository.Repository, a productionAction, selection directorVoiceSelection, sentence directorVoiceSentence, in directorVoiceInput, batchKey string) (DramaVoiceBatchInput, error) {
	var empty DramaVoiceBatchInput
	voice := strings.TrimSpace(in.AudioVoice)
	if strings.HasPrefix(voice, "profile:") || (in.UseCastSample && (voice != "" || in.VoiceProfileID != "")) ||
		(in.VoiceProfileID != "" && voice != "") || len(voice) > 256 || len(in.VoiceProfileID) > 36 || len(in.AudioInstructions) > 2000 {
		return empty, BadAuthRequest("每句只能选用一种明确的授权声音")
	}
	if !in.UseCastSample && sentence.HasSample && in.VoiceProfileID == "" && voice == "" {
		return empty, BadAuthRequest("角色已有声音，请先确认引用当前声音样本或指定替换音色")
	}
	speed := firstNonEmpty(strings.TrimSpace(in.AudioSpeed), "1")
	op := directorVoicePrefix + creationHash([]string{batchKey, sentence.LineID})
	cfg := map[string]any{"audioMode": "tts", "audioSpeed": speed}
	if selection.ChannelID != "" {
		cfg["channelId"], cfg["model"] = selection.ChannelID, selection.ModelKey
	}
	metadata := map[string]any{"source": "drama-voice", "episodeId": a.ObjectID, "lineId": in.LineID, "shotId": sentence.ShotID, "clientOperationId": op}
	input := map[string]any{"mode": "audio", "prompt": sentence.Text, "config": cfg, "metadata": metadata}
	var sample any
	switch {
	case in.UseCastSample:
		if err := directorVoiceSampleAllowed(repo, a.UserID, sentence); err != nil {
			return empty, err
		}
		cfg["audioMode"] = "unified_edit"
		sample = sentence.sampleID
		input["referenceAudios"] = []any{map[string]any{"storageKey": "resource:" + sentence.sampleID}}
	case in.VoiceProfileID != "":
		cfg["voiceProfileId"] = in.VoiceProfileID
		voice = "profile:" + in.VoiceProfileID
	case voice != "":
		cfg["audioVoice"] = voice
	}
	if in.AudioInstructions != "" {
		cfg["audioInstructions"] = in.AudioInstructions
	}
	signature, err := json.Marshal([]any{sentence.Text, selection.ModelKey, voice, speed, in.AudioInstructions, "{}", sample})
	if err != nil {
		return empty, err
	}
	return DramaVoiceBatchInput{OperationID: op, LineID: in.LineID, ShotID: sentence.ShotID, Signature: string(signature), Text: sentence.Text, Model: selection.ModelKey, StartMs: in.StartMs,
		Task: CreateTaskRequest{ProjectID: a.ProjectID, Type: "canvas_audio", Operation: "audio", Prompt: sentence.Text, Model: selection.ModelKey, LogicalModelID: selection.LogicalModelID, IdempotencyKey: op, Input: input}}, nil
}

func directorVoiceSampleAllowed(repo *repository.Repository, userID string, sentence directorVoiceSentence) error {
	if !sentence.HasSample || sentence.sampleID == "" || sentence.VoiceProfileID == "" {
		return BadAuthRequest("该角色没有可核对的声音档案和样本")
	}
	profile, err := repo.VoiceProfileForUser(userID, sentence.VoiceProfileID)
	if err != nil {
		return dramaLookupError(err)
	}
	if profile.Status != "active" || profile.SampleResourceID != sentence.sampleID {
		return creationConflict("本句角色声音样本已变化或不可用")
	}
	return nil
}

func (s *Service) pollProductionDramaVoice(ctx context.Context, a productionAction) (productionResult, error) {
	if a.Binding == nil || a.Binding.NativeJobID == "" {
		return productionResult{}, BadAuthRequest("缺少原配音批次")
	}
	if a.Action == "voice_adopt" || a.Action == "voice_cancel" {
		return s.readDirectorVoiceEdit(ctx, a)
	}
	if a.Action != "voice_batch" {
		return productionResult{}, BadAuthRequest("未知配音操作")
	}
	project, row, err := s.dramaForUser(a.UserID, a.ProjectID)
	if err != nil {
		return productionResult{}, err
	}
	if project.Type != "short-drama" || row.UserID != a.UserID || project.Status != model.ProjectStatusActive {
		return productionResult{}, NotFound("原配音作品不可用")
	}
	id := a.Binding.NativeJobID
	repo := s.repo.WithContext(ctx)
	batch, err := repo.DramaVoiceBatchRows(a.UserID, a.ProjectID, id)
	if err != nil {
		return productionResult{}, err
	}
	// Never scan unrelated takes or materialize model requests while waiting.
	// The native worker resolves the original task. We verify all terminal
	// candidates together, including the script version and stored audio.
	for _, line := range batch {
		if line.EpisodeID != a.ObjectID || !strings.HasPrefix(line.OperationID, directorVoicePrefix) {
			return productionResult{}, creationConflict("配音回执与本集不匹配")
		}
		if line.Status == "pending" || line.Status == "queued" || line.Status == "running" {
			return productionResult{NativeJobID: id, Pending: true}, nil
		}
	}
	sources, err := dramaVoiceSources(repo, a.ProjectID, a.ObjectID)
	if err != nil {
		return productionResult{}, err
	}
	for i, line := range batch {
		batch[i].Stale = line.SourceHash == "" || line.SourceHash != sources[line.LineID]
	}
	return s.directorVoiceReceipt(ctx, a, id, batch)
}

// After an interrupted handoff, observe the precise requested state without
// claiming who changed it or issuing a second adoption/cancellation.
func (s *Service) readDirectorVoiceEdit(ctx context.Context, a productionAction) (productionResult, error) {
	var empty productionResult
	var args directorVoiceEdit
	if a.Binding.NativeJobID != directorVoiceEditID(a) || decodeCloudAgentJSONObject(string(a.Params), &args) != nil {
		return empty, creationConflict("配音回执与原操作不符")
	}
	p, err := decodeProductionPayload(a.Binding)
	if err != nil {
		return empty, err
	}
	var evidence struct {
		ResourceID string   `json:"resourceId"`
		LineID     string   `json:"lineId"`
		Pending    []string `json:"pendingOperations"`
	}
	raw, err := json.Marshal(p.Prepared.Data)
	if err != nil || json.Unmarshal(raw, &evidence) != nil {
		return empty, creationConflict("缺少原配音版本")
	}
	d, err := readDirectorVoices(s.repo.WithContext(ctx), a)
	if err != nil {
		return empty, err
	}
	result := productionResult{NativeJobID: a.Binding.NativeJobID, Version: a.Binding.ObjectVersion}
	batch := d.batch(args.BatchID)
	if a.Action == "voice_cancel" && len(evidence.Pending) > 0 {
		cancelled := map[string]bool{}
		for _, line := range batch {
			if line.Status == "cancelled" && line.TaskID == "" {
				cancelled[line.OperationID] = true
			}
		}
		for _, id := range evidence.Pending {
			if !cancelled[id] {
				return empty, creationConflict("部分录音已派发或状态未确认，请查询原批次")
			}
		}
		result.ReceiptRef = args.BatchID
		result.Data = map[string]any{"observed": true, "batchId": args.BatchID, "pendingOnly": true, "cancelledCount": len(evidence.Pending)}
		return result, nil
	}
	if a.Action == "voice_adopt" && args.Adopted != nil && evidence.ResourceID != "" {
		for _, line := range batch {
			if line.OperationID != args.OperationID || line.LineID != evidence.LineID || line.ResourceID != evidence.ResourceID || line.Adopted != *args.Adopted {
				continue
			}
			if line.Adopted {
				media, err := s.repo.ResourceForUser(a.UserID, line.ResourceID)
				if err != nil || line.Stale || line.Status != "succeeded" || media.Kind != "audio" || media.Status != model.ResourceStatusReady {
					return empty, creationConflict("原录音已失效，请重新核对")
				}
			}
			result.ReceiptRef = line.ResourceID
			result.Data = map[string]any{"observed": true, "batchId": line.BatchID, "lineId": line.LineID, "resourceId": line.ResourceID, "adopted": line.Adopted}
			return result, nil
		}
	}
	return empty, creationConflict("本句与审批目标不一致，请复核原配音")
}

// Verify the original line, user, task, billing and stored audio together.
// A completed batch yields candidates only. Selection is a separate approval.
func (s *Service) directorVoiceReceipt(ctx context.Context, a productionAction, id string, batch []model.DramaVoiceBatchLine) (productionResult, error) {
	var result productionResult
	if len(batch) == 0 || len(batch) > 100 {
		return result, NotFound("未找到当前集的原配音批次，请核对原操作")
	}
	var original directorVoiceSelection
	if err := decodeCloudAgentJSONObject(string(a.Params), &original); err != nil || len(original.Lines) != len(batch) {
		return result, creationConflict("配音批次不完整，请核对原任务")
	}
	approved := make(map[string]bool, len(batch))
	for _, line := range original.Lines {
		approved[line.LineID] = true
	}
	var taskIDs, resourceIDs []string
	for _, line := range batch {
		if !approved[line.LineID] || line.BatchID != id || line.UserID != a.UserID || line.ProjectID != a.ProjectID || line.EpisodeID != a.ObjectID || !strings.HasPrefix(line.OperationID, directorVoicePrefix) {
			return result, creationConflict("配音来源不一致")
		}
		delete(approved, line.LineID)
		if line.TaskID != "" {
			taskIDs = append(taskIDs, line.TaskID)
		}
		if line.ResourceID != "" {
			resourceIDs = append(resourceIDs, line.ResourceID)
		}
	}
	repo := s.repo.WithContext(ctx)
	tasks, err := repo.TasksForUserIDs(a.UserID, taskIDs)
	if err != nil {
		return result, err
	}
	media, err := repo.ResourcesForUserIDs(a.UserID, resourceIDs)
	if err != nil {
		return result, err
	}
	audio := make(map[string]bool, len(media))
	for _, r := range media {
		audio[r.ID] = r.Kind == "audio" && r.Status == model.ResourceStatusReady
	}
	takes := make([]map[string]any, 0, len(batch))
	issues := 0
	result.NativeJobID = id
	result.Version = a.Binding.ObjectVersion
	result.QuoteMicrocredits = a.Binding.AuthorizedMicrocredits
	for _, line := range batch {
		item := map[string]any{"lineId": line.LineID, "operationId": line.OperationID, "taskId": line.TaskID, "status": line.Status, "adopted": line.Adopted, "stale": line.Stale, "error": truncateRunes(line.Error, 180)}
		task := tasks[line.TaskID]
		if line.TaskID != "" {
			if task == nil || task.ID != line.ID || task.ProjectID != a.ProjectID || task.Type != "canvas_audio" || task.BillingOrderID == "" {
				return result, creationConflict("配音任务或原订单不匹配")
			}
			item["orderId"] = task.BillingOrderID
			if len(batch) == 1 {
				result.TaskID, result.OrderID = task.ID, task.BillingOrderID
			}
		}
		switch line.Status {
		case "pending", "queued", "running":
			result.Pending = true
		case "succeeded":
			if line.Stale || line.DurationMs <= 0 || task == nil || task.Status != model.TaskStatusSucceeded ||
				audioOutputResourceID(task.ResultJSON) != line.ResourceID || !audio[line.ResourceID] {
				issues++
				item["error"] = "录音来源已变化或结果不可用"
			} else {
				item["resourceId"], item["durationMs"] = line.ResourceID, line.DurationMs
			}
		default:
			issues++
		}
		takes = append(takes, item)
	}
	result.Data = map[string]any{"batchId": id, "episodeId": a.ObjectID, "takes": takes, "issueCount": issues, "requiresAdoption": true}
	if !result.Pending {
		if issues > 0 {
			return result, creationConflict("本批配音有未成功或过期的录音，请核对原任务并保留成功的句子")
		}
		result.ReceiptRef = id
	}
	return result, nil
}
