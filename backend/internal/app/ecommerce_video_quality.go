package app

import (
	"encoding/json"
	"errors"
	"time"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// Script is a review target, never a substitute for what is visible or audible in the clip.
type EcommerceVideoQualityScript struct {
	Goal  string `json:"goal,omitempty"`
	Shots []struct {
		Goal        string `json:"goal,omitempty"`
		Description string `json:"description,omitempty"`
		Voiceover   string `json:"voiceover,omitempty"`
	} `json:"shots"`
}

type EcommerceVideoQualityRequest struct {
	ProjectRevision       int64                        `json:"projectRevision"`
	RoundID               string                       `json:"roundId"`
	PolicyVersion         string                       `json:"policyVersion"`
	ResourceID            string                       `json:"resourceId"`
	SkuID                 string                       `json:"skuId,omitempty"`
	TaskID                string                       `json:"taskId,omitempty"`
	OutputIndex           int                          `json:"outputIndex,omitempty"`
	Request               CreateTaskRequest            `json:"request"`
	Script                *EcommerceVideoQualityScript `json:"script,omitempty"`
	QuoteKey              string                       `json:"quoteKey,omitempty"`
	MaxChargeMicrocredits *int64                       `json:"maxChargeMicrocredits,omitempty"`
	ReviewID              string                       `json:"reviewId,omitempty"`
}

type EcommerceVideoQualityView struct {
	ReviewID           string     `json:"reviewId,omitempty"`
	TaskID             string     `json:"taskId,omitempty"`
	Status             string     `json:"status"`
	Message            string     `json:"message,omitempty"`
	QuoteKey           string     `json:"quoteKey,omitempty"`
	ExpiresAt          *time.Time `json:"expiresAt,omitempty"`
	AmountMicrocredits *int64     `json:"amountMicrocredits,omitempty"`
	ActualMicrocredits *int64     `json:"actualMicrocredits,omitempty"`
	BillingMode        string     `json:"billingMode,omitempty"`
	Quantity           int64      `json:"quantity,omitempty"`
	Estimated          bool       `json:"estimated"`
	ReviewedAt         int64      `json:"reviewedAt,omitempty"`
	ReportText         string     `json:"reportText"`
}

type videoQualityInspection struct {
	key         model.EcommerceVideoQualityReview
	revision    int64
	task        CreateTaskRequest
	row         *model.EcommerceVideoQualityReview
	unavailable string
}

func (v *videoQualityInspection) load(repo *repository.Repository) (*model.EcommerceVideoQualityReview, error) {
	return repo.EcommerceVideoQualityLookup(v.key.UserID, v.key.ProjectID, v.key.Fingerprint)
}

func (v *videoQualityInspection) mutate(repo *repository.Repository, fn func(*repository.Repository, *model.EcommerceVideoQualityReview) error) error {
	err := repo.WithEcommerceVideoQualitySource(v.key.UserID, v.key.ProjectID, v.revision, v.key.RoundID, func(tx *repository.Repository) error {
		row, err := v.load(tx)
		if err != nil {
			return err
		}
		return fn(tx, row)
	})
	if errors.Is(err, repository.ErrEcommerceRoundConflict) {
		return creationConflict("成片或商品版本已更新，请重新核对")
	}
	return creationError(err)
}

func (s *Service) EcommerceVideoQualityStatus(userID, projectID string, req EcommerceVideoQualityRequest) (*EcommerceVideoQualityView, error) {
	v, err := s.videoQualitySnapshot(userID, projectID, req)
	if err != nil {
		return nil, err
	}
	return s.videoQualityView(v)
}

func videoQualityTask(repo *repository.Repository, row *model.EcommerceVideoQualityReview) (*model.Task, error) {
	task, err := repo.TaskForUser(row.UserID, row.TaskID)
	if err != nil {
		return nil, wrapEcommerceNotFound(err)
	}
	if task.ProjectID != row.ProjectID || !isEcommerceVideoQualityTask(task) || task.SubmissionHash != row.Fingerprint {
		return nil, creationConflict("检查回执与商品视频不匹配")
	}
	return task, nil
}

func (s *Service) videoQualityView(v *videoQualityInspection) (*EcommerceVideoQualityView, error) {
	row := v.row
	if row == nil {
		if v.unavailable != "" {
			return &EcommerceVideoQualityView{Status: "unavailable", Message: v.unavailable}, nil
		}
		return &EcommerceVideoQualityView{Status: "idle"}, nil
	}
	response := &EcommerceVideoQualityView{ReviewID: row.ID, TaskID: row.TaskID, BillingMode: row.BillingMode, Quantity: row.Quantity, Estimated: row.BillingMode == "token", AmountMicrocredits: &row.AmountMicrocredits}
	if row.TaskID == "" {
		if !row.ExpiresAt.After(time.Now()) || row.QuoteKey == "" {
			response.Status, response.Message = "idle", "检查报价已失效，请重新核价"
		} else {
			response.Status, response.QuoteKey, response.ExpiresAt = "quoted", row.QuoteKey, &row.ExpiresAt
		}
		return response, nil
	}
	task, err := videoQualityTask(s.repo, row)
	if err != nil {
		return nil, err
	}
	if task.BillingOrderID != "" {
		order, err := s.repo.BillingOrder(task.BillingOrderID)
		if err != nil {
			return nil, err
		}
		if order.TaskID != task.ID || order.UserID != row.UserID {
			return nil, creationConflict("成片检查费用记录与任务不符")
		}
		if order.Status == model.BillingStatusSettled {
			response.ActualMicrocredits = &order.AmountMicrocredits
		}
		if order.Status == model.BillingStatusRefunded {
			response.ActualMicrocredits = new(int64)
		}
	} else if task.CompletedAt != nil && row.BillingMode == "free" {
		response.ActualMicrocredits = new(int64)
	}
	response.Status = string(task.Status)
	switch task.Status {
	case model.TaskStatusSucceeded:
		var result struct {
			Text string `json:"text"`
		}
		if json.Unmarshal([]byte(task.ResultJSON), &result) == nil {
			response.ReportText = result.Text
		}
		if row.ReviewedAt != nil {
			response.ReviewedAt = row.ReviewedAt.UnixMilli()
		}
	case model.TaskStatusFailed, model.TaskStatusCancelled:
		response.Message = "检查未完成，请先核对原任务和退费情况"
	case model.TaskStatusQueued, model.TaskStatusRunning:
	default:
		response.Status = "running"
		response.Message = "原任务仍在核对中，请勿重复提交"
	}
	return response, nil
}

func (s *Service) DecideEcommerceVideoQuality(userID, projectID string, req EcommerceVideoQualityRequest) (*EcommerceVideoQualityView, error) {
	if req.ReviewID == "" {
		return nil, BadAuthRequest("缺少成片检查记录")
	}
	v, err := s.videoQualitySnapshot(userID, projectID, req)
	if err != nil {
		return nil, err
	}
	if v.row == nil || v.row.ID != req.ReviewID || v.row.TaskID == "" {
		return nil, creationConflict("成片检查已变化，请重新读取")
	}
	err = v.mutate(s.repo, func(tx *repository.Repository, current *model.EcommerceVideoQualityReview) error {
		if current == nil || current.ID != req.ReviewID || current.TaskID != v.row.TaskID {
			return repository.ErrEcommerceRoundConflict
		}
		task, err := videoQualityTask(tx, current)
		if err != nil {
			return err
		}
		if task.Status != model.TaskStatusSucceeded {
			return BadAuthRequest("请在成片检查完成后核对")
		}
		if current.ReviewedAt != nil {
			v.row = current
			return nil
		}
		now := time.Now().UTC()
		next := *current
		next.ReviewedAt = &now
		if err := tx.UpdateEcommerceVideoQualityReview(current, &next); err != nil {
			return err
		}
		v.row = &next
		return nil
	})
	if err != nil {
		return nil, err
	}
	return s.videoQualityView(v)
}
