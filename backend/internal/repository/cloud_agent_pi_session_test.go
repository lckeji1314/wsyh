package repository

import (
	"errors"
	"testing"
	"time"

	"yingce/backend/internal/model"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
)

func TestCloudAgentPiSessionAppendFencing(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			a, b := agentLifecycleRepositories(t, driver)
			run := model.CloudAgentExecution{ID: "r", UserID: "u", Status: "running", Revision: 5, StateJSON: "{}"}
			if err := a.db.Create(&run).Error; err != nil {
				t.Fatal(err)
			}
			if ok, err := a.ClaimCloudAgentRunner("u", "r", "one", time.Minute); err != nil || !ok {
				t.Fatalf("claim: %v", err)
			}
			active := a.WithContext(WithCloudAgentRunner(t.Context(), "r", "one"))
			first := `{"type":"session","id":"分支","version":3}` + "\n"
			suffix := `{"type":"message","message":{"role":"user","content":"审批 🎬"}}` + "\n"
			row := &model.CloudAgentPiSession{UserID: "u", RunID: "r", SessionJSONL: first}
			if err := active.SaveCloudAgentPiSession(row, 0); err != nil {
				t.Fatal(err)
			}
			before, err := a.AgentStoredBytes("u")
			if err != nil {
				t.Fatal(err)
			}
			if err := active.AppendCloudAgentPiSession("u", "r", 1, int64(len(first)-1), suffix); !errors.Is(err, gorm.ErrRecordNotFound) {
				t.Fatalf("wrong offset: %v", err)
			}
			if err := active.ReleaseCloudAgentRunner("u", "r", "one"); err != nil {
				t.Fatal(err)
			}
			if ok, err := b.ClaimCloudAgentRunner("u", "r", "two", time.Minute); err != nil || !ok {
				t.Fatalf("takeover: %v", err)
			}
			appendTo := func(repo *Repository) error {
				return repo.AppendCloudAgentPiSession("u", "r", 1, int64(len(first)), suffix)
			}
			if err := appendTo(active); !errors.Is(err, ErrCloudAgentRunnerLost) {
				t.Fatalf("late append: %v", err)
			}
			newOwner := b.WithContext(WithCloudAgentRunner(t.Context(), "r", "two"))
			if err := appendTo(newOwner); err != nil {
				t.Fatal(err)
			}
			if err := appendTo(newOwner); !errors.Is(err, gorm.ErrRecordNotFound) {
				t.Fatalf("old revision: %v", err)
			}
			after, err := b.AgentStoredBytes("u")
			if err != nil || after-before != int64(len(suffix)) {
				t.Fatalf("byte quota %d %v", after-before, err)
			}
			stored, err := a.CloudAgentPiSession("u", "r")
			if err != nil || stored.Revision != 2 || stored.SessionJSONL != first+suffix {
				t.Fatalf("bad append: %+v %v", stored, err)
			}
			// A failure in the final accounting step must roll back the append.
			if err := b.Transaction(func(tx *Repository) error {
				if err := tx.db.Model(&model.AgentStorageUsage{}).Where("user_id = ?", "u").Update("stored_bytes", model.DefaultAgentHistoryMB<<20).Error; err != nil {
					return err
				}
				return tx.WithContext(WithCloudAgentRunner(t.Context(), "r", "two")).AppendCloudAgentPiSession("u", "r", 2, int64(len(first+suffix)), suffix)
			}); err == nil {
				t.Fatal("accepted write above storage cap")
			}
			stored, err = b.CloudAgentPiSession("u", "r")
			if err != nil || stored.Revision != 2 || stored.SessionJSONL != first+suffix {
				t.Fatalf("quota rollback lost session: %v", err)
			}
		})
	}
}

func TestCloudAgentPiSessionSnapshotRevision(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:cloud-agent-pi-session-revision?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.Task{}, &model.SystemSetting{}, &model.CloudAgentPiSession{}, &model.AgentStorageUsage{}, &model.CloudAgentExecution{}, &model.CloudAgentEventRecord{}, &model.CloudAgentMessageRecord{}, &model.CloudAgentCanvasMutation{}); err != nil {
		t.Fatal(err)
	}
	repo := New(db)
	session := &model.CloudAgentPiSession{RunID: "run-a", UserID: "user-a", SessionJSONL: "{\"type\":\"session\"}\n", UpdatedAt: time.Now()}
	if err := repo.SaveCloudAgentPiSession(session, 0); err != nil {
		t.Fatal(err)
	}
	if session.Revision != 1 {
		t.Fatalf("create revision = %d, want 1", session.Revision)
	}
	session.SessionJSONL = "{\"type\":\"session\",\"updated\":true}\n"
	if err := repo.SaveCloudAgentPiSession(session, 1); err != nil {
		t.Fatal(err)
	}
	if session.Revision != 2 {
		t.Fatalf("update revision = %d, want 2", session.Revision)
	}
	stale := &model.CloudAgentPiSession{RunID: "run-a", UserID: "user-a", SessionJSONL: "stale"}
	if err := repo.SaveCloudAgentPiSession(stale, 1); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("stale update error = %v, want revision conflict", err)
	}
	stored, err := repo.CloudAgentPiSession("user-a", "run-a")
	if err != nil {
		t.Fatal(err)
	}
	if stored.SessionJSONL != session.SessionJSONL || stored.Revision != 2 {
		t.Fatalf("stale writer changed session: %+v", stored)
	}
	if _, err := repo.CloudAgentPiSession("user-b", "run-a"); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("cross-user lookup error = %v, want not found", err)
	}
	for user, want := range map[string]int64{"user-a": 2, "user-b": 0} {
		if revision, err := repo.CloudAgentPiSessionRevision(user, "run-a"); err != nil || revision != want {
			t.Fatalf("private watermark %s: got=%d want=%d err=%v", user, revision, want, err)
		}
	}
}
