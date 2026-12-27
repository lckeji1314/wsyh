package app

import (
	"errors"
	"sync/atomic"
	"testing"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
)

// TestDramaDirectStoryboardDBErrorKeepsEpisodeRetryable 证明分镜导入遇到未分类的数据库错误时
// 不把错误写进 episode.error，下一轮 tick 仍会重新进入导入并成功。
func TestDramaDirectStoryboardDBErrorKeepsEpisodeRetryable(t *testing.T) {
	for _, table := range []string{"project_units", "drama_casts"} {
		t.Run(table, func(t *testing.T) {
			testDramaDirectStoryboardReadError(t, table)
		})
	}
}

func testDramaDirectStoryboardReadError(t *testing.T, table string) {
	t.Helper()
	svc, fake := newDramaTestService(t)
	settings := DramaSettings{Models: fakeDramaModels, MediaMode: DramaMediaManual, ReviewMode: DramaReviewAuto, EpisodeMode: DramaEpisodeModeChapter, ChaptersPerEpisode: 1}
	settings.Storyboard.SegmentMode, settings.Storyboard.SegmentSeconds = production.SegmentFixed, 5
	const board = "场景\t动作\t时长\t转场\n客运总站\t旅客停下\t2\tcut\n老车站\t两人对望\t2\tcut"
	summary, err := svc.CreateDrama("usr-drama", CreateDramaRequest{Name: "清晨班车", SourceFormat: production.SourceStoryboard, Settings: settings, Start: true, Chapters: []DramaChapterInput{{Title: "相遇", Text: board}}})
	if err != nil || len(summary.Episodes) != 1 {
		t.Fatalf("create storyboard drama: %v", err)
	}
	project := summary.Project.ID
	episodeID := summary.Episodes[0].ID
	// 跳过作品圣经，直接进入分集制作，让本轮 tick 走到分镜导入。
	if err := svc.repo.UpdateDramaProduction(project, map[string]any{"stage": model.DramaStageProduce}); err != nil {
		t.Fatal(err)
	}

	// 首次查询是章节目录或设定预加载，第二次才是导入原文或绑定分镜设定。
	var reads atomic.Int32
	transient := errors.New("audit: database is busy")
	const callback = "audit_m038_storyboard_read"
	if err := fake.db.Callback().Query().After("gorm:query").Register(callback, func(query *gorm.DB) {
		if query.Error != nil || query.Statement.Table != table {
			return
		}
		if reads.Add(1) == 2 {
			query.AddError(transient)
		}
	}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = fake.db.Callback().Query().Remove(callback) })

	production, err := svc.repo.DramaProduction(project)
	if err != nil {
		t.Fatal(err)
	}
	tickErr := svc.tickDrama(production)
	if !errors.Is(tickErr, transient) {
		t.Fatalf("expected the transient storyboard read error, got %v", tickErr)
	}
	held, err := svc.repo.DramaEpisode(project, episodeID)
	if err != nil {
		t.Fatal(err)
	}
	if held.Error != "" {
		t.Fatalf("transient DB error must not be written into episode.error: %q", held.Error)
	}
	if (held.Stage != model.DramaEpisodeQueued && held.Stage != model.DramaEpisodeScript) || held.ShotCount != 0 {
		t.Fatalf("transient DB error must leave the episode at the import step: %+v", held)
	}

	runDramaTicks(t, svc, project, 1)
	retried, err := svc.repo.DramaEpisode(project, episodeID)
	if err != nil {
		t.Fatal(err)
	}
	if retried.Error != "" || retried.Stage != model.DramaEpisodePrompts || retried.ShotCount != 2 {
		t.Fatalf("next tick must re-enter storyboard import and succeed: %+v", retried)
	}
}
