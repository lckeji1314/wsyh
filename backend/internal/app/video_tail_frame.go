package app

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"

	"yingce/backend/internal/model"
)

const videoTailDownloadTimeout = 3 * time.Minute

// DurationMs 仅包含本地探测的实际时长，未知时为 0；HasAudio 未知时为 nil。
type videoTailFacts struct {
	TailResourceID string
	DurationMs     int64
	HasAudio       *bool
}

// inspectVideoTailFrame 只下载一次视频，抽取真实尾帧并探测时长、音轨。
func (s *Service) inspectVideoTailFrame(userID, resourceID string) (videoTailFacts, error) {
	var facts videoTailFacts
	err := s.withVideoResourceFile(userID, resourceID, func(resource *model.Resource, input string) error {
		tail, err := s.saveVideoTailFrame(userID, resource, input)
		if err != nil {
			return err
		}
		facts.TailResourceID = tail
		facts.DurationMs = probeMediaDurationMs(input)
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		if hasAudio, probeErr := probeHasAudioStream(ctx, input); probeErr == nil {
			facts.HasAudio = &hasAudio
		}
		return nil
	})
	return facts, err
}

// withVideoResourceFile 校验资源归属并下载到临时文件；超时会关闭读取流。
func (s *Service) withVideoResourceFile(userID, resourceID string, fn func(resource *model.Resource, input string) error) error {
	resource, body, err := s.OpenResource(userID, resourceID)
	if err != nil {
		return err
	}
	defer body.Close()
	var stalled atomic.Bool
	watchdog := time.AfterFunc(videoTailDownloadTimeout, func() {
		stalled.Store(true)
		_ = body.Close()
	})
	defer watchdog.Stop()
	if !strings.HasPrefix(resource.MimeType, "video/") {
		return errors.New("尾帧来源不是视频")
	}
	dir, err := os.MkdirTemp("", "yingce-video-tail-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	input := filepath.Join(dir, "input.mp4")
	file, err := os.Create(input)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(file, body)
	watchdog.Stop()
	closeErr := file.Close()
	if copyErr != nil {
		if stalled.Load() {
			return fmt.Errorf("读取段视频超时（%d 秒），可稍后点“重新处理”", int(videoTailDownloadTimeout.Seconds()))
		}
		return copyErr
	}
	if closeErr != nil {
		return closeErr
	}
	return fn(resource, input)
}

func (s *Service) saveVideoTailFrame(userID string, resource *model.Resource, input string) (string, error) {
	ffmpegBin, err := renderFfmpegBinary()
	if err != nil {
		return "", fmt.Errorf("抽取尾帧失败：%w", err)
	}
	dir, err := os.MkdirTemp("", "yingce-video-tail-out-")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(dir)
	output := filepath.Join(dir, "tail.png")
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	// 解码到视频结束并覆盖同一输出，避免把倒数一秒的第一帧当成尾帧。
	cmd := exec.CommandContext(ctx, ffmpegBin, "-hide_banner", "-loglevel", "error", "-sseof", "-1", "-i", input, "-an", "-update", "1", "-y", output)
	if out, err := cmd.CombinedOutput(); err != nil {
		detail := strings.TrimSpace(string(out))
		if detail == "" {
			detail = err.Error()
		}
		return "", fmt.Errorf("抽取尾帧失败：%s", clipText(detail, 400))
	}
	image, err := os.Open(output)
	if err != nil {
		return "", err
	}
	defer image.Close()
	info, err := image.Stat()
	if err != nil {
		return "", err
	}
	// 沿用已有资源身份，使抽帧中断后重试仍能复用已上传的尾帧。
	saved, err := s.UploadResourceFile(userID, "tail.png", info.Size(), "image", resource.Width, resource.Height, 0, image, "drama-tail:"+resource.ID)
	if err != nil {
		return "", err
	}
	return saved.ID, nil
}
