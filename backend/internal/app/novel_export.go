package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

const novelExportMaxBytes = 64 << 20
const novelExportCollectionLimit = 10000
const novelExportTotalLimit = 50000

type NovelProjectExport struct {
	Format            string                        `json:"format"`
	FormatVersion     int                           `json:"formatVersion"`
	ExportedAt        time.Time                     `json:"exportedAt"`
	Counts            NovelProjectExportCounts      `json:"counts"`
	Project           novelExportProject            `json:"project"`
	Chapters          []novelExportChapter          `json:"chapters"`
	ChapterCandidates []novelExportChapterCandidate `json:"chapterCandidates"`
	ChapterVersions   []novelExportChapterVersion   `json:"chapterVersions"`
	Planning          novelExportPlanning           `json:"planning"`
	References        novelExportReferences         `json:"references"`
	Story             novelExportStory              `json:"story"`
	Audits            []novelExportAudit            `json:"audits"`
}

type NovelProjectExportCounts struct {
	Chapters          int `json:"chapters"`
	ChapterCandidates int `json:"chapterCandidates"`
	ChapterVersions   int `json:"chapterVersions"`
	PlanNodes         int `json:"planNodes"`
	PlanCandidates    int `json:"planCandidates"`
	PlanVersions      int `json:"planVersions"`
	ReferenceBooks    int `json:"referenceBooks"`
	ReferenceChapters int `json:"referenceChapters"`
	ReferenceEntries  int `json:"referenceEntries"`
	ReferenceVersions int `json:"referenceVersions"`
	StoryAnalyses     int `json:"storyAnalyses"`
	StoryVersions     int `json:"storyVersions"`
	Audits            int `json:"audits"`
}

type novelExportProject struct {
	ID        string        `json:"id"`
	Name      string        `json:"name"`
	Genre     string        `json:"genre"`
	Synopsis  string        `json:"synopsis"`
	Status    string        `json:"status"`
	Settings  NovelSettings `json:"settings"`
	CreatedAt time.Time     `json:"createdAt"`
	UpdatedAt time.Time     `json:"updatedAt"`
}

type novelExportPlanning struct {
	Nodes      []novelExportPlanNode      `json:"nodes"`
	Candidates []novelExportPlanCandidate `json:"candidates"`
	Versions   []novelExportPlanVersion   `json:"versions"`
}
type novelExportReferences struct {
	Books    []novelExportReferenceBook    `json:"books"`
	Chapters []novelExportReferenceChapter `json:"chapters"`
	Entries  []novelExportReferenceEntry   `json:"entries"`
	Versions []novelExportReferenceVersion `json:"versions"`
}
type novelExportStory struct {
	Analyses []novelExportStoryAnalysis `json:"analyses"`
	Versions []novelExportStoryVersion  `json:"versions"`
}

// Content-only nested types retain frozen source versions and evidence. Storage
// records use separate DTOs so task requests and operational metadata stay out.
type novelExportChapter struct {
	ID              string    `json:"id"`
	Number          int       `json:"number"`
	Title           string    `json:"title"`
	Content         string    `json:"content"`
	Outline         string    `json:"outline"`
	Summary         string    `json:"summary"`
	SummaryRevision int64     `json:"summaryRevision"`
	Revision        int64     `json:"revision"`
	WordCount       int       `json:"wordCount"`
	Status          string    `json:"status"`
	CreatedAt       time.Time `json:"createdAt"`
	UpdatedAt       time.Time `json:"updatedAt"`
}

type novelExportChapterCandidate struct {
	ID               string                        `json:"id"`
	ChapterID        string                        `json:"chapterId"`
	BaseRevision     int64                         `json:"baseRevision"`
	Revision         int64                         `json:"revision"`
	Content          string                        `json:"content"`
	WordCount        int                           `json:"wordCount"`
	Status           string                        `json:"status"`
	ModelLabel       string                        `json:"modelLabel"`
	Operation        *model.NovelWritingOperation  `json:"operation,omitempty"`
	ReferenceSources []model.NovelReferenceSource  `json:"referenceSources,omitempty"`
	StorySources     []model.NovelStorySource      `json:"storySources,omitempty"`
	Refinement       *model.NovelChapterRefinement `json:"refinement,omitempty"`
	AdoptedRevision  int64                         `json:"adoptedRevision,omitempty"`
	CreatedAt        time.Time                     `json:"createdAt"`
	UpdatedAt        time.Time                     `json:"updatedAt"`
}

