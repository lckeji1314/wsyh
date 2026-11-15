package app

import (
	"context"
	"encoding/hex"
	"fmt"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"yingce/backend/internal/model"
)

type novelImportCollection struct {
	kind, path         string
	rows               reflect.Value
	parent, parentKind string
}

func novelImportCollections(p *NovelProjectExport) []novelImportCollection {
	return []novelImportCollection{
		{"chapter", "chapters", reflect.ValueOf(p.Chapters), "", ""},
		{"candidate", "chapterCandidates", reflect.ValueOf(p.ChapterCandidates), "ChapterID", "chapter"},
		{"chapterVersion", "chapterVersions", reflect.ValueOf(p.ChapterVersions), "ChapterID", "chapter"},
		{"plan", "planning.nodes", reflect.ValueOf(p.Planning.Nodes), "", ""},
		{"planCandidate", "planning.candidates", reflect.ValueOf(p.Planning.Candidates), "NodeID", "plan"},
		{"planVersion", "planning.versions", reflect.ValueOf(p.Planning.Versions), "NodeID", "plan"},
		{"book", "references.books", reflect.ValueOf(p.References.Books), "", ""},
		{"referenceChapter", "references.chapters", reflect.ValueOf(p.References.Chapters), "BookID", "book"},
		{"entry", "references.entries", reflect.ValueOf(p.References.Entries), "BookID", "book"},
		{"entryVersion", "references.versions", reflect.ValueOf(p.References.Versions), "EntryID", "entry"},
		{"analysis", "story.analyses", reflect.ValueOf(p.Story.Analyses), "ChapterID", "chapter"},
		{"analysisVersion", "story.versions", reflect.ValueOf(p.Story.Versions), "AnalysisID", "analysis"},
		{"audit", "audits", reflect.ValueOf(p.Audits), "ChapterID", "chapter"},
	}
}
func novelImportCounts(p *NovelProjectExport) NovelProjectExportCounts {
	return NovelProjectExportCounts{len(p.Chapters), len(p.ChapterCandidates), len(p.ChapterVersions), len(p.Planning.Nodes), len(p.Planning.Candidates), len(p.Planning.Versions), len(p.References.Books), len(p.References.Chapters), len(p.References.Entries), len(p.References.Versions), len(p.Story.Analyses), len(p.Story.Versions), len(p.Audits)}
}

type novelImportCheck struct {
	ctx      context.Context
	data     *NovelProjectExport
	preview  *NovelProjectImportPreview
	index    map[string]map[string]reflect.Value
	versions map[string]map[string]reflect.Value
	notices  map[string]bool
}

