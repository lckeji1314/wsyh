package app

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

const cloudAgentNovelTextLimit = 8000

type cloudAgentNovelTarget struct {
	View               string `json:"view"`
	ChapterID          string `json:"chapterId,omitempty"`
	NodeID             string `json:"nodeId,omitempty"`
	PlanSource         string `json:"planSource,omitempty"`
	CandidateID        string `json:"candidateId,omitempty"`
	AnalysisID         string `json:"analysisId,omitempty"`
	ReportID           string `json:"reportId,omitempty"`
	IssueID            string `json:"issueId,omitempty"`
	ReviewItem         string `json:"reviewItem,omitempty"`
	ReferenceBookID    string `json:"referenceBookId,omitempty"`
	ReferenceChapterID string `json:"referenceChapterId,omitempty"`
	ReferenceEntryID   string `json:"referenceEntryId,omitempty"`
	ReferenceView      string `json:"referenceView,omitempty"`
}

type cloudAgentNovelSource struct {
	ProjectID string                `json:"projectId"`
	Kind      string                `json:"kind"`
	ID        string                `json:"id"`
	Revision  int64                 `json:"revision"`
	Target    cloudAgentNovelTarget `json:"target"`
}

type cloudAgentNovelCitation struct {
	Source    cloudAgentNovelSource `json:"source"`
	SourceURL string                `json:"sourceUrl"`
	Title     string                `json:"title"`
}

func cloudAgentNovelCitationFor(projectID, kind, id, title string, revision int64, target cloudAgentNovelTarget) cloudAgentNovelCitation {
	source := cloudAgentNovelSource{ProjectID: projectID, Kind: kind, ID: id, Revision: revision, Target: target}
	encoded, _ := json.Marshal(source)
	return cloudAgentNovelCitation{Source: source, SourceURL: "#novel-source:" + base64.RawURLEncoding.EncodeToString(encoded), Title: title}
}

func cloudAgentNovelContextEnabled(req CloudAgentRequest) bool {
	return req.NovelProjectID != "" && req.CanvasID == "" && (req.PermissionMode == "read_only" || req.PermissionMode == "request_approval") && len(req.ContextScope) == 1 && req.ContextScope[0] == "novel"
}

func cloudAgentHandleNovelRead(_ *repository.Repository, userID string, state *cloudAgentRuntime, call cloudAgentCall, services ...*Service) (any, error) {
	s := cloudAgentToolService(services)
	if s == nil || state == nil || !cloudAgentNovelContextEnabled(state.Request) {
		return nil, &AppError{Status: 403, Code: 403, Reason: "novel_agent_scope_forbidden", Message: "当前会话未授权读取小说上下文"}
	}
	project, err := s.ownedNovelProject(userID, state.Request.NovelProjectID)
	if err != nil {
		return nil, err
	}
	if state.Request.NovelChapterID != "" {
		if _, err := s.repo.GetNovelChapterByID(project.ID, state.Request.NovelChapterID); err != nil {
			return nil, novelWorkspaceError(err)
		}
	}
	var result map[string]any
	switch call.Function.Name {
	case agenttool.GetNovelOverview:
		result, err = s.cloudAgentNovelOverview(project, state.Request.NovelChapterID, call.Function.Arguments)
	case agenttool.ReadNovelChapter:
		result, err = s.cloudAgentNovelChapter(project.ID, state.Request.NovelChapterID, call.Function.Arguments)
	case agenttool.ReadNovelPlanning:
		result, err = s.cloudAgentNovelPlanning(userID, project.ID, call.Function.Arguments)
	case agenttool.SearchNovelReferences:
		result, err = s.cloudAgentNovelReferences(project.ID, call.Function.Arguments)
	case agenttool.GetNovelReview:
		result, err = s.cloudAgentNovelReview(userID, project.ID, call.Function.Arguments)
	default:
		return nil, BadAuthRequest("不是小说读取工具")
	}
	if err != nil {
		return nil, err
	}
	result["projectId"], result["readAt"], result["savedOnly"] = project.ID, time.Now().UTC(), true
	return result, nil
}

func cloudAgentNovelPage(offset int, limit *int) error {
	if *limit == 0 {
		*limit = 10
	}
	if offset < 0 || *limit < 1 || *limit > 20 {
		return &cloudAgentArgumentError{BadAuthRequest("offset 必须为非负整数，limit 必须在 1 至 20 之间")}
	}
	return nil
}

