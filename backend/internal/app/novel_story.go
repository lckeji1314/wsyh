package app

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"unicode/utf8"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type NovelStoryCategory struct {
	ID    string `json:"id"`
	Label string `json:"label"`
}

var novelStoryCategories = []NovelStoryCategory{{"state", "章末状态"}, {"character", "人物变化"}, {"knowledge", "已知信息"}, {"relationship", "关系变化"}, {"foreshadow", "伏笔"}, {"event", "时间与事件"}}

type NovelStoryView struct {
	Analyses   []model.NovelStoryAnalysis `json:"analyses"`
	Categories []NovelStoryCategory       `json:"categories"`
}

type NovelStoryAnalysisView struct {
	Analysis        *model.NovelStoryAnalysis         `json:"analysis"`
	Versions        []model.NovelStoryAnalysisVersion `json:"versions"`
	SourceContent   string                            `json:"sourceContent"`
	SourceAvailable bool                              `json:"sourceAvailable"`
}

type SaveNovelStoryAnalysisRequest struct {
	Revision int64                  `json:"revision"`
	Items    []model.NovelStoryItem `json:"items"`
}

func novelStoryConflict(message string) error {
	return &AppError{Status: 409, Code: 409, Reason: "novel_story_conflict", Message: message}
}

func novelStoryContentHash(content string) string {
	digest := sha256.Sum256([]byte(content))
	return hex.EncodeToString(digest[:])
}

func projectNovelStoryAnalysis(analysis *model.NovelStoryAnalysis, chapter *model.NovelChapter, task *model.Task) {
	if analysis.Items == nil {
		analysis.Items = []model.NovelStoryItem{}
	}
	for i := range analysis.Items {
		if analysis.Items[i].Evidence == nil {
			analysis.Items[i].Evidence = []model.NovelStoryEvidence{}
		}
	}
	analysis.ItemCount = len(analysis.Items)
	analysis.Stale = chapter == nil || novelStoryContentHash(chapter.Content) != analysis.SourceContentHash
	if chapter != nil {
		analysis.ChapterNumber, analysis.ChapterTitle = chapter.Number, chapter.Title
	}
	if task != nil {
		analysis.TaskStatus, analysis.ProviderCancelStatus = string(task.Status), string(task.ProviderCancelStatus)
		if analysis.Status == "failed" && task.Status == model.TaskStatusFailed && strings.TrimSpace(task.Error) != "" {
			analysis.Error = userFacingTaskError(task.Error)
		}
	}
}

const novelSourceContentMissingReason ErrorReason = "novel_source_content_missing"

func novelMissingSourceContent() error {
	return &AppError{Status: 409, Code: 409, Reason: novelSourceContentMissingReason, Message: "缺少本次分析使用的历史正文，无法编辑或核验原文依据，请基于当前正文重新分析。"}
}

// The immutable body is recovered from chapter history, never from a newer draft
// merely because the task completed after that draft was saved.
func novelStorySourceContent(repo *repository.Repository, analysis *model.NovelStoryAnalysis) (string, error) {
	chapter, err := repo.GetNovelChapterByID(analysis.ProjectID, analysis.ChapterID)
	if err != nil {
		return "", novelWorkspaceError(err)
	}
	if novelStoryContentHash(chapter.Content) == analysis.SourceContentHash {
		return chapter.Content, nil
	}
	version, err := repo.NovelChapterVersionByRevision(analysis.ProjectID, analysis.ChapterID, analysis.SourceRevision)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return "", novelMissingSourceContent()
	}
	if err != nil {
		return "", novelWorkspaceError(err)
	}
	if novelStoryContentHash(version.Content) != analysis.SourceContentHash {
		return "", novelStoryConflict("来源正文与分析快照不一致，不能核验本次分析")
	}
	return version.Content, nil
}

func (s *Service) NovelStory(userID, projectID string) (*NovelStoryView, error) {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	analyses, err := s.repo.ListNovelStoryAnalyses(projectID, "")
	if err != nil {
		return nil, err
	}
	chapters, err := s.repo.ListNovelChapters(projectID)
	if err != nil {
		return nil, err
	}
	byID := map[string]*model.NovelChapter{}
	for i := range chapters {
		byID[chapters[i].ID] = &chapters[i]
	}
	for i := range analyses {
		if analyses[i].TaskID != "" && analyses[i].Status == "generating" {
			if err := s.syncNovelStoryTask(userID, analyses[i].TaskID, false); err != nil {
				return nil, err
			}
			current, err := s.repo.NovelStoryAnalysis(projectID, analyses[i].ID)
			if err != nil {
				return nil, err
			}
			analyses[i] = *current
		}
		task, err := novelRecordTask(s.repo, userID, analyses[i].TaskID)
		if err != nil {
			return nil, err
		}
		projectNovelStoryAnalysis(&analyses[i], byID[analyses[i].ChapterID], task)
		analyses[i].Items = []model.NovelStoryItem{}
	}
	return &NovelStoryView{Analyses: analyses, Categories: novelStoryCategories}, nil
}

