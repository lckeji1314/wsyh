package cloudapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// TaskQuery is shared by yc task get and the local stdio tool.
type TaskQuery struct {
	TaskID   string `json:"taskId" jsonschema:"任务 ID"`
	Wait     bool   `json:"wait,omitempty" jsonschema:"持续查询至任务结束，默认只查一次"`
	Interval string `json:"interval,omitempty" jsonschema:"等待时的查询间隔，如 3s，至少 1s"`
	Timeout  string `json:"timeout,omitempty" jsonschema:"等待超时上限，如 10m"`
}

type TaskResult struct {
	Raw                json.RawMessage `json:"-"`
	ID                 string          `json:"id"`
	Type               string          `json:"type"`
	Status             string          `json:"status"`
	Stage              string          `json:"stage"`
	Progress           int             `json:"progress"`
	Error              string          `json:"error"`
	ResultStatus       string          `json:"resultStatus"`
	Text               string          `json:"text"`
	TextTruncated      bool            `json:"textTruncated"`
	ResourcesTruncated bool            `json:"resourcesTruncated"`
	Resources          []struct {
		ResourceID string `json:"resourceId"`
		MediaType  string `json:"mediaType"`
		MimeType   string `json:"mimeType"`
	} `json:"resources"`
}

func (c *Client) GetTask(ctx context.Context, q TaskQuery, progress func(TaskResult)) (*TaskResult, error) {
	id := strings.TrimSpace(q.TaskID)
	if id == "" || id == "." || id == ".." || strings.ContainsAny(id, "/\\") {
		return nil, invalidArgs("请提供有效的任务 ID")
	}
	if !q.Wait && (q.Interval != "" || q.Timeout != "") {
		return nil, invalidArgs("指定 interval 或 timeout 时请开启 wait")
	}
	interval := 3 * time.Second
	if q.Wait {
		var err error
		if q.Interval != "" {
			if interval, err = time.ParseDuration(q.Interval); err != nil || interval < time.Second {
				return nil, invalidArgs("interval 必须至少为 1s")
			}
		}
		timeout := 10 * time.Minute
		if q.Timeout != "" {
			if timeout, err = time.ParseDuration(q.Timeout); err != nil || timeout <= 0 {
				return nil, invalidArgs("timeout 必须为正时长，例如 10m")
			}
		}
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, timeout)
		defer cancel()
	}

	lastStatus := "未知"
	waitError := func(err error) error {
		if q.Wait && errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return fmt.Errorf("等待任务 %s 超时（当前状态 %s）: %w", id, lastStatus, ctx.Err())
		}
		return err
	}
	for {
		raw, err := c.DoRaw(ctx, http.MethodGet, "/tasks/"+url.PathEscape(id), nil)
		if err != nil {
			return nil, waitError(err)
		}
		var task TaskResult
		if err := json.Unmarshal(raw, &task); err != nil || task.ID != id || task.Status == "" {
			return nil, fmt.Errorf("任务 %s 的响应无效或 ID 不匹配", id)
		}
		task.Raw = raw
		switch task.Status {
		case "succeeded", "failed", "cancelled":
			return &task, nil
		case "queued", "running", "text_replay":
			if !q.Wait {
				return &task, nil
			}
		default:
			return nil, fmt.Errorf("任务 %s 返回未知状态 %q", id, task.Status)
		}
		lastStatus = task.Status
		if progress != nil {
			progress(task)
		}
		select {
		case <-ctx.Done():
			return nil, waitError(ctx.Err())
		case <-time.After(interval):
		}
	}
}
