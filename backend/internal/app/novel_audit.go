package app

import (
	"errors"
	"reflect"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type NovelAuditReportsView struct {
	Reports []model.NovelAuditReport `json:"reports"`
}

type NovelAuditReportView struct {
	Report          *model.NovelAuditReport `json:"report"`
	SourceContent   string                  `json:"sourceContent"`
	SourceAvailable bool                    `json:"sourceAvailable"`
}

type UpdateNovelAuditIssueRequest struct {
	Revision int64  `json:"revision"`
	Status   string `json:"status"`
	Note     string `json:"note"`
}

var novelAuditChecks = map[string]string{
	"outline": "章纲遵循", "character": "人物状态", "knowledge": "人物知情范围", "timeline": "时间地点", "foreshadow": "伏笔承接", "repetition": "本章重复", "style": "本章文风",
}

func novelAuditConflict(message string) error {
	return &AppError{Status: 409, Code: 409, Reason: "novel_audit_conflict", Message: message}
}

func resolveNovelAuditPlans(repo *repository.Repository, projectID string, ids []string) ([]model.NovelAuditPlanSource, error) {
	nodes, err := repo.ListNovelPlanNodes(projectID)
	if err != nil {
		return nil, err
	}
	return resolveNovelAuditPlanSources(ids, novelPlanMap(nodes))
}

func resolveNovelAuditPlanSources(ids []string, byID map[string]*model.NovelPlanNode) ([]model.NovelAuditPlanSource, error) {
	if len(ids) > 20 {
		return nil, BadAuthRequest("一次最多选择 20 项审校规划")
	}
	seen := map[string]bool{}
	for _, id := range ids {
		if id == "" || seen[id] {
			return nil, BadAuthRequest("审校规划引用无效或重复")
		}
		seen[id] = true
	}
	refs, _, err := resolveNovelPlanReferences(ids, byID, nil)
	if err != nil {
		return nil, err
	}
	if len(refs) > 100 {
		return nil, BadAuthRequest("审校规划及其关联资料最多 100 项，请缩小范围")
	}
	sources := []model.NovelAuditPlanSource{}
	for _, ref := range refs {
		node := byID[ref.NodeID]
		draft := *node.Confirmed
		draft.ReferenceRefs = nil
		sources = append(sources, model.NovelAuditPlanSource{NodeID: node.ID, Revision: ref.Revision, Kind: node.Kind, Title: draft.Title, Draft: draft})
	}
	return sources, nil
}

// A missing or edited dependency makes the report historical; database failures
// remain errors instead of being presented as a harmless stale report.
func novelAuditStaleReasons(repo *repository.Repository, report *model.NovelAuditReport) ([]string, error) {
	chapter, err := repo.GetNovelChapterByID(report.ProjectID, report.ChapterID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return []string{"来源章节已删除"}, nil
	}
	if err != nil {
		return nil, err
	}
	nodes, err := repo.ListNovelPlanNodes(report.ProjectID)
	if err != nil {
		return nil, err
	}
	chapters := map[string]*model.NovelChapter{chapter.ID: chapter}
	hashes := map[string]string{chapter.ID: novelStoryContentHash(chapter.Content)}
	candidates := map[string]*model.NovelChapterCandidate{}
	if report.SourceCandidateID != "" {
		candidate, readErr := repo.NovelCandidate(report.ProjectID, report.ChapterID, report.SourceCandidateID)
		if readErr != nil && !errors.Is(readErr, gorm.ErrRecordNotFound) {
			return nil, readErr
		}
		if readErr == nil {
			candidates[candidate.ID] = candidate
		}
	}
	analyses := map[string]*model.NovelStoryAnalysis{}
	for _, source := range report.StorySources {
		analysis, err := repo.NovelStoryAnalysis(report.ProjectID, source.AnalysisID)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			continue
		}
		if err != nil {
			return nil, err
		}
		analyses[analysis.ID] = analysis
		if chapters[analysis.ChapterID] == nil {
			prior, err := repo.GetNovelChapterByID(report.ProjectID, analysis.ChapterID)
			if errors.Is(err, gorm.ErrRecordNotFound) {
				continue
			}
			if err != nil {
				return nil, err
			}
			chapters[prior.ID], hashes[prior.ID] = prior, novelStoryContentHash(prior.Content)
		}
	}
	return novelAuditSnapshotStaleReasons(report, chapters, hashes, novelPlanMap(nodes), analyses, candidates), nil
}

