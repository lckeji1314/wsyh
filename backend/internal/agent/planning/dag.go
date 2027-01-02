// Package planning 计算计划步骤的依赖关系，不持有执行状态或工具权限。
package planning

import (
	"fmt"
	"strings"
)

type Step struct {
	ID        string
	DependsOn []string
	Done      bool
}

type Schedule struct {
	Ready   []string
	Waiting map[string][]string
}

// Analyze 按计划顺序列出可执行项。已标完成的步骤也要检查前置条件，
// 由调用方根据 Waiting 拒绝不一致的状态或撤回受影响的完成标记。
func Analyze(steps []Step) (Schedule, error) {
	done := make(map[string]bool, len(steps))
	for _, step := range steps {
		if strings.TrimSpace(step.ID) == "" {
			return Schedule{}, fmt.Errorf("计划步骤 ID 不能为空")
		}
		if _, exists := done[step.ID]; exists {
			return Schedule{}, fmt.Errorf("计划步骤 ID %q 重复", step.ID)
		}
		done[step.ID] = step.Done
	}

	schedule := Schedule{Ready: []string{}, Waiting: make(map[string][]string)}
	indegree := make(map[string]int, len(steps))
	var queue []string
	for _, step := range steps {
		seen := make(map[string]bool, len(step.DependsOn))
		for _, id := range step.DependsOn {
			complete, exists := done[id]
			switch {
			case !exists:
				return Schedule{}, fmt.Errorf("步骤 %q 的前置步骤 %q 不存在", step.ID, id)
			case id == step.ID:
				return Schedule{}, fmt.Errorf("步骤 %q 不能依赖自身", step.ID)
			case seen[id]:
				return Schedule{}, fmt.Errorf("步骤 %q 重复依赖 %q", step.ID, id)
			}
			seen[id] = true
			if !complete {
				schedule.Waiting[step.ID] = append(schedule.Waiting[step.ID], id)
			}
		}
		if !step.Done && len(schedule.Waiting[step.ID]) == 0 {
			schedule.Ready = append(schedule.Ready, step.ID)
		}
		indegree[step.ID] = len(step.DependsOn)
		if indegree[step.ID] == 0 {
			queue = append(queue, step.ID)
		}
	}

	// 拓扑检查覆盖整张图，包括全部标记完成的环。
	next := dependents(steps)
	for i := 0; i < len(queue); i++ {
		for _, id := range next[queue[i]] {
			indegree[id]--
			if indegree[id] == 0 {
				queue = append(queue, id)
			}
		}
	}
	if len(queue) != len(steps) {
		return Schedule{}, fmt.Errorf("计划存在循环依赖")
	}
	return schedule, nil
}

// Affected 返回变更项自身和直接、间接依赖它们的步骤。
func Affected(steps []Step, changed []string) map[string]bool {
	next := dependents(steps)
	affected := make(map[string]bool)
	queue := append([]string(nil), changed...)
	for i := 0; i < len(queue); i++ {
		id := queue[i]
		if affected[id] {
			continue
		}
		affected[id] = true
		queue = append(queue, next[id]...)
	}
	return affected
}

func dependents(steps []Step) map[string][]string {
	next := make(map[string][]string, len(steps))
	for _, step := range steps {
		for _, id := range step.DependsOn {
			next[id] = append(next[id], step.ID)
		}
	}
	return next
}
