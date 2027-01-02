package app

import (
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
)

// 一次调度内按集共享。执行业务写入的事务会重新读取，不能信任浏览器送来的核对结果。
type dramaStorySnapshot struct {
	episode   model.DramaEpisode
	casts     map[string]model.DramaCast
	speakers  *production.CastIndex
	byID      map[string]model.DramaStoryFact
	bySubject map[string][]model.DramaStoryFact
	timeline  production.StoryTimeline
	active    []model.DramaStoryFact
	issues    []production.StoryIssue
}

func (s *Service) loadDramaStorySnapshot(projectID, episodeID string, focused ...model.DramaShot) (*dramaStorySnapshot, error) {
	var rows []model.DramaStoryFact
	var casts []model.DramaCast
	var err error
	if len(focused) == 0 {
		// 仅在每轮按集建立快照时取一次。落单事务则只读取本段实际相关事实。
		rows, err = s.repo.DramaStoryFacts(projectID, true)
	} else {
		casts, err = s.repo.DramaStoryCastIndex(projectID)
		if err != nil {
			return nil, err
		}
		index := dramaKindIndex(casts, "character")
		parents := make(map[string]string)
		for _, cast := range casts {
			if cast.ParentID != "" {
				parents[cast.ID] = cast.ParentID
			}
		}
		var ids []string
		for _, sh := range focused {
			for _, id := range dramaShotCastIDs(sh) {
				ids = append(ids, firstNonEmpty(parents[id], id))
			}
			if sh.Dialogue != "" && !production.IsNarrator(sh.Speaker) {
				name, _ := production.SpeakerIdentity(sh.Speaker)
				if id, ok := index.Lookup(name); ok {
					ids = append(ids, id)
				}
			}
		}
		slices.Sort(ids)
		rows, err = s.repo.DramaStoryFactsInScope(projectID, episodeID, slices.Compact(ids))
	}
	if err != nil || len(rows) == 0 {
		return &dramaStorySnapshot{}, err
	}
	episode, err := s.repo.DramaEpisode(projectID, episodeID)
	if err != nil {
		return nil, err
	}
	src, err := readStorySources(s.repo, projectID, rows, false)
	if err != nil {
		return nil, err
	}
	if casts == nil {
		casts, err = s.repo.DramaStoryCastIndex(projectID)
		if err != nil {
			return nil, err
		}
	}
	return newDramaStorySnapshot(*episode, casts, rows, src), nil
}

func newDramaStorySnapshot(ep model.DramaEpisode, casts []model.DramaCast, facts []model.DramaStoryFact, src storySources) *dramaStorySnapshot {
	s := &dramaStorySnapshot{
		episode: ep, casts: make(map[string]model.DramaCast), byID: make(map[string]model.DramaStoryFact),
		bySubject: make(map[string][]model.DramaStoryFact),
	}
	for _, cast := range casts {
		s.casts[cast.ID] = cast
	}
	s.speakers = dramaKindIndex(casts, "character")
	for _, f := range facts {
		if f.Status != "confirmed" {
			continue
		}
		s.byID[f.ID] = f
		if src.view(f).SourceStale || (f.SubjectID != "" && s.casts[f.SubjectID].ID == "") {
			s.issues = append(s.issues, production.StoryIssue{
				Code: "story_source_changed", Severity: "warning", EpisodeID: f.EpisodeID, ShotID: f.ShotID,
				FactIDs: []string{f.ID}, Message: "剧情事实所依赖的原始证据已变化", Suggestion: "核对新版证据并再次确认，或撤回旧记录。复核前不会用于生成。",
			})
			continue
		}
		s.active = append(s.active, f)
		if f.Predicate == "timeline" {
			continue
		}
		s.bySubject[f.SubjectID] = append(s.bySubject[f.SubjectID], f)
	}
	s.timeline = production.BuildStoryTimeline(ep, s.active)
	s.issues = append(s.issues, production.StoryIssues(s.active, s.point(ep.ShotCount).Order)...)
	return s
}

func (s *dramaStorySnapshot) point(shotNumber int) production.StoryPoint {
	return production.StoryPoint{Order: s.timeline.Resolve(shotNumber).Order, Episode: s.episode.Number, Shot: shotNumber}
}

