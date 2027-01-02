package app

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
)

type DramaStoryFactRequest struct {
	EpisodeID               string `json:"episodeId"`
	ShotID                  string `json:"shotId"`
	SubjectID               string `json:"subjectId"`
	Predicate               string `json:"predicate"`
	Topic                   string `json:"topic"`
	Value                   string `json:"value"`
	StoryOrder              int    `json:"storyOrder"`
	UntilOrder              int    `json:"untilOrder"`
	Status                  string `json:"status"`
	Reason                  string `json:"reason"`
	SourceHash              string `json:"sourceHash"`
	ExpectedRevision        *int64 `json:"expectedRevision"`
	ExpectedEpisodeRevision *int64 `json:"expectedEpisodeRevision"`
}

type DramaStoryFactView struct {
	model.DramaStoryFact
	SourceStale       bool   `json:"sourceStale"`
	CurrentSourceHash string `json:"currentSourceHash"`
	CurrentSourceText string `json:"currentSourceText"`
}

type DramaStoryBoard struct {
	Facts     []DramaStoryFactView    `json:"facts"`
	Issues    []production.StoryIssue `json:"issues"`
	Truncated bool                    `json:"truncated"`
}

// 不按集版本号直接判定过期。剪辑、视频、批注变动不应使未变的剧情证据失效。
type storySources struct {
	episodes map[string]model.DramaEpisode
	shots    map[string]model.DramaShot
}

func readStorySources(repo *repository.Repository, projectID string, rows []model.DramaStoryFact, lock bool) (storySources, error) {
	src := storySources{episodes: make(map[string]model.DramaEpisode), shots: make(map[string]model.DramaShot)}
	var epIDs, shotIDs []string
	for _, row := range rows {
		epIDs = append(epIDs, row.EpisodeID)
		if row.ShotID != "" {
			shotIDs = append(shotIDs, row.ShotID)
		}
	}
	slices.Sort(epIDs)
	slices.Sort(shotIDs)
	eps, shots, err := repo.LoadDramaStorySources(projectID, slices.Compact(epIDs), slices.Compact(shotIDs), lock)
	if err != nil {
		return src, err
	}
	for _, ep := range eps {
		src.episodes[ep.ID] = ep
	}
	for _, shot := range shots {
		src.shots[shot.ID] = shot
	}
	return src, nil
}

func dramaStoryDigest(parts ...any) string {
	// 仅接受本模块提供的字符串、数字与切片。
	data, _ := json.Marshal(parts)
	return fmt.Sprintf("%x", sha256.Sum256(data))
}

func (src storySources) bind(row *model.DramaStoryFact) bool {
	ep, ok := src.episodes[row.EpisodeID]
	if !ok {
		return false
	}
	row.EpisodeNumber, row.SourceRevision = ep.Number, ep.Revision
	if row.ShotID == "" {
		row.ShotNumber = 0
		row.SourceText = truncateRunes(strings.Join(nonEmpty(ep.Title, ep.Synopsis, ep.Hook, ep.Cliffhanger), " · "), 500)
		row.SourceHash = dramaStoryDigest(ep.ID, ep.Number, ep.Title, ep.Synopsis, ep.Hook, ep.Cliffhanger, ep.ChapterIDsJSON)
		return true
	}
	shot, ok := src.shots[row.ShotID]
	if !ok || shot.EpisodeID != ep.ID || shot.DeleteAfter != nil {
		return false
	}
	row.ShotNumber = shot.Position + 1
	row.SourceText = truncateRunes(strings.Join(nonEmpty(shot.Scene, shot.Action, shot.Speaker, shot.Dialogue, shot.SourceQuote), " · "), 500)
	row.SourceHash = dramaStoryDigest(ep.ID, ep.Number, shot.ID, shot.Position, shot.Scene, shot.SceneCastID,
		shot.CastIDsJSON, shot.PropIDsJSON, shot.LookCastIDsJSON, shot.Action, shot.Speaker, shot.Dialogue, shot.SourceQuote)
	return true
}

func (src storySources) view(row model.DramaStoryFact) DramaStoryFactView {
	current := row
	v := DramaStoryFactView{DramaStoryFact: row, SourceStale: true}
	if src.bind(&current) {
		v.CurrentSourceHash, v.CurrentSourceText = current.SourceHash, current.SourceText
		v.SourceStale = current.SourceHash != row.SourceHash
	}
	return v
}

func (s *Service) DramaStoryHistory(userID, projectID, id string) (DramaStoryBoard, error) {
	var board DramaStoryBoard
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return board, err
	}
	rows, err := s.repo.DramaStoryHistory(project.ID, id)
	if err != nil {
		return board, dramaLookupError(err)
	}
	src, err := readStorySources(s.repo, project.ID, rows, false)
	if err != nil {
		return board, err
	}
	for _, row := range rows {
		board.Facts = append(board.Facts, src.view(row))
	}
	return board, nil
}