type novelExportChapterVersion struct {
	ID              string    `json:"id"`
	ChapterID       string    `json:"chapterId"`
	Revision        int64     `json:"revision"`
	Number          int       `json:"number"`
	Title           string    `json:"title"`
	Outline         string    `json:"outline"`
	Summary         string    `json:"summary"`
	SummaryRevision int64     `json:"summaryRevision"`
	Content         string    `json:"content"`
	WordCount       int       `json:"wordCount"`
	Reason          string    `json:"reason"`
	CreatedAt       time.Time `json:"createdAt"`
}

type novelExportPlanNode struct {
	ID                    string                     `json:"id"`
	Kind                  string                     `json:"kind"`
	Revision              int64                      `json:"revision"`
	ConfirmedRevision     int64                      `json:"confirmedRevision"`
	Draft                 model.NovelPlanDraft       `json:"draft"`
	Confirmed             *model.NovelPlanDraft      `json:"confirmed"`
	UpstreamRefs          []model.NovelPlanReference `json:"upstreamRefs"`
	ConfirmedUpstreamRefs []model.NovelPlanReference `json:"confirmedUpstreamRefs"`
	CreatedAt             time.Time                  `json:"createdAt"`
	UpdatedAt             time.Time                  `json:"updatedAt"`
}

type novelExportPlanCandidate struct {
	ID               string                       `json:"id"`
	NodeID           string                       `json:"nodeId"`
	BaseRevision     int64                        `json:"baseRevision"`
	Revision         int64                        `json:"revision"`
	Title            string                       `json:"title"`
	Fields           map[string]string            `json:"fields"`
	Scope            []string                     `json:"scope"`
	UpstreamRefs     []model.NovelPlanReference   `json:"upstreamRefs"`
	Status           string                       `json:"status"`
	ModelLabel       string                       `json:"modelLabel"`
	ReferenceSources []model.NovelReferenceSource `json:"referenceSources,omitempty"`
	Refinement       *model.NovelPlanRefinement   `json:"refinement,omitempty"`
	CreatedAt        time.Time                    `json:"createdAt"`
	UpdatedAt        time.Time                    `json:"updatedAt"`
}

type novelExportPlanVersion struct {
	ID           string                     `json:"id"`
	NodeID       string                     `json:"nodeId"`
	Revision     int64                      `json:"revision"`
	Draft        model.NovelPlanDraft       `json:"draft"`
	UpstreamRefs []model.NovelPlanReference `json:"upstreamRefs"`
	Reason       string                     `json:"reason"`
	CreatedAt    time.Time                  `json:"createdAt"`
}

type novelExportReferenceBook struct {
	ID           string    `json:"id"`
	Title        string    `json:"title"`
	FileName     string    `json:"fileName"`
	Revision     int64     `json:"revision"`
	ChapterCount int       `json:"chapterCount"`
	CreatedAt    time.Time `json:"createdAt"`
	UpdatedAt    time.Time `json:"updatedAt"`
}

type novelExportReferenceChapter struct {
	ID          string `json:"id"`
	BookID      string `json:"bookId"`
	Number      int    `json:"number"`
	Title       string `json:"title"`
	Content     string `json:"content"`
	ContentHash string `json:"contentHash"`
	Revision    int64  `json:"revision"`
	WordCount   int    `json:"wordCount"`
}

type novelExportReferenceEntry struct {
	ID               string                         `json:"id"`
	BookID           string                         `json:"bookId"`
	ChapterID        string                         `json:"chapterId"`
	ChapterNumber    int                            `json:"chapterNumber"`
	ChapterIDs       []string                       `json:"chapterIds"`
	InputRefs        []model.NovelReferenceInputRef `json:"inputRefs"`
	Kind             string                         `json:"kind"`
	Title            string                         `json:"title"`
	Fields           map[string]string              `json:"fields"`
	Evidence         []model.NovelReferenceEvidence `json:"evidence"`
	Revision         int64                          `json:"revision"`
	ReviewedRevision int64                          `json:"reviewedRevision"`
	SourceRevision   int64                          `json:"sourceRevision"`
	SourceHash       string                         `json:"sourceHash"`
	Coverage         model.NovelReferenceCoverage   `json:"coverage"`
	Status           string                         `json:"status"`
	ModelLabel       string                         `json:"modelLabel"`
	CreatedAt        time.Time                      `json:"createdAt"`
	UpdatedAt        time.Time                      `json:"updatedAt"`
}

