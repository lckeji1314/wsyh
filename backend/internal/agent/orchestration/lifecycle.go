// Package orchestration stores one level of delegated work in the parent
// Agent checkpoint. A child never carries credentials or grants.
package orchestration

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	MaxChildren    = 40
	MaxRunning     = 2
	childPrefix    = "sub_"
	maxResultRunes = 2000
)

// Child identifies the logical delegation separately from its billable model
// task. ApprovalID is a reference to the parent's decision, not a grant.
type Child struct {
	ID                   string `json:"id"`
	ParentRunID          string `json:"parentRunId"`
	UserID               string `json:"userId"`
	TaskID               string `json:"taskId,omitempty"`
	StepID               string `json:"stepId"`
	Role                 string `json:"role"`
	Title                string `json:"title"`
	Status               string `json:"status"`
	Result               string `json:"result,omitempty"`
	ApprovalID           string `json:"approvalId,omitempty"`
	PlanRevision         int    `json:"planRevision"`
	InputTokens          int64  `json:"inputTokens"`
	OutputTokens         int64  `json:"outputTokens"`
	UsageKnown           bool   `json:"usageKnown"`
	ReservedMicrocredits int64  `json:"reservedMicrocredits"`
	MaxOutputTokens      int    `json:"maxOutputTokens"`
}

func validID(s string, limit int) bool {
	return s != "" && s == strings.TrimSpace(s) && utf8.ValidString(s) && utf8.RuneCountInString(s) <= limit && strings.IndexFunc(s, unicode.IsControl) < 0
}

// NewChild is deterministic for CAS retries. A running child must be assigned
// its actual task ID in the parent's admission transaction before saving.
func NewChild(userID, runID, stepID, role, title string, revision int) (Child, error) {
	if !validID(userID, 80) || !validID(runID, 80) || strings.HasPrefix(runID, childPrefix) || !validID(stepID, 64) || revision <= 0 {
		return Child{}, errors.New("子智能体的父级、步骤或计划版本无效")
	}
	if !validID(role, 40) || strings.TrimSpace(title) == "" || !utf8.ValidString(title) || utf8.RuneCountInString(title) > 240 {
		return Child{}, errors.New("子智能体的职责或任务标题无效")
	}
	sum := sha256.Sum256([]byte(userID + "\x00" + runID + "\x00" + strconv.Itoa(revision) + "\x00" + stepID))
	return Child{ID: childPrefix + hex.EncodeToString(sum[:16]), ParentRunID: runID, UserID: userID, StepID: stepID, Role: role, Title: title, PlanRevision: revision, Status: "running"}, nil
}

func validOutcome(status, result string) bool {
	if !utf8.ValidString(result) || utf8.RuneCountInString(result) > maxResultRunes {
		return false
	}
	switch status {
	case "succeeded":
		return strings.TrimSpace(result) != ""
	case "failed", "cancelled":
		return true
	default:
		return false
	}
}

// Finish allows an identical replay and refuses to replace a terminal fact.
func (c *Child) Finish(status, result string) error {
	if c == nil || !validOutcome(status, result) || (status == "succeeded" && !validID(c.TaskID, 80)) {
		return errors.New("子智能体结果无效")
	}
	if c.Status == status && c.Result == result {
		return nil
	}
	if c.Status != "running" {
		return errors.New("子智能体已结束，不可重复结算")
	}
	c.Status, c.Result = status, result
	return nil
}

func (c Child) validate(userID, runID string) error {
	want, err := NewChild(userID, runID, c.StepID, c.Role, c.Title, c.PlanRevision)
	if err != nil || c.UserID != userID || c.ParentRunID != runID || c.ID != want.ID {
		return errors.New("子智能体身份与父运行不匹配")
	}
	if c.ApprovalID != "" && !validID(c.ApprovalID, 200) {
		return errors.New("子智能体审批关联无效")
	}
	if c.InputTokens < 0 || c.OutputTokens < 0 || c.ReservedMicrocredits < 0 || c.MaxOutputTokens < 0 {
		return errors.New("子智能体用量或预算无效")
	}
	if c.Status == "running" {
		if c.Result != "" {
			return errors.New("运行中的子智能体不能携带结果")
		}
	} else if !validOutcome(c.Status, c.Result) {
		return errors.New("子智能体状态或结果无效")
	}
	if c.TaskID != "" || c.Status == "running" || c.Status == "succeeded" {
		if !validID(c.TaskID, 80) || c.TaskID == runID {
			return errors.New("子智能体模型任务标识无效")
		}
	}
	return nil
}

// Validate checks the bounded checkpoint on admission and recovery. The caller
// must also verify assigned task ownership against the user's task repository.
func Validate(children []Child, userID, runID string) error {
	if len(children) > MaxChildren {
		return errors.New("子智能体历史超出上限")
	}
	ids := make(map[string]bool, len(children))
	tasks := make(map[string]bool, len(children))
	running := 0
	for _, c := range children {
		if err := c.validate(userID, runID); err != nil {
			return err
		}
		if ids[c.ID] || (c.TaskID != "" && tasks[c.TaskID]) {
			return errors.New("子智能体或模型任务重复")
		}
		ids[c.ID] = true
		tasks[c.TaskID] = true
		if c.Status == "running" {
			running++
		}
	}
	if running > MaxRunning {
		return errors.New("同一父运行最多同时执行两个子智能体")
	}
	return nil
}