func cloudAgentNovelPageResult(items []map[string]any, total, offset, limit int, sources []cloudAgentNovelCitation) map[string]any {
	var next *int
	if offset < total && limit < total-offset {
		value := offset + limit
		next = &value
	}
	return map[string]any{"items": items, "total": total, "offset": offset, "nextOffset": next, "hasMore": next != nil, "sources": sources}
}

func cloudAgentNovelTextPage(text string, offset, maxChars int, revision, expected int64) (map[string]any, error) {
	if maxChars == 0 {
		maxChars = 4000
	}
	if offset < 0 || maxChars < 1 || maxChars > cloudAgentNovelTextLimit || expected < 0 || offset > 0 && expected == 0 {
		return nil, &cloudAgentArgumentError{BadAuthRequest("正文 offset 必须非负、maxChars 在 1 至 8000 之间；后续分页必须携带首次读取的 revision")}
	}
	if expected != 0 && expected != revision {
		return nil, novelRevisionConflict()
	}
	runes := []rune(text)
	if offset > len(runes) {
		return nil, &cloudAgentArgumentError{BadAuthRequest("正文分页位置超过当前内容长度")}
	}
	end := offset + min(maxChars, len(runes)-offset)
	var next *int
	if end < len(runes) {
		next = &end
	}
	return map[string]any{"text": string(runes[offset:end]), "offset": offset, "nextOffset": next, "totalChars": len(runes), "truncated": next != nil, "revision": revision}, nil
}

func cloudAgentNovelQuery(query string) (string, error) {
	query = strings.TrimSpace(query)
	if utf8.RuneCountInString(query) > 200 {
		return "", &cloudAgentArgumentError{BadAuthRequest("搜索内容不能超过 200 字")}
	}
	return strings.ToLower(query), nil
}

func cloudAgentNovelMatches(query string, title string, fields map[string]string) bool {
	if query == "" || strings.Contains(strings.ToLower(title), query) {
		return true
	}
	for _, value := range fields {
		if strings.Contains(strings.ToLower(value), query) {
			return true
		}
	}
	return false
}

func (s *Service) cloudAgentNovelOverview(project *model.NovelProject, focusedChapterID, raw string) (map[string]any, error) {
	var args struct {
		Offset int `json:"offset"`
		Limit  int `json:"limit"`
	}
	if err := decodeCloudAgentJSONObject(raw, &args); err != nil {
		return nil, cloudAgentJSONArgumentError(err)
	}
	if err := cloudAgentNovelPage(args.Offset, &args.Limit); err != nil {
		return nil, err
	}
	var settings NovelSettings
	if err := json.Unmarshal([]byte(project.SettingsJSON), &settings); err != nil {
		return nil, err
	}
	chapters, err := s.repo.ListNovelChapters(project.ID)
	if err != nil {
		return nil, err
	}
	sort.SliceStable(chapters, func(i, j int) bool {
		if chapters[i].Number != chapters[j].Number {
			return chapters[i].Number < chapters[j].Number
		}
		return chapters[i].ID < chapters[j].ID
	})
	words, written := int64(0), 0
	for _, chapter := range chapters {
		words += int64(chapter.WordCount)
		if strings.TrimSpace(chapter.Content) != "" {
			written++
		}
	}
	items := []map[string]any{}
	sources := []cloudAgentNovelCitation{}
	start := min(args.Offset, len(chapters))
	end := start + min(args.Limit, len(chapters)-start)
	for _, chapter := range chapters[start:end] {
		citation := cloudAgentNovelCitationFor(project.ID, "chapter", chapter.ID, novelReviewChapterTitle(&chapter), chapter.Revision, cloudAgentNovelTarget{View: "body", ChapterID: chapter.ID})
		items = append(items, map[string]any{"id": chapter.ID, "number": chapter.Number, "title": chapter.Title, "revision": chapter.Revision, "wordCount": chapter.WordCount, "hasContent": strings.TrimSpace(chapter.Content) != "", "source": citation.Source, "sourceUrl": citation.SourceURL})
		sources = append(sources, citation)
	}
	result := cloudAgentNovelPageResult(items, len(chapters), args.Offset, args.Limit, sources)
	result["project"] = map[string]any{"id": project.ID, "name": project.Name, "genre": project.Genre, "language": settings.Language, "status": project.Status, "focusedChapterId": focusedChapterID}
	result["progress"] = map[string]any{"targetChapters": settings.ChapterCount, "wordsPerChapter": settings.WordsPerChapter, "targetWords": int64(settings.ChapterCount) * int64(settings.WordsPerChapter), "savedWords": words, "chaptersWithContent": written, "emptyChapters": len(chapters) - written}
	result["note"] = "仅统计已保存正文；空章和候选不代表完稿，字数达标不代表作品已完成。"
	return result, nil
}