func novelAuditSnapshotStaleReasons(report *model.NovelAuditReport, chapters map[string]*model.NovelChapter, hashes map[string]string, nodes map[string]*model.NovelPlanNode, analyses map[string]*model.NovelStoryAnalysis, candidates map[string]*model.NovelChapterCandidate) []string {
	reasons := []string{}
	chapter := chapters[report.ChapterID]
	if chapter == nil {
		return []string{"来源章节已删除"}
	}
	if report.SourceCandidateID != "" {
		candidate := candidates[report.SourceCandidateID]
		if candidate == nil || candidate.ProjectID != report.ProjectID || candidate.ChapterID != report.ChapterID {
			reasons = append(reasons, "来源候选已不存在")
		} else {
			// Adoption increments the candidate revision once without changing its text.
			// An edit followed by adoption must not reuse the earlier audit.
			ready := candidate.Status == "ready" && candidate.Revision == report.SourceCandidateRevision && chapter.Revision == report.SourceRevision
			adopted := candidate.Status == "adopted" && candidate.Revision == report.SourceCandidateRevision+1 && candidate.AdoptedRevision == chapter.Revision && hashes[chapter.ID] == report.SourceContentHash
			if candidate.BaseRevision != report.SourceRevision || novelStoryContentHash(candidate.Content) != report.SourceContentHash || (!ready && !adopted) {
				reasons = append(reasons, "来源候选或采用后的正文已变化")
			}
		}
	} else if hashes[chapter.ID] != report.SourceContentHash {
		reasons = append(reasons, "本章正文已修改")
	}
	if chapter.Number != report.SourceChapterNumber {
		reasons = append(reasons, "本章顺序已调整")
	}
	plans, err := resolveNovelAuditPlanSources(report.PlanNodeIDs, nodes)
	if err != nil {
		reasons = append(reasons, "所选规划或其依据已修改、删除或尚未确认")
	} else if !reflect.DeepEqual(plans, report.PlanSources) {
		reasons = append(reasons, "所选规划或其依据已变化")
	}
	for _, source := range report.StorySources {
		analysis := analyses[source.AnalysisID]
		var sourceChapter *model.NovelChapter
		if analysis != nil {
			sourceChapter = chapters[analysis.ChapterID]
		}
		current, sourceErr := resolveNovelStorySourceSnapshot(report.ProjectID, chapter, model.NovelStoryRef{AnalysisID: source.AnalysisID, Revision: source.Revision}, analysis, sourceChapter, hashes[source.ChapterID])
		if sourceErr != nil {
			reasons = append(reasons, "前章故事记录、来源正文或章节顺序已变化")
			break
		}
		// Titles and summaries are labels, not evidence for continuity.
		current.ChapterTitle = source.ChapterTitle
		if !reflect.DeepEqual(*current, source) {
			reasons = append(reasons, "前章故事记录、来源正文或章节顺序已变化")
			break
		}
	}
	return reasons
}

func validateNovelAuditSources(repo *repository.Repository, report *model.NovelAuditReport) error {
	reasons, err := novelAuditStaleReasons(repo, report)
	if err != nil {
		return err
	}
	if len(reasons) > 0 {
		return novelAuditConflict(strings.Join(reasons, "；") + "，请重新审校后修订")
	}
	return nil
}

func novelAuditSourceContent(repo *repository.Repository, report *model.NovelAuditReport) (string, error) {
	if report.SourceCandidateID != "" {
		if report.SourceCandidateRevision < 1 || strings.TrimSpace(report.SourceContent) == "" {
			return "", novelMissingSourceContent()
		}
		if novelStoryContentHash(report.SourceContent) != report.SourceContentHash {
			return "", novelAuditConflict("候选正文与审校快照不一致，无法核验原文依据")
		}
		return report.SourceContent, nil
	}
	chapter, err := repo.GetNovelChapterByID(report.ProjectID, report.ChapterID)
	if err != nil {
		return "", novelWorkspaceError(err)
	}
	if novelStoryContentHash(chapter.Content) == report.SourceContentHash {
		return chapter.Content, nil
	}
	version, err := repo.NovelChapterVersionByRevision(report.ProjectID, report.ChapterID, report.SourceRevision)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return "", novelMissingSourceContent()
	}
	if err != nil {
		return "", novelWorkspaceError(err)
	}
	if novelStoryContentHash(version.Content) != report.SourceContentHash {
		return "", novelAuditConflict("来源正文与审校快照不一致，无法核验原文依据")
	}
	return version.Content, nil
}