func validateDramaFact(f model.DramaStoryFact, subjectKind string) error {
	if f.EpisodeID == "" || f.StoryOrder < 1 || f.StoryOrder > 1000000 ||
		(f.UntilOrder != 0 && (f.UntilOrder < f.StoryOrder || f.UntilOrder > 1000000)) {
		return BadAuthRequest("请选择本作品中的集，并设置有效的故事顺序")
	}
	if f.Status != "confirmed" && f.Status != "candidate" && f.Status != "withdrawn" {
		return BadAuthRequest("请选择候选、确认或撤回")
	}
	if f.Value == "" || utf8.RuneCountInString(f.Value) > 300 || utf8.RuneCountInString(f.Topic) > 100 || utf8.RuneCountInString(f.Reason) > 200 ||
		strings.ContainsRune(f.Topic+f.Value+f.Reason, 0) {
		return BadAuthRequest("事实内容应为 1 至 300 字，主题最多 100 字，修正说明最多 200 字")
	}
	switch f.Predicate {
	case "identity", "look", "relationship", "state", "position", "action", "knowledge":
		if subjectKind != "character" {
			return BadAuthRequest("请选择本作品中的人物")
		}
	case "owner":
		if subjectKind != "prop" {
			return BadAuthRequest("请选择本作品中的道具")
		}
	case "location", "time", "season", "weather", "audience", "thread", "payoff", "timeline":
	default:
		return BadAuthRequest("未知的剧情事实类型")
	}
	switch f.Predicate {
	case "knowledge", "audience", "thread", "payoff", "relationship":
		if f.Topic == "" {
			return BadAuthRequest("请填写主题以关联同一条信息或伏笔")
		}
	}
	return nil
}

func dramaFactConflict() error {
	return &AppError{Status: 409, Code: 409, Reason: "drama_fact_changed", Message: "事实或剧情来源已变化，请核对最新内容后再保存"}
}

func (s *Service) WriteDramaStoryFact(userID, projectID, id string, req DramaStoryFactRequest) (DramaStoryFactView, error) {
	var result DramaStoryFactView
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return result, err
	}
	if (id != "" && (req.ExpectedRevision == nil || *req.ExpectedRevision < 1)) || (id == "" && req.ExpectedRevision != nil) {
		return result, BadAuthRequest("更新事实必须提供所见的事实版本，新增时请省略版本")
	}
	row := model.DramaStoryFact{
		ID: newID(), ProjectID: project.ID, EpisodeID: req.EpisodeID, ShotID: req.ShotID, SubjectID: req.SubjectID,
		Predicate: req.Predicate, Topic: strings.TrimSpace(req.Topic), Value: strings.TrimSpace(req.Value),
		StoryOrder: req.StoryOrder, UntilOrder: req.UntilOrder, Status: req.Status, Reason: strings.TrimSpace(req.Reason),
		Origin: "human", Revision: 1,
	}
	err = s.repo.DramaStoryWrite(func(tx *repository.Repository) error {
		p, lockErr := tx.DramaBillingProductionForUpdate(userID, project.ID)
		if lockErr != nil {
			return dramaLookupError(lockErr)
		}
		var previous model.DramaStoryFact
		// 撤回保留原始证据。即使原集、角色或镜头已删，也允许将旧记录退场。
		withdraw := id != "" && row.Status == "withdrawn"
		if id != "" {
			prior, err := tx.DramaStoryFactForUpdate(project.ID, id)
			if err != nil {
				return dramaLookupError(err)
			}
			if prior.Revision != *req.ExpectedRevision {
				return dramaFactConflict()
			}
			previous = prior
			if withdraw {
				prior.Status, prior.Reason = row.Status, row.Reason
				row = prior
			}
			row.ID, row.Revision = id, prior.Revision+1
		}
		if utf8.RuneCountInString(row.Reason) > 200 || strings.ContainsRune(row.Reason, 0) {
			return BadAuthRequest("修正说明最多 200 字")
		}
		src, err := readStorySources(tx, project.ID, []model.DramaStoryFact{row}, !withdraw)
		if err != nil {
			return err
		}
		if !withdraw {
			if !src.bind(&row) {
				return BadAuthRequest("所选镜头或分集不属于当前作品，或已移除")
			}
			if req.SourceHash == "" && req.ExpectedEpisodeRevision == nil {
				return BadAuthRequest("请提供所见的剧情来源或分集版本")
			}
			if (req.SourceHash != "" && req.SourceHash != row.SourceHash) ||
				(req.ExpectedEpisodeRevision != nil && *req.ExpectedEpisodeRevision != row.SourceRevision) {
				return dramaFactConflict()
			}
			kind := ""
			if row.SubjectID != "" {
				cast, err := tx.DramaCast(project.ID, row.SubjectID)
				if err != nil {
					return dramaLookupError(err)
				}
				if cast.ParentID != "" {
					return BadAuthRequest("请将事实绑定到角色本体")
				}
				kind, row.SubjectName = cast.Kind, cast.Name
			}
			if err := validateDramaFact(row, kind); err != nil {
				return err
			}
		}
		if id == "" {
			existing, err := tx.ExistingDramaStoryFact(row)
			if err != nil {
				return err
			}
			if existing != nil {
				result = src.view(*existing)
				return nil
			}
		}
		// 在作品锁内比较两个版本。新标注的作用区间可能从未引用其 ID。
		if err := applyDramaTimelineEdit(tx, p, previous, row); err != nil {
			return err
		}
		row.UpdatedAt = time.Now().UTC()
		if err := tx.SaveDramaStoryFact(row); err != nil {
			return err
		}
		if id != "" && previous.Predicate != "timeline" {
			if err := invalidateDramaStoryInputs(tx, userID, project.ID, row.ID); err != nil {
				return err
			}
		}
		result = src.view(row)
		return nil
	})
	if errors.Is(err, repository.ErrTaskStateConflict) || errors.Is(err, repository.ErrDramaSegmentChanged) {
		return DramaStoryFactView{}, dramaFactConflict()
	}
	if err == nil {
		s.wakeDramaScheduler()
	}
	return result, err
}

