package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"log/slog"
	"os"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
	"yingce/backend/internal/skills"
	"yingce/backend/internal/skillsandbox"
)

type SkillScriptRequest struct {
	SkillID   string          `json:"skillId"`
	VersionID string          `json:"versionId"`
	Path      string          `json:"path"`
	SHA256    string          `json:"sha256"`
	Input     json.RawMessage `json:"input"`
}

type SkillScriptResult struct {
	Output json.RawMessage `json:"output"`
}

const skillScriptTimeout = 15 * time.Second

var skillScriptID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*$`)
var skillScriptHash = regexp.MustCompile(`^[0-9a-f]{64}$`)

func (req SkillScriptRequest) validReference() bool {
	return len(req.SkillID) <= 128 && len(req.VersionID) <= 160 &&
		skillScriptID.MatchString(req.SkillID) && skillScriptID.MatchString(req.VersionID) &&
		skillScriptHash.MatchString(req.SHA256) && len(req.Path) <= 512 && fs.ValidPath(req.Path) &&
		!strings.ContainsAny(req.Path, "\x00\r\n\\:") && strings.HasPrefix(req.Path, "scripts/") &&
		!strings.HasPrefix(req.Path, "scripts/tests/") && strings.HasSuffix(req.Path, ".py")
}

// 只接收用户为本次运行提交的业务数据。脚本没有参数、环境或本地文件映射接口。
func validSkillScriptObject(raw json.RawMessage, limit int) bool {
	if !skillsandbox.ValidObject(raw, limit) {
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
			case "env", "environment", "argv", "args", "command", "cwd", "script", "source", "executable", "path",
				"password", "secret", "apikey", "secretkey", "accesskey", "privatekey", "accesstoken", "refreshtoken", "clientsecret":
				return true
			}
			if isTaskSecretField(key) || skillScriptPrivateFields(item) {
				return true
			}
		}
	}
	return false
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

func (req SkillScriptRequest) currentSkill(repo *repository.Repository, domain *skills.Service, userID string) error {
	if err := domain.RequireSkillAccess(userID); err != nil {
		return err
	}
	rows, err := repo.AgentSkillCatalogRowsByIDs(userID, []string{req.SkillID})
	if err != nil {
		return NewAppError(503, "暂时无法核对技能权限")
	}
	if len(rows) != 1 || rows[0].ID != req.SkillID || rows[0].Status != model.SkillStatusEnabled ||
		(!rows[0].Added && rows[0].OwnerID != userID) {
		return Forbidden("只能运行已加入且启用的技能")
	}
	if rows[0].CurrentVersionID != req.VersionID {
		return NewAppError(409, "技能版本已变化，请重新选择")
	}
	return nil
}

// 先查当前版本清单，拒绝无效引用时无需解包。历史纯文本技能没有可执行文件清单。
func (req SkillScriptRequest) checkManifest(repo *repository.Repository) error {
	files, err := repo.SkillFiles(req.VersionID)
	if err != nil {
		return NewAppError(503, "暂时无法核对技能文件")
	}
	for _, file := range files {
		if file.Path == req.Path && file.Kind == "code" && file.Size > 0 && file.Size <= 128<<10 {
			if file.SHA256 != req.SHA256 {
				return NewAppError(409, "技能脚本摘要不一致，请重新选择")
			}
			return nil
		}
	}
	return BadAuthRequest("请检查技能脚本是否存在且未超过 128 KiB")
}

// RunSkillScript 仅将已校验的单文件快照交给独立执行器，执行器还须匹配离线审批。
func (s *Service) RunSkillScript(ctx context.Context, userID string, req SkillScriptRequest) (*SkillScriptResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if strings.TrimSpace(userID) == "" {
		return nil, Unauthorized("请先登录")
	}
	if os.Getenv("CANVAS_SKILL_PYTHON_ENABLED") != "true" || s == nil || s.repo == nil {
		return nil, NewAppError(503, "技能脚本执行未启用")
	}
	ctx, cancel := context.WithTimeout(ctx, skillScriptTimeout)
	defer cancel()
	release, err := s.acquireSkillScript(ctx, userID)
	if err != nil {
		return nil, err
	}
	defer release()
	if !req.validReference() || !validSkillScriptObject(req.Input, 128<<10) {
		return nil, BadAuthRequest("请检查技能版本、脚本路径、摘要和输入内容")
	}
	repo := s.repo.WithContext(ctx)
	domain := skills.New(repo, s.dataDir, nil)
	if err := req.currentSkill(repo, domain, userID); err != nil {
		return nil, err
	}
	if err := req.checkManifest(repo); err != nil {
		return nil, err
	}
	outcome := "rejected"
	defer func() {
		slog.Info("skill.script", "userId", userID, "skillId", req.SkillID, "versionId", req.VersionID, "sha256", req.SHA256, "result", outcome)
	}()
	file, err := domain.SkillPackageFile(userID, req.SkillID, req.Path)
	if err != nil || file.Binary || file.File.Kind != "code" || file.File.Path != req.Path ||
		len(file.Content) == 0 || len(file.Content) > 128<<10 || !utf8.ValidString(file.Content) || strings.ContainsRune(file.Content, 0) {
		return nil, BadAuthRequest("技能脚本不可用，请检查文件类型、大小与编码")
	}
	digest := sha256.Sum256([]byte(file.Content))
	if req.SHA256 != file.File.SHA256 || hex.EncodeToString(digest[:]) != req.SHA256 {
		return nil, NewAppError(409, "技能脚本摘要不一致，请重新选择")
	}
	// 读取技能包期间可能发生撤销授权、下架或版本切换。
	if err := req.currentSkill(repo, domain, userID); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	output, err := skillsandbox.Execute(ctx, skillsandbox.Request{
		SkillID: req.SkillID, VersionID: req.VersionID, Path: req.Path, SHA256: req.SHA256, Source: file.Content, Input: req.Input,
	})
	switch {
	case errors.Is(ctx.Err(), context.Canceled):
		outcome = "cancelled"
		return nil, ctx.Err()
	case errors.Is(ctx.Err(), context.DeadlineExceeded) || errors.Is(err, context.DeadlineExceeded):
		outcome = "timeout"
		return nil, NewAppError(504, "技能脚本运行超时")
	case errors.Is(err, skillsandbox.ErrUnavailable):
		outcome = "unavailable"
		return nil, NewAppError(503, "技能隔离执行器暂不可用")
	case errors.Is(err, skillsandbox.ErrDenied):
		return nil, Forbidden("该版本的技能脚本未获准运行")
	case err != nil || !validSkillScriptObject(output, 1<<20):
		outcome = "failed"
		return nil, NewAppError(502, "技能脚本运行失败或输出不符合要求")
	}
	outcome = "completed"
	return &SkillScriptResult{Output: output}, nil
}