func projectNovelAuditReport(repo *repository.Repository, report *model.NovelAuditReport, task *model.Task) error {
	if report.Issues == nil {
		report.Issues = []model.NovelAuditIssue{}
	}
	for i := range report.Issues {
		if report.Issues[i].Evidence == nil {
			report.Issues[i].Evidence = []model.NovelAuditEvidence{}
		}
	}
	report.IssueCount = len(report.Issues)
	reasons, err := novelAuditStaleReasons(repo, report)
	if err != nil {
		return err
	}
	report.StaleReasons, report.Stale = reasons, len(reasons) > 0
	if task != nil {
		report.TaskStatus, report.ProviderCancelStatus = string(task.Status), string(task.ProviderCancelStatus)
	}
	return nil
}

func (s *Service) NovelAuditReports(userID, projectID, chapterID string) (*NovelAuditReportsView, error) {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	if _, err := s.repo.GetNovelChapterByID(projectID, chapterID); err != nil {
		return nil, novelWorkspaceError(err)
	}
	reports, err := s.repo.ListNovelAuditReports(projectID, chapterID)
	if err != nil {
		return nil, err
	}
	for i := range reports {
		if reports[i].TaskID != "" && reports[i].Status == "generating" {
			if err := s.syncNovelAuditTask(userID, reports[i].TaskID, false); err != nil {
				return nil, err
			}
			current, err := s.repo.NovelAuditReport(projectID, reports[i].ID)
			if err != nil {
				return nil, err
			}
			reports[i] = *current
		}
		task, err := novelRecordTask(s.repo, userID, reports[i].TaskID)
		if err != nil {
			return nil, err
		}
		if err := projectNovelAuditReport(s.repo, &reports[i], task); err != nil {
			return nil, err
		}
		reports[i].Issues = []model.NovelAuditIssue{}
	}
	return &NovelAuditReportsView{Reports: reports}, nil
}

func (s *Service) NovelAuditReport(userID, projectID, reportID string) (*NovelAuditReportView, error) {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	report, err := s.repo.NovelAuditReport(projectID, reportID)
	if err != nil {
		return nil, novelWorkspaceError(err)
	}
	if report.TaskID != "" && report.Status == "generating" {
		if err := s.syncNovelAuditTask(userID, report.TaskID, false); err != nil {
			return nil, err
		}
		report, err = s.repo.NovelAuditReport(projectID, reportID)
		if err != nil {
			return nil, err
		}
	}
	task, err := novelRecordTask(s.repo, userID, report.TaskID)
	if err != nil {
		return nil, err
	}
	if err := projectNovelAuditReport(s.repo, report, task); err != nil {
		return nil, err
	}
	content, err := novelAuditSourceContent(s.repo, report)
	sourceAvailable := true
	if err != nil {
		var sourceError *AppError
		if !errors.As(err, &sourceError) || sourceError.Reason != novelSourceContentMissingReason {
			return nil, err
		}
		sourceAvailable = false
	}
	return &NovelAuditReportView{Report: report, SourceContent: content, SourceAvailable: sourceAvailable}, nil
}

func novelAuditEvidenceContent(report *model.NovelAuditReport, content string, evidence model.NovelAuditEvidence) (string, error) {
	switch evidence.Source {
	case "current":
		if report.SourceCandidateID == "" && evidence.SourceID == report.ChapterID && evidence.ItemID == "" && evidence.Field == "" {
			return content, nil
		}
	case "candidate":
		if report.SourceCandidateID != "" && evidence.SourceID == report.SourceCandidateID && evidence.ItemID == "" && evidence.Field == "" {
			return content, nil
		}
	case "planning":
		if evidence.ItemID != "" {
			break
		}
		for _, source := range report.PlanSources {
			if source.NodeID != evidence.SourceID {
				continue
			}
			switch evidence.Field {
			case "title":
				return source.Draft.Title, nil
			case "instruction":
				return source.Draft.Instruction, nil
			default:
				if value, exists := source.Draft.Fields[evidence.Field]; exists {
					return value, nil
				}
			}
		}
	case "story":
		if evidence.Field != "" {
			break
		}
		for _, source := range report.StorySources {
			if source.AnalysisID != evidence.SourceID {
				continue
			}
			for _, item := range source.Items {
				if item.ID == evidence.ItemID {
					return item.Content, nil
				}
			}
		}
	}
	return "", BadAuthRequest("审校引文引用了未选用的来源或不存在的字段")
}