// 已使用的事实改版时只使采用或在途的依赖段过期，不删除原视频，不主动重购。
func invalidateDramaStoryInputs(tx *repository.Repository, userID, projectID, factID string) error {
	segments, err := tx.DramaStoryBoundSegments(userID, projectID, factID)
	if err != nil || len(segments) == 0 {
		return err
	}
	rewind := (&Service{repo: tx}).newEpisodeRewind(projectID)
	for _, seg := range segments {
		marked, err := tx.MarkDramaSegmentVideoStale(seg.EpisodeID, seg.SegmentIndex)
		if err != nil {
			return err
		}
		if marked {
			if err := rewind.to(seg.EpisodeID, model.DramaEpisodeVideo); err != nil {
				return err
			}
		}
	}
	return rewind.commit()
}

// 修改其他集的来源镜头、恢复历史视频等操作不会重写事实行。渲染前须另核对原始证据。
func dramaRenderStoryCurrent(repo *repository.Repository, userID, projectID, episodeID string) (bool, error) {
	ep, err := repo.DramaEpisode(projectID, episodeID)
	if err != nil {
		return false, err
	}
	shots, err := repo.DramaShots(episodeID)
	if err != nil {
		return false, err
	}
	return dramaRenderStoryForShots(repo, userID, *ep, shots)
}

func dramaRenderStoryForShots(repo *repository.Repository, userID string, ep model.DramaEpisode, shots []model.DramaShot) (bool, error) {
	projectID, episodeID := ep.ProjectID, ep.ID
	markers, err := activeDramaMarkers(repo, projectID, episodeID)
	if err != nil {
		return false, err
	}
	current := production.BuildStoryTimeline(ep, markers)
	// 即使是没有依赖快照的旧片，也不能带着未解决的时序冲突合成或采用候选。
	// 从第一镜起已有明确标注时，未实际使用的集默认冲突不影响这一集的镜头。
	for _, sh := range shots {
		if current.Resolve(sh.Position + 1).Conflicted {
			return false, nil
		}
	}
	deps, err := repo.DramaRenderStoryDependencies(userID, projectID, episodeID)
	if err != nil || len(deps) == 0 {
		return err == nil, err
	}
	ids := make([]string, 0, len(deps))
	for _, d := range deps {
		ids = append(ids, d.FactID)
	}
	slices.Sort(ids)
	rows, err := repo.DramaStoryFactsByIDs(projectID, slices.Compact(ids))
	if err != nil {
		return false, err
	}
	src, err := readStorySources(repo, projectID, rows, false)
	if err != nil {
		return false, err
	}
	now := make(map[string]model.DramaStoryFact, len(rows))
	for _, f := range rows {
		now[f.ID] = f
	}
	prior := make(map[string][]model.DramaStoryFact)
	for _, d := range deps {
		f, found := now[d.FactID]
		if !found || f.Revision != d.InputRevision {
			if json.Unmarshal([]byte(d.PayloadJSON), &f) != nil || f.ID != d.FactID || f.Revision != d.InputRevision || f.Predicate != "timeline" || f.Status != "confirmed" {
				return false, nil
			}
			f.ProjectID = projectID
		}
		if f.Predicate == "timeline" && f.EpisodeID == episodeID {
			prior[d.SegmentID] = append(prior[d.SegmentID], f)
		} else if !found || src.view(f).SourceStale {
			return false, nil
		}
	}
	if len(prior) != 0 {
		segments, err := repo.DramaSegments(ep.ID)
		if err != nil {
			return false, err
		}
		groups := dramaShotsBySegment(shots)
		for _, seg := range segments {
			if len(prior[seg.ID]) == 0 {
				continue
			}
			used := production.BuildStoryTimeline(ep, prior[seg.ID])
			for _, sh := range groups[seg.SegmentIndex] {
				n := sh.Position + 1
				if !sameDramaStoryTime(used.Resolve(n), current.Resolve(n)) {
					return false, nil
				}
			}
		}
	}
	return true, nil
}
