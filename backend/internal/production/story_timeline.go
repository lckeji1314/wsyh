package production

import (
	"cmp"
	"fmt"
	"slices"
	"sort"
	"strings"

	"yingce/backend/internal/model"
)

// StoryTime 按播放镜序生效。0 号位置是集默认，冲突时 Order 为 0，不提供猜测值。
type StoryTime struct {
	Order, FromShot, UntilShot int
	Conflicted                 bool
	Facts                      []model.DramaStoryFact
}

type StoryTimeline struct {
	fallback int
	marks    []StoryTime
}

// 输入来自当前事实表，调用方已按来源摘要剔除过期记录。镜序由绑定的镜头位置产生。
func BuildStoryTimeline(ep model.DramaEpisode, rows []model.DramaStoryFact) StoryTimeline {
	var markers []model.DramaStoryFact
	for _, r := range rows {
		if r.Status == "confirmed" && r.Predicate == "timeline" && r.ProjectID == ep.ProjectID && r.EpisodeID == ep.ID {
			markers = append(markers, r)
		}
	}
	// 只有镜序决定区间。同一位置的所有证据一起比较，ID 只用于稳定展示相同证据。
	slices.SortFunc(markers, func(a, b model.DramaStoryFact) int {
		return cmp.Or(cmp.Compare(a.ShotNumber, b.ShotNumber), cmp.Compare(a.StoryOrder, b.StoryOrder),
			cmp.Compare(strings.TrimSpace(a.Value), strings.TrimSpace(b.Value)), cmp.Compare(a.ID, b.ID))
	})
	t := StoryTimeline{fallback: ep.Number}
	for len(markers) > 0 {
		first := markers[0]
		at := StoryTime{FromShot: first.ShotNumber, Order: first.StoryOrder, UntilShot: ep.ShotCount}
		n := 1
		for n < len(markers) && markers[n].ShotNumber == first.ShotNumber {
			f := markers[n]
			if f.StoryOrder != first.StoryOrder || strings.TrimSpace(f.Value) != strings.TrimSpace(first.Value) {
				at.Conflicted, at.Order = true, 0
			}
			n++
		}
		at.Facts = markers[:n:n]
		markers = markers[n:]
		if len(markers) > 0 {
			at.UntilShot = markers[0].ShotNumber - 1
		}
		t.marks = append(t.marks, at)
	}
	return t
}

// 只取最近一处已生效的标注。即使前一处冲突，后面的独立时间标注也能正常生效。
func (t StoryTimeline) Resolve(shot int) StoryTime {
	i := sort.Search(len(t.marks), func(i int) bool { return t.marks[i].FromShot > shot })
	if i == 0 {
		return StoryTime{Order: t.fallback}
	}
	return t.marks[i-1]
}

func (at StoryTime) ConflictIssue() *StoryIssue {
	if !at.Conflicted || len(at.Facts) == 0 {
		return nil
	}
	first := at.Facts[0]
	location := fmt.Sprintf("第 %d 集开场", first.EpisodeNumber)
	if at.FromShot != 0 {
		location = fmt.Sprintf("第 %d 集镜 %d", first.EpisodeNumber, at.FromShot)
	}
	issue := StoryIssue{
		Code: "story_timeline_conflict", Severity: "block", EpisodeID: first.EpisodeID, ShotID: first.ShotID,
		FromShotNumber: at.FromShot, UntilShotNumber: at.UntilShot,
		Message:    location + "的故事时序冲突，无法确定剧情发生时间",
		Suggestion: "对照来源，修正或撤回冲突标注。若从下一镜开始回忆或回到现实，请将标注移到对应镜头。",
	}
	for _, f := range at.Facts {
		issue.FactIDs = append(issue.FactIDs, f.ID)
	}
	return &issue
}

func timelineIssues(rows []model.DramaStoryFact) []StoryIssue {
	type scope struct{ project, episode string }
	groups := make(map[scope][]model.DramaStoryFact)
	var keys []scope
	for _, f := range rows {
		if f.Predicate != "timeline" || f.Status != "confirmed" {
			continue
		}
		key := scope{f.ProjectID, f.EpisodeID}
		if len(groups[key]) == 0 {
			keys = append(keys, key)
		}
		groups[key] = append(groups[key], f)
	}
	var issues []StoryIssue
	for _, k := range keys {
		t := BuildStoryTimeline(model.DramaEpisode{ID: k.episode, ProjectID: k.project}, groups[k])
		for _, at := range t.marks {
			if issue := at.ConflictIssue(); issue != nil {
				issue.OpeningOnly = at.FromShot == 0 && len(t.marks) > 1 && t.marks[1].FromShot == 1
				issues = append(issues, *issue)
			}
		}
	}
	return issues
}