func (c *novelImportCheck) notice(warning bool, code, path, message string) {
	if c.ctx.Err() != nil {
		return
	}
	key := fmt.Sprintf("%t:%s:%s", warning, code, path)
	if c.notices[key] {
		return
	}
	c.notices[key] = true
	target := &c.preview.Issues
	if warning {
		target = &c.preview.Warnings
	}
	if len(*target) < 100 {
		*target = append(*target, NovelProjectImportNotice{code, path, message})
	} else if len(*target) == 100 {
		*target = append(*target, NovelProjectImportNotice{"more_notices", "package", "还有其他同类问题，请修正已列问题后重新预检。"})
	}
}
func (c *novelImportCheck) issue(code, path, message string)  { c.notice(false, code, path, message) }
func (c *novelImportCheck) warn(code, path, message string)   { c.notice(true, code, path, message) }
func (c *novelImportCheck) row(kind, id string) reflect.Value { return c.index[kind][id] }
func novelImportVersionKey(id string, revision int64) string {
	return id + "\x00" + strconv.FormatInt(revision, 10)
}
func (c *novelImportCheck) ref(kind, id, path string, required bool) {
	if id == "" {
		if required {
			c.issue("missing_parent", path, "所属实体标识不能为空。")
		}
		return
	}
	if !c.row(kind, id).IsValid() {
		if required {
			c.issue("missing_parent", path, "资料包缺少该记录所属的实体，不能完整导入。")
		} else {
			c.warn("missing_history_reference", path, "历史引用的实体未包含在资料包中；保留快照，导入后该引用不可用。")
		}
	}
}
func (c *novelImportCheck) identity(id, path string) {
	if strings.TrimSpace(id) == "" {
		c.issue("invalid_reference", path, "引用标识不能为空。")
	}
}
func (c *novelImportCheck) revision(kind, id string, revision int64, path string) {
	if id == "" {
		c.issue("invalid_reference", path, "引用标识不能为空。")
		return
	}
	c.ref(kind, id, path, false)
	if revision < 1 {
		c.issue("invalid_revision", path, "引用版本必须是正整数。")
		return
	}
	row := c.row(kind, id)
	if !row.IsValid() {
		return
	}
	if row.FieldByName("Revision").Int() == revision {
		return
	}
	if c.versions[kind][novelImportVersionKey(id, revision)].IsValid() {
		return
	}
	c.warn("missing_history_revision", path, "未包含引用的历史版本；保留冻结内容，不替换为当前版本。")
}
func checkNovelImport(ctx context.Context, p *NovelProjectExport, hash string) *novelImportCheck {
	c := &novelImportCheck{ctx: ctx, data: p, index: map[string]map[string]reflect.Value{}, versions: map[string]map[string]reflect.Value{}, notices: map[string]bool{}, preview: &NovelProjectImportPreview{PackageHash: hash, FormatVersion: p.FormatVersion, ExportedAt: p.ExportedAt, ProjectName: p.Project.Name, Language: p.Project.Settings.Language, Counts: novelImportCounts(p), Issues: []NovelProjectImportNotice{}, Warnings: []NovelProjectImportNotice{}}}
	if p.Format != "yingce.novel-project" || p.FormatVersion != 1 {
		c.issue("unsupported_format", "format", "只支持 yingce.novel-project 格式的第 1 版资料包。")
	}
	if p.ExportedAt.IsZero() {
		c.issue("invalid_export_time", "exportedAt", "缺少有效导出时间。")
	}
	if p.Counts != c.preview.Counts {
		c.issue("count_mismatch", "counts", "资料包记录计数与实际内容不一致。")
	}
	if p.Project.ID == "" || strings.TrimSpace(p.Project.Name) == "" || utf8.RuneCountInString(p.Project.Name) > 160 {
		c.issue("invalid_project", "project", "项目标识或名称无效。")
	}
	settings := p.Project.Settings
	if settings.ChapterCount < 1 || settings.ChapterCount > 200 || settings.WordsPerChapter < 1000 || settings.WordsPerChapter > 20000 || novelLanguageName(settings.Language) == "" || !slices.Contains([]string{"manual", "sequential", "batch"}, settings.GenerationMode) {
		c.issue("invalid_settings", "project.settings", "小说语言、章节目标、字数目标或生成模式无效。")
	}
	c.warn("execution_selection_reset", "project.settings", "导入后请使用当前账号重新选择文本模型和写作技能；不会恢复生成任务。")
	c.index["character"] = map[string]reflect.Value{}
	for i, character := range settings.Characters {
		path := fmt.Sprintf("project.settings.characters[%d]", i)
		if character.ID == "" || c.index["character"][character.ID].IsValid() {
			c.issue("duplicate_id", path+".id", "人物标识不能为空或重复。")
		}
		c.index["character"][character.ID] = reflect.ValueOf(character)
	}
	collections := novelImportCollections(p)
	for _, collection := range collections {
		c.index[collection.kind] = map[string]reflect.Value{}
		if collection.rows.IsNil() {
			c.issue("missing_collection", collection.path, "必须提供数组，空集合请使用 []。")
		}
		for i := 0; i < collection.rows.Len(); i++ {
			row := collection.rows.Index(i)
			id := row.FieldByName("ID").String()
			path := fmt.Sprintf("%s[%d]", collection.path, i)
			if id == "" || c.index[collection.kind][id].IsValid() {
				c.issue("duplicate_id", path+".id", "记录标识不能为空或在同类集合中重复。")
			}
			c.index[collection.kind][id] = row
		}
	}
	for _, collection := range collections {
		isVersion := strings.HasSuffix(collection.kind, "Version")
		if isVersion {
			c.versions[collection.parentKind] = map[string]reflect.Value{}
		}
		numbers := map[string]bool{}
		for i := 0; i < collection.rows.Len(); i++ {
			if ctx.Err() != nil {
				break
			}
			row := collection.rows.Index(i)
			path := fmt.Sprintf("%s[%d]", collection.path, i)
			if collection.parent != "" {
				c.ref(collection.parentKind, row.FieldByName(collection.parent).String(), path+"."+strings.ToLower(collection.parent[:1])+collection.parent[1:], true)
			}
			if revision := row.FieldByName("Revision"); revision.IsValid() && revision.Int() < 1 {
				c.issue("invalid_revision", path+".revision", "记录版本必须是正整数。")
			}
			if isVersion {
				parentID := row.FieldByName(collection.parent).String()
				revision := row.FieldByName("Revision").Int()
				key := novelImportVersionKey(parentID, revision)
				if c.versions[collection.parentKind][key].IsValid() {
					c.issue("duplicate_revision", path+".revision", "同一实体的历史版本重复。")
				}
				c.versions[collection.parentKind][key] = row
				if parent := c.row(collection.parentKind, parentID); parent.IsValid() && revision > parent.FieldByName("Revision").Int() {
					c.issue("invalid_revision", path+".revision", "历史版本不能大于当前版本。")
				}
			}
			if number := row.FieldByName("Number"); number.IsValid() {
				key := strconv.FormatInt(number.Int(), 10)
				if collection.kind == "referenceChapter" {
					key = row.FieldByName("BookID").String() + ":" + key
				}
				if collection.kind == "chapter" || collection.kind == "referenceChapter" {
					if number.Int() < 1 || numbers[key] {
						c.issue("invalid_chapter_number", path+".number", "章节编号须为不重复的正整数。")
					}
					numbers[key] = true
				}
			}
		}
	}
	c.walk(reflect.ValueOf(p.Project), "project", "")
	for _, collection := range collections {
		for i := 0; i < collection.rows.Len(); i++ {
			c.walk(collection.rows.Index(i), fmt.Sprintf("%s[%d]", collection.path, i), "")
		}
	}
	c.validateRows()
	c.preview.CanImport = len(c.preview.Issues) == 0 && ctx.Err() == nil
	return c
}