// 集级任务只读取开场。段任务需要逐镜核对，不能用本段第一镜覆盖中途的闪回。
func (s *dramaStorySnapshot) timelineConflict(shots []model.DramaShot) *production.StoryIssue {
	if s == nil {
		return nil
	}
	if len(shots) == 0 {
		return s.timeline.Resolve(0).ConflictIssue()
	}
	for _, shot := range shots {
		if issue := s.timeline.Resolve(shot.Position + 1).ConflictIssue(); issue != nil {
			issue.ShotID = shot.ID
			return issue
		}
	}
	return nil
}

// 只关联任务实际覆盖的时序。无标注保持空摘要，同义证据的重新确认不会改变生成输入。
func (s *dramaStorySnapshot) timelineDigest(shots []model.DramaShot) string {
	if s == nil {
		return ""
	}
	var marks []any
	add := func(id string, n int) {
		at := s.timeline.Resolve(n)
		if len(at.Facts) == 0 {
			return
		}
		for _, f := range at.Facts {
			marks = append(marks, []any{id, f.StoryOrder, strings.TrimSpace(f.Value)})
			if !at.Conflicted {
				break
			}
		}
	}
	if len(shots) == 0 {
		add("", 0)
	}
	for _, shot := range shots {
		add(shot.ID, shot.Position+1)
	}
	if len(marks) == 0 {
		return ""
	}
	return dramaStoryDigest("story-clock-v1", marks)
}

func (s *dramaStorySnapshot) checkShot(shot model.DramaShot, versions map[string]int64) []production.StoryIssue {
	if len(s.active) == 0 {
		return nil
	}
	at := s.timeline.Resolve(shot.Position + 1)
	for _, f := range at.Facts {
		versions[f.ID] = f.Revision
	}
	if at.Conflicted {
		// 未知时点不能断言某人已死亡、已知情或道具已转交。冲突本身由区间统一报告。
		return nil
	}
	ids := append(decodeStringList(shot.CastIDsJSON), decodeStringList(shot.PropIDsJSON)...)
	ids = append(ids, "", shot.SceneCastID)
	looks := make(map[string]string)
	for _, id := range decodeStringList(shot.LookCastIDsJSON) {
		if look := s.casts[id]; look.ParentID != "" {
			looks[look.ParentID] = look.LookName
			ids = append(ids, look.ParentID)
		}
	}
	speaker := ""
	if shot.Dialogue != "" && !production.IsNarrator(shot.Speaker) {
		name, _ := production.SpeakerIdentity(shot.Speaker)
		speaker, _ = s.speakers.Lookup(name)
		ids = append(ids, speaker)
	}
	slices.Sort(ids)
	var rows []model.DramaStoryFact
	for _, id := range slices.Compact(ids) {
		rows = append(rows, s.bySubject[id]...)
	}
	point := s.point(shot.Position + 1)
	var issues []production.StoryIssue
	add := func(f model.DramaStoryFact, code, message, suggestion string) {
		issues = append(issues, production.StoryIssue{
			Code: code, Severity: "warning", EpisodeID: shot.EpisodeID, ShotID: shot.ID, FactIDs: []string{f.ID},
			Message: message, Suggestion: suggestion,
		})
		versions[f.ID] = f.Revision
	}
	hasTimeJump := strings.Contains(shot.Scene+shot.Action, "闪回") || strings.Contains(shot.Scene+shot.Action, "回忆")
	if hasTimeJump && len(at.Facts) == 0 && len(rows) > 0 {
		issues = append(issues, production.StoryIssue{
			Code: "story_time_unknown", Severity: "warning", EpisodeID: shot.EpisodeID, ShotID: shot.ID, FactIDs: []string{},
			Message: "本镜可能是回忆，故事时间未标明", Suggestion: "为回忆开头与返回现实处登记故事顺序，再核对人物状态。",
		})
	}
	known := make(map[string]bool)
	for _, f := range production.StoryFactsAt(rows, point) {
		versions[f.ID] = f.Revision
		switch f.Predicate {
		case "state":
			if f.ShotID != shot.ID && !hasTimeJump && (f.Value == "死亡" || f.Value == "已死亡" || f.Value == "已故") {
				add(f, "story_after_death", f.SubjectName+"在死亡记录之后仍有出场或对白", "核对是否为回忆、录音或复活，并补充时序或状态变化。")
			}
		case "look":
			if look := looks[f.SubjectID]; look != "" && production.NormalizeName(look) != production.NormalizeName(f.Value) {
				add(f, "story_look_changed", f.SubjectName+"本镜造型「"+look+"」与记录「"+f.Value+"」不符", "核对换装事件，或将本镜改回有效造型。")
			}
		case "knowledge":
			if speaker == f.SubjectID {
				known[f.Topic] = true
				if (f.Value == "未知" || f.Value == "不知情" || f.Value == "遗忘") && storyMentions(shot.Dialogue, f.Topic) {
					add(f, "story_knowledge", f.SubjectName+"的台词提到尚未知晓的信息「"+f.Topic+"」", "核对获知事件、失忆或误信设定，再决定是否改词。")
				}
			}
		}
	}
	// 仅在存在后续明确获知事件且台词点出主题时提醒，未记录的知识不推断为未知或已知。
	for _, f := range rows {
		if f.Predicate == "knowledge" && speaker != "" && f.SubjectID == speaker && !known[f.Topic] &&
			(f.StoryOrder > point.Order || (f.StoryOrder == point.Order && f.ShotNumber > point.Shot)) &&
			storyMentions(shot.Dialogue, f.Topic) && f.Value != "未知" && f.Value != "不知情" && f.Value != "遗忘" {
			add(f, "story_knowledge_early", f.SubjectName+"的台词早于记录的获知事件「"+f.Topic+"」", "核对是否提前泄露信息，或补充更早的获知来源。")
			known[f.Topic] = true
		}
	}
	return issues
}

