package app

import (
	"errors"
	"strings"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

const dramaPriorityBatchLimit = 100

type DramaPriorityTarget struct {
	JobID     string    `json:"jobId"`
	UpdatedAt time.Time `json:"updatedAt"`
}

type DramaPriorityRequest struct {
	Jobs []DramaPriorityTarget `json:"jobs"`
	Rank string                `json:"rank"`
}

type DramaPriorityItem struct {
	DramaPriorityTarget
	Label string `json:"label"`
	Rank  string `json:"rank"`
	Aged  bool   `json:"aged"`
}

type DramaPriorityPlan struct {
	Items []DramaPriorityItem `json:"items"`
	Total int64               `json:"total"`
}

func dramaPriorityConflict() error {
	return &AppError{Status: 409, Code: 409, Reason: "drama_queue_changed", Message: "队列已变化，请刷新后重新选择排队任务"}
}

func (s *Service) DramaJobPriority(userID, projectID, jobID string) (DramaPriorityPlan, error) {
	var plan DramaPriorityPlan
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return plan, err
	}
	job, err := s.repo.DramaJob(project.ID, jobID)
	if err != nil {
		return plan, dramaLookupError(err)
	}
	if job.Status != model.DramaJobQueued {
		return plan, dramaPriorityConflict()
	}
	peers, total, err := s.repo.QueuedDramaPeers(*job, dramaPriorityBatchLimit-1)
	if err != nil {
		return plan, err
	}
	sortDramaJobsForDispatch(peers)
	plan.Total = total + 1
	now := time.Now()
	for _, row := range append([]model.DramaJob{*job}, peers...) {
		rank := "normal"
		if row.DispatchRank > 0 {
			rank = "priority"
		} else if row.DispatchRank < 0 {
			rank = "idle"
		}
		plan.Items = append(plan.Items, DramaPriorityItem{
			DramaPriorityTarget: DramaPriorityTarget{JobID: row.ID, UpdatedAt: row.UpdatedAt},
			Label:               row.Label, Rank: rank, Aged: dramaDispatchAged(row, now),
		})
	}
	return plan, nil
}

// SetDramaJobPriority 仅调整现有作业，不能创建任务、扩大审批范围或恢复已暂停的制作。
func (s *Service) SetDramaJobPriority(userID, projectID string, request DramaPriorityRequest) (int, error) {
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return 0, err
	}
	if project.Status == model.ProjectStatusArchived {
		return 0, BadAuthRequest("项目已归档，无法调整派发顺序")
	}
	rank, valid := map[string]int{"priority": 1, "normal": 0, "idle": -1}[request.Rank]
	if !valid || len(request.Jobs) < 1 || len(request.Jobs) > dramaPriorityBatchLimit {
		return 0, BadAuthRequest("请选择派发优先级和 1 至 100 个排队任务")
	}
	expected := make(map[string]time.Time, len(request.Jobs))
	for _, target := range request.Jobs {
		id := strings.TrimSpace(target.JobID)
		if id == "" || len(id) > 36 || target.UpdatedAt.IsZero() || !expected[id].IsZero() {
			return 0, BadAuthRequest("排队任务重复或缺少有效版本")
		}
		expected[id] = target.UpdatedAt
	}
	if err := s.repo.SetDramaDispatchRank(project.ID, expected, rank); err != nil {
		if errors.Is(err, repository.ErrDramaJobChanged) {
			return 0, dramaPriorityConflict()
		}
		return 0, err
	}
	s.wakeDramaScheduler()
	return len(expected), nil
}
