package app

import (
	"fmt"
	"slices"
	"sort"
	"strings"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type NovelReviewTarget struct {
	View        string `json:"view"`
	ChapterID   string `json:"chapterId,omitempty"`
	NodeID      string `json:"nodeId,omitempty"`
	CandidateID string `json:"candidateId,omitempty"`
	AnalysisID  string `json:"analysisId,omitempty"`
	ReportID    string `json:"reportId,omitempty"`
	IssueID     string `json:"issueId,omitempty"`
}

type NovelReviewTask struct {
	ID                   string `json:"id"`
	Status               string `json:"status"`
	ProviderCancelStatus string `json:"providerCancelStatus"`
}

type NovelReviewEntry struct {
	ID         string            `json:"id"`
	Title      string            `json:"title"`
	State      string            `json:"state"`
	Revision   int64             `json:"revision,omitempty"`
	Count      int               `json:"count"`
	Historical bool              `json:"historical"`
	CreatedAt  time.Time         `json:"createdAt"`
	Target     NovelReviewTarget `json:"target"`
	Task       *NovelReviewTask  `json:"task,omitempty"`
}

type NovelReviewItem struct {
	ID        string             `json:"id"`
	Kind      string             `json:"kind"`
	Title     string             `json:"title"`
	ChapterID string             `json:"chapterId,omitempty"`
	NodeID    string             `json:"nodeId,omitempty"`
	States    []string           `json:"states"`
	Reasons   []string           `json:"reasons"`
	UpdatedAt time.Time          `json:"updatedAt"`
	Entries   []NovelReviewEntry `json:"entries"`
}

type NovelReviewCounts struct {
	Items                      int `json:"items"`
	PlanningNodes              int `json:"planningNodes"`
	CandidateRecords           int `json:"candidateRecords"`
	StaleCandidateRecords      int `json:"staleCandidateRecords"`
	StoryRecords               int `json:"storyRecords"`
	AuditOpenRecords           int `json:"auditOpenRecords"`
	AuditHistoricalOpenRecords int `json:"auditHistoricalOpenRecords"`
	AttentionTasks             int `json:"attentionTasks"`
	ActiveTasks                int `json:"activeTasks"`
}

type NovelReviewView struct {
	Items       []NovelReviewItem `json:"items"`
	Counts      NovelReviewCounts `json:"counts"`
	GeneratedAt time.Time         `json:"generatedAt"`
}

// The center is a projection, not a task-completion entry point. A successful
// task whose product is still generating is explicitly awaiting synchronization.
func novelReviewTaskState(status string, task *model.Task) (string, string) {
	switch status {
	case "ready", "adopted", "discarded", "cancelled":
		return "", ""
	case "invalid":
		return "pending", "最新结果格式待核对，请打开原页面处理"
	case "failed":
		return "failed", "最新任务失败，请打开原页面查看"
	case "generating":
		if task == nil {
			return "failed", "关联任务记录不可用，请打开原页面核对"
		}
		if novelTaskActive(task) {
			return "running", "最新任务正在排队或执行"
		}
		switch task.Status {
		case model.TaskStatusSucceeded:
			return "sync", "任务已完成，打开原页面同步已有结果"
		case model.TaskStatusFailed:
			return "failed", "最新任务失败，请打开原页面查看"
		}
	}
	return "", ""
}

type novelReviewProjection struct {
	view              NovelReviewView
	items             map[string]*NovelReviewItem
	tasks             map[string]*model.Task
	taskSeen          map[string]bool
	chapters          map[string]*model.NovelChapter
	hashes            map[string]string
	nodes             map[string]*model.NovelPlanNode
	analyses          map[string]*model.NovelStoryAnalysis
	chapterCandidates map[string]*model.NovelChapterCandidate
}

func (p *novelReviewProjection) add(kind, title string, entry NovelReviewEntry, updated time.Time, reasons ...string) {
	group := entry.Target.ChapterID
	if entry.Target.NodeID != "" {
		group = entry.Target.NodeID
	}
	key := kind + ":" + entry.Target.View + ":" + group
	item := p.items[key]
	if item == nil {
		item = &NovelReviewItem{ID: key, Kind: kind, Title: title, ChapterID: entry.Target.ChapterID, NodeID: entry.Target.NodeID, States: []string{}, Reasons: []string{}, Entries: []NovelReviewEntry{}}
		p.items[key] = item
	}
	item.Entries = append(item.Entries, entry)
	if !slices.Contains(item.States, entry.State) {
		item.States = append(item.States, entry.State)
	}
	for _, reason := range reasons {
		if reason != "" && !slices.Contains(item.Reasons, reason) {
			item.Reasons = append(item.Reasons, reason)
		}
	}
	if updated.After(item.UpdatedAt) {
		item.UpdatedAt = updated
	}
}

func (p *novelReviewProjection) task(id string) *NovelReviewTask {
	task := p.tasks[id]
	if task == nil {
		return nil
	}
	return &NovelReviewTask{ID: id, Status: string(task.Status), ProviderCancelStatus: string(task.ProviderCancelStatus)}
}

func (p *novelReviewProjection) addLatestTask(kind, title, id, status, taskID string, revision int64, target NovelReviewTarget, created, updated time.Time, recordCount int) {
	task := p.tasks[taskID]
	state, reason := novelReviewTaskState(status, task)
	if state == "" {
		return
	}
	if task != nil && !p.taskSeen[task.ID] {
		p.taskSeen[task.ID] = true
		if state == "running" {
			p.view.Counts.ActiveTasks++
		} else {
			p.view.Counts.AttentionTasks++
		}
		if task.UpdatedAt.After(updated) {
			updated = task.UpdatedAt
		}
	}
	label := map[string]string{"pending": "结果待核对", "running": "任务进行中", "failed": "任务失败", "sync": "结果待同步"}[state]
	p.add(kind, title, NovelReviewEntry{ID: id, Title: label, State: state, Revision: revision, Count: recordCount, CreatedAt: created, Target: target, Task: p.task(taskID)}, updated, reason)
}

func novelReviewChapterTitle(chapter *model.NovelChapter) string {
	title := chapter.Title
	if strings.TrimSpace(title) == "" {
		title = "未命名章节"
	}
	return fmt.Sprintf("第 %d 章 · %s", chapter.Number, title)
}

func (p *novelReviewProjection) planning(nodes []model.NovelPlanNode) {
	for i := range nodes {
		node := &nodes[i]
		projectNovelPlanNode(node, p.nodes)
		reasons := []string{}
		state := "pending"
		if node.Confirmed == nil || node.ConfirmedRevision != node.Revision {
			reasons = append(reasons, "规划当前稿尚未确认")
		}
		if len(node.Issues) > 0 || novelPlanRefsChanged(node.ConfirmedUpstreamRefs, p.nodes, map[string]bool{node.ID: true}) {
			reasons = append(reasons, "上游规划已变化或尚未确认，请核对引用")
			state = "stale"
		}
		if len(reasons) == 0 {
			continue
		}
		p.view.Counts.PlanningNodes++
		target := NovelReviewTarget{View: "planning", NodeID: node.ID}
		if p.chapters[node.Draft.ChapterID] != nil {
			target.ChapterID = node.Draft.ChapterID
		}
		p.add("planning", node.Draft.Title, NovelReviewEntry{ID: node.ID, Title: "核对规划当前稿", State: state, Revision: node.Revision, Count: 1, CreatedAt: node.CreatedAt, Target: target}, node.UpdatedAt, reasons...)
		if state == "stale" && (node.Confirmed == nil || node.ConfirmedRevision != node.Revision) {
			item := p.items["planning:planning:"+node.ID]
			item.States = append(item.States, "pending")
		}
	}
}

func (p *novelReviewProjection) candidates(rows []model.NovelChapterCandidate, plans []model.NovelPlanCandidate) {
	seen := map[string]bool{}
	for _, row := range rows {
		chapter := p.chapters[row.ChapterID]
		if chapter == nil {
			continue
		}
		target := NovelReviewTarget{View: "body", ChapterID: chapter.ID, CandidateID: row.ID}
		title := novelReviewChapterTitle(chapter)
		task := p.tasks[row.TaskID]
		running := task != nil && novelTaskActive(task)
		recordCount := 0
		if row.Status == "ready" {
			state, reason := "pending", "候选尚未采用"
			stale := row.BaseRevision != chapter.Revision
			if stale {
				state, reason = "stale", "候选依据的正文版本已变化，请核对后处理"
				p.view.Counts.StaleCandidateRecords++
			}
			p.view.Counts.CandidateRecords++
			recordCount = 1
			if !running {
				p.add("candidates", title, NovelReviewEntry{ID: row.ID, Title: "正文候选", State: state, Revision: row.Revision, Count: 1, Historical: stale, CreatedAt: row.CreatedAt, Target: target, Task: p.task(row.TaskID)}, row.UpdatedAt, reason)
			}
		}
		if !seen[chapter.ID] || running {
			seen[chapter.ID] = true
			status := row.Status
			if running {
				status = "generating"
			}
			p.addLatestTask("candidates", title, row.ID, status, row.TaskID, row.Revision, target, row.CreatedAt, row.UpdatedAt, recordCount)
		}
	}
	seen = map[string]bool{}
	for _, row := range plans {
		node := p.nodes[row.NodeID]
		if node == nil {
			continue
		}
		target := NovelReviewTarget{View: "planning", NodeID: node.ID, CandidateID: row.ID}
		if p.chapters[node.Draft.ChapterID] != nil {
			target.ChapterID = node.Draft.ChapterID
		}
		task := p.tasks[row.TaskID]
		running := task != nil && novelTaskActive(task)
		recordCount := 0
		if row.Status == "ready" {
			stale := row.BaseRevision != node.Revision
			for _, ref := range row.UpstreamRefs {
				up := p.nodes[ref.NodeID]
				stale = stale || up == nil || up.Revision != ref.Revision
			}
			state, reason := "pending", "规划候选尚未采用"
			if stale {
				state, reason = "stale", "规划当前稿或候选依据已变化，旧候选不能直接采用"
				p.view.Counts.StaleCandidateRecords++
			}
			p.view.Counts.CandidateRecords++
			recordCount = 1
			if !running {
				p.add("candidates", node.Draft.Title, NovelReviewEntry{ID: row.ID, Title: "规划候选", State: state, Revision: row.Revision, Count: 1, Historical: stale, CreatedAt: row.CreatedAt, Target: target, Task: p.task(row.TaskID)}, row.UpdatedAt, reason)
			}
		}
		if !seen[node.ID] || running {
			seen[node.ID] = true
			status := row.Status
			if running {
				status = "generating"
			}
			p.addLatestTask("candidates", node.Draft.Title, row.ID, status, row.TaskID, row.Revision, target, row.CreatedAt, row.UpdatedAt, recordCount)
		}
	}
}

func (p *novelReviewProjection) stories(rows []model.NovelStoryAnalysis) {
	groups := map[string][]model.NovelStoryAnalysis{}
	for _, row := range rows {
		groups[row.ChapterID] = append(groups[row.ChapterID], row)
	}
	for chapterID, records := range groups {
		chapter := p.chapters[chapterID]
		if chapter == nil {
			continue
		}
		title := novelReviewChapterTitle(chapter)
		latest := records[0]
		var current, prior *model.NovelStoryAnalysis
		hasReviewedCurrent := false
		for i := range records {
			row := &records[i]
			if row.Status != "ready" {
				continue
			}
			if prior == nil {
				prior = row
			}
			if row.SourceContentHash == p.hashes[chapterID] {
				if current == nil {
					current = row
				}
				if row.ReviewedRevision == row.Revision && len(row.Items) > 0 {
					hasReviewedCurrent = true
				}
			}
		}
		selected := current
		state, reason := "pending", "当前正文的最新故事记录尚未核对"
		historical := false
		if current != nil && current.ReviewedRevision == current.Revision && len(current.Items) > 0 {
			selected = nil
		} else if current == nil && prior != nil {
			selected, state, historical = prior, "stale", true
			reason = "已有故事记录依据的正文已变化；本中心不会自动提取"
		}
		if selected != nil {
			reasons := []string{reason}
			if strings.TrimSpace(chapter.Content) == "" {
				reasons = append(reasons, "当前正文为空，历史故事记录不可直接引用")
			}
			if len(selected.Items) == 0 {
				if historical {
					reasons = append(reasons, "故事条目为空，待补齐后核对")
				} else {
					reasons[0] = "当前故事条目为空，待补齐后核对"
				}
			}
			if current != nil && hasReviewedCurrent {
				reasons = append(reasons, "当前正文已有可用的已核对记录，可继续使用；这里仅待核对较新记录")
			}
			p.view.Counts.StoryRecords++
			p.add("story", title, NovelReviewEntry{ID: selected.ID, Title: "核对故事记录", State: state, Revision: selected.Revision, Count: 1, Historical: historical, CreatedAt: selected.CreatedAt, Target: NovelReviewTarget{View: "story", ChapterID: chapterID, AnalysisID: selected.ID}, Task: p.task(selected.TaskID)}, selected.UpdatedAt, reasons...)
		}
		count := 0
		if selected == nil && latest.Status == "invalid" && latest.SourceContentHash == p.hashes[chapterID] {
			count = 1
			p.view.Counts.StoryRecords++
		}
		p.addLatestTask("story", title, latest.ID, latest.Status, latest.TaskID, latest.Revision, NovelReviewTarget{View: "story", ChapterID: chapterID, AnalysisID: latest.ID}, latest.CreatedAt, latest.UpdatedAt, count)
	}
}

func (p *novelReviewProjection) audits(rows []model.NovelAuditReport) {
	seen, readySeen := map[string]bool{}, map[string]bool{}
	for i := range rows {
		row := &rows[i]
		chapter := p.chapters[row.ChapterID]
		if chapter == nil {
			continue
		}
		title := novelReviewChapterTitle(chapter)
		target := NovelReviewTarget{View: "body", ChapterID: chapter.ID, ReportID: row.ID}
		if row.Status == "ready" {
			count := 0
			for _, issue := range row.Issues {
				if issue.Status == "open" {
					count++
					if target.IssueID == "" {
						target.IssueID = issue.ID
					}
				}
			}
			reasons := novelAuditSnapshotStaleReasons(row, p.chapters, p.hashes, p.nodes, p.analyses, p.chapterCandidates)
			stale := len(reasons) > 0
			if count > 0 || !readySeen[chapter.ID] && stale {
				state, label := "pending", "审校疑点记录"
				if stale {
					state, label = "stale", "历史审校记录"
					p.view.Counts.AuditHistoricalOpenRecords += count
				} else {
					p.view.Counts.AuditOpenRecords += count
				}
				if len(reasons) == 0 {
					reasons = append(reasons, "审校报告仍有待核对的疑点")
				}
				p.add("audit", title, NovelReviewEntry{ID: row.ID, Title: label, State: state, Revision: row.Revision, Count: count, Historical: stale, CreatedAt: row.CreatedAt, Target: target, Task: p.task(row.TaskID)}, row.UpdatedAt, reasons...)
			}
			readySeen[chapter.ID] = true
		}
		if !seen[chapter.ID] {
			seen[chapter.ID] = true
			p.addLatestTask("audit", title, row.ID, row.Status, row.TaskID, row.Revision, target, row.CreatedAt, row.UpdatedAt, 0)
		}
	}
}

func projectNovelReview(snapshot *repository.NovelReviewSnapshot) *NovelReviewView {
	p := &novelReviewProjection{view: NovelReviewView{Items: []NovelReviewItem{}, GeneratedAt: time.Now().UTC()}, items: map[string]*NovelReviewItem{}, tasks: map[string]*model.Task{}, taskSeen: map[string]bool{}, chapters: map[string]*model.NovelChapter{}, hashes: map[string]string{}, nodes: novelPlanMap(snapshot.Plans), analyses: map[string]*model.NovelStoryAnalysis{}}
	for i := range snapshot.Chapters {
		chapter := &snapshot.Chapters[i]
		p.chapters[chapter.ID], p.hashes[chapter.ID] = chapter, novelStoryContentHash(chapter.Content)
	}
	for i := range snapshot.Tasks {
		p.tasks[snapshot.Tasks[i].ID] = &snapshot.Tasks[i]
	}
	for i := range snapshot.Stories {
		p.analyses[snapshot.Stories[i].ID] = &snapshot.Stories[i]
	}
	p.chapterCandidates = map[string]*model.NovelChapterCandidate{}
	for i := range snapshot.Candidates {
		p.chapterCandidates[snapshot.Candidates[i].ID] = &snapshot.Candidates[i]
	}
	p.planning(snapshot.Plans)
	p.candidates(snapshot.Candidates, snapshot.PlanCandidates)
	p.stories(snapshot.Stories)
	p.audits(snapshot.Audits)
	entryRank := func(entry NovelReviewEntry) int {
		if entry.State == "pending" && entry.Count > 0 {
			return 0
		}
		if entry.State == "stale" {
			return 1
		}
		return 2
	}
	for _, item := range p.items {
		sort.SliceStable(item.Entries, func(i, j int) bool {
			a, b := item.Entries[i], item.Entries[j]
			if ar, br := entryRank(a), entryRank(b); ar != br {
				return ar < br
			}
			if !a.CreatedAt.Equal(b.CreatedAt) {
				return a.CreatedAt.After(b.CreatedAt)
			}
			return a.ID < b.ID
		})
		p.view.Items = append(p.view.Items, *item)
	}
	sort.Slice(p.view.Items, func(i, j int) bool {
		a, b := p.view.Items[i], p.view.Items[j]
		if !a.UpdatedAt.Equal(b.UpdatedAt) {
			return a.UpdatedAt.After(b.UpdatedAt)
		}
		return a.ID < b.ID
	})
	p.view.Counts.Items = len(p.view.Items)
	return &p.view
}

func (s *Service) NovelReview(userID, projectID string) (*NovelReviewView, error) {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	snapshot, err := s.repo.NovelReviewSnapshot(userID, projectID)
	if err != nil {
		return nil, err
	}
	return projectNovelReview(snapshot), nil
}