func validateNovelAuditIssues(report *model.NovelAuditReport, content string, issues []model.NovelAuditIssue) error {
	if issues == nil || len(issues) > 80 {
		return BadAuthRequest("审校结果必须包含 issues 数组，最多 80 条问题")
	}
	allowed := map[string]bool{}
	for _, item := range report.Coverage {
		allowed[item.Check] = item.Status != "not_checked"
	}
	total := 0
	for i := range issues {
		issue := &issues[i]
		if !allowed[issue.Check] || (issue.Severity != "high" && issue.Severity != "medium" && issue.Severity != "low") || strings.TrimSpace(issue.Title) == "" || strings.TrimSpace(issue.Description) == "" || utf8.RuneCountInString(issue.Title) > 200 || utf8.RuneCountInString(issue.Description) > 4000 || utf8.RuneCountInString(issue.Suggestion) > 4000 || len(issue.Evidence) > 6 {
			return BadAuthRequest("审校问题的检查项、严重度、标题、说明、建议或依据格式不正确")
		}
		total += utf8.RuneCountInString(issue.Title) + utf8.RuneCountInString(issue.Description) + utf8.RuneCountInString(issue.Suggestion)
		for j := range issue.Evidence {
			evidence := &issue.Evidence[j]
			if strings.TrimSpace(evidence.Quote) == "" || utf8.RuneCountInString(evidence.Quote) > 2000 {
				return BadAuthRequest("每条审校引文不能为空且最多 2000 字")
			}
			total += utf8.RuneCountInString(evidence.Quote)
			source, err := novelAuditEvidenceContent(report, content, *evidence)
			if err != nil {
				return err
			}
			evidence.From, evidence.To, evidence.Match = -1, -1, "missing"
			if offset := strings.Index(source, evidence.Quote); offset >= 0 {
				evidence.From = len(utf16.Encode([]rune(source[:offset])))
				evidence.To = evidence.From + len(utf16.Encode([]rune(evidence.Quote)))
				evidence.Match = "exact"
			}
		}
		if issue.Evidence == nil {
			issue.Evidence = []model.NovelAuditEvidence{}
		}
		issue.ID, issue.Status, issue.Note = newID(), "open", ""
	}
	if total > 100000 {
		return BadAuthRequest("审校问题与依据合计最多 10 万字")
	}
	return nil
}

func (s *Service) UpdateNovelAuditIssue(userID, projectID, reportID, issueID string, req UpdateNovelAuditIssueRequest) (*model.NovelAuditReport, error) {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	if req.Revision < 1 || (req.Status != "open" && req.Status != "addressed" && req.Status != "dismissed") || utf8.RuneCountInString(req.Note) > 2000 {
		return nil, BadAuthRequest("问题处理状态无效，备注最多 2000 字")
	}
	var report *model.NovelAuditReport
	err := s.repo.Transaction(func(repo *repository.Repository) error {
		if err := repo.LockNovelProject(userID, projectID); err != nil {
			return err
		}
		var err error
		report, err = repo.NovelAuditReport(projectID, reportID)
		if err != nil {
			return err
		}
		if report.Revision != req.Revision {
			return novelAuditConflict("审校报告已更新，请刷新后再标记")
		}
		if report.Status != "ready" {
			return BadAuthRequest("审校报告尚未完成，不能处理问题")
		}
		found := false
		for i := range report.Issues {
			if report.Issues[i].ID == issueID {
				report.Issues[i].Status, report.Issues[i].Note = req.Status, req.Note
				found = true
				break
			}
		}
		if !found {
			return NotFound("审校问题不存在")
		}
		if err := repo.SaveNovelAuditReport(report, req.Revision, "ready"); err != nil {
			return err
		}
		task, err := novelRecordTask(repo, userID, report.TaskID)
		if err != nil {
			return err
		}
		return projectNovelAuditReport(repo, report, task)
	})
	if errors.Is(err, repository.ErrTaskStateConflict) {
		err = novelAuditConflict("审校报告已更新，请刷新后再标记")
	}
	return report, novelWorkspaceError(err)
}
