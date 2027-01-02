package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"gorm.io/gorm"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/platform"
	"yingce/backend/internal/repository"
	"yingce/backend/internal/skills"
	"yingce/backend/internal/skillsandbox"
)

// The HTTP boundary only confirms a specific, server-prepared Agent card.
// Confirmation is derived on the server from the pending approval itself; the
// client cannot supply or reuse one.
type SkillScriptRequest struct {
	RunID      string `json:"runId"`
	ApprovalID string `json:"approvalId"`
	Decision   string `json:"decision"`
}

// Do not let duplicate or case-folded keys change an approval decision.
func (r *SkillScriptRequest) UnmarshalJSON(raw []byte) error {
	var fields map[string]string
	if !skillsandbox.ValidObject(raw, 2048) || json.Unmarshal(raw, &fields) != nil || len(fields) != 3 ||
		fields["runId"] == "" || fields["approvalId"] == "" || fields["decision"] == "" {
		return errors.New("技能脚本审批字段无效")
	}
	*r = SkillScriptRequest{RunID: fields["runId"], ApprovalID: fields["approvalId"], Decision: fields["decision"]}
	return nil
}

type SkillScriptResult struct {
	Accepted bool `json:"accepted"`
}

type skillScriptRef struct {
	SkillID, VersionID, Path, SHA256 string
	Input                            json.RawMessage
}

const skillScriptTimeout = 15 * time.Second

