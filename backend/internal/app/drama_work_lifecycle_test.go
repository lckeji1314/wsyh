package app

import (
	"errors"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"

	"gorm.io/gorm"
)

func newDramaWorkFixture(t *testing.T) (*Service, *gorm.DB) {
	t.Helper()
	svc, db := newTimelineTaskTestService(t)
	for _, row := range []any{
		&model.Project{ID: "drama", UserID: "owner", Type: "short-drama", Name: "审片", Status: model.ProjectStatusActive},
		&model.DramaProduction{ProjectID: "drama", UserID: "owner", PlanDone: true, Status: model.DramaStatusPaused},
		&model.DramaEpisode{ID: "first", ProjectID: "drama", Number: 1},
		&model.DramaEpisode{ID: "second", ProjectID: "drama", Number: 2},
		&model.DramaDependencySnapshot{ID: "link", UserID: "owner", ProjectID: "drama", EpisodeID: "second", TaskID: "video", ResourceID: "ref"},
		&model.DramaPreflightReview{ID: "review", UserID: "owner", ProjectID: "drama", EpisodeID: "second"},
		&model.DramaQualityReport{ID: "qc", UserID: "owner", ProjectID: "drama", EpisodeID: "second", ResourceID: "proof"},
		&model.DramaVoiceBatchLine{ID: "voice", UserID: "owner", ProjectID: "drama", EpisodeID: "second", SampleResourceID: "sample", ResourceID: "speech", Status: "succeeded"},
		&model.DramaRetake{ID: "retake", UserID: "owner", ProjectID: "drama", EpisodeID: "second", SourceResourceID: "original", PatchResourceID: "patch", ResourceID: "candidate", Status: "ready"},
		&model.DramaRenderState{UserID: "owner", ProjectID: "drama", EpisodeID: "second", TaskID: "render"},
		&model.DramaStoryFact{ID: "fact", ProjectID: "drama", EpisodeID: "second"},
		&model.DramaStoryFactVersion{ProjectID: "drama", FactID: "fact", Revision: 1, PayloadJSON: "{}"},
		&model.Resource{ID: "proof", UserID: "owner", ObjectKey: "proof.mp4"},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatalf("seed %T: %v", row, err)
		}
	}
	return svc, db
}

func TestDramaWorkResourcesAndDeletionScope(t *testing.T) {
	svc, db := newDramaWorkFixture(t)
	resources := []string{"ref", "proof", "sample", "speech", "original", "patch", "candidate"}
	refs, err := svc.repo.DramaResourceReferences("owner", resources)
	if err != nil || len(refs) != len(resources) {
		t.Fatalf("production links = %+v, %v", refs, err)
	}
	for _, id := range resources {
		if ok, err := svc.repo.HasDramaHistoryReferences([]string{id}); err != nil || !ok {
			t.Fatalf("unprotected %s: %v", id, err)
		}
	}
	if refs, err := svc.repo.DramaResourceReferences("other", resources); err != nil || len(refs) != 0 {
		t.Fatalf("cross-user references = %+v, %v", refs, err)
	}
	alias := &model.Resource{ID: "alias", ObjectKey: "proof.mp4"}
	if ok, err := svc.repo.DramaHistoryReferencesObject(alias); err != nil || !ok {
		t.Fatalf("shared object unprotected: %v", err)
	}
	if err := svc.repo.DeleteDramaEpisode("drama", "second", nil, false); !errors.Is(err, repository.ErrDramaEpisodeConfirmRequired) {
		t.Fatalf("missing video confirmation: %v", err)
	}
	if err := db.Create(&model.DramaPreflightReview{ID: "keep", ProjectID: "drama", EpisodeID: "first", UserID: "owner"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := svc.repo.DeleteDramaEpisode("drama", "second", nil, true); err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{&model.DramaVoiceBatchLine{}, &model.DramaRetake{}, &model.DramaDependencySnapshot{}, &model.DramaQualityReport{}, &model.DramaRenderState{}, &model.DramaPreflightReview{}} {
		var count int64
		if err := db.Model(row).Where("episode_id = ?", "second").Count(&count).Error; err != nil || count != 0 {
			t.Fatalf("episode cleanup %T = %d, %v", row, count, err)
		}
	}
	if protected, err := svc.repo.DramaHistoryReferencesObject(alias); err != nil || protected {
		t.Fatalf("obsolete object reference remained: %v", err)
	}
	for _, row := range []any{&model.DramaStoryFact{}, &model.DramaStoryFactVersion{}, &model.DramaPreflightReview{}, &model.Resource{}} {
		var count int64
		if err := db.Model(row).Count(&count).Error; err != nil || count != 1 {
			t.Fatalf("lost retained record %T: %d, %v", row, count, err)
		}
	}
	// 通用项目入口必须同样清理制作数据，不直接删除媒体对象。
	if err := db.Model(&model.Project{}).Where("id = ?", "drama").Update("type", "custom").Error; err != nil {
		t.Fatal(err)
	}
	if err := svc.DeleteProject("owner", "drama"); err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{&model.DramaStoryFact{}, &model.DramaStoryFactVersion{}, &model.DramaPreflightReview{}, &model.DramaProduction{}} {
		var count int64
		if err := db.Model(row).Count(&count).Error; err != nil || count != 0 {
			t.Fatalf("project cleanup %T = %d, %v", row, count, err)
		}
	}
	if err := db.First(&model.Resource{}, "id = ?", "proof").Error; err != nil {
		t.Fatalf("asset must survive project deletion: %v", err)
	}
}

func TestDramaWorkBlocksDeletionUntilSettled(t *testing.T) {
	svc, db := newDramaWorkFixture(t)
	check := func() {
		t.Helper()
		if err := svc.repo.DeleteDramaEpisode("drama", "second", nil, true); !errors.Is(err, repository.ErrDramaEpisodeBusy) {
			t.Fatalf("expected busy episode, got %v", err)
		}
		if err := svc.repo.DeleteProject("owner", "drama", nil); !errors.Is(err, repository.ErrProjectHasActiveTasks) {
			t.Fatalf("expected busy project, got %v", err)
		}
	}
	if err := db.Model(&model.DramaVoiceBatchLine{}).Where("id = ?", "voice").Update("status", "pending").Error; err != nil {
		t.Fatal(err)
	}
	check()
	if err := db.Model(&model.DramaVoiceBatchLine{}).Where("id = ?", "voice").Update("status", "cancelled").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.DramaRetake{}).Where("id = ?", "retake").Update("status", "rendering").Error; err != nil {
		t.Fatal(err)
	}
	check()
	if err := db.Model(&model.DramaRetake{}).Where("id = ?", "retake").Update("status", "failed").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.Task{ID: "render", ProjectID: "drama", UserID: "owner", Status: model.TaskStatusRunning, Type: model.TaskTypeTimelineRender}).Error; err != nil {
		t.Fatal(err)
	}
	check()
	if err := db.Model(&model.Task{}).Where("id = ?", "render").Update("status", model.TaskStatusCancelled).Error; err != nil {
		t.Fatal(err)
	}
	if err := svc.DeleteDrama("owner", "drama"); err != nil {
		t.Fatal(err)
	}
	if ok, err := svc.repo.HasDramaHistoryReferences([]string{"proof", "patch", "speech"}); err != nil || ok {
		t.Fatalf("deleted project retained references: %v", err)
	}
}