func (s *Service) cloudAgentNovelChapter(projectID, focusedChapterID, raw string) (map[string]any, error) {
	var args struct {
		ChapterID string `json:"chapterId"`
		Field     string `json:"field"`
		Revision  int64  `json:"revision"`
		Offset    int    `json:"offset"`
		MaxChars  int    `json:"maxChars"`
	}
	if err := decodeCloudAgentJSONObject(raw, &args); err != nil {
		return nil, cloudAgentJSONArgumentError(err)
	}
	if args.ChapterID == "" {
		args.ChapterID = focusedChapterID
	}
	if args.Field == "" {
		args.Field = "content"
	}
	if !slices.Contains([]string{"content", "outline", "summary"}, args.Field) {
		return nil, &cloudAgentArgumentError{BadAuthRequest("field 只能是 content、outline 或 summary")}
	}
	if err := validateCloudAgentID(args.ChapterID, "小说章节 ID", 80); err != nil {
		return nil, &cloudAgentArgumentError{err}
	}
	chapter, err := s.repo.GetNovelChapterByID(projectID, args.ChapterID)
	if err != nil {
		return nil, novelWorkspaceError(err)
	}
	text := chapter.Content
	if args.Field == "outline" {
		text = chapter.Outline
	} else if args.Field == "summary" {
		text = chapter.Summary
	}
	result, err := cloudAgentNovelTextPage(text, args.Offset, args.MaxChars, chapter.Revision, args.Revision)
	if err != nil {
		return nil, err
	}
	citation := cloudAgentNovelCitationFor(projectID, "chapter", chapter.ID, novelReviewChapterTitle(chapter), chapter.Revision, cloudAgentNovelTarget{View: "body", ChapterID: chapter.ID})
	result["chapterId"], result["title"], result["number"], result["wordCount"] = chapter.ID, chapter.Title, chapter.Number, chapter.WordCount
	result["field"] = args.Field
	if args.Field == "summary" {
		result["summaryRevision"], result["stale"] = chapter.SummaryRevision, chapter.SummaryRevision != chapter.Revision
	}
	result["sources"] = []cloudAgentNovelCitation{citation}
	return result, nil
}

func cloudAgentNovelPlanContent(node model.NovelPlanNode, source string) (*model.NovelPlanDraft, int64, []model.NovelPlanReference) {
	if source == "draft" {
		return &node.Draft, node.Revision, node.UpstreamRefs
	}
	if node.Confirmed == nil || node.ConfirmedRevision < 1 {
		return nil, 0, nil
	}
	return node.Confirmed, node.ConfirmedRevision, node.ConfirmedUpstreamRefs
}

func cloudAgentNovelPlanReferenceStatus(draft *model.NovelPlanDraft, refs []model.NovelPlanReference, nodes []model.NovelPlanNode) []map[string]any {
	byID := novelPlanMap(nodes)
	byRef := map[string]model.NovelPlanReference{}
	ids := append([]string{}, draft.ReferenceIDs...)
	if draft.ParentID != "" {
		ids = append(ids, draft.ParentID)
	}
	for _, ref := range refs {
		byRef[ref.NodeID] = ref
		ids = append(ids, ref.NodeID)
	}
	seen := map[string]bool{}
	result := []map[string]any{}
	for _, id := range ids {
		if seen[id] {
			continue
		}
		seen[id] = true
		ref, recorded := byRef[id]
		node := byID[id]
		row := map[string]any{"id": id, "available": node != nil}
		if recorded {
			row["referencedRevision"], row["source"] = ref.Revision, ref.Source
		}
		if node != nil {
			row["currentRevision"], row["confirmedRevision"] = node.Revision, node.ConfirmedRevision
			row["unconfirmed"] = node.Confirmed == nil || node.Revision != node.ConfirmedRevision
			current := node.Revision
			if ref.Source == "confirmed" {
				current = node.ConfirmedRevision
			}
			row["changed"] = recorded && ref.Revision != current
		}
		result = append(result, row)
	}
	return result
}