func storyMentions(dialogue, topic string) bool {
	return utf8.RuneCountInString(topic) >= 2 && strings.Contains(dialogue, topic)
}

func (s *dramaStorySnapshot) preflight(shots []model.DramaShot) ([]dramaStoryFinding, map[string]int64) {
	versions := make(map[string]int64)
	if s == nil || len(s.byID) == 0 {
		return nil, versions
	}
	var findings []dramaStoryFinding
	add := func(issue production.StoryIssue) {
		f := dramaStoryFinding{Code: issue.Code, ShotID: issue.ShotID, Message: issue.Message, Suggestion: issue.Suggestion, Blocking: issue.Severity == "block" && issue.ShotID != "", FactIDs: issue.FactIDs}
		var evidence, keys []string
		for _, id := range issue.FactIDs {
			row := s.byID[id]
			if issue.Code != "story_source_changed" {
				versions[id] = row.Revision
			}
			source := fmt.Sprintf("第%d集镜%d", row.EpisodeNumber, row.ShotNumber)
			if row.ShotNumber == 0 {
				source = fmt.Sprintf("第%d集开场", row.EpisodeNumber)
			}
			if row.Predicate == "timeline" {
				source += fmt.Sprintf(" · 故事序%d「%s」V%d", row.StoryOrder, row.Value, row.Revision)
			}
			evidence = append(evidence, source+" · "+truncateRunes(row.SourceText, 120))
			keys = append(keys, dramaStoryDigest(id, row.Revision, row.SourceHash))
			if f.FactID == "" {
				f.FactID, f.FactRevision = id, row.Revision
			}
		}
		f.Fingerprint = dramaStoryDigest(issue.Code, issue.ShotID, keys)
		f.Evidence = strings.Join(evidence, "\n")
		findings = append(findings, f)
	}
	for _, issue := range s.issues {
		if issue.Code == "story_timeline_conflict" {
			continue
		}
		if issue.EpisodeID == s.episode.ID && (issue.ShotID == "" || slices.ContainsFunc(shots, func(sh model.DramaShot) bool { return sh.ID == issue.ShotID })) {
			add(issue)
		}
	}
	seen := map[int]bool{}
	for _, shot := range shots {
		at := s.timeline.Resolve(shot.Position + 1)
		if at.Conflicted && !seen[at.FromShot] {
			issue := at.ConflictIssue()
			issue.ShotID = shot.ID
			add(*issue)
			seen[at.FromShot] = true
		}
		for _, issue := range s.checkShot(shot, versions) {
			add(issue)
		}
	}
	return findings, versions
}
