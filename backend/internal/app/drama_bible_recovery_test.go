package app

import (
	"encoding/json"
	"strings"
	"testing"

	"yingce/backend/internal/model"
)

func TestRefreshDramaJobTextModelUpdatesExplicitRewriteModel(t *testing.T) {
	oldChoice := DramaModelChoice{ChannelID: "old-channel", ModelKey: "old-model"}
	newChoice := DramaModelChoice{ChannelID: "new-channel", ModelKey: "new-model"}
	payload, err := json.Marshal(dramaRevisionPayload{Rewrite: &dramaRewriteSteps{Script: &DramaRewriteStep{Model: oldChoice}}})
	if err != nil {
		t.Fatal(err)
	}
	job := model.DramaJob{Kind: model.DramaJobScript, PayloadJSON: string(payload)}
	updated, changed, err := refreshDramaJobTextModel(job, newChoice)
	if err != nil || !changed {
		t.Fatalf("rewrite payload was not refreshed: changed=%v err=%v", changed, err)
	}
	var decoded dramaRevisionPayload
	if err := json.Unmarshal([]byte(updated), &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.Rewrite == nil || decoded.Rewrite.Script == nil || decoded.Rewrite.Script.Model != newChoice || strings.Contains(updated, "old-model") {
		t.Fatalf("stale rewrite model remained: %s", updated)
	}
}

func TestDramaBibleRecoveryReusesOriginalTaskOnRetry(t *testing.T) {
	svc, fake := newDramaTestService(t)
	summary := createTestDramaWithMedia(t, svc, DramaReviewAuto, DramaMediaManual)
	projectID := summary.Project.ID
	raw, err := json.Marshal(map[string]string{"mode": "text", "text": `{"characters":[{"name":"甲","appearance":"白衣","looks":[]}],"name":"乙","appearance":"红衣","looks":[]}],"props":[],"scenes":[]}`})
	if err != nil {
		t.Fatal(err)
	}
	task := model.Task{ID: newID(), UserID: "usr-drama", ProjectID: projectID, Type: "canvas_text", Status: model.TaskStatusSucceeded, ResultJSON: string(raw)}
	job := model.DramaJob{ID: newID(), ProjectID: projectID, Kind: model.DramaJobBible, Status: model.DramaJobFailed, TaskID: task.ID, Error: "作品圣经解析失败"}
	if err := fake.db.Create(&task).Error; err != nil {
		t.Fatal(err)
	}
	if err := fake.db.Create(&job).Error; err != nil {
		t.Fatal(err)
	}
	if err := svc.repo.UpdateDramaProduction(projectID, map[string]any{"status": model.DramaStatusPaused, "pause_reason": job.Error}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RetryFailedDrama("someone", projectID, "all"); err == nil {
		t.Fatal("retry must still enforce project ownership")
	}
	if _, err := svc.RetryFailedDrama("usr-drama", projectID, "all"); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, svc, projectID, 2)
	var saved model.DramaJob
	if err := fake.db.First(&saved, "id = ?", job.ID).Error; err != nil {
		t.Fatal(err)
	}
	if saved.Status != model.DramaJobSucceeded || saved.TaskID != task.ID || fake.byKind["bible"] != 0 {
		t.Fatalf("retry must re-apply the paid result without generating another bible: %+v %v", saved, fake.byKind)
	}
	storedTask, err := svc.repo.Task(task.ID)
	if err != nil || storedTask.ResultJSON != string(raw) {
		t.Fatalf("original task result must remain intact: %v", err)
	}
	casts, err := svc.repo.DramaCasts(projectID)
	if err != nil || len(casts) != 2 || casts[0].Name != "甲" || casts[1].Name != "乙" {
		t.Fatalf("all recovered characters must be persisted: %+v %v", casts, err)
	}
}

func TestDramaBibleRecoveryRegeneratesWhenModelChanged(t *testing.T) {
	svc, fake := newDramaTestService(t)
	summary := createTestDramaWithMedia(t, svc, DramaReviewAuto, DramaMediaManual)
	projectID := summary.Project.ID
	raw, err := json.Marshal(map[string]string{"mode": "text", "text": `{"characters":[{"name":"甲","appearance":"白衣","looks":[]}],"props":[],"scenes":[]}`})
	if err != nil {
		t.Fatal(err)
	}
	task := model.Task{ID: newID(), UserID: "usr-drama", ProjectID: projectID, Type: "canvas_text", Model: "old-text", Status: model.TaskStatusSucceeded, ResultJSON: string(raw)}
	job := model.DramaJob{ID: newID(), ProjectID: projectID, Kind: model.DramaJobBible, Status: model.DramaJobFailed, TaskID: task.ID, Error: "作品圣经解析失败"}
	if err := fake.db.Create(&task).Error; err != nil {
		t.Fatal(err)
	}
	if err := fake.db.Create(&job).Error; err != nil {
		t.Fatal(err)
	}
	if err := svc.repo.UpdateDramaProduction(projectID, map[string]any{"status": model.DramaStatusPaused, "pause_reason": job.Error}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RetryFailedDrama("usr-drama", projectID, "all"); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, svc, projectID, 2)
	var saved model.DramaJob
	if err := fake.db.First(&saved, "id = ?", job.ID).Error; err != nil {
		t.Fatal(err)
	}
	if fake.byKind["bible"] != 1 || saved.Status != model.DramaJobSucceeded || saved.TaskID == task.ID {
		t.Fatalf("model change must submit a fresh bible task: %+v %v", saved, fake.byKind)
	}
	storedTask, err := svc.repo.Task(task.ID)
	if err != nil || storedTask.ResultJSON != string(raw) {
		t.Fatalf("original task result must remain intact: %v", err)
	}
}

func TestDramaTextTaskUsesChoiceAcceptsHistoricalChannelPrefix(t *testing.T) {
	task := &model.Task{Model: "CHANNEL_000015::deepseek-v4.1-flash"}
	choice := DramaModelChoice{ChannelID: "CHANNEL_000015", ModelKey: "deepseek-v4.1-flash"}
	if same, err := dramaTextTaskUsesChoice(task, choice); err != nil || !same {
		t.Fatal("historical channel-prefixed model should match the current channel model choice")
	}
	otherChannel := DramaModelChoice{ChannelID: "CHANNEL_000016", ModelKey: "deepseek-v4.1-flash"}
	if same, err := dramaTextTaskUsesChoice(task, otherChannel); err != nil || same {
		t.Fatal("a channel-prefixed historical model must not match a different channel")
	}
}

func TestDramaBibleRecoveryUsesBoundChannelIdentity(t *testing.T) {
	for _, tc := range []struct {
		name, channel, logical string
		corrupt, regenerate    bool
	}{
		{name: "same channel", channel: "ch"},
		{name: "different channel same model", channel: "old-channel", regenerate: true},
		{name: "logical model changed to direct", logical: "old-logical", regenerate: true},
		{name: "corrupt binding", channel: "ch", corrupt: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc, fake := newDramaTestService(t)
			summary := createTestDramaWithMedia(t, svc, DramaReviewAuto, DramaMediaManual)
			projectID := summary.Project.ID
			binding, err := json.Marshal(taskProtocolBinding{ChannelID: tc.channel, ChannelModelID: "saved-text-model", ProviderID: "chat-completion", Digest: "saved-release", UpstreamModel: "text"})
			if err != nil {
				t.Fatal(err)
			}
			if tc.corrupt {
				binding = []byte("{")
			}
			raw, err := json.Marshal(map[string]string{"mode": "text", "text": `{"characters":[{"name":"甲","appearance":"白衣","looks":[]}],"props":[],"scenes":[]}`})
			if err != nil {
				t.Fatal(err)
			}
			task := model.Task{ID: newID(), UserID: "usr-drama", ProjectID: projectID, Type: "canvas_text", Model: "text", LogicalModelID: tc.logical, ProtocolBindingJSON: string(binding), Status: model.TaskStatusSucceeded, ResultJSON: string(raw)}
			order := model.BillingOrder{ID: newID(), UserID: task.UserID, TaskID: task.ID, Status: model.BillingStatusSettled, AmountMicrocredits: 17, ActualAmountMicrocredits: 17}
			task.BillingOrderID = order.ID
			job := model.DramaJob{ID: newID(), ProjectID: projectID, Kind: model.DramaJobBible, Status: model.DramaJobFailed, TaskID: task.ID, CostMicrocredits: 17, Error: "作品圣经解析失败"}
			recordDramaAttempt(&job, task.ID, string(task.Status), "", 17)
			for _, row := range []any{&task, &order, &job} {
				if err := fake.db.Create(row).Error; err != nil {
					t.Fatal(err)
				}
			}
			if err := svc.repo.UpdateDramaProduction(projectID, map[string]any{"status": model.DramaStatusPaused, "pause_reason": job.Error, "spent_microcredits": 17}); err != nil {
				t.Fatal(err)
			}
			_, retryErr := svc.RetryFailedDrama(task.UserID, projectID, "all")
			if (retryErr != nil) != tc.corrupt {
				t.Fatalf("retry error=%v, corrupt binding=%v", retryErr, tc.corrupt)
			}
			if !tc.corrupt {
				runDramaTicks(t, svc, projectID, 2)
			}
			saved, err := svc.repo.DramaJob(projectID, job.ID)
			if err != nil || !dramaAttemptRecorded(saved, task.ID) {
				t.Fatalf("original paid attempt was lost: %+v %v", saved, err)
			}
			if tc.corrupt {
				if saved.Status != model.DramaJobFailed || saved.TaskID != task.ID || fake.byKind["bible"] != 0 {
					t.Fatalf("corrupt identity changed the original job: %+v %v", saved, fake.byKind)
				}
			} else if saved.Status != model.DramaJobSucceeded || (saved.TaskID != task.ID) != tc.regenerate || fake.byKind["bible"] != map[bool]int{false: 0, true: 1}[tc.regenerate] {
				t.Fatalf("channel identity did not control replay: %+v %v", saved, fake.byKind)
			}
			storedTask, err := svc.repo.Task(task.ID)
			if err != nil || storedTask.ResultJSON != task.ResultJSON || storedTask.ProtocolBindingJSON != task.ProtocolBindingJSON || storedTask.BillingOrderID != order.ID {
				t.Fatalf("original task changed: %+v %v", storedTask, err)
			}
			storedOrder, err := svc.repo.BillingOrder(order.ID)
			if err != nil || storedOrder.Status != model.BillingStatusSettled || storedOrder.AmountMicrocredits != 17 || storedOrder.ActualAmountMicrocredits != 17 || storedOrder.TaskID != task.ID {
				t.Fatalf("original billing changed: %+v %v", storedOrder, err)
			}
		})
	}
}