type novelExportReferenceVersion struct {
	ID               string                         `json:"id"`
	EntryID          string                         `json:"entryId"`
	Revision         int64                          `json:"revision"`
	Title            string                         `json:"title"`
	Fields           map[string]string              `json:"fields"`
	Evidence         []model.NovelReferenceEvidence `json:"evidence"`
	ReviewedRevision int64                          `json:"reviewedRevision"`
	ChapterIDs       []string                       `json:"chapterIds"`
	InputRefs        []model.NovelReferenceInputRef `json:"inputRefs"`
	CreatedAt        time.Time                      `json:"createdAt"`
}

type novelExportStoryAnalysis struct {
	ID                string                 `json:"id"`
	ChapterID         string                 `json:"chapterId"`
	SourceRevision    int64                  `json:"sourceRevision"`
	SourceContentHash string                 `json:"sourceContentHash"`
	Revision          int64                  `json:"revision"`
	ReviewedRevision  int64                  `json:"reviewedRevision"`
	Status            string                 `json:"status"`
	ModelLabel        string                 `json:"modelLabel"`
	Items             []model.NovelStoryItem `json:"items"`
	CreatedAt         time.Time              `json:"createdAt"`
	UpdatedAt         time.Time              `json:"updatedAt"`
}

type novelExportStoryVersion struct {
	ID               string                 `json:"id"`
	AnalysisID       string                 `json:"analysisId"`
	Revision         int64                  `json:"revision"`
	ReviewedRevision int64                  `json:"reviewedRevision"`
	Items            []model.NovelStoryItem `json:"items"`
	CreatedAt        time.Time              `json:"createdAt"`
}

type novelExportAudit struct {
	ID                      string                       `json:"id"`
	ChapterID               string                       `json:"chapterId"`
	SourceRevision          int64                        `json:"sourceRevision"`
	SourceCandidateID       string                       `json:"sourceCandidateId,omitempty"`
	SourceCandidateRevision int64                        `json:"sourceCandidateRevision,omitempty"`
	SourceContent           string                       `json:"sourceContent,omitempty"`
	SourceContentHash       string                       `json:"sourceContentHash"`
	SourceChapterNumber     int                          `json:"sourceChapterNumber"`
	Revision                int64                        `json:"revision"`
	Status                  string                       `json:"status"`
	ModelLabel              string                       `json:"modelLabel"`
	Checks                  []string                     `json:"checks"`
	PlanNodeIDs             []string                     `json:"planNodeIds"`
	PlanSources             []model.NovelAuditPlanSource `json:"planSources"`
	StorySources            []model.NovelStorySource     `json:"storySources"`
	Issues                  []model.NovelAuditIssue      `json:"issues"`
	Coverage                []model.NovelAuditCoverage   `json:"coverage"`
	CreatedAt               time.Time                    `json:"createdAt"`
	UpdatedAt               time.Time                    `json:"updatedAt"`
}

func novelExportRows[S, D any](rows []S, convert func(S) D) []D {
	result := make([]D, len(rows))
	for i, row := range rows {
		result[i] = convert(row)
	}
	return result
}

func novelExportTooLarge() error {
	return &AppError{Status: http.StatusRequestEntityTooLarge, Code: http.StatusRequestEntityTooLarge, Reason: "novel_export_too_large", Message: "项目资料包超过导出限制：每类最多 10,000 条，合计最多 50,000 条，JSON 最多 64 MiB；导出已停止，未生成文件。"}
}