func (s *Service) cloudAgentNovelPlanning(userID, projectID, raw string) (map[string]any, error) {
	var args struct {
		NodeID   string `json:"nodeId"`
		Kind     string `json:"kind"`
		Query    string `json:"query"`
		Source   string `json:"source"`
		Offset   int    `json:"offset"`
		Limit    int    `json:"limit"`
		Revision int64  `json:"revision"`
		MaxChars int    `json:"maxChars"`
	}
	if err := decodeCloudAgentJSONObject(raw, &args); err != nil {
		return nil, cloudAgentJSONArgumentError(err)
	}
	if args.Source == "" {
		args.Source = "confirmed"
	}
	if args.Source != "confirmed" && args.Source != "draft" {
		return nil, &cloudAgentArgumentError{BadAuthRequest("source 只能是 confirmed 或 draft")}
	}
	if args.Kind != "" && novelPlanSchema(args.Kind) == nil {
		return nil, &cloudAgentArgumentError{BadAuthRequest("规划类型无效")}
	}
	query, err := cloudAgentNovelQuery(args.Query)
	if err != nil {
		return nil, err
	}
	planning, err := s.NovelPlanning(userID, projectID)
	if err != nil {
		return nil, err
	}
	if args.NodeID != "" {
		if err := validateCloudAgentID(args.NodeID, "规划 ID", 80); err != nil {
			return nil, &cloudAgentArgumentError{err}
		}
		if args.Kind != "" || query != "" || args.Limit != 0 {
			return nil, &cloudAgentArgumentError{BadAuthRequest("读取单条规划时不使用 kind、query 或 limit")}
		}
		for _, node := range planning.Nodes {
			if node.ID != args.NodeID {
				continue
			}
			draft, revision, refs := cloudAgentNovelPlanContent(node, args.Source)
			if draft == nil {
				return map[string]any{"nodeId": node.ID, "available": false, "source": args.Source, "reason": "unconfirmed", "draftRevision": node.Revision, "sources": []cloudAgentNovelCitation{}}, nil
			}
			var content strings.Builder
			fmt.Fprintf(&content, "%s\n", draft.Title)
			for _, field := range novelPlanSchema(node.Kind).Fields {
				fmt.Fprintf(&content, "\n%s\n%s\n", field.Label, draft.Fields[field.Key])
			}
			if draft.Instruction != "" {
				fmt.Fprintf(&content, "\n作者写作要求\n%s\n", draft.Instruction)
			}
			result, err := cloudAgentNovelTextPage(content.String(), args.Offset, args.MaxChars, revision, args.Revision)
			if err != nil {
				return nil, err
			}
			status := cloudAgentNovelPlanReferenceStatus(draft, refs, planning.Nodes)
			citation := cloudAgentNovelCitationFor(projectID, "planning", node.ID, draft.Title, revision, cloudAgentNovelTarget{View: "planning", NodeID: node.ID, PlanSource: args.Source})
			result["nodeId"], result["kind"], result["title"], result["source"] = node.ID, node.Kind, draft.Title, args.Source
			result["unconfirmedChanges"] = node.Confirmed == nil || node.Revision != node.ConfirmedRevision
			result["references"], result["referencesTruncated"] = status[:min(40, len(status))], len(status) > 40
			result["sources"] = []cloudAgentNovelCitation{citation}
			return result, nil
		}
		return nil, &AppError{Status: 404, Code: 404, Reason: "not_found", Message: "当前小说不存在该规划档案"}
	}
	if args.Revision != 0 || args.MaxChars != 0 {
		return nil, &cloudAgentArgumentError{BadAuthRequest("revision 和 maxChars 仅用于单条规划正文分页")}
	}
	if err := cloudAgentNovelPage(args.Offset, &args.Limit); err != nil {
		return nil, err
	}
	sort.SliceStable(planning.Nodes, func(i, j int) bool { return planning.Nodes[i].ID < planning.Nodes[j].ID })
	items := []map[string]any{}
	sources := []cloudAgentNovelCitation{}
	total, omitted := 0, 0
	for _, node := range planning.Nodes {
		if args.Kind != "" && node.Kind != args.Kind {
			continue
		}
		draft, revision, _ := cloudAgentNovelPlanContent(node, args.Source)
		if draft == nil {
			omitted++
			continue
		}
		if !cloudAgentNovelMatches(query, draft.Title, draft.Fields) {
			continue
		}
		total++
		if total <= args.Offset || len(items) >= args.Limit {
			continue
		}
		citation := cloudAgentNovelCitationFor(projectID, "planning", node.ID, draft.Title, revision, cloudAgentNovelTarget{View: "planning", NodeID: node.ID, PlanSource: args.Source})
		items = append(items, map[string]any{"id": node.ID, "kind": node.Kind, "title": draft.Title, "revision": revision, "sourceVersion": args.Source, "unconfirmedChanges": node.Confirmed == nil || node.Revision != node.ConfirmedRevision, "source": citation.Source, "sourceUrl": citation.SourceURL})
		sources = append(sources, citation)
	}
	result := cloudAgentNovelPageResult(items, total, args.Offset, args.Limit, sources)
	result["omittedUnconfirmed"], result["sourceVersion"] = omitted, args.Source
	return result, nil
}

