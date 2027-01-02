package app

import (
	"errors"
	"strings"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"

	"gorm.io/gorm"
)

// DramaStoryFacts 不写数据库。由当前分镜演算的候选仅在用户确认、修正或忽略后留档。
func (s *Service) DramaStoryFacts(userID, projectID, episodeID string) (DramaStoryBoard, error) {
	board := DramaStoryBoard{Facts: []DramaStoryFactView{}, Issues: []production.StoryIssue{}}
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return board, err
	}
	var ep model.DramaEpisode
	if episodeID != "" {
		selected, err := s.repo.DramaEpisode(project.ID, episodeID)
		if err != nil {
			return board, dramaLookupError(err)
		}
		ep = *selected
	} else {
		last, err := s.repo.LastDramaEpisode(project.ID)
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return board, err
		}
		if last != nil {
			ep = *last
		}
	}
	rows, err := s.repo.DramaStoryFacts(project.ID, false)
	if err != nil {
		return board, err
	}
	src, err := readStorySources(s.repo, project.ID, rows, false)
	if err != nil {
		return board, err
	}
	casts, err := s.repo.DramaCasts(project.ID)
	if err != nil {
		return board, err
	}
	for _, row := range rows {
		board.Facts = append(board.Facts, src.view(row))
	}
	snapshot := newDramaStorySnapshot(ep, casts, rows, src)
	board.Issues = append(board.Issues, snapshot.issues...)
	if episodeID == "" {
		return board, nil
	}
	shots, err := s.repo.DramaShots(episodeID)
	if err != nil {
		return board, err
	}
	src.episodes[ep.ID] = ep
	versions := make(map[string]int64)
	for _, shot := range shots {
		if shot.DeleteAfter == nil {
			src.shots[shot.ID] = shot
			board.Issues = append(board.Issues, snapshot.checkShot(shot, versions)...)
		}
	}
	board.suggestStoryFacts(snapshot, src, shots)
	return board, nil
}

func (board *DramaStoryBoard) suggestStoryFacts(s *dramaStorySnapshot, src storySources, shots []model.DramaShot) {
	const maxCandidates = 300
	type sourceKey struct {
		shot, subject, predicate, source string
	}
	seen := map[sourceKey]bool{}
	for _, row := range board.Facts {
		seen[sourceKey{row.ShotID, row.SubjectID, row.Predicate, row.SourceHash}] = true
	}
	count := 0
	add := func(sh model.DramaShot, who, what, value string) {
		if strings.TrimSpace(value) == "" || s.timeline.Resolve(sh.Position+1).Conflicted {
			return
		}
		row := model.DramaStoryFact{
			EpisodeID: s.episode.ID, ShotID: sh.ID, SubjectID: who, SubjectName: s.casts[who].Name,
			Predicate: what, Value: truncateRunes(strings.TrimSpace(value), 300), Status: "candidate",
			Origin: "derived", StoryOrder: s.point(sh.Position + 1).Order,
		}
		if !src.bind(&row) {
			return
		}
		key := sourceKey{row.ShotID, who, what, row.SourceHash}
		if seen[key] {
			return
		}
		if count == maxCandidates {
			board.Truncated = true
			return
		}
		seen[key] = true
		board.Facts = append(board.Facts, src.view(row))
		count++
	}
	// 只使用镜头明确绑定的造型、出场地点与道具出现位置，不把同框误判为所有权。
	lastLooks := map[string]string{}
	lastPlaces := map[string]string{}
	for _, shot := range shots {
		if shot.DeleteAfter != nil {
			continue
		}
		if strings.Contains(shot.Action+shot.Scene, "闪回") || strings.Contains(shot.Action+shot.Scene, "回忆") {
			add(shot, "", "timeline", "回忆，请核对故事顺序")
		}
		for _, id := range decodeStringList(shot.LookCastIDsJSON) {
			look := s.casts[id]
			if look.ParentID != "" && s.casts[look.ParentID].ID != "" && lastLooks[look.ParentID] != id {
				add(shot, look.ParentID, "look", look.LookName)
				lastLooks[look.ParentID] = id
			}
		}
		for _, id := range append(decodeStringList(shot.CastIDsJSON), decodeStringList(shot.PropIDsJSON)...) {
			cast := s.casts[id]
			if cast.ID == "" || cast.ParentID != "" {
				continue
			}
			place := firstNonEmpty(s.casts[shot.SceneCastID].Name, shot.Scene)
			if place != "" && lastPlaces[id] != place {
				add(shot, id, "location", place)
				lastPlaces[id] = place
			}
		}
	}
	if s.episode.Cliffhanger != "" && !s.timeline.Resolve(s.episode.ShotCount).Conflicted {
		// 悬念是待审线索，不能据此推定后续已经回收。
		row := model.DramaStoryFact{
			EpisodeID: s.episode.ID, Predicate: "thread", Topic: truncateRunes(s.episode.Cliffhanger, 100),
			Value: truncateRunes(s.episode.Cliffhanger, 300), StoryOrder: s.point(s.episode.ShotCount).Order,
			Status: "candidate", Origin: "derived",
		}
		if src.bind(&row) && !seen[sourceKey{"", "", "thread", row.SourceHash}] {
			board.Facts = append(board.Facts, src.view(row))
		}
	}
}
