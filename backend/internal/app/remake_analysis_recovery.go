package app

import (
	"errors"
	"regexp"
	"strings"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
)

var remakeAnalysisOperationPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

// 网页分析不隶属于项目。与配音任务一样，依靠任务主键和预占事务保证并发提交只入账一次。
func remakeAnalysisTaskID(userID, operationID string) (string, error) {
	if _, team := model.TeamIDFromContentKey(userID); team || strings.TrimSpace(userID) == "" || !remakeAnalysisOperationPattern.MatchString(operationID) {
		return "", BadAuthRequest("请在原个人工作区核对复刻分析操作编号")
	}
	return creationHash([]string{"remake-analysis", userID, operationID})[:32], nil
}

func (s *Service) RemakeAnalysisOperation(userID, operationID string) (*TaskDetail, error) {
	id, err := remakeAnalysisTaskID(userID, operationID)
	if err != nil {
		return nil, err
	}
	task, err := s.Task(userID, id)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if task.Type != "canvas_text" || task.ProjectID != "" || task.SubmissionHash == "" || task.ApprovalID != "" || task.AgentRunID != "" {
		return nil, NewAppError(409, "此任务与复刻分析记录不符，请到任务中心核对")
	}
	return task, nil
}

func (s *Service) existingRemakeAnalysis(userID, operationID, digest string) (*model.Task, error) {
	task, err := s.RemakeAnalysisOperation(userID, operationID)
	if err != nil || task == nil {
		return nil, err
	}
	if task.SubmissionHash != digest {
		return nil, NewAppError(409, "本批复刻分析的素材或参数已改变，请先核对原任务")
	}
	return task.Task, nil
}