func (s *Service) cloudAgentNovelReferences(projectID, raw string) (map[string]any, error) {
	var args struct {
		EntryID           string `json:"entryId"`
		Revision          int64  `json:"revision"`
		MaxChars          int    `json:"maxChars"`
		Query             string `json:"query"`
		BookID            string `json:"bookId"`
		Kind              string `json:"kind"`
		IncludeUnreviewed bool   `json:"includeUnreviewed"`
		Offset            int    `json:"offset"`
		Limit             int    `json:"limit"`
	}
	if err := decodeCloudAgentJSONObject(raw, &args); err != nil {
		return nil, cloudAgentJSONArgumentError(err)
	}
	if args.EntryID == "" {
		if args.Revision != 0 || args.MaxChars != 0 {
			return nil, &cloudAgentArgumentError{BadAuthRequest("revision 和 maxChars 仅用于单条参考精读")}
		}
		if err := cloudAgentNovelPage(args.Offset, &args.Limit); err != nil {
			return nil, err
		}
	} else {
		if err := validateCloudAgentID(args.EntryID, "参考条目 ID", 80); err != nil {
			return nil, &cloudAgentArgumentError{err}
		}
		if args.Query != "" || args.Kind != "" || args.BookID != "" || args.Limit != 0 {
			return nil, &cloudAgentArgumentError{BadAuthRequest("精读参考条目时不使用 query、kind、bookId 或 limit")}
		}
	}
	query, err := cloudAgentNovelQuery(args.Query)
	if err != nil {
		return nil, err
	}
	if args.Kind != "" && novelReferenceSchema(args.Kind) == nil {
		return nil, &cloudAgentArgumentError{BadAuthRequest("参考条目类型无效")}
	}
	if args.BookID != "" {
		if err := validateCloudAgentID(args.BookID, "参考书 ID", 80); err != nil {
			return nil, &cloudAgentArgumentError{err}
		}
		if _, err := s.repo.NovelReferenceBook(projectID, args.BookID); err != nil {
			return nil, novelWorkspaceError(err)
		}
	}
	var entries []model.NovelReferenceEntry
	if args.EntryID != "" {
		entry, readErr := s.repo.NovelReferenceEntry(projectID, args.EntryID)
		if readErr != nil {
			return nil, novelWorkspaceError(readErr)
		}
		entries = []model.NovelReferenceEntry{*entry}
	} else {
		entries, err = s.repo.ListNovelReferenceEntries(projectID, args.BookID)
	}
	if err != nil {
		return nil, err
	}
	if err := annotateNovelReferenceEntries(s.repo, projectID, entries); err != nil {
		return nil, err
	}
	items := []map[string]any{}
	sources := []cloudAgentNovelCitation{}
	total := 0
	for _, entry := range entries {
		if args.EntryID != "" && (entry.Status != "ready" && entry.Status != "invalid" || !args.IncludeUnreviewed && (entry.Status != "ready" || entry.ReviewedRevision != entry.Revision || entry.Stale)) {
			return map[string]any{"entryId": entry.ID, "available": false, "status": entry.Status, "revision": entry.Revision, "reviewedRevision": entry.ReviewedRevision, "stale": entry.Stale, "reason": "not_reviewed_or_available", "sources": []cloudAgentNovelCitation{}}, nil
		}
		if entry.Status != "ready" && entry.Status != "invalid" {
			continue
		}
		if !args.IncludeUnreviewed && (entry.Status != "ready" || entry.ReviewedRevision != entry.Revision || entry.Stale) {
			continue
		}
		if args.Kind != "" && entry.Kind != args.Kind || !cloudAgentNovelMatches(query, entry.Title, entry.Fields) {
			continue
		}
		total++
		if args.EntryID == "" && (total <= args.Offset || len(items) >= args.Limit) {
			continue
		}
		keys := make([]string, 0, len(entry.Fields))
		for key := range entry.Fields {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		var content strings.Builder
		for _, key := range keys {
			fmt.Fprintf(&content, "%s: %s\n", key, entry.Fields[key])
		}
		if args.EntryID != "" {
			for _, evidence := range entry.Evidence {
				fmt.Fprintf(&content, "\n参考原文摘录（%s，%s）\n%s\n%s\n", evidence.ChapterID, evidence.Match, evidence.Quote, evidence.Note)
			}
		}
		text := content.String()
		view := "chapter"
		if entry.ChapterID == "" {
			view = "structure"
		}
		citation := cloudAgentNovelCitationFor(projectID, "reference", entry.ID, entry.Title, entry.Revision, cloudAgentNovelTarget{View: "references", ReferenceBookID: entry.BookID, ReferenceChapterID: entry.ChapterID, ReferenceEntryID: entry.ID, ReferenceView: view})
		if args.EntryID != "" {
			result, err := cloudAgentNovelTextPage(text, args.Offset, args.MaxChars, entry.Revision, args.Revision)
			if err != nil {
				return nil, err
			}
			result["entryId"], result["title"], result["kind"], result["status"] = entry.ID, entry.Title, entry.Kind, entry.Status
			result["reviewedRevision"], result["stale"], result["coverage"] = entry.ReviewedRevision, entry.Stale, entry.Coverage
			result["sources"] = []cloudAgentNovelCitation{citation}
			return result, nil
		}
		items = append(items, map[string]any{"id": entry.ID, "bookId": entry.BookID, "chapterIds": entry.ChapterIDs, "kind": entry.Kind, "title": entry.Title, "revision": entry.Revision, "reviewedRevision": entry.ReviewedRevision, "status": entry.Status, "stale": entry.Stale, "excerpt": truncateRunes(text, 600), "truncated": utf8.RuneCountInString(text) > 600, "source": citation.Source, "sourceUrl": citation.SourceURL})
		sources = append(sources, citation)
	}
	result := cloudAgentNovelPageResult(items, total, args.Offset, args.Limit, sources)
	result["note"] = "只检索已保存拆解条目，不自动分析参考作品；摘录截断时用 entryId 精读并继续分页。"
	return result, nil
}

func (s *Service) cloudAgentNovelReviewSourceAvailable(projectID string, target NovelReviewTarget) (*bool, error) {
	var err error
	switch {
	case target.AnalysisID != "":
		var record *model.NovelStoryAnalysis
		record, err = s.repo.NovelStoryAnalysis(projectID, target.AnalysisID)
		if err == nil {
			_, err = novelStorySourceContent(s.repo, record)
		}
	case target.ReportID != "":
		var record *model.NovelAuditReport
		record, err = s.repo.NovelAuditReport(projectID, target.ReportID)
		if err == nil {
			_, err = novelAuditSourceContent(s.repo, record)
		}
	default:
		return nil, nil
	}
	available := err == nil
	if err != nil {
		var appErr *AppError
		if !errors.As(err, &appErr) || appErr.Reason != novelSourceContentMissingReason {
			return nil, err
		}
	}
	return &available, nil
}

func (s *Service) cloudAgentNovelReview(userID, projectID, raw string) (map[string]any, error) {
	var args struct {
		Kind       string  `json:"kind"`
		State      string  `json:"state"`
		ChapterID  string  `json:"chapterId"`
		Offset     int     `json:"offset"`
		Limit      int     `json:"limit"`
		ReportID   *string `json:"reportId"`
		AnalysisID *string `json:"analysisId"`
		Revision   int64   `json:"revision"`
		MaxChars   int     `json:"maxChars"`
	}
	if err := decodeCloudAgentJSONObject(raw, &args); err != nil {
		return nil, cloudAgentJSONArgumentError(err)
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal([]byte(raw), &fields); err != nil {
		return nil, cloudAgentJSONArgumentError(err)
	}
	_, hasReport := fields["reportId"]
	_, hasAnalysis := fields["analysisId"]
	if hasReport || hasAnalysis {
		if hasReport && hasAnalysis {
			return nil, &cloudAgentArgumentError{BadAuthRequest("reportId 与 analysisId 不能同时提供")}
		}
		if args.ReportID == nil && args.AnalysisID == nil {
			return nil, &cloudAgentArgumentError{BadAuthRequest("请提供有效的审校报告或故事记录 ID")}
		}
		for _, name := range []string{"kind", "state", "chapterId", "limit"} {
			if _, exists := fields[name]; exists {
				return nil, &cloudAgentArgumentError{BadAuthRequest("精读审校报告或故事记录时不使用 kind、state、chapterId 或 limit")}
			}
		}
		reportID, analysisID := "", ""
		if args.ReportID != nil {
			if err := validateCloudAgentID(*args.ReportID, "审校报告 ID", 80); err != nil {
				return nil, &cloudAgentArgumentError{err}
			}
			reportID = *args.ReportID
		} else {
			if err := validateCloudAgentID(*args.AnalysisID, "故事记录 ID", 80); err != nil {
				return nil, &cloudAgentArgumentError{err}
			}
			analysisID = *args.AnalysisID
		}
		return s.cloudAgentNovelReviewDetail(userID, projectID, reportID, analysisID, args.Offset, args.MaxChars, args.Revision)
	}
	if args.Revision != 0 || args.MaxChars != 0 {
		return nil, &cloudAgentArgumentError{BadAuthRequest("revision 和 maxChars 仅用于单条审校报告或故事记录精读")}
	}
	if err := cloudAgentNovelPage(args.Offset, &args.Limit); err != nil {
		return nil, err
	}
	if args.Kind != "" && !slices.Contains([]string{"planning", "candidates", "story", "audit"}, args.Kind) {
		return nil, &cloudAgentArgumentError{BadAuthRequest("核对类型无效")}
	}
	if args.State != "" && !slices.Contains([]string{"pending", "stale", "running", "failed", "sync"}, args.State) {
		return nil, &cloudAgentArgumentError{BadAuthRequest("核对状态无效")}
	}
	if args.ChapterID != "" {
		if err := validateCloudAgentID(args.ChapterID, "章节 ID", 80); err != nil {
			return nil, &cloudAgentArgumentError{err}
		}
		if _, err := s.repo.GetNovelChapterByID(projectID, args.ChapterID); err != nil {
			return nil, novelWorkspaceError(err)
		}
	}
	view, err := s.NovelReview(userID, projectID)
	if err != nil {
		return nil, err
	}
	items := []map[string]any{}
	sources := []cloudAgentNovelCitation{}
	total := 0
	for _, item := range view.Items {
		if args.Kind != "" && item.Kind != args.Kind || args.ChapterID != "" && item.ChapterID != args.ChapterID {
			continue
		}
		for _, entry := range item.Entries {
			if args.State != "" && entry.State != args.State {
				continue
			}
			total++
			if total <= args.Offset || len(items) >= args.Limit {
				continue
			}
			sourceAvailable, err := s.cloudAgentNovelReviewSourceAvailable(projectID, entry.Target)
			if err != nil {
				return nil, err
			}
			target := cloudAgentNovelTarget{View: entry.Target.View, ChapterID: entry.Target.ChapterID, NodeID: entry.Target.NodeID, CandidateID: entry.Target.CandidateID, AnalysisID: entry.Target.AnalysisID, ReportID: entry.Target.ReportID, IssueID: entry.Target.IssueID, ReviewItem: item.ID}
			row := map[string]any{"reviewItemId": item.ID, "kind": item.Kind, "title": item.Title, "recordId": entry.ID, "revision": entry.Revision, "state": entry.State, "label": entry.Title, "count": entry.Count, "historical": entry.Historical, "reason": truncateRunes(strings.Join(item.Reasons, "；"), 800), "sourceAvailable": sourceAvailable}
			if entry.Revision > 0 {
				citation := cloudAgentNovelCitationFor(projectID, "review", item.ID, item.Title+" · "+entry.Title, entry.Revision, target)
				row["source"], row["sourceUrl"] = citation.Source, citation.SourceURL
				sources = append(sources, citation)
			}
			items = append(items, row)
		}
	}
	result := cloudAgentNovelPageResult(items, total, args.Offset, args.Limit, sources)
	result["counts"] = view.Counts
	result["note"] = "只反映已保存核对状态；sync 表示结果尚未同步。本工具不重新审稿、不核对或修改记录。"
	return result, nil
}

func (s *Service) cloudAgentNovelReviewDetail(userID, projectID, reportID, analysisID string, offset, maxChars int, revision int64) (map[string]any, error) {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	metadata := map[string]any{}
	var payload map[string]any
	var target cloudAgentNovelTarget
	var recordID, kind, title string
	var currentRevision int64
	if reportID != "" {
		report, err := s.repo.NovelAuditReport(projectID, reportID)
		if err != nil {
			return nil, novelWorkspaceError(err)
		}
		task, err := novelRecordTask(s.repo, userID, report.TaskID)
		if err != nil {
			return nil, err
		}
		if task != nil && task.ProjectID != projectID {
			return nil, BadAuthRequest("审校报告与任务归属不一致")
		}
		if err := projectNovelAuditReport(s.repo, report, task); err != nil {
			return nil, err
		}
		payload = map[string]any{"checks": report.Checks, "coverage": report.Coverage, "planSources": report.PlanSources, "storySources": report.StorySources, "issues": report.Issues, "sourceRevision": report.SourceRevision, "sourceContentHash": report.SourceContentHash, "sourceChapterNumber": report.SourceChapterNumber}
		if report.SourceCandidateID != "" {
			payload["sourceCandidateId"], payload["sourceCandidateRevision"] = report.SourceCandidateID, report.SourceCandidateRevision
		}
		target = cloudAgentNovelTarget{View: "body", ChapterID: report.ChapterID, ReportID: report.ID}
		recordID, kind, title, currentRevision = report.ID, "audit", fmt.Sprintf("章节审校 · 第 %d 章", report.SourceChapterNumber), report.Revision
		if report.SourceCandidateID != "" {
			title = fmt.Sprintf("候选审校 · 第 %d 章", report.SourceChapterNumber)
		}
		metadata["reportId"], metadata["status"], metadata["stale"], metadata["staleReasons"] = report.ID, report.Status, report.Stale, report.StaleReasons
		metadata["issueCount"], metadata["taskStatus"], metadata["error"] = report.IssueCount, report.TaskStatus, report.Error
		metadata["syncRequired"] = report.Status == "generating" && task != nil && cloudAgentTaskTerminal(task.Status)
	} else {
		analysis, err := s.repo.NovelStoryAnalysis(projectID, analysisID)
		if err != nil {
			return nil, novelWorkspaceError(err)
		}
		chapter, err := s.repo.GetNovelChapterByID(projectID, analysis.ChapterID)
		if err != nil {
			return nil, novelWorkspaceError(err)
		}
		task, err := novelRecordTask(s.repo, userID, analysis.TaskID)
		if err != nil {
			return nil, err
		}
		if task != nil && task.ProjectID != projectID {
			return nil, BadAuthRequest("故事记录与任务归属不一致")
		}
		projectNovelStoryAnalysis(analysis, chapter, task)
		payload = map[string]any{"items": analysis.Items, "sourceRevision": analysis.SourceRevision, "sourceContentHash": analysis.SourceContentHash}
		target = cloudAgentNovelTarget{View: "story", ChapterID: analysis.ChapterID, AnalysisID: analysis.ID}
		recordID, kind, title, currentRevision = analysis.ID, "story", fmt.Sprintf("故事账本 · 第 %d 章 %s", chapter.Number, chapter.Title), analysis.Revision
		metadata["analysisId"], metadata["status"], metadata["stale"] = analysis.ID, analysis.Status, analysis.Stale
		metadata["reviewedRevision"], metadata["reviewed"] = analysis.ReviewedRevision, analysis.Status == "ready" && analysis.ReviewedRevision == analysis.Revision
		metadata["itemCount"], metadata["taskStatus"], metadata["error"] = analysis.ItemCount, analysis.TaskStatus, analysis.Error
		metadata["syncRequired"] = analysis.Status == "generating" && task != nil && cloudAgentTaskTerminal(task.Status)
	}
	// Only versioned content is paginated; live task, review and stale flags can
	// change without advancing the record revision and must not shift page offsets.
	encoded, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	result, err := cloudAgentNovelTextPage(string(encoded), offset, maxChars, currentRevision, revision)
	if err != nil {
		return nil, err
	}
	available, err := s.cloudAgentNovelReviewSourceAvailable(projectID, NovelReviewTarget{AnalysisID: analysisID, ReportID: reportID})
	if err != nil {
		return nil, err
	}
	for key, value := range metadata {
		result[key] = value
	}
	result["kind"], result["chapterId"], result["title"], result["sourceAvailable"] = kind, target.ChapterID, title, available
	result["sources"] = []cloudAgentNovelCitation{cloudAgentNovelCitationFor(projectID, kind, recordID, title, currentRevision, target)}
	result["note"] = "仅精读已保存记录，text 是按字符分页的 JSON；不自动同步任务或标记核对。审校疑点不是已证实错误，故事推断不是事实；stale 或 sourceAvailable=false 时需重新核对来源。"
	return result, nil
}