var skillScriptID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*$`)
var skillScriptHash = regexp.MustCompile(`^[0-9a-f]{64}$`)

var skillScriptKey = regexp.MustCompile(`^[\p{L}][\p{L}\p{N}_-]{0,63}$`)
var skillScriptText = regexp.MustCompile(`^[\p{L}\p{M}\p{N} .,，。！？、：％%+_-]*$`)
var skillScriptPath = regexp.MustCompile(`^scripts/([a-zA-Z0-9_-]+/)*[a-zA-Z0-9_-]+\.py$`)

func (req skillScriptRef) validReference() bool {
	return len(req.SkillID) <= 128 && len(req.VersionID) <= 160 &&
		skillScriptID.MatchString(req.SkillID) && skillScriptID.MatchString(req.VersionID) &&
		skillScriptHash.MatchString(req.SHA256) && skillScriptPath.MatchString(req.Path) && len(req.Path) <= 512 && fs.ValidPath(req.Path) &&
		!strings.ContainsAny(req.Path, "\x00\r\n\\:") && strings.HasPrefix(req.Path, "scripts/") &&
		!strings.HasPrefix(req.Path, "scripts/tests/") && strings.HasSuffix(req.Path, ".py")
}

// 只接收符合协议 v1 信封的业务输入：结构由 ParseEnvelopeInput 校验，
// 这里再拦截密钥、内嵌媒体和常见私有字段名。
func validSkillScriptInput(raw json.RawMessage) bool {
	if _, ok := skillsandbox.ParseEnvelopeInput(raw); !ok {
		return false
	}
	var obj map[string]any
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	if decoder.Decode(&obj) != nil || obj == nil || validateCreationContent(obj) != nil || mcpRecordPrivate(obj) {
		return false
	}
	return !skillScriptPrivateFields(obj)
}

func skillScriptPrivateFields(v any) bool {
	switch val := v.(type) {
	case string:
		return len(val) > 8<<10 || !skillScriptPlainText(val)
	case json.Number:
		_, err := val.Float64()
		return err != nil
	case []any:
		for _, item := range val {
			if skillScriptPrivateFields(item) {
				return true
			}
		}
	case map[string]any:
		for key, item := range val {
			name := strings.ReplaceAll(strings.ReplaceAll(strings.ToLower(strings.TrimSpace(key)), "_", ""), "-", "")
			switch name {
			case "code", "python", "shell", "cmd", "exec", "stdin", "stdout", "url", "file", "filename", "filepath", "headers", "authorization", "cookie", "token", "approval", "approved", "decision", "instructions", "tool", "toolcall", "toolname", "taskid", "verified", "env", "environment", "argv", "args", "command", "cwd", "script", "source", "executable", "path",
				"password", "secret", "apikey", "secretkey", "accesskey", "privatekey", "accesstoken", "refreshtoken", "clientsecret":
				return true
			}
			if !skillScriptKey.MatchString(key) || isTaskSecretField(key) || skillScriptPrivateFields(item) {
				return true
			}
		}
	}
	return false
}

// 与沙箱协议一致：拒绝除换行、回车、制表符外的控制字符。
func skillScriptPlainText(value string) bool {
	if !utf8.ValidString(value) {
		return false
	}
	for _, r := range value {
		if r == '\n' || r == '\r' || r == '\t' {
			continue
		}
		if unicode.IsControl(r) {
			return false
		}
	}
	return true
}

// 功能配置层固定关闭技能包程序，保留对历史设置的读取兼容。
func (s *Service) skillScriptFeatureEnabled() bool {
	enabled, err := s.FeatureEnabled(platform.FeatureSkillScript)
	return err == nil && enabled
}

// 并发租约长于整个请求期限。多实例必须使用共享协调器，不排队，也不降级到进程内执行。
func (s *Service) acquireSkillScript(ctx context.Context, userID string) (func(), error) {
	c := s.coordinator
	unavailable := NewAppError(503, "技能脚本运行配额暂不可用")
	if c == nil || s.runtimeErr != nil || (!c.HasRedis() && s.repo.Dialect() != "sqlite") {
		return nil, unavailable
	}
	userKey := "skill-script:user:" + userID
	const globalKey = "skill-script:global"
	for _, scope := range []struct {
		key   string
		limit int
	}{{userKey, 6}, {globalKey, 30}} {
		ok, err := c.Allow(ctx, scope.key, scope.limit, time.Minute)
		if err != nil {
			return nil, unavailable
		}
		if !ok {
			return nil, RateLimited("技能脚本运行过于频繁，请稍后再试")
		}
	}
	const ttl = 2 * skillScriptTimeout
	userRelease, ok, err := c.Acquire(ctx, userKey, 1, ttl)
	if err != nil {
		return nil, unavailable
	}
	if !ok {
		return nil, RateLimited("当前已有技能脚本在运行")
	}
	globalRelease, ok, err := c.Acquire(ctx, globalKey, 2, ttl)
	if err != nil || !ok {
		userRelease()
		if err != nil {
			return nil, unavailable
		}
		return nil, RateLimited("技能脚本服务繁忙，请稍后再试")
	}
	return func() {
		globalRelease()
		userRelease()
	}, nil
}

func (req skillScriptRef) currentSkill(repo *repository.Repository, domain *skills.Service, userID string, state *cloudAgentRuntime) error {
	if err := domain.RequireSkillAccess(userID); err != nil {
		return err
	}
	rows, err := repo.AgentSkillCatalogRowsByIDs(userID, []string{req.SkillID})
	if err != nil {
		return NewAppError(503, "暂时无法核对技能权限")
	}
	if len(rows) == 1 && rows[0].PurchaseRequired {
		return kernel.SkillPurchaseRequired()
	}
	if len(rows) != 1 || rows[0].ID != req.SkillID || rows[0].Status != model.SkillStatusEnabled ||
		!rows[0].Added || !cloudAgentSkillCanUse(state, req.SkillID, rows[0].AgentMode) {
		return Forbidden("只能运行已加入且启用的技能")
	}
	if rows[0].CurrentVersionID != req.VersionID {
		return NewAppError(409, "技能版本已变化，请重新选择")
	}
	return nil
}

// A manifest ID is only a selector within the frozen version. Never accept
// a client filename, script body, interpreter, environment or flags.
// 大小上限由清单校验与 SkillScriptSource 按脚本是否可在沙箱执行判定。
func skillScriptFileRef(id, version string, file model.SkillFile) (skillScriptRef, bool) {
	ref := skillScriptRef{SkillID: id, VersionID: version, Path: file.Path, SHA256: file.SHA256}
	return ref, file.SkillVersionID == version && file.Kind == "code" && file.Size > 0 &&
		len(file.ID) <= 128 && skillScriptID.MatchString(file.ID) && ref.validReference()
}

func skillScriptSelected(state *cloudAgentRuntime, id string) bool {
	return state != nil && state.SkillVersions[id] != "" && state.SkillEntryReads[id] == state.SkillVersions[id]
}

func (s *Service) skillScriptSnapshot(ctx context.Context, userID string, state *cloudAgentRuntime, args skillScriptArgs) (skillsandbox.Request, error) {
	var empty skillsandbox.Request
	if err := ctx.Err(); err != nil {
		return empty, err
	}
	if !skillsandbox.Enabled() || s == nil || s.repo == nil {
		return empty, NewAppError(503, "技能脚本未启用或当前系统不支持独立 Linux 隔离执行器")
	}
	if !s.skillScriptFeatureEnabled() {
		return empty, Forbidden("技能脚本暂未开放")
	}
	if userID == "" || !skillScriptSelected(state, args.SkillID) {
		return empty, Forbidden("请先读取本轮已选用技能的入口手册")
	}
	detail, err := s.cloudAgentSkillForRead(userID, state, args.SkillID)
	if err != nil {
		return empty, err
	}
	repo := s.repo.WithContext(ctx)
	domain := skills.New(repo, s.dataDir, nil)
	version := state.SkillVersions[args.SkillID]
	files, err := repo.SkillFiles(version)
	if err != nil {
		return empty, NewAppError(503, "暂时无法核对技能文件")
	}
	var req skillScriptRef
	for _, file := range files {
		if file.ID != args.ScriptID {
			continue
		}
		ref, ok := skillScriptFileRef(args.SkillID, version, file)
		if !ok || req.Path != "" {
			return empty, Forbidden("技能脚本清单无效")
		}
		req = ref
	}
	if req.Path == "" {
		return empty, Forbidden("脚本不在当前技能版本清单中")
	}
	// 预检和领取后都要查当前审核。管理员撤销时，宿主机上旧的允许清单可能尚未更新。
	review, err := repo.SkillScriptApproval(req.SkillID, version, req.Path, req.SHA256)
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return empty, NewAppError(503, "暂时无法核对技能审核状态")
	}
	if review == nil || review.Status != model.SkillScriptApprovalApproved ||
		!slices.ContainsFunc(files, func(f model.SkillFile) bool {
			return f.Path == skills.SkillScriptManifestPath && f.SHA256 != "" && f.SHA256 == review.ManifestSHA256
		}) {
		return empty, Forbidden("该版本的脚本尚未获准运行")
	}
	req.Input = args.Input
	if err := req.currentSkill(repo, domain, userID, state); err != nil {
		return empty, err
	}
	source, err := domain.SkillScriptSource(userID, req.SkillID, req.Path)
	if err != nil {
		var safe *AppError
		if errors.As(err, &safe) {
			return skillsandbox.Request{}, safe
		}
		return skillsandbox.Request{}, NewAppError(503, "暂时无法读取技能脚本")
	}
	if source == nil || source.Declaration.Path != req.Path {
		return skillsandbox.Request{}, BadAuthRequest("技能脚本不可用，请检查文件类型、大小与编码")
	}
	if source.VersionID != req.VersionID {
		return skillsandbox.Request{}, NewAppError(409, "技能版本已变化，请重新选择")
	}
	if source.SHA256 != req.SHA256 {
		return skillsandbox.Request{}, NewAppError(409, "技能脚本摘要不一致，请重新选择")
	}
	if !source.Declaration.AllowsStage("agent") || !source.Declaration.Documented(detail.Instruction) {
		return empty, Forbidden("当前手册未说明此项检查，或该脚本不适用于助手")
	}
	if !source.Declaration.SandboxReady() {
		return skillsandbox.Request{}, NewAppError(503, "该脚本需要运行环境支持，暂不可在隔离沙箱执行")
	}
	input, ok := skillsandbox.ParseEnvelopeInput(req.Input)
	if !ok {
		return skillsandbox.Request{}, BadAuthRequest("技能脚本输入必须符合协议 v1：schemaVersion=1、type、requestId、params，以及可选的 documents 和 resources")
	}
	if input.Type != source.Declaration.Type {
		return skillsandbox.Request{}, BadAuthRequest("技能脚本输入 type 必须与脚本清单声明的类型一致")
	}
	resources := make([]skillsandbox.Resource, 0, len(source.Resources))
	injected := make(map[string]bool, len(source.Resources))
	for _, item := range source.Resources {
		injected[item.Path] = true
		resources = append(resources, skillsandbox.Resource{Path: item.Path, SHA256: item.SHA256, Content: item.Content})
	}
	for _, requested := range input.Resources {
		if !injected[requested] {
			return skillsandbox.Request{}, BadAuthRequest("请求的资源不在脚本清单声明的可读范围内")
		}
	}
	// 读取技能包期间可能发生撤销授权、下架或版本切换。
	if err := req.currentSkill(repo, domain, userID, state); err != nil {
		return skillsandbox.Request{}, err
	}
	if err := ctx.Err(); err != nil {
		return skillsandbox.Request{}, err
	}
	return skillsandbox.Request{
		SkillID: req.SkillID, VersionID: req.VersionID, Path: req.Path, SHA256: req.SHA256, Source: source.Source, Input: req.Input,
		Resources: resources, Adapter: source.Declaration.Adapter,
	}, nil
}

func skillScriptFailure(ctx context.Context, err error) error {
	switch {
	case errors.Is(ctx.Err(), context.Canceled), errors.Is(err, context.Canceled):
		return NewAppError(409, "本次技能脚本已取消")
	case errors.Is(ctx.Err(), context.DeadlineExceeded), errors.Is(err, context.DeadlineExceeded):
		return NewAppError(504, "技能脚本运行超时或审批已到期")
	case errors.Is(err, skillsandbox.ErrUnavailable):
		return NewAppError(503, "技能隔离执行器不可用，请联系管理员")
	case errors.Is(err, skillsandbox.ErrDenied):
		return Forbidden("该版本或脚本未获管理员批准，或审批清单已变化")
	default:
		return NewAppError(502, "技能脚本运行失败或输出不符合要求")
	}
}

// 旧页面仍可能提交历史审批卡。暂停期间不要把批准决定写回会话。
func (s *Service) RunSkillScript(ctx context.Context, userID string, req SkillScriptRequest) (*SkillScriptResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if strings.TrimSpace(userID) == "" {
		return nil, Unauthorized("请先登录")
	}
	if req.Decision != "approve" || validateCloudAgentID(req.RunID, "运行 ID", 160) != nil || validateCloudAgentID(req.ApprovalID, "审批 ID", 200) != nil {
		return nil, BadAuthRequest("请从本轮技能脚本审批卡逐次确认")
	}
	return nil, Forbidden("技能脚本执行已暂停")
}
