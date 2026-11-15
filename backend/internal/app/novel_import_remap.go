package app

import (
	"context"
	"encoding/json"
	"reflect"
	"time"
	"unicode/utf8"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type novelImportRemap struct {
	check     *novelImportCheck
	ids       map[string]map[string]string
	hashes    map[string]string
	hashState map[string]int
}

func (m *novelImportRemap) id(kind, old string) string {
	if old == "" {
		return ""
	}
	if m.ids[kind] == nil {
		m.ids[kind] = map[string]string{}
	}
	if id := m.ids[kind][old]; id != "" {
		return id
	}
	id := newID()
	m.ids[kind][old] = id
	return id
}
func (m *novelImportRemap) idsIn(kind string, ids []string) {
	for i, id := range ids {
		ids[i] = m.id(kind, id)
	}
}
func (m *novelImportRemap) storyItems(analysis string, items []model.NovelStoryItem) {
	for i := range items {
		items[i].ID = m.id("storyItem", analysis+"\x00"+items[i].ID)
	}
}
func (m *novelImportRemap) nested(value any) {
	switch x := value.(type) {
	case *model.NovelPlanDraft:
		x.ParentID = m.id("plan", x.ParentID)
		x.ChapterID = m.id("chapter", x.ChapterID)
		m.idsIn("plan", x.ReferenceIDs)
	case *model.NovelPlanReference:
		x.NodeID = m.id("plan", x.NodeID)
	case *model.NovelPlanDraftRef:
		x.ID = m.id("plan", x.ID)
	case *model.NovelReferenceRef:
		x.EntryID = m.id("entry", x.EntryID)
	case *model.NovelReferenceInputRef:
		x.EntryID = m.id("entry", x.EntryID)
	case *model.NovelStoryRef:
		x.AnalysisID = m.id("analysis", x.AnalysisID)
	case *model.NovelWritingContext:
		m.idsIn("chapter", x.PreviousChapterIDs)
		m.idsIn("chapter", x.SummaryChapterIDs)
		m.idsIn("character", x.CharacterIDs)
		m.idsIn("plan", x.PlanNodeIDs)
	case *model.NovelWritingSnippet:
		x.ID = m.id("snippet", x.ID)
	case *model.NovelAuditRef:
		x.IssueID = m.id("auditIssue", x.ReportID+"\x00"+x.IssueID)
		x.ReportID = m.id("audit", x.ReportID)
	case *model.NovelChapterRefinement:
		x.SourceCandidateID = m.id("candidate", x.SourceCandidateID)
	case *model.NovelPlanRefinement:
		x.SourceCandidateID = m.id("planCandidate", x.SourceCandidateID)
	case *model.NovelReferenceEvidence:
		x.ChapterID = m.id("referenceChapter", x.ChapterID)
	case *model.NovelReferenceSource:
		if row := m.check.row("entry", x.EntryID); row.IsValid() && x.SourceHash == row.FieldByName("SourceHash").String() {
			if hash := m.hashes[x.EntryID]; hash != "" {
				x.SourceHash = hash
			}
		}
		x.EntryID = m.id("entry", x.EntryID)
		x.BookID = m.id("book", x.BookID)
		x.ChapterID = m.id("referenceChapter", x.ChapterID)
		m.idsIn("referenceChapter", x.ChapterIDs)
	case *model.NovelStorySource:
		m.storyItems(x.AnalysisID, x.Items)
		x.AnalysisID = m.id("analysis", x.AnalysisID)
		x.ChapterID = m.id("chapter", x.ChapterID)
	case *model.NovelAuditPlanSource:
		x.NodeID = m.id("plan", x.NodeID)
	}
}
func (m *novelImportRemap) walk(v reflect.Value) {
	if !v.IsValid() || m.check.ctx.Err() != nil {
		return
	}
	if v.Kind() == reflect.Pointer {
		if !v.IsNil() {
			m.walk(v.Elem())
		}
		return
	}
	if v.CanAddr() && v.Addr().CanInterface() {
		m.nested(v.Addr().Interface())
	}
	switch v.Kind() {
	case reflect.Struct:
		typ := v.Type()
		for i := 0; i < v.NumField(); i++ {
			if typ.Field(i).IsExported() {
				m.walk(v.Field(i))
			}
		}
	case reflect.Slice:
		for i := 0; i < v.Len(); i++ {
			m.walk(v.Index(i))
		}
	}
}

// The digest includes entity IDs, so compute it in the new identity space using
// the exact historical input revisions before mutating any decoded records.
func (m *novelImportRemap) structureHash(id string) string {
	if m.hashState[id] == 2 {
		return m.hashes[id]
	}
	if m.hashState[id] == 1 {
		return ""
	}
	row := m.check.row("entry", id)
	if !row.IsValid() {
		return ""
	}
	entry := row.Interface().(novelExportReferenceEntry)
	if !isNovelReferenceStructure(entry.Kind) {
		m.hashes[id] = entry.SourceHash
		m.hashState[id] = 2
		return entry.SourceHash
	}
	m.hashState[id] = 1
	inputs, ok := m.check.referenceInputs(entry.InputRefs)
	if !ok {
		m.hashState[id] = 2
		return ""
	}
	for i := range inputs {
		input := &inputs[i]
		if hash := m.structureHash(input.EntryID); hash != "" {
			input.SourceHash = hash
		} else {
			m.hashState[id] = 2
			return ""
		}
		input.EntryID = m.id("entry", input.EntryID)
		input.ChapterIDs = append([]string(nil), input.ChapterIDs...)
		m.idsIn("referenceChapter", input.ChapterIDs)
		input.Evidence = append([]model.NovelReferenceEvidence(nil), input.Evidence...)
		for j := range input.Evidence {
			input.Evidence[j].ChapterID = m.id("referenceChapter", input.Evidence[j].ChapterID)
		}
	}
	m.hashes[id] = novelReferenceHash(inputs)
	m.hashState[id] = 2
	return m.hashes[id]
}

// Only fields on the safe export DTO are copied; execution columns are assigned
// separately and never reconstructed from client-provided task information.
func novelImportRow[T any](m *novelImportRemap, kind, projectID string, source any) T {
	var result T
	target := reflect.ValueOf(&result).Elem()
	from := reflect.ValueOf(source)
	for i := 0; i < from.NumField(); i++ {
		field := target.FieldByName(from.Type().Field(i).Name)
		if field.IsValid() && field.CanSet() && field.Type() == from.Field(i).Type() {
			field.Set(from.Field(i))
		}
	}
	oldID := target.FieldByName("ID").String()
	target.FieldByName("ID").SetString(m.id(kind, oldID))
	target.FieldByName("ProjectID").SetString(projectID)
	if request := target.FieldByName("RequestID"); request.IsValid() {
		request.SetString("import:" + target.FieldByName("ID").String())
	}
	if hash := target.FieldByName("RequestHash"); hash.IsValid() {
		hash.SetString(novelReferenceHash(source))
	}
	if status := target.FieldByName("Status"); status.IsValid() && status.String() == "generating" {
		status.SetString("cancelled")
	}
	if content := target.FieldByName("Content"); content.IsValid() {
		if wordCount := target.FieldByName("WordCount"); wordCount.IsValid() {
			wordCount.SetInt(int64(utf8.RuneCountInString(content.String())))
		}
	}
	return result
}
func remapNovelImport(ctx context.Context, p *NovelProjectExport, check *novelImportCheck, userID, name string) (*repository.NovelExportSnapshot, error) {
	m := &novelImportRemap{check: check, ids: map[string]map[string]string{}, hashes: map[string]string{}, hashState: map[string]int{}}
	for _, collection := range novelImportCollections(p) {
		for i := 0; i < collection.rows.Len(); i++ {
			m.id(collection.kind, collection.rows.Index(i).FieldByName("ID").String())
		}
	}
	for _, entry := range p.References.Entries {
		m.structureHash(entry.ID)
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	projectID := newID()
	now := time.Now().UTC()
	settings := p.Project.Settings
	settings.Model = NovelModelChoice{}
	settings.WritingSkill = nil
	settings.GenerationMode = "manual"
	for i := range settings.Characters {
		settings.Characters[i].ID = m.id("character", settings.Characters[i].ID)
	}
	encoded, err := json.Marshal(settings)
	if err != nil {
		return nil, err
	}
	status := "draft"
	if len(p.Chapters) > 0 || len(p.Planning.Nodes) > 0 {
		status = "writing"
	}
	result := &repository.NovelExportSnapshot{Project: model.NovelProject{ID: projectID, UserID: userID, Name: name, Genre: p.Project.Genre, Synopsis: p.Project.Synopsis, SettingsJSON: string(encoded), Status: status, CreatedAt: now, UpdatedAt: now}}
	for _, row := range p.Chapters {
		item := novelImportRow[model.NovelChapter](m, "chapter", projectID, row)
		item.Status = novelManuscriptStatus(item.Content)
		result.Chapters = append(result.Chapters, item)
	}
	for _, row := range p.ChapterCandidates {
		item := novelImportRow[model.NovelChapterCandidate](m, "candidate", projectID, row)
		item.ChapterID = m.id("chapter", row.ChapterID)
		m.walk(reflect.ValueOf(&item))
		result.ChapterCandidates = append(result.ChapterCandidates, item)
	}
	for _, row := range p.ChapterVersions {
		item := novelImportRow[model.NovelChapterVersion](m, "chapterVersion", projectID, row)
		item.ChapterID = m.id("chapter", row.ChapterID)
		result.ChapterVersions = append(result.ChapterVersions, item)
	}
	for _, row := range p.Planning.Nodes {
		item := novelImportRow[model.NovelPlanNode](m, "plan", projectID, row)
		m.walk(reflect.ValueOf(&item))
		result.PlanNodes = append(result.PlanNodes, item)
	}
	for _, row := range p.Planning.Candidates {
		item := novelImportRow[model.NovelPlanCandidate](m, "planCandidate", projectID, row)
		item.NodeID = m.id("plan", row.NodeID)
		m.walk(reflect.ValueOf(&item))
		result.PlanCandidates = append(result.PlanCandidates, item)
	}
	for _, row := range p.Planning.Versions {
		item := novelImportRow[model.NovelPlanVersion](m, "planVersion", projectID, row)
		item.NodeID = m.id("plan", row.NodeID)
		m.walk(reflect.ValueOf(&item))
		result.PlanVersions = append(result.PlanVersions, item)
	}
	for _, row := range p.References.Books {
		result.ReferenceBooks = append(result.ReferenceBooks, novelImportRow[model.NovelReferenceBook](m, "book", projectID, row))
	}
	for _, row := range p.References.Chapters {
		item := novelImportRow[model.NovelReferenceChapter](m, "referenceChapter", projectID, row)
		item.BookID = m.id("book", row.BookID)
		result.ReferenceChapters = append(result.ReferenceChapters, item)
	}
	for _, row := range p.References.Entries {
		item := novelImportRow[model.NovelReferenceEntry](m, "entry", projectID, row)
		item.BookID = m.id("book", row.BookID)
		item.ChapterID = m.id("referenceChapter", row.ChapterID)
		m.idsIn("referenceChapter", item.ChapterIDs)
		if hash := m.hashes[row.ID]; hash != "" {
			item.SourceHash = hash
		}
		m.walk(reflect.ValueOf(&item))
		result.ReferenceEntries = append(result.ReferenceEntries, item)
	}
	for _, row := range p.References.Versions {
		item := novelImportRow[model.NovelReferenceEntryVersion](m, "entryVersion", projectID, row)
		item.EntryID = m.id("entry", row.EntryID)
		m.idsIn("referenceChapter", item.ChapterIDs)
		m.walk(reflect.ValueOf(&item))
		result.ReferenceVersions = append(result.ReferenceVersions, item)
	}
	for _, row := range p.Story.Analyses {
		item := novelImportRow[model.NovelStoryAnalysis](m, "analysis", projectID, row)
		item.ChapterID = m.id("chapter", row.ChapterID)
		m.storyItems(row.ID, item.Items)
		result.StoryAnalyses = append(result.StoryAnalyses, item)
	}
	for _, row := range p.Story.Versions {
		item := novelImportRow[model.NovelStoryAnalysisVersion](m, "analysisVersion", projectID, row)
		item.AnalysisID = m.id("analysis", row.AnalysisID)
		m.storyItems(row.AnalysisID, item.Items)
		result.StoryVersions = append(result.StoryVersions, item)
	}
	for _, row := range p.Audits {
		item := novelImportRow[model.NovelAuditReport](m, "audit", projectID, row)
		item.ChapterID = m.id("chapter", row.ChapterID)
		item.SourceCandidateID = m.id("candidate", row.SourceCandidateID)
		m.idsIn("plan", item.PlanNodeIDs)
		for i := range item.Issues {
			issue := &item.Issues[i]
			issue.ID = m.id("auditIssue", row.ID+"\x00"+issue.ID)
			for j := range issue.Evidence {
				e := &issue.Evidence[j]
				switch e.Source {
				case "current":
					e.SourceID = m.id("chapter", e.SourceID)
				case "candidate":
					e.SourceID = m.id("candidate", e.SourceID)
				case "planning":
					e.SourceID = m.id("plan", e.SourceID)
				case "story":
					e.ItemID = m.id("storyItem", e.SourceID+"\x00"+e.ItemID)
					e.SourceID = m.id("analysis", e.SourceID)
				}
			}
		}
		m.walk(reflect.ValueOf(&item))
		result.Audits = append(result.Audits, item)
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return result, nil
}
