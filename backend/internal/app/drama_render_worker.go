package app

import (
	"context"
	"fmt"
	"os"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// 同一服务进程最多执行一个短剧后台成片。等待期间公共 worker 继续续租，
// 取消时立即退出，不会启动第二个编码器。
var dramaRenderSlots = make(chan struct{}, 1)

// 一个短剧合成任务只对应一个不可变的输出。前缀与客户端上传使用的纯十六进制键分离。
// 补片合成没有 SubmissionHash，需同时绑定实际时间线。续租和重领不改变这个键。
func dramaRenderOutputKey(task *model.Task) *string {
	if task.Operation == agentRenderOperation {
		key := "pd:" + creationHash([]string{task.UserID, task.ProjectID, task.ID, task.RequestID, task.ApprovalID, task.SubmissionHash, task.InputJSON})[:60]
		return &key
	}
	if task.Operation != dramaRenderOperation && task.Operation != dramaRetakeRenderOperation {
		return nil
	}
	key := "dr:" + dramaDigest([]string{task.UserID, task.ProjectID, task.ID, task.Operation, task.RequestID, task.SubmissionHash, task.InputJSON})[:60]
	return &key
}

// 资源写入与任务完成分属两个事务。恢复时保留尚未登记的成片，重新核对实际文件，
// 不把待写、已失效或来源不匹配的记录当作命中，也不因读取失败重复上传。
func (s *Service) storedDramaRender(ctx context.Context, task *model.Task, plan renderPlan, key *string) (*model.Resource, error) {
	r, err := s.resourceForUploadKey(task.UserID, key)
	if err != nil || r == nil {
		return nil, err
	}
	width, height := plan.size()
	if r.ID == "" || r.UserID != task.UserID || r.Status != model.ResourceStatusReady ||
		r.Kind != "video" || r.MimeType != "video/mp4" || r.Size <= 0 ||
		r.Width != width || r.Height != height || r.DurationMs != planDurationMs(plan) {
		return nil, BadAuthRequest("原合成资源尚未就绪或规格已变化，未重复写入")
	}
	err = s.withDramaVideoFile(task.UserID, r.ID, func(current *model.Resource, path string) error {
		if current.UploadKey == nil || *current.UploadKey != *key || current.ObjectID != r.ObjectID || current.Size != r.Size {
			return BadAuthRequest("原合成资源已变化，请核对后再试")
		}
		stat, err := os.Stat(path)
		if err != nil {
			return err
		}
		if stat.Size() != r.Size {
			return BadAuthRequest("原合成视频大小不匹配")
		}
		info, err := probeMediaFile(ctx, path)
		if err != nil {
			return err
		}
		if info.Width != width || info.Height != height || info.DurationMs <= 0 || mediaProbeTag(info.Tags, "AIGC") != renderAIGCJSON(plan) {
			return BadAuthRequest("原合成视频与当前任务的画幅或来源标识不匹配")
		}
		if task.Operation == agentRenderOperation {
			if info.DurationMs < r.DurationMs-100 || info.DurationMs > r.DurationMs+100 {
				return renderProductionChanged()
			}
			hasAudio, audioErr := probeHasAudioStream(ctx, path)
			if audioErr != nil || !hasAudio {
				return BadAuthRequest("原合成视频音轨无法核对")
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return r, nil
}

// 旧素材没有实测时长时，仅用请求秒数预排。落盘后再次检查，防止时间线的
// 末帧补足策略把缺失视频静默填成冻结帧，或把整段字幕推离有效画面。
func checkDramaRenderTiming(ctx context.Context, plan renderPlan) error {
	for i, seg := range plan.Segments {
		if seg.Source == nil || seg.Kind != "video" {
			return fmt.Errorf("第 %d 段缺少可用原片", i+1)
		}
		if seg.Clip.SourceDurationMs > 0 {
			continue
		}
		info, err := probeMediaFile(ctx, seg.Source.Path)
		if err != nil || info.DurationMs <= 0 || info.DurationMs+1000/renderFPS < seg.DurationMs {
			return fmt.Errorf("第 %d 段实际时长无法满足时间线，请核对原片后重新合成", i+1)
		}
	}
	return nil
}

func limitDramaRenderThreads(args []string) []string {
	if len(args) == 0 {
		return nil
	}
	out := []string{"-filter_complex_threads", "2"}
	for _, arg := range args[:len(args)-1] {
		if arg == "-i" {
			out = append(out, "-threads", "1")
		}
		out = append(out, arg)
	}
	return append(out, "-threads:v", "2", args[len(args)-1])
}

// 注册历史版本与公共任务成功同事务提交。迟到的渲染只能进入版本库，
// 当前成片指针只允许在用户检查候选并显式采用后移动。
func dramaRenderRegistration(task *model.Task, result timelineRenderResult) func(*repository.Repository) error {
	key := dramaRenderOutputKey(task)
	if key == nil {
		return nil
	}
	return func(repo *repository.Repository) error {
		resource, err := repo.ResourceByUploadKey(task.UserID, *key)
		if err != nil {
			return err
		}
		if resource.ID != result.ResourceID || resource.Status != model.ResourceStatusReady ||
			resource.Size != result.Size || resource.DurationMs != result.DurationMs || resource.Kind != "video" || resource.MimeType != "video/mp4" {
			return repository.ErrTaskStateConflict
		}
		if task.Operation == agentRenderOperation {
			// The task receipt is the candidate. A second, separately approved
			// command may move the production's selected output pointer.
			return nil
		}
		if task.Operation == dramaRetakeRenderOperation {
			return nil // 采用补片时才登记段视频版本。
		}
		state, err := repo.DramaRenderState(task.UserID, task.ProjectID, task.RequestID)
		if err != nil {
			return err
		}
		if state.TaskID != task.ID || state.InputDigest != task.SubmissionHash || task.Type != model.TaskTypeTimelineRender || task.Provider != "local" || task.BillingOrderID != "" {
			return repository.ErrTaskStateConflict
		}
		return repo.CreateDramaTake(&model.DramaTake{
			ID: newID(), ProjectID: state.ProjectID, OwnerID: state.EpisodeID, Kind: "final",
			ResourceID: result.ResourceID, TaskID: task.ID, DurationMs: result.DurationMs, CreatedAt: time.Now(),
		})
	}
}