func (s *Service) NovelStoryAnalysis(userID, projectID, analysisID string) (*NovelStoryAnalysisView, error) {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	analysis, err := s.repo.NovelStoryAnalysis(projectID, analysisID)
	if err != nil {
		return nil, novelWorkspaceError(err)
	}
	if analysis.TaskID != "" && analysis.Status == "generating" {
		if err := s.syncNovelStoryTask(userID, analysis.TaskID, false); err != nil {
			return nil, err
		}
		analysis, err = s.repo.NovelStoryAnalysis(projectID, analysisID)
		if err != nil {
			return nil, err
		}
	}
	chapter, err := s.repo.GetNovelChapterByID(projectID, analysis.ChapterID)
	if err != nil {
		return nil, novelWorkspaceError(err)
	}
	task, err := novelRecordTask(s.repo, userID, analysis.TaskID)
	if err != nil {
		return nil, err
	}
	projectNovelStoryAnalysis(analysis, chapter, task)
	content, err := novelStorySourceContent(s.repo, analysis)
	sourceAvailable := true
	if err != nil {
		var sourceError *AppError
		if !errors.As(err, &sourceError) || sourceError.Reason != novelSourceContentMissingReason {
			return nil, err
		}
		sourceAvailable = false
	}
	versions, err := s.repo.ListNovelStoryAnalysisVersions(projectID, analysis.ID)
	if err != nil {
		return nil, err
	}
	for i := range versions {
		if versions[i].Items == nil {
			versions[i].Items = []model.NovelStoryItem{}
		}
		for j := range versions[i].Items {
			if versions[i].Items[j].Evidence == nil {
				versions[i].Items[j].Evidence = []model.NovelStoryEvidence{}
			}
		}
	}
	return &NovelStoryAnalysisView{Analysis: analysis, Versions: versions, SourceContent: content, SourceAvailable: sourceAvailable}, nil
}

func novelStoryItemIssues(item model.NovelStoryItem) []string {
	issues := []string{}
	if !slices.ContainsFunc(novelStoryCategories, func(category NovelStoryCategory) bool { return category.ID == item.Category }) {
		issues = append(issues, fmt.Sprintf("分类 %q 无效，请选择章末状态、人物变化、已知信息、关系变化、伏笔或时间与事件", item.Category))
	}
	if item.Basis != "fact" && item.Basis != "inference" {
		issues = append(issues, fmt.Sprintf("性质 %q 无效，请选择正文事实或分析推断", item.Basis))
	}
	if strings.TrimSpace(item.Title) == "" || utf8.RuneCountInString(item.Title) > 200 {
		issues = append(issues, "名称须为 1 至 200 字")
	}
	if strings.TrimSpace(item.Content) == "" || utf8.RuneCountInString(item.Content) > 4000 {
		issues = append(issues, "内容须为 1 至 4000 字")
	}
	if len(item.Evidence) > 4 {
		issues = append(issues, "原文依据最多 4 条")
	}
	for i, evidence := range item.Evidence {
		if strings.TrimSpace(evidence.Quote) == "" || utf8.RuneCountInString(evidence.Quote) > 2000 {
			issues = append(issues, fmt.Sprintf("第 %d 条引文须为 1 至 2000 字；推断可移除空白引文", i+1))
		}
	}
	return issues
}

