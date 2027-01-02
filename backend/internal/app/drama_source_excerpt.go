package app

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"gorm.io/gorm"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
)

func applyEpisodeSourceWindows(episode *model.DramaEpisode, chapters []model.ProjectUnit) (map[string]production.SourceWindow, error) {
	if strings.TrimSpace(episode.SourceWindowsJSON) == "" {
		return nil, nil
	}
	var windows map[string]production.SourceWindow
	if err := json.Unmarshal([]byte(episode.SourceWindowsJSON), &windows); err != nil {
		return nil, fmt.Errorf("分集取材记录无法读取：%w", err)
	}
	matched := 0
	for index, chapter := range chapters {
		window, ok := windows[chapter.ID]
		if !ok {
			continue
		}
		start, end, err := window.Bounds(chapter.SourceText)
		if err != nil {
			return nil, fmt.Errorf("《%s》的分集取材无效：%w", chapter.Title, err)
		}
		chapters[index].SourceText = chapter.SourceText[start:end]
		matched++
	}
	if matched != len(windows) {
		return nil, fmt.Errorf("分集取材引用的原文章节已不存在或不属于本集")
	}
	return windows, nil
}

func (r *dramaRun) loadEpisodeSources(episode *model.DramaEpisode) ([]production.Chapter, error) {
	chapters, _, err := r.episodeScriptSources(episode)
	return chapters, err
}

func retryInvalidDramaPlan(repo *repository.Repository, row *model.DramaProduction) error {
	if row.PlanDone {
		return nil
	}
	job, err := repo.LatestDramaJob(row.ProjectID, model.DramaJobPlan, "")
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil
	}
	if err != nil || job.Status != model.DramaJobFailed {
		return err
	}
	var payload dramaTextJobPayload
	if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
		return err
	}
	if payload.InvalidOutput == "" || payload.Start != row.PlanCursor {
		return nil
	}
	previousTask := job.TaskID
	job.Status, job.TaskID, job.Error = model.DramaJobQueued, "", ""
	job.StartedAt, job.FinishedAt = nil, nil
	job.Attempt++
	return repo.BindDramaJobTask(job, model.DramaJobFailed, previousTask)
}

// 使用读取实际提示词素材的同一批行生成原文版本，覆盖读取原文与任务建档之间的编辑。
func (r *dramaRun) episodeScriptSources(episode *model.DramaEpisode) ([]production.Chapter, string, error) {
	ids := decodeStringList(episode.ChapterIDsJSON)
	units, err := r.s.repo.DramaChaptersByIDs(r.project.ID, ids)
	if err != nil {
		return nil, "", err
	}
	if len(ids) != len(units) {
		return nil, "", errors.New("分集引用的原文章节已变化，请重新核对取材")
	}
	windows, err := applyEpisodeSourceWindows(episode, units)
	if err != nil {
		return nil, "", err
	}
	chapters := dramaSourceChapters(units)
	for index := range chapters {
		chapters[index].RevisitReason = strings.TrimSpace(windows[chapters[index].ID].RevisitReason)
	}
	return chapters, dramaScriptSourceHash(units), nil
}

func dramaScriptSourceHash(units []model.ProjectUnit) string {
	digest := sha256.New()
	for _, unit := range units {
		fmt.Fprintf(digest, "%q:%d:%d\n", unit.ID, unit.Position, unit.UpdatedAt.UnixNano())
	}
	return fmt.Sprintf("%x", digest.Sum(nil))
}

// 写入正式分镜前再次在事务内锁住本集章节，避免校验通过后才发生编辑。
func checkDramaScriptSource(repo *repository.Repository, episode *model.DramaEpisode, expected string, createdAt time.Time, lock bool) error {
	ids := decodeStringList(episode.ChapterIDsJSON)
	units, err := repo.DramaScriptSourceVersions(episode.ProjectID, ids, lock)
	if err != nil {
		return &dramaSyncDeferred{err: err}
	}
	changed := len(units) != len(ids)
	if expected != "" {
		changed = changed || dramaScriptSourceHash(units) != expected
	} else {
		// 旧任务没有章节版本，沿用原任务时间戳检查。
		for _, unit := range units {
			if unit.UpdatedAt.After(createdAt) {
				changed = true
				break
			}
		}
	}
	if changed {
		return &dramaResultIssue{message: "原文已修改，无法沿用已有分镜，请确认后重新改编本集"}
	}
	return nil
}