// Walk checks bounded primitive values and all nested typed references. It never
// treats prose (including map field values) as IDs or as executable instructions.
func (c *novelImportCheck) walk(v reflect.Value, path, field string) {
	if c.ctx.Err() != nil || !v.IsValid() {
		return
	}
	if v.Kind() == reflect.Pointer {
		if !v.IsNil() {
			c.walk(v.Elem(), path, field)
		}
		return
	}
	if v.CanInterface() {
		c.nested(v.Interface(), path)
	}
	switch v.Kind() {
	case reflect.Struct:
		typ := v.Type()
		for i := 0; i < v.NumField(); i++ {
			tag := strings.Split(typ.Field(i).Tag.Get("json"), ",")[0]
			if tag == "" || tag == "-" {
				continue
			}
			c.walk(v.Field(i), path+"."+tag, typ.Field(i).Name)
		}
	case reflect.Slice:
		limit := 10000
		switch field {
		case "Items", "Issues":
			limit = 80
		case "Evidence":
			limit = 80
		case "InputRefs", "ReferenceSources", "StorySources", "PlanSources", "UpstreamRefs", "ConfirmedUpstreamRefs", "ReferenceRefs", "StoryRefs", "UseDraftRefs", "Scope", "ReferenceIDs", "PlanNodeIDs":
			limit = 100
		}
		if v.Len() > limit {
			c.issue("collection_too_large", path, "嵌套集合记录过多。")
			return
		}
		for i := 0; i < v.Len(); i++ {
			c.walk(v.Index(i), fmt.Sprintf("%s[%d]", path, i), field)
		}
	case reflect.Map:
		if v.Len() > 100 {
			c.issue("fields_too_large", path, "字段数量超过限制。")
			return
		}
		it := v.MapRange()
		for it.Next() {
			if len(it.Key().String()) > 128 {
				c.issue("invalid_field", path, "字段名称过长。")
			}
			c.walk(it.Value(), path+"."+it.Key().String(), "")
		}
	case reflect.String:
		text := v.String()
		limit := 200000
		switch field {
		case "ID", "ParentID", "ChapterID", "BookID", "NodeID", "EntryID", "AnalysisID", "SourceID", "SourceCandidateID", "ReportID", "IssueID", "ItemID":
			limit = 128
		case "Name":
			limit = 160
		case "Title", "ChapterTitle", "BookTitle", "ModelLabel":
			limit = 200
		case "Genre":
			limit = 50
		case "FileName":
			limit = 240
		case "Kind", "Category", "Status", "Basis", "Origin", "Mode", "Source", "Match":
			limit = 40
		case "Quote", "Note", "Description", "Suggestion":
			limit = 4000
		case "Instruction":
			limit = 10000
		case "ContentHash", "SourceContentHash", "SourceHash":
			if text != "" {
				decoded, err := hex.DecodeString(text)
				if err != nil || len(decoded) != 32 {
					c.issue("invalid_hash", path, "内容摘要必须是 64 位十六进制值。")
				}
			}
		}
		if !utf8.ValidString(text) || utf8.RuneCountInString(text) > limit || strings.ContainsRune(text, 0) {
			c.issue("invalid_text", path, "文本长度或字符不符合资料格式。")
		}
	case reflect.Int, reflect.Int64:
		if strings.Contains(field, "Revision") && v.Int() < 0 {
			c.issue("invalid_revision", path, "版本号不能为负数。")
		}
	}
}
func (c *novelImportCheck) nested(value any, path string) {
	switch x := value.(type) {
	case model.NovelPlanReference:
		c.revision("plan", x.NodeID, x.Revision, path)
		if x.Source != "draft" && x.Source != "confirmed" {
			c.issue("invalid_reference", path+".source", "规划来源必须为草稿或已确认版本。")
		}
	case model.NovelPlanDraftRef:
		c.revision("plan", x.ID, x.Revision, path)
	case model.NovelReferenceRef:
		c.revision("entry", x.EntryID, x.Revision, path)
		if !slices.Contains([]string{"method", "style", "structure", "rhythm", "character"}, x.Mode) {
			c.issue("invalid_reference", path+".mode", "拆书参考方式无效。")
		}
	case model.NovelReferenceInputRef:
		c.revision("entry", x.EntryID, x.Revision, path)
	case model.NovelStoryRef:
		c.revision("analysis", x.AnalysisID, x.Revision, path)
	case model.NovelPlanDraft:
		c.ref("plan", x.ParentID, path+".parentId", false)
		c.ref("chapter", x.ChapterID, path+".chapterId", false)
		for i, id := range x.ReferenceIDs {
			c.ref("plan", id, fmt.Sprintf("%s.referenceIds[%d]", path, i), false)
		}
		if !slices.ContainsFunc(novelPlanStrategies, func(item NovelPlanStrategy) bool { return item.ID == x.Strategy }) {
			c.issue("invalid_strategy", path+".strategy", "规划方法无效。")
		}
	case model.NovelWritingContext:
		for key, ids := range map[string][]string{"chapter": x.PreviousChapterIDs, "character": x.CharacterIDs, "plan": x.PlanNodeIDs} {
			for _, id := range ids {
				c.ref(key, id, path, false)
			}
		}
		for _, id := range x.SummaryChapterIDs {
			c.ref("chapter", id, path+".summaryChapterIds", false)
		}
	case model.NovelWritingOperation:
		if novelWritingKinds[x.Kind] == "" || !slices.Contains([]string{"replace_chapter", "replace_selection", "insert", "append", "summary"}, x.ApplicationMode) {
			c.issue("invalid_operation", path, "写作操作类型或应用方式无效。")
		}
		if x.Selection != nil && (x.Selection.From < 0 || x.Selection.To < x.Selection.From) {
			c.issue("invalid_selection", path+".selection", "选区范围无效。")
		}
		if x.AuditRef != nil {
			c.ref("audit", x.AuditRef.ReportID, path+".auditRef.reportId", false)
			if row := c.row("audit", x.AuditRef.ReportID); row.IsValid() {
				report := row.Interface().(novelExportAudit)
				if !slices.ContainsFunc(report.Issues, func(issue model.NovelAuditIssue) bool { return issue.ID == x.AuditRef.IssueID }) {
					c.warn("missing_history_reference", path+".auditRef.issueId", "历史审校问题已不存在，保留引用记录。")
				}
			}
		}
	case model.NovelReferenceSource:
		c.identity(x.EntryID, path+".entryId")
		c.identity(x.BookID, path+".bookId")
		if x.Revision < 1 || novelReferenceSchema(x.Kind) == nil || novelReferenceUseLabel(x.Mode) == "" {
			c.issue("invalid_reference", path, "参考快照的类型、版本或学习方式无效。")
		}
		c.ref("entry", x.EntryID, path+".entryId", false)
		c.ref("book", x.BookID, path+".bookId", false)
		c.ref("referenceChapter", x.ChapterID, path+".chapterId", false)
		for _, id := range x.ChapterIDs {
			c.ref("referenceChapter", id, path+".chapterIds", false)
		}
	case model.NovelStorySource:
		c.revision("analysis", x.AnalysisID, x.Revision, path+".analysisId")
		c.ref("chapter", x.ChapterID, path+".chapterId", false)
		content, known := c.chapterContent(x.ChapterID, x.SourceRevision, x.SourceContentHash, path)
		c.storyItems(x.Items, content, known, path+".items", false)
	case model.NovelChapterRefinement:
		c.identity(x.SourceCandidateID, path+".sourceCandidateId")
		if x.SourceRevision < 1 {
			c.issue("invalid_revision", path+".sourceRevision", "来源候选版本必须为正整数。")
		}
		c.ref("candidate", x.SourceCandidateID, path+".sourceCandidateId", false)
		if x.ContentHash != novelStoryContentHash(x.Content) {
			c.issue("hash_mismatch", path+".contentHash", "细化快照正文与摘要不一致。")
		}
	case model.NovelPlanRefinement:
		c.identity(x.SourceCandidateID, path+".sourceCandidateId")
		if x.SourceRevision < 1 {
			c.issue("invalid_revision", path+".sourceRevision", "来源候选版本必须为正整数。")
		}
		c.ref("planCandidate", x.SourceCandidateID, path+".sourceCandidateId", false)
		if x.ContentHash != novelReferenceHash(map[string]any{"title": x.Title, "fields": x.Fields, "scope": x.Scope}) {
			c.issue("hash_mismatch", path+".contentHash", "规划细化快照与摘要不一致。")
		}
	case model.NovelReferenceEvidence:
		if !slices.Contains([]string{"exact", "missing", "inference"}, x.Match) {
			c.issue("invalid_evidence", path+".match", "依据匹配状态无效。")
		}
		c.ref("referenceChapter", x.ChapterID, path+".chapterId", false)
		if row := c.row("referenceChapter", x.ChapterID); row.IsValid() && x.Match == "exact" && !strings.Contains(row.FieldByName("Content").String(), x.Quote) {
			c.issue("invalid_evidence", path, "原文依据与来源章节不一致。")
		}
	}
}
func (c *novelImportCheck) chapterContent(id string, revision int64, hash, path string) (string, bool) {
	if revision < 1 {
		c.issue("invalid_revision", path+".sourceRevision", "来源正文版本必须为正整数。")
		return "", false
	}
	if hash == "" {
		c.issue("invalid_hash", path+".sourceContentHash", "缺少来源正文摘要。")
		return "", false
	}
	if current := c.row("chapter", id); current.IsValid() {
		if revision > current.FieldByName("Revision").Int() {
			c.issue("invalid_revision", path+".sourceRevision", "来源正文版本不能大于当前章节版本。")
			return "", false
		}
		content := current.FieldByName("Content").String()
		if novelStoryContentHash(content) == hash {
			return content, true
		}
	}
	if row := c.versions["chapter"][novelImportVersionKey(id, revision)]; row.IsValid() {
		content := row.FieldByName("Content").String()
		if novelStoryContentHash(content) != hash {
			c.issue("hash_mismatch", path+".sourceContentHash", "来源历史正文与摘要不一致。")
			return "", false
		}
		return content, true
	}
	c.warn("missing_source_content", path, "资料包没有本次分析使用的历史正文；保留分析记录，无法核验原文位置。")
	return "", false
}
func (c *novelImportCheck) storyItems(items []model.NovelStoryItem, content string, known bool, path string, draft bool) {
	seen := map[string]bool{}
	for i, item := range items {
		at := fmt.Sprintf("%s[%d]", path, i)
		if item.ID == "" || seen[item.ID] {
			c.issue("duplicate_id", at+".id", "同一故事记录中的条目标识不能为空或重复。")
		}
		seen[item.ID] = true
		if issues := novelStoryItemIssues(item); len(issues) > 0 {
			if draft {
				c.warn("unreviewed_story_item", at, "保留待修正的故事草稿："+strings.Join(issues, "；"))
			} else {
				c.issue("invalid_story_item", at, strings.Join(issues, "；"))
			}
		}
		if !slices.Contains([]string{"ai", "author"}, item.Origin) {
			c.issue("invalid_story_item", at, "故事条目的来源无效。")
		}
		for j, e := range item.Evidence {
			if !slices.Contains([]string{"exact", "missing"}, e.Match) {
				c.issue("invalid_evidence", fmt.Sprintf("%s.evidence[%d]", at, j), "故事依据匹配状态无效。")
			}
			if known && e.Match == "exact" && !novelImportExact(content, e.Quote, e.From, e.To) {
				c.issue("invalid_evidence", fmt.Sprintf("%s.evidence[%d]", at, j), "故事引文或 UTF-16 定位与来源正文不一致。")
			}
		}
	}
}
func novelImportExact(content, quote string, from, to int) bool {
	units := utf16.Encode([]rune(content))
	return quote != "" && from >= 0 && to >= from && to <= len(units) && string(utf16.Decode(units[from:to])) == quote
}
func (c *novelImportCheck) status(status, path string, candidate bool) {
	allowed := []string{"generating", "ready", "invalid", "failed", "cancelled"}
	if candidate {
		allowed = append(allowed, "adopted", "discarded")
	}
	if !slices.Contains(allowed, status) {
		c.issue("invalid_status", path, "记录状态无效。")
	}
	if status == "generating" {
		c.warn("unfinished_generation", path, "未完成的生成将标记为已停止，已有内容保留，不恢复任务。")
	}
}
func (c *novelImportCheck) planFields(kind string, fields map[string]string, path string) {
	schema := novelPlanSchema(kind)
	if schema == nil {
		c.issue("invalid_plan_kind", path, "规划类型无效。")
		return
	}
	for key := range fields {
		if !slices.ContainsFunc(schema.Fields, func(f NovelPlanField) bool { return f.Key == key }) {
			c.issue("invalid_field", path+"."+key, "规划字段不属于该类型。")
		}
	}
}
func (c *novelImportCheck) validateRows() {
	p := c.data
	for i, row := range p.Chapters {
		path := fmt.Sprintf("chapters[%d]", i)
		if !slices.Contains([]string{"draft", "pending", "completed", "generating", "failed"}, row.Status) {
			c.issue("invalid_status", path+".status", "章节状态无效。")
		}
		if row.SummaryRevision > row.Revision {
			c.issue("invalid_revision", path+".summaryRevision", "摘要版本不能大于章节版本。")
		}
	}
	for i, row := range p.ChapterCandidates {
		path := fmt.Sprintf("chapterCandidates[%d]", i)
		c.status(row.Status, path+".status", true)
		if parent := c.row("chapter", row.ChapterID); parent.IsValid() && (row.BaseRevision > parent.FieldByName("Revision").Int() || row.AdoptedRevision > parent.FieldByName("Revision").Int()) {
			c.issue("invalid_revision", path, "候选关联版本不能大于当前章节版本。")
		}
	}
	for i, row := range p.Planning.Nodes {
		path := fmt.Sprintf("planning.nodes[%d]", i)
		c.planFields(row.Kind, row.Draft.Fields, path+".draft.fields")
		if row.ConfirmedRevision > row.Revision || (row.Confirmed == nil) != (row.ConfirmedRevision == 0) {
			c.issue("invalid_confirmation", path, "规划确认快照与版本不一致。")
		}
		if row.Confirmed != nil {
			c.planFields(row.Kind, row.Confirmed.Fields, path+".confirmed.fields")
		}
	}
	for i, row := range p.Planning.Candidates {
		path := fmt.Sprintf("planning.candidates[%d]", i)
		c.status(row.Status, path+".status", true)
		if parent := c.row("plan", row.NodeID); parent.IsValid() {
			c.planFields(parent.FieldByName("Kind").String(), row.Fields, path+".fields")
			if row.BaseRevision > parent.FieldByName("Revision").Int() {
				c.issue("invalid_revision", path+".baseRevision", "候选基础版本不能大于当前规划版本。")
			}
		}
	}
	for i, row := range p.Planning.Versions {
		if parent := c.row("plan", row.NodeID); parent.IsValid() {
			c.planFields(parent.FieldByName("Kind").String(), row.Draft.Fields, fmt.Sprintf("planning.versions[%d].draft.fields", i))
		}
	}
	bookCounts := map[string]int{}
	for i, row := range p.References.Chapters {
		path := fmt.Sprintf("references.chapters[%d]", i)
		bookCounts[row.BookID]++
		if row.ContentHash != novelReferenceHash(row.Content) {
			c.issue("hash_mismatch", path+".contentHash", "参考正文与摘要不一致。")
		}
	}
	for i, row := range p.References.Books {
		if row.ChapterCount != bookCounts[row.ID] {
			c.issue("count_mismatch", fmt.Sprintf("references.books[%d].chapterCount", i), "参考书章节计数不一致。")
		}
	}
	for i, row := range p.References.Entries {
		path := fmt.Sprintf("references.entries[%d]", i)
		c.status(row.Status, path+".status", false)
		if row.ReviewedRevision > row.Revision {
			c.issue("invalid_revision", path+".reviewedRevision", "核对版本不能大于条目版本。")
		}
		if novelReferenceSchema(row.Kind) == nil {
			c.issue("invalid_reference_kind", path+".kind", "参考分析类型无效。")
		}
		c.referenceFields(row.Kind, row.Fields, path+".fields")
		for _, input := range row.InputRefs {
			if parent := c.row("entry", input.EntryID); parent.IsValid() && parent.FieldByName("BookID").String() != row.BookID {
				c.issue("invalid_parent", path+".inputRefs", "结构分析的输入不属于同一本参考书。")
			}
		}
		chapterIDs := append([]string{}, row.ChapterIDs...)
		if row.ChapterID != "" {
			chapterIDs = append(chapterIDs, row.ChapterID)
		}
		for _, id := range chapterIDs {
			c.ref("referenceChapter", id, path+".chapterIds", true)
			if chapter := c.row("referenceChapter", id); chapter.IsValid() && chapter.FieldByName("BookID").String() != row.BookID {
				c.issue("invalid_parent", path+".chapterIds", "参考章节不属于该参考书。")
			}
		}
		if row.ChapterID != "" {
			if chapter := c.row("referenceChapter", row.ChapterID); chapter.IsValid() && row.SourceHash != chapter.FieldByName("ContentHash").String() {
				c.issue("hash_mismatch", path+".sourceHash", "章级分析的来源摘要不一致。")
			}
		}
		if isNovelReferenceStructure(row.Kind) {
			if inputs, ok := c.referenceInputs(row.InputRefs); ok {
				if row.SourceHash != novelReferenceHash(inputs) {
					c.issue("hash_mismatch", path+".sourceHash", "结构分析的来源摘要与指定历史输入不一致。")
				}
			} else {
				c.warn("unverifiable_structure_hash", path+".sourceHash", "结构分析缺少部分历史输入；保留原摘要，导入后需重新分析方可更新来源。")
			}
		}
	}
	for i, row := range p.References.Versions {
		path := fmt.Sprintf("references.versions[%d]", i)
		if row.ReviewedRevision > row.Revision {
			c.issue("invalid_revision", path+".reviewedRevision", "核对版本不能大于历史版本。")
		}
		for _, id := range row.ChapterIDs {
			c.ref("referenceChapter", id, path+".chapterIds", false)
		}
		if parent := c.row("entry", row.EntryID); parent.IsValid() {
			c.referenceFields(parent.FieldByName("Kind").String(), row.Fields, path+".fields")
		}
	}
	for i, row := range p.Story.Analyses {
		path := fmt.Sprintf("story.analyses[%d]", i)
		c.status(row.Status, path+".status", false)
		if row.ReviewedRevision > row.Revision || row.SourceRevision < 1 {
			c.issue("invalid_revision", path, "故事分析版本关系无效。")
		}
		content, known := c.chapterContent(row.ChapterID, row.SourceRevision, row.SourceContentHash, path)
		c.storyItems(row.Items, content, known, path+".items", row.Status == "invalid" && row.ReviewedRevision == 0)
	}
	for i, row := range p.Story.Versions {
		path := fmt.Sprintf("story.versions[%d]", i)
		if parent := c.row("analysis", row.AnalysisID); parent.IsValid() {
			a := parent.Interface().(novelExportStoryAnalysis)
			content, known := c.chapterContent(a.ChapterID, a.SourceRevision, a.SourceContentHash, path)
			c.storyItems(row.Items, content, known, path+".items", row.ReviewedRevision == 0)
		}
		if row.ReviewedRevision > row.Revision {
			c.issue("invalid_revision", path+".reviewedRevision", "核对版本不能大于历史版本。")
		}
	}
	for i, row := range p.Audits {
		c.audit(row, fmt.Sprintf("audits[%d]", i))
	}
	c.checkPlanCycles()
}
func (c *novelImportCheck) referenceFields(kind string, fields map[string]string, path string) {
	schema := novelReferenceSchema(kind)
	if schema == nil {
		return
	}
	for key, value := range fields {
		if !slices.ContainsFunc(schema.Fields, func(f NovelPlanField) bool { return f.Key == key }) || utf8.RuneCountInString(value) > 10000 {
			c.issue("invalid_field", path+"."+key, "参考条目字段不属于该类型，或超过 1 万字。")
		}
	}
}
func (c *novelImportCheck) referenceInputs(refs []model.NovelReferenceInputRef) ([]novelReferenceStructureInput, bool) {
	if len(refs) == 0 {
		return nil, false
	}
	inputs := make([]novelReferenceStructureInput, 0, len(refs))
	for _, ref := range refs {
		row := c.row("entry", ref.EntryID)
		if !row.IsValid() {
			return nil, false
		}
		entry := row.Interface().(novelExportReferenceEntry)
		input := novelReferenceStructureInput{entry.ID, ref.Revision, entry.Kind, entry.Title, entry.ChapterIDs, entry.SourceHash, entry.Fields, entry.Evidence}
		if entry.Revision != ref.Revision {
			version := c.versions["entry"][novelImportVersionKey(ref.EntryID, ref.Revision)]
			if !version.IsValid() {
				return nil, false
			}
			v := version.Interface().(novelExportReferenceVersion)
			input.Title, input.ChapterIDs, input.Fields, input.Evidence = v.Title, v.ChapterIDs, v.Fields, v.Evidence
		}
		inputs = append(inputs, input)
	}
	return inputs, true
}
func (c *novelImportCheck) audit(row novelExportAudit, path string) {
	c.status(row.Status, path+".status", false)
	if row.SourceRevision < 1 || row.SourceChapterNumber < 1 {
		c.issue("invalid_revision", path, "审校来源版本或章号无效。")
	}
	var content string
	var known bool
	if row.SourceCandidateID != "" {
		c.revision("candidate", row.SourceCandidateID, row.SourceCandidateRevision, path+".sourceCandidateId")
		content, known = row.SourceContent, true
		if strings.TrimSpace(content) == "" || utf8.RuneCountInString(content) > 60000 || novelStoryContentHash(content) != row.SourceContentHash {
			c.issue("invalid_candidate_source", path+".sourceContent", "候选审校必须包含与摘要一致的完整冻结正文。")
		}
		if source := c.row("candidate", row.SourceCandidateID); source.IsValid() {
			candidate := source.Interface().(novelExportChapterCandidate)
			if candidate.ChapterID != row.ChapterID || candidate.BaseRevision != row.SourceRevision || candidate.Revision < row.SourceCandidateRevision {
				c.issue("invalid_candidate_source", path+".sourceCandidateId", "候选审校的章节归属或来源版本关系无效。")
			}
			sameSource := candidate.Revision == row.SourceCandidateRevision || candidate.Status == "adopted" && candidate.Revision == row.SourceCandidateRevision+1
			if sameSource && candidate.Content != content {
				c.issue("invalid_candidate_source", path+".sourceContent", "候选审校快照与相同版本的候选正文不一致。")
			}
			if candidate.Operation != nil && (candidate.Operation.ApplicationMode != "replace_chapter" || candidate.Operation.Selection != nil) {
				c.issue("invalid_candidate_source", path+".sourceCandidateId", "候选审校必须引用完整章节候选。")
			}
		}
	} else {
		if row.SourceCandidateRevision != 0 || row.SourceContent != "" {
			c.issue("invalid_candidate_source", path, "正式正文审校不能携带未绑定的候选快照。")
		}
		content, known = c.chapterContent(row.ChapterID, row.SourceRevision, row.SourceContentHash, path)
	}
	for _, id := range row.PlanNodeIDs {
		c.ref("plan", id, path+".planNodeIds", false)
	}
	for _, source := range row.PlanSources {
		c.ref("plan", source.NodeID, path+".planSources", false)
		c.planFields(source.Kind, source.Draft.Fields, path+".planSources.draft.fields")
	}
	report := model.NovelAuditReport{ChapterID: row.ChapterID, SourceCandidateID: row.SourceCandidateID, PlanSources: row.PlanSources, StorySources: row.StorySources}
	seen := map[string]bool{}
	for i, issue := range row.Issues {
		at := fmt.Sprintf("%s.issues[%d]", path, i)
		if issue.ID == "" || seen[issue.ID] {
			c.issue("duplicate_id", at+".id", "审校问题标识不能为空或重复。")
		}
		seen[issue.ID] = true
		if !slices.Contains([]string{"open", "addressed", "dismissed"}, issue.Status) || !slices.Contains([]string{"low", "medium", "high"}, issue.Severity) || novelAuditChecks[issue.Check] == "" {
			c.issue("invalid_audit_issue", at, "审校问题状态、严重程度或检查类型无效。")
		}
		for j, e := range issue.Evidence {
			source, err := novelAuditEvidenceContent(&report, content, e)
			if err != nil {
				c.issue("invalid_evidence", fmt.Sprintf("%s.evidence[%d]", at, j), "审校依据不属于记录中的冻结来源。")
				continue
			}
			if e.Match == "exact" && (e.Source != "current" || known) && !novelImportExact(source, e.Quote, e.From, e.To) {
				c.issue("invalid_evidence", fmt.Sprintf("%s.evidence[%d]", at, j), "审校引文或定位与冻结来源不一致。")
			}
		}
	}
}
func (c *novelImportCheck) checkPlanCycles() {
	state := map[string]int{}
	var visit func(string, int)
	visit = func(id string, depth int) {
		if c.ctx.Err() != nil || state[id] == 2 {
			return
		}
		if state[id] == 1 || depth > 1000 {
			c.issue("cyclic_reference", "planning.nodes", "当前规划存在循环或过深引用。")
			return
		}
		row := c.row("plan", id)
		if !row.IsValid() {
			return
		}
		state[id] = 1
		for _, next := range novelPlanDependencies(row.Interface().(novelExportPlanNode).Draft) {
			visit(next, depth+1)
		}
		state[id] = 2
	}
	for _, row := range c.data.Planning.Nodes {
		visit(row.ID, 0)
	}
}
