package repository

import (
	"errors"
	"testing"
	"time"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"yingce/backend/internal/model"
)

func TestTasksWithWorkbenchKindPaginatesByTimeAndScopedCursor(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.Task{}); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	rows := []model.Task{
		{ID: "a-newest", ProjectID: "project", UserID: "user", Type: "canvas_image", WorkbenchKind: "image", Status: model.TaskStatusQueued, InputJSON: `{}`, CreatedAt: now},
		{ID: "z-tie", ProjectID: "project", UserID: "user", Type: "canvas_image", WorkbenchKind: "image", Status: model.TaskStatusSucceeded, InputJSON: `{}`, CreatedAt: now.Add(-time.Second)},
		{ID: "b-tie", ProjectID: "project", UserID: "user", Type: "canvas_image", WorkbenchKind: "image", Status: model.TaskStatusQueued, InputJSON: `{}`, CreatedAt: now.Add(-time.Second)},
		{ID: "z-oldest", ProjectID: "project", UserID: "user", Type: "canvas_image", WorkbenchKind: "image", Status: model.TaskStatusQueued, InputJSON: `{}`, CreatedAt: now.Add(-2 * time.Second)},
		{ID: "foreign-user", ProjectID: "project", UserID: "other", Type: "canvas_image", WorkbenchKind: "image", InputJSON: `{}`, CreatedAt: now},
		{ID: "foreign-project", ProjectID: "other", UserID: "user", Type: "canvas_image", WorkbenchKind: "image", InputJSON: `{}`, CreatedAt: now},
		{ID: "foreign-kind", ProjectID: "project", UserID: "user", Type: "canvas_video", WorkbenchKind: "video", InputJSON: `{}`, CreatedAt: now},
	}
	if err := db.Create(&rows).Error; err != nil {
		t.Fatal(err)
	}
	repo := New(db)
	first, err := repo.TasksWithWorkbenchKind("user", 2, "project", false, "image", "")
	if err != nil || len(first) != 2 || first[0].ID != "a-newest" || first[1].ID != "z-tie" {
		t.Fatalf("first page = %+v, %v", first, err)
	}
	second, err := repo.TasksWithWorkbenchKind("user", 2, "project", false, "image", first[1].ID)
	if err != nil || len(second) != 2 || second[0].ID != "b-tie" || second[1].ID != "z-oldest" {
		t.Fatalf("second page = %+v, %v", second, err)
	}
	last, err := repo.TasksWithWorkbenchKind("user", 2, "project", false, "image", second[1].ID)
	if err != nil || len(last) != 0 {
		t.Fatalf("end page = %+v, %v", last, err)
	}
	active, err := repo.TasksWithWorkbenchKind("user", 2, "project", true, "image", first[1].ID)
	if err != nil || len(active) != 2 {
		t.Fatalf("completed cursor cannot anchor active page: %+v, %v", active, err)
	}
	for _, cursor := range []string{"foreign-user", "foreign-project", "foreign-kind", "missing"} {
		if _, err := repo.TasksWithWorkbenchKind("user", 2, "project", false, "image", cursor); !errors.Is(err, gorm.ErrRecordNotFound) {
			t.Fatalf("invalid cursor %s: %v", cursor, err)
		}
	}
}

func TestTasksWithWorkbenchKindRequiresMatchingTaskType(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.Task{}); err != nil {
		t.Fatal(err)
	}

	legacyImage := `{"metadata":{"source":"workbench","workbenchKind":"image"}}`
	legacyVideo := `{"metadata":{"source":"workbench","workbenchKind":"video"}}`
	createdAt := time.Now()
	tasks := []model.Task{
		{ID: "image-column", UserID: "user", Type: "canvas_image", WorkbenchKind: "image", InputJSON: `{}`, CreatedAt: createdAt},
		{ID: "image-legacy", UserID: "user", Type: "canvas_image", InputJSON: legacyImage, CreatedAt: createdAt.Add(time.Second)},
		{ID: "video-column", UserID: "user", Type: "canvas_video", WorkbenchKind: "video", InputJSON: `{}`, CreatedAt: createdAt.Add(2 * time.Second)},
		{ID: "video-legacy", UserID: "user", Type: "canvas_video", InputJSON: legacyVideo, CreatedAt: createdAt.Add(3 * time.Second)},
		{ID: "wrong-column-kind", UserID: "user", Type: "canvas_video", WorkbenchKind: "image", InputJSON: `{}`, CreatedAt: createdAt.Add(4 * time.Second)},
		{ID: "wrong-legacy-type", UserID: "user", Type: "canvas_video", InputJSON: legacyImage, CreatedAt: createdAt.Add(5 * time.Second)},
		{ID: "wrong-source", UserID: "user", Type: "canvas_image", InputJSON: `{"metadata":{"source":"canvas","workbenchKind":"image"}}`, CreatedAt: createdAt.Add(6 * time.Second)},
		{ID: "other-user", UserID: "other", Type: "canvas_image", InputJSON: legacyImage, CreatedAt: createdAt.Add(7 * time.Second)},
	}
	if err := db.Create(&tasks).Error; err != nil {
		t.Fatal(err)
	}

	repo := New(db)
	for _, tc := range []struct {
		kind string
		want map[string]bool
	}{
		{kind: "image", want: map[string]bool{"image-column": true, "image-legacy": true}},
		{kind: "video", want: map[string]bool{"video-column": true, "video-legacy": true}},
	} {
		got, err := repo.TasksWithWorkbenchKind("user", 50, "", false, tc.kind, "")
		if err != nil {
			t.Fatalf("list %s tasks: %v", tc.kind, err)
		}
		if len(got) != len(tc.want) {
			t.Fatalf("%s task IDs = %#v, want %d tasks", tc.kind, got, len(tc.want))
		}
		for _, task := range got {
			if !tc.want[task.ID] {
				t.Errorf("%s list included unexpected task %q (type=%q kind=%q)", tc.kind, task.ID, task.Type, task.WorkbenchKind)
			}
			delete(tc.want, task.ID)
		}
		if len(tc.want) != 0 {
			t.Errorf("%s list omitted expected task IDs: %#v", tc.kind, tc.want)
		}
	}
}
