package cloudapi

import (
	"context"
	"encoding/json"
	"fmt"
	"math/big"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

type DramaCreate struct {
	Name           string       `json:"name" jsonschema:"短剧项目名称"`
	SourceText     string       `json:"sourceText" jsonschema:"小说、剧本或分镜正文"`
	InputFormat    string       `json:"inputFormat,omitempty" jsonschema:"正文格式，novel（默认）、script 或 storyboard"`
	StylePrompt    string       `json:"stylePrompt,omitempty" jsonschema:"画面风格提示词"`
	AutoStart      bool         `json:"autoStart,omitempty" jsonschema:"默认创建草稿，true 申请网站本人确认后创建并开工"`
	MaxCredits     DramaCredits `json:"maxCredits,omitempty" jsonschema:"申请开工必填，用户指定的积分上限，正数，最多六位小数"`
	IdempotencyKey string       `json:"idempotencyKey" jsonschema:"8 至 128 字节的唯一键，重发同一请求须复用"`
}

type DramaQuote struct {
	ProjectID   string `json:"projectId,omitempty" jsonschema:"已有短剧仅提供此 ID，新短剧改填名称和正文"`
	Name        string `json:"name,omitempty" jsonschema:"新短剧项目名称"`
	SourceText  string `json:"sourceText,omitempty" jsonschema:"新短剧的完整正文"`
	InputFormat string `json:"inputFormat,omitempty" jsonschema:"正文格式，novel（默认）、script 或 storyboard"`
	StylePrompt string `json:"stylePrompt,omitempty" jsonschema:"画面风格提示词"`
}

type DramaAction struct {
	DramaID        string       `json:"dramaId" jsonschema:"短剧项目 ID"`
	Action         string       `json:"action" jsonschema:"start 申请开始、retry 申请重试或 pause 直接暂停"`
	Scope          DramaScope   `json:"scope,omitempty" jsonschema:"仅 retry 使用，all（默认）、images 或 videos"`
	MaxCredits     DramaCredits `json:"maxCredits,omitempty" jsonschema:"申请开始或重试必填，用户指定的积分上限，正数，最多六位小数"`
	IdempotencyKey string       `json:"idempotencyKey" jsonschema:"8 至 128 字节的唯一键，重发同一请求须复用"`
}

// Check the original CLI / MCP decimal before float conversion can round a
// different amount to a valid limit. The site stores integer microcredits.
type DramaCredits float64

func (c *DramaCredits) Set(value string) error {
	return c.UnmarshalJSON([]byte(value))
}

func (c *DramaCredits) UnmarshalJSON(raw []byte) error {
	invalid := invalidArgs("maxCredits（--max-credits）须为正数积分，最多六位小数，不能超过 9007199254.740991")
	if len(raw) == 0 || len(raw) > 64 || raw[0] < '0' || raw[0] > '9' || !json.Valid(raw) {
		return invalid
	}
	value, err := strconv.ParseFloat(string(raw), 64)
	if err != nil || value < 0.000001 || value > 1e10 {
		return invalid
	}
	exact, ok := new(big.Rat).SetString(string(raw))
	formatted, _ := new(big.Rat).SetString(strconv.FormatFloat(value, 'f', -1, 64))
	if !ok || exact.Cmp(formatted) != 0 {
		return invalid
	}
	exact.Mul(exact, big.NewRat(1_000_000, 1))
	if !exact.IsInt() || exact.Num().BitLen() > 53 {
		return invalid
	}
	*c = DramaCredits(value)
	return nil
}

// An omitted scope uses the documented default. Explicit null or blank values
// must never widen a retry to all failed jobs.
type DramaScope string

func (s *DramaScope) Set(value string) error {
	switch strings.TrimSpace(value) {
	case "images", "videos", "all":
		*s = DramaScope(strings.TrimSpace(value))
		return nil
	default:
		return invalidArgs("重试范围 scope 仅支持 all、images 或 videos")
	}
}

func (s *DramaScope) UnmarshalJSON(raw []byte) error {
	var value string
	if err := json.Unmarshal(raw, &value); err != nil {
		return err
	}
	return s.Set(value)
}

func validateDramaSource(name, text, format string) error {
	if strings.TrimSpace(name) == "" || strings.TrimSpace(text) == "" || !utf8.ValidString(text) {
		return invalidArgs("请提供短剧名称和 UTF-8 编码的完整正文")
	}
	switch format {
	case "", "novel", "script", "storyboard":
		return nil
	default:
		return invalidArgs("正文格式只支持 novel、script 或 storyboard")
	}
}

func validateDramaWrite(key string, maxCredits DramaCredits, paid bool) error {
	if paid {
		if maxCredits <= 0 {
			return invalidArgs("请先询问用户的积分上限并填写 maxCredits（--max-credits），须为正数且最多六位小数")
		}
		if err := maxCredits.Set(strconv.FormatFloat(float64(maxCredits), 'f', -1, 64)); err != nil {
			return err
		}
	} else if maxCredits != 0 {
		return invalidArgs("仅申请开工或重试时填写 maxCredits（--max-credits）")
	}
	if len(key) < 8 || len(key) > 128 || !utf8.ValidString(key) || strings.TrimSpace(key) != key || strings.IndexFunc(key, unicode.IsControl) >= 0 {
		return invalidArgs("请指定 8 至 128 字节的 idempotencyKey（--idempotency-key），重发同一操作时复用")
	}
	return nil
}

func (c *Client) QuoteDrama(ctx context.Context, req DramaQuote) (json.RawMessage, error) {
	if req.ProjectID != "" {
		if strings.TrimSpace(req.ProjectID) == "" || req.Name != "" || req.SourceText != "" || req.InputFormat != "" || req.StylePrompt != "" {
			return nil, invalidArgs("已有短剧估价只需提供有效的 projectId")
		}
	} else if err := validateDramaSource(req.Name, req.SourceText, req.InputFormat); err != nil {
		return nil, err
	}
	return c.DoRaw(ctx, http.MethodPost, "/dramas/quote", req)
}

// Only use the approval-aware endpoints. Older sites could execute an action
// immediately while ignoring the credit limit and idempotency key.
func (c *Client) CreateDrama(ctx context.Context, req DramaCreate) (*Operation, error) {
	if err := validateDramaSource(req.Name, req.SourceText, req.InputFormat); err != nil {
		return nil, err
	}
	if err := validateDramaWrite(req.IdempotencyKey, req.MaxCredits, req.AutoStart); err != nil {
		return nil, err
	}
	return c.operation(ctx, http.MethodPost, "/dramas/requests", req)
}

func (c *Client) RequestDramaAction(ctx context.Context, req DramaAction) (*Operation, error) {
	id := strings.TrimSpace(req.DramaID)
	if id == "" || id == "." || id == ".." || strings.ContainsAny(id, "/\\") {
		return nil, invalidArgs("请提供有效的短剧项目 ID")
	}
	body := map[string]any{"action": req.Action, "idempotencyKey": req.IdempotencyKey}
	switch req.Action {
	case "pause", "start":
		if req.Scope != "" {
			return nil, invalidArgs("只有 retry 可指定 scope")
		}
	case "retry":
		if req.Scope == "" {
			req.Scope = "all"
		} else if err := req.Scope.Set(string(req.Scope)); err != nil {
			return nil, err
		}
		body["scope"] = req.Scope
	default:
		return nil, invalidArgs("短剧操作仅支持 start、pause 或 retry")
	}
	if err := validateDramaWrite(req.IdempotencyKey, req.MaxCredits, req.Action != "pause"); err != nil {
		return nil, err
	}
	if req.Action != "pause" {
		body["maxCredits"] = req.MaxCredits
	}
	return c.operation(ctx, http.MethodPost, "/dramas/"+url.PathEscape(id)+"/requests", body)
}

type Operation struct {
	Raw         json.RawMessage `json:"-"`
	ID          string          `json:"id"`
	ToolName    string          `json:"toolName"`
	Status      string          `json:"status"`
	ApprovalURL string          `json:"approvalUrl"`
	TargetID    string          `json:"targetId"`
	ExpiresAt   string          `json:"expiresAt"`
	Error       string          `json:"error"`
	Summary     struct {
		Title   string          `json:"title"`
		Summary string          `json:"summary"`
		Details json.RawMessage `json:"details"`
	} `json:"summary"`
	Result json.RawMessage `json:"result"`
}

func (c *Client) operation(ctx context.Context, method, path string, body any) (*Operation, error) {
	raw, err := c.DoRaw(ctx, method, path, body)
	if err != nil {
		return nil, err
	}
	var op Operation
	if err := json.Unmarshal(raw, &op); err != nil || op.ID == "" || op.Status == "" {
		return nil, fmt.Errorf("网站未返回有效的操作回执，请到网站核对状态")
	}
	op.Raw = raw
	return &op, nil
}

func (c *Client) GetOperation(ctx context.Context, id string) (*Operation, error) {
	id = strings.TrimSpace(id)
	if id == "" || id == "." || id == ".." || strings.ContainsAny(id, "/\\") {
		return nil, invalidArgs("请提供有效的操作单号")
	}
	op, err := c.operation(ctx, http.MethodGet, "/operations/"+url.PathEscape(id), nil)
	if err != nil {
		return nil, err
	}
	if op.ID != id {
		return nil, fmt.Errorf("网站返回的操作单号不匹配")
	}
	return op, nil
}