// ExportNovelProject captures persisted content without saving editor drafts,
// reconciling generation results, or exposing execution configuration.
func (s *Service) ExportNovelProject(ctx context.Context, userID, projectID string) (*NovelProjectExport, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if userID == "" || projectID == "" {
		return nil, BadAuthRequest("小说项目参数无效")
	}
	if err := s.RequireFeature(FeatureNovel); err != nil {
		return nil, err
	}
	rows, err := s.repo.WithContext(ctx).NovelProjectExportSnapshot(userID, projectID, repository.NovelExportLimits{PerCollection: novelExportCollectionLimit, TotalRecords: novelExportTotalLimit, Bytes: novelExportMaxBytes})
	if errors.Is(err, repository.ErrNovelExportTooLarge) {
		return nil, novelExportTooLarge()
	}
	if err != nil {
		return nil, novelWorkspaceError(err)
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	var settings *NovelSettings
	if err := json.Unmarshal([]byte(rows.Project.SettingsJSON), &settings); err != nil || settings == nil || settings.ChapterCount < 1 || settings.WordsPerChapter < 1 {
		return nil, &AppError{Status: 500, Code: 500, Reason: "novel_export_invalid_data", Message: "项目设置数据无效，未导出文件。"}
	}
	result := &NovelProjectExport{
		Format: "yingce.novel-project", FormatVersion: 1, ExportedAt: rows.CapturedAt,
		Counts:  NovelProjectExportCounts{Chapters: len(rows.Chapters), ChapterCandidates: len(rows.ChapterCandidates), ChapterVersions: len(rows.ChapterVersions), PlanNodes: len(rows.PlanNodes), PlanCandidates: len(rows.PlanCandidates), PlanVersions: len(rows.PlanVersions), ReferenceBooks: len(rows.ReferenceBooks), ReferenceChapters: len(rows.ReferenceChapters), ReferenceEntries: len(rows.ReferenceEntries), ReferenceVersions: len(rows.ReferenceVersions), StoryAnalyses: len(rows.StoryAnalyses), StoryVersions: len(rows.StoryVersions), Audits: len(rows.Audits)},
		Project: novelExportProject{ID: rows.Project.ID, Name: rows.Project.Name, Genre: rows.Project.Genre, Synopsis: rows.Project.Synopsis, Status: rows.Project.Status, Settings: *settings, CreatedAt: rows.Project.CreatedAt, UpdatedAt: rows.Project.UpdatedAt},
	}
	result.Chapters = novelExportRows(rows.Chapters, func(row model.NovelChapter) novelExportChapter {
		return novelExportChapter{ID: row.ID, Number: row.Number, Title: row.Title, Content: row.Content, Outline: row.Outline, Summary: row.Summary, SummaryRevision: row.SummaryRevision, Revision: row.Revision, WordCount: row.WordCount, Status: row.Status, CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt}
	})
	result.ChapterCandidates = novelExportRows(rows.ChapterCandidates, func(row model.NovelChapterCandidate) novelExportChapterCandidate {
		return novelExportChapterCandidate{ID: row.ID, ChapterID: row.ChapterID, BaseRevision: row.BaseRevision, Revision: row.Revision, Content: row.Content, WordCount: row.WordCount, Status: row.Status, ModelLabel: row.ModelLabel, Operation: row.Operation, ReferenceSources: row.ReferenceSources, StorySources: row.StorySources, Refinement: row.Refinement, AdoptedRevision: row.AdoptedRevision, CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt}
	})
	result.ChapterVersions = novelExportRows(rows.ChapterVersions, func(row model.NovelChapterVersion) novelExportChapterVersion {
		return novelExportChapterVersion{ID: row.ID, ChapterID: row.ChapterID, Revision: row.Revision, Number: row.Number, Title: row.Title, Outline: row.Outline, Summary: row.Summary, SummaryRevision: row.SummaryRevision, Content: row.Content, WordCount: row.WordCount, Reason: row.Reason, CreatedAt: row.CreatedAt}
	})
	result.Planning.Nodes = novelExportRows(rows.PlanNodes, func(row model.NovelPlanNode) novelExportPlanNode {
		return novelExportPlanNode{ID: row.ID, Kind: row.Kind, Revision: row.Revision, ConfirmedRevision: row.ConfirmedRevision, Draft: row.Draft, Confirmed: row.Confirmed, UpstreamRefs: row.UpstreamRefs, ConfirmedUpstreamRefs: row.ConfirmedUpstreamRefs, CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt}
	})
	result.Planning.Candidates = novelExportRows(rows.PlanCandidates, func(row model.NovelPlanCandidate) novelExportPlanCandidate {
		return novelExportPlanCandidate{ID: row.ID, NodeID: row.NodeID, BaseRevision: row.BaseRevision, Revision: row.Revision, Title: row.Title, Fields: row.Fields, Scope: row.Scope, UpstreamRefs: row.UpstreamRefs, Status: row.Status, ModelLabel: row.ModelLabel, ReferenceSources: row.ReferenceSources, Refinement: row.Refinement, CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt}
	})
	result.Planning.Versions = novelExportRows(rows.PlanVersions, func(row model.NovelPlanVersion) novelExportPlanVersion {
		return novelExportPlanVersion{ID: row.ID, NodeID: row.NodeID, Revision: row.Revision, Draft: row.Draft, UpstreamRefs: row.UpstreamRefs, Reason: row.Reason, CreatedAt: row.CreatedAt}
	})
	result.References.Books = novelExportRows(rows.ReferenceBooks, func(row model.NovelReferenceBook) novelExportReferenceBook {
		return novelExportReferenceBook{ID: row.ID, Title: row.Title, FileName: row.FileName, Revision: row.Revision, ChapterCount: row.ChapterCount, CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt}
	})
	result.References.Chapters = novelExportRows(rows.ReferenceChapters, func(row model.NovelReferenceChapter) novelExportReferenceChapter {
		return novelExportReferenceChapter{ID: row.ID, BookID: row.BookID, Number: row.Number, Title: row.Title, Content: row.Content, ContentHash: row.ContentHash, Revision: row.Revision, WordCount: row.WordCount}
	})
	result.References.Entries = novelExportRows(rows.ReferenceEntries, func(row model.NovelReferenceEntry) novelExportReferenceEntry {
		return novelExportReferenceEntry{ID: row.ID, BookID: row.BookID, ChapterID: row.ChapterID, ChapterNumber: row.ChapterNumber, ChapterIDs: row.ChapterIDs, InputRefs: row.InputRefs, Kind: row.Kind, Title: row.Title, Fields: row.Fields, Evidence: row.Evidence, Revision: row.Revision, ReviewedRevision: row.ReviewedRevision, SourceRevision: row.SourceRevision, SourceHash: row.SourceHash, Coverage: row.Coverage, Status: row.Status, ModelLabel: row.ModelLabel, CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt}
	})
	result.References.Versions = novelExportRows(rows.ReferenceVersions, func(row model.NovelReferenceEntryVersion) novelExportReferenceVersion {
		return novelExportReferenceVersion{ID: row.ID, EntryID: row.EntryID, Revision: row.Revision, Title: row.Title, Fields: row.Fields, Evidence: row.Evidence, ReviewedRevision: row.ReviewedRevision, ChapterIDs: row.ChapterIDs, InputRefs: row.InputRefs, CreatedAt: row.CreatedAt}
	})
	result.Story.Analyses = novelExportRows(rows.StoryAnalyses, func(row model.NovelStoryAnalysis) novelExportStoryAnalysis {
		return novelExportStoryAnalysis{ID: row.ID, ChapterID: row.ChapterID, SourceRevision: row.SourceRevision, SourceContentHash: row.SourceContentHash, Revision: row.Revision, ReviewedRevision: row.ReviewedRevision, Status: row.Status, ModelLabel: row.ModelLabel, Items: row.Items, CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt}
	})
	result.Story.Versions = novelExportRows(rows.StoryVersions, func(row model.NovelStoryAnalysisVersion) novelExportStoryVersion {
		return novelExportStoryVersion{ID: row.ID, AnalysisID: row.AnalysisID, Revision: row.Revision, ReviewedRevision: row.ReviewedRevision, Items: row.Items, CreatedAt: row.CreatedAt}
	})
	result.Audits = novelExportRows(rows.Audits, func(row model.NovelAuditReport) novelExportAudit {
		return novelExportAudit{ID: row.ID, ChapterID: row.ChapterID, SourceRevision: row.SourceRevision, SourceCandidateID: row.SourceCandidateID, SourceCandidateRevision: row.SourceCandidateRevision, SourceContent: row.SourceContent, SourceContentHash: row.SourceContentHash, SourceChapterNumber: row.SourceChapterNumber, Revision: row.Revision, Status: row.Status, ModelLabel: row.ModelLabel, Checks: row.Checks, PlanNodeIDs: row.PlanNodeIDs, PlanSources: row.PlanSources, StorySources: row.StorySources, Issues: row.Issues, Coverage: row.Coverage, CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt}
	})
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	encoded, err := json.Marshal(result)
	if err != nil {
		return nil, err
	}
	if len(encoded) > novelExportMaxBytes {
		return nil, novelExportTooLarge()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return result, nil
}
