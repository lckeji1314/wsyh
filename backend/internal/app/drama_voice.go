package app

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"

	"yingce/backend/internal/model"

	"gorm.io/gorm"
)

// 操作号在发起配音前已保存到本机。任务主键由服务端按用户和作品派生，
// 创建回包丢失时可直接找回；并发提交也只允许一个任务和一笔预占入库。
func dramaVoiceTaskID(userID, projectID, operationID string) (string, error) {
	return voiceTaskID("drama-voice", userID, projectID, operationID)
}

func voiceTaskID(scope, userID, projectID, operationID string) (string, error) {
	if userID == "" || projectID == "" || len(operationID) > 128 || strings.TrimSpace(operationID) == "" {
		return "", BadAuthRequest("请提供作品及配音操作编号")
	}
	key, err := json.Marshal([]string{scope, userID, projectID, operationID})
	if err != nil {
		return "", err
	}
	digest := sha256.Sum256(key)
	return hex.EncodeToString(digest[:16]), nil
}

func (s *Service) DramaVoiceTask(userID, projectID, operationID string) (map[string]string, error) {
	id, err := dramaVoiceTaskID(userID, projectID, operationID)
	if err != nil {
		return nil, err
	}
	if _, _, err := s.dramaForUser(userID, projectID); err != nil {
		return nil, err
	}
	task, err := s.repo.TaskForUser(userID, id)
	if err != nil {
		return nil, dramaLookupError(err)
	}
	if task.ProjectID != projectID || task.Type != "canvas_audio" {
		return nil, NotFound("配音任务不存在")
	}
	return map[string]string{"taskId": task.ID}, nil
}

func (s *Service) existingVoiceTask(userID, projectID, id, digest string) (*model.Task, error) {
	task, err := s.repo.TaskForUser(userID, id)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if task.ProjectID != projectID || task.Type != "canvas_audio" || task.SubmissionHash != digest {
		return nil, NewAppError(409, "同一配音操作不能修改台词或生成参数，请先取回原任务")
	}
	return taskForOutput(*task), nil
}
