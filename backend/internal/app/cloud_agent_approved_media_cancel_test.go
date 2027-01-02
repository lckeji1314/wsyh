package app

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// 停机时审批后的媒体等待会被取消。此时不能继续回写结果、也不能恢复运行时：
// 否则正在排空的进程会拉起新的 Agent 步骤，并把仍在生成的媒体任务当作失败处理。
// MediaTaskID 必须原样保留，让下次启动的 recoverCloudAgentPiRunners 重新挂上等待。
func TestFinishApprovedCloudAgentMediaStopsWhenWaitIsCancelled(t *testing.T) {
	s, db, a := agentMediaFixture(t)
	s.disablePiRuntime = true
	run, state := agentMediaRun(t, s, a, "request_approval", "approved-media-cancel")
	task := &model.Task{ID: "approved-media-task", UserID: "user", ProjectID: "agent-canvas", Type: "canvas_video",
		Status: model.TaskStatusRunning, CreatedAt: time.Now(), UpdatedAt: time.Now()}
	if err := db.Create(task).Error; err != nil {
		t.Fatal(err)
	}
	state.MediaTaskID = task.ID
	state.TaskIDs = append(state.TaskIDs, task.ID)
	if err := s.repo.MutateCloudAgent("user", run.ID, run.Revision, func(current *model.CloudAgentExecution, _ *repository.Repository) error {
		return cloudAgentSave(current, &state)
	}); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	err := s.finishApprovedCloudAgentMedia(ctx, "user", run.ID, task.ID)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("finishApprovedCloudAgentMedia() error = %v, want context.Canceled", err)
	}
	latest, err := s.repo.CloudAgent("user", run.ID)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := cloudAgentDecode(latest)
	if err != nil {
		t.Fatal(err)
	}
	if decoded.MediaTaskID != task.ID || decoded.PiResumePrompt != "" {
		t.Fatalf("cancelled wait mutated run state: mediaTask=%q resumePrompt=%q", decoded.MediaTaskID, decoded.PiResumePrompt)
	}
}

func TestFinishApprovedCloudAgentMediaHandoffReceipt(t *testing.T) {
	for _, test := range []struct {
		name    string
		legacy  bool
		failed  bool
		sync    bool
		noOwner bool
	}{
		{name: "approved"},
		{name: "approved_failed", failed: true},
		{name: "legacy", legacy: true},
		{name: "legacy_failed", legacy: true, failed: true},
		{name: "synchronous", sync: true},
		{name: "synchronous_unbound", sync: true, noOwner: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			s, db, args := agentMediaFixture(t)
			s.disablePiRuntime = true
			s.closeApprovedCloudAgentMediaWaiters()
			run, state := agentMediaRun(t, s, args, "request_approval", "media-receipt")
			if err := s.advanceCloudAgentTool(run, &state); err != nil {
				t.Fatal(err)
			}
			run, state = agentMediaBatchState(t, s, run.ID)
			if state.Approval == nil {
				t.Fatal("fixture failed to request approval")
			}
			if err := s.DecideCloudAgentApproval("user", run.ID, state.Approval.ID, "approve", ""); err != nil {
				t.Fatal(err)
			}
			run, state = agentMediaBatchState(t, s, run.ID)
			taskID := state.MediaTaskID
			if taskID == "" || state.Generations != 1 {
				t.Fatal("approved operation did not submit exactly one task")
			}
			if test.legacy {
				// Model a historical record without an approval reference only
				// after the normal approval and admission have committed.
				state.Approval = nil
				if err := s.repo.MutateCloudAgent("user", run.ID, run.Revision, func(current *model.CloudAgentExecution, _ *repository.Repository) error {
					return cloudAgentSave(current, &state)
				}); err != nil {
					t.Fatal(err)
				}
				if err := db.Model(&model.Task{}).Where("id = ?", taskID).Update("approval_id", "").Error; err != nil {
					t.Fatal(err)
				}
			}
			update := map[string]any{"status": model.TaskStatusFailed, "error": "生成未完成"}
			if !test.failed {
				if err := db.Create(&model.Resource{ID: "output", UserID: "user", Kind: "video", Status: "ready", MimeType: "video/mp4"}).Error; err != nil {
					t.Fatal(err)
				}
				update = map[string]any{"status": model.TaskStatusSucceeded, "result_json": `{"mode":"video","video":{"storageKey":"resource:output"}}`}
			}
			if err := db.Model(&model.Task{}).Where("id = ?", taskID).Updates(update).Error; err != nil {
				t.Fatal(err)
			}
			before, _ := agentMediaBatchState(t, s, run.ID)
			var err error
			switch {
			case test.noOwner:
				err = s.settleCloudAgentMedia("user", run.ID)
			case test.sync:
				err = s.withAgentRunnerLease(t.Context(), "user", run.ID, func(ctx context.Context) error {
					return s.settleCloudAgentMediaContext(ctx, "user", run.ID)
				})
			default:
				err = s.runCloudAgentHandoff(t.Context(), "user", run.ID, true, func(ctx context.Context) error {
					return s.finishApprovedCloudAgentMedia(ctx, "user", run.ID, taskID)
				})
			}
			if err != nil {
				t.Fatal(err)
			}
			after, state := agentMediaBatchState(t, s, run.ID)
			if after.Revision != before.Revision+1 || state.MediaTaskID != "" || state.Generations != 1 || state.CallIndex != 1 {
				t.Fatalf("receipt and handoff did not commit together: revision=%d -> %d generations=%d", before.Revision, after.Revision, state.Generations)
			}
			if test.sync {
				if state.PiResumePrompt != "" {
					t.Fatal("synchronous tool scheduled another turn")
				}
				return
			}
			prompt := state.PiResumePrompt
			if prompt == "" || strings.Contains(prompt, "用户已批准") == test.legacy || strings.Contains(prompt, "未成功完成") != test.failed {
				t.Fatalf("misleading receipt: %q", prompt)
			}
			var tasks int64
			if err := db.Model(&model.Task{}).Where("type = ?", "canvas_video").Count(&tasks).Error; err != nil || tasks != 1 {
				t.Fatalf("media resubmitted during handoff: count=%d err=%v", tasks, err)
			}
		})
	}
}