func validateNovelStoryItems(content string, items []model.NovelStoryItem, previous []model.NovelStoryItem, generated bool) error {
	issues := []string{}
	if len(items) == 0 || len(items) > 80 {
		issues = append(issues, "故事账本须包含 1 至 80 条记录")
	}
	old := map[string]model.NovelStoryItem{}
	for _, item := range previous {
		old[item.ID] = item
	}
	seen := map[string]bool{}
	total := 0
	for i := range items {
		item := &items[i]
		if itemIssues := novelStoryItemIssues(*item); len(itemIssues) > 0 {
			issues = append(issues, fmt.Sprintf("第 %d 条：%s", i+1, strings.Join(itemIssues, "；")))
		}
		total += utf8.RuneCountInString(item.Title) + utf8.RuneCountInString(item.Content)
		for j := range item.Evidence {
			evidence := &item.Evidence[j]
			total += utf8.RuneCountInString(evidence.Quote)
			evidence.From, evidence.To, evidence.Match = -1, -1, "missing"
			if offset := strings.Index(content, evidence.Quote); evidence.Quote != "" && offset >= 0 {
				units := 0
				for _, r := range content[:offset] {
					units++
					if r > 0xffff {
						units++
					}
				}
				evidence.From = units
				for _, r := range evidence.Quote {
					units++
					if r > 0xffff {
						units++
					}
				}
				evidence.To, evidence.Match = units, "exact"
			}
		}
		if item.Evidence == nil {
			item.Evidence = []model.NovelStoryEvidence{}
		}
		if generated {
			item.ID, item.Origin = newID(), "ai"
		} else {
			prior, exists := old[item.ID]
			if !exists {
				item.ID = newID()
			}
			if seen[item.ID] {
				issues = append(issues, fmt.Sprintf("第 %d 条：故事记录重复", i+1))
			}
			item.Origin = prior.Origin
			if !exists || item.Category != prior.Category || item.Title != prior.Title || item.Content != prior.Content || item.Basis != prior.Basis || !reflect.DeepEqual(item.Evidence, prior.Evidence) {
				item.Origin = "author"
			}
		}
		seen[item.ID] = true
	}
	if total > 100000 {
		issues = append(issues, "故事记录内容与依据合计最多 10 万字")
	}
	if len(issues) > 0 {
		return BadAuthRequest(strings.Join(issues, "\n"))
	}
	return nil
}

func (s *Service) SaveNovelStoryAnalysis(userID, projectID, analysisID string, req SaveNovelStoryAnalysisRequest) (*model.NovelStoryAnalysis, error) {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	var analysis *model.NovelStoryAnalysis
	err := s.repo.Transaction(func(repo *repository.Repository) error {
		if err := repo.LockNovelProject(userID, projectID); err != nil {
			return err
		}
		var err error
		analysis, err = repo.NovelStoryAnalysis(projectID, analysisID)
		if err != nil {
			return err
		}
		if req.Revision != analysis.Revision {
			return novelRevisionConflict()
		}
		if analysis.Status != "ready" && analysis.Status != "invalid" {
			return BadAuthRequest("提取尚未完成，不能编辑故事记录")
		}
		content, err := novelStorySourceContent(repo, analysis)
		if err != nil {
			return err
		}
		if err := validateNovelStoryItems(content, req.Items, analysis.Items, false); err != nil {
			return err
		}
		version := &model.NovelStoryAnalysisVersion{ID: newID(), ProjectID: projectID, AnalysisID: analysis.ID, Revision: analysis.Revision, ReviewedRevision: analysis.ReviewedRevision, Items: analysis.Items}
		previous := analysis.Status
		analysis.Items, analysis.Status, analysis.Error, analysis.ReviewedRevision = req.Items, "ready", "", 0
		if err := repo.SaveNovelStoryAnalysis(analysis, req.Revision, previous, version); err != nil {
			return err
		}
		chapter, err := repo.GetNovelChapterByID(projectID, analysis.ChapterID)
		if err != nil {
			return err
		}
		task, err := novelRecordTask(repo, userID, analysis.TaskID)
		if err != nil {
			return err
		}
		projectNovelStoryAnalysis(analysis, chapter, task)
		return nil
	})
	return analysis, novelWorkspaceError(err)
}

func (s *Service) ReviewNovelStoryAnalysis(userID, projectID, analysisID string, req NovelRevisionRequest) (*model.NovelStoryAnalysis, error) {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	var analysis *model.NovelStoryAnalysis
	err := s.repo.Transaction(func(repo *repository.Repository) error {
		if err := repo.LockNovelProject(userID, projectID); err != nil {
			return err
		}
		var err error
		analysis, err = repo.NovelStoryAnalysis(projectID, analysisID)
		if err != nil {
			return err
		}
		if analysis.Revision != req.Revision {
			return novelRevisionConflict()
		}
		chapter, err := repo.GetNovelChapterByID(projectID, analysis.ChapterID)
		if err != nil {
			return err
		}
		task, err := novelRecordTask(repo, userID, analysis.TaskID)
		if err != nil {
			return err
		}
		projectNovelStoryAnalysis(analysis, chapter, task)
		if analysis.Stale {
			return novelStoryConflict("正文已变化，请重新提取故事记录后核对")
		}
		if analysis.Status != "ready" || len(analysis.Items) == 0 {
			return BadAuthRequest("请先补齐故事记录再核对")
		}
		for _, item := range analysis.Items {
			exact := false
			for _, evidence := range item.Evidence {
				if evidence.Match != "exact" {
					return BadAuthRequest("有引文未在来源正文中找到，请修正后核对")
				}
				exact = true
			}
			if item.Basis == "fact" && !exact {
				return BadAuthRequest("正文事实至少需要一条可定位的原文依据；没有依据请标为推断")
			}
		}
		return repo.ReviewNovelStoryAnalysis(analysis, req.Revision)
	})
	return analysis, novelWorkspaceError(err)
}
