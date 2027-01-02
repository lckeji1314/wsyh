package app

import (
	"fmt"
	"strings"
	"unicode/utf8"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
)

// 先按本批原文和别名选择参与者，再沿用现有角色、造型和场景摘要的长度上限。
// 不更改调度工作集，后续生成仍能找到项目的完整设定。
func (r *dramaRun) storyScope(episode model.DramaEpisode, chapters []production.Chapter) (*dramaRun, string, error) {
	var source strings.Builder
	source.WriteString(strings.Join([]string{episode.Title, episode.Synopsis, episode.Hook, episode.Cliffhanger}, "\n"))
	for _, ch := range chapters {
		source.WriteString("\n" + ch.Title + "\n" + ch.Text)
	}
	text := source.String()
	relevant := make(map[string]bool)
	for _, c := range r.casts {
		if c.ParentID == "" {
			for _, name := range append(decodeStringList(c.AliasesJSON), c.Name) {
				if name != "" && strings.Contains(text, name) {
					relevant[c.ID] = true
					break
				}
			}
		}
	}
	ids := make([]string, 0, len(relevant))
	for id := range relevant {
		ids = append(ids, id)
	}
	rows, err := r.s.repo.DramaStoryFactsInScope(r.project.ID, episode.ID, ids)
	if err != nil {
		return nil, "", err
	}
	src, err := readStorySources(r.s.repo, r.project.ID, rows, false)
	if err != nil {
		return nil, "", err
	}
	snapshot := newDramaStorySnapshot(episode, r.casts, rows, src)
	for _, row := range snapshot.active {
		if row.SubjectID != "" && episode.ID == row.EpisodeID {
			relevant[row.SubjectID] = true
		}
	}
	focused := &dramaRun{settings: r.settings, meta: r.meta, scriptStory: snapshot}
	for _, c := range r.casts {
		if relevant[c.ID] || relevant[c.ParentID] {
			focused.casts = append(focused.casts, c)
		}
	}
	// 本集脚本生成前只有开场状态和已知边界可信，本集后续披露不提前放入开场。
	context := snapshot.storyContext(snapshot.active, nil, relevant, 2400)
	return focused, context, nil
}

// 时序是播放位置的控制信息，不能按故事发生时间从其他镜头取回。
// 一个剧情段可以跨不同故事时点，只有各镜共同有效的普通事实可以共用。
func (s *dramaStorySnapshot) storyContext(rows []model.DramaStoryFact, shots []model.DramaShot, relevant map[string]bool, limit int) string {
	if s.timelineConflict(shots) != nil {
		return ""
	}
	start := 0
	if len(shots) > 0 {
		start = shots[0].Position + 1
	}
	var marks strings.Builder
	last := -1
	add := func(n int) {
		at := s.timeline.Resolve(n)
		if len(at.Facts) == 0 || last == at.FromShot {
			return
		}
		last = at.FromShot
		value := strings.Join(strings.Fields(at.Facts[0].Value), " ")
		where := "本集开场"
		if n > 0 {
			where = fmt.Sprintf("镜%d", n)
		}
		line := fmt.Sprintf("【剧情时序记录】%s，故事序%d，%s\n", where, at.Order, value)
		if cost := utf8.RuneCountInString(line); cost <= limit {
			marks.WriteString(line)
			limit -= cost
		}
	}
	add(start)
	for _, shot := range shots {
		add(shot.Position + 1)
	}
	return marks.String() + production.StoryContext(rows, s.point(start), relevant, limit)
}

// 视频提示词只取本段出镜者、场景、道具、发声者和第一镜之前的事实。
// 同段内有倒叙时仅保留各镜时点均一致的事实，避免把未来状态写回过去。
func (s *dramaStorySnapshot) segmentContext(shots []model.DramaShot) string {
	if s == nil || len(s.active) == 0 || len(shots) == 0 || s.timelineConflict(shots) != nil {
		return ""
	}
	relevant := make(map[string]bool)
	for _, shot := range shots {
		relevant[shot.SceneCastID] = true
		for _, id := range append(decodeStringList(shot.CastIDsJSON), decodeStringList(shot.PropIDsJSON)...) {
			relevant[id] = true
		}
		if shot.Dialogue != "" && !production.IsNarrator(shot.Speaker) {
			name, _ := production.SpeakerIdentity(shot.Speaker)
			if id, ok := s.speakers.Lookup(name); ok {
				relevant[id] = true
			}
		}
		if (strings.Contains(shot.Action+shot.Scene, "闪回") || strings.Contains(shot.Action+shot.Scene, "回忆")) && len(s.timeline.Resolve(shot.Position+1).Facts) == 0 {
			return ""
		}
	}
	relevant[""] = true
	var scoped []model.DramaStoryFact
	for _, f := range s.active {
		if relevant[f.SubjectID] && (f.SubjectID != "" || f.Predicate == "audience" || f.EpisodeID == s.episode.ID) {
			scoped = append(scoped, f)
		}
	}
	var inAll map[string]bool
	for _, shot := range shots {
		selected := make(map[string]bool)
		for _, row := range production.StoryFactsAt(scoped, s.point(shot.Position+1)) {
			if inAll == nil || inAll[row.ID] {
				selected[row.ID] = true
			}
		}
		inAll = selected
	}
	var records []model.DramaStoryFact
	for _, f := range scoped {
		if inAll[f.ID] {
			records = append(records, f)
		}
	}
	return s.storyContext(records, shots, relevant, 900)
}
