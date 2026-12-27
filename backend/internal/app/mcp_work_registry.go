package app

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// Additional tools are account-wide. No pre-existing canvas grant, including
// the old "complete creation" preset, implicitly gains access to them.
var mcpWorkScopes = []string{"account", "drama_read", "drama_write", "remake_read", "remake_write", "digital_human_read", "digital_human_write", "transfer", "team_transfer", "bridge_read", "bridge_run"}

func validateMCPWorkScopes(scopes, canvases []string) error {
	for _, scope := range scopes {
		if len(canvases) > 0 && slices.Contains(mcpWorkScopes, scope) {
			return BadAuthRequest("指定画布的授权不能同时开放账号级创作和设备工具")
		}
		var required []string
		switch scope {
		case "drama_write":
			required = []string{"drama_read"}
		case "remake_write":
			required = []string{"remake_read"}
		case "digital_human_write":
			required = []string{"digital_human_read"}
		case "bridge_run":
			required = []string{"bridge_read"}
		case "team_transfer":
			required = []string{"transfer"}
		case "transfer":
			required = []string{"read", "write", "resources"}
		}
		for _, dep := range required {
			if !slices.Contains(scopes, dep) {
				return BadAuthRequest("所选 MCP 权限还需启用 " + dep)
			}
		}
	}
	return nil
}

func mcpWorkStatusTools() []MCPServerTool {
	return []MCPServerTool{
		{Name: "work_get", Description: "按 workId 查询本授权发起的创作、短剧、转交或设备工作单及结果。pending 需本人在网站确认，不能由智能体代批。", ReadOnly: true, InputSchema: mcpObject(map[string]any{"workId": mcpString("工作单 ID")}, "workId")},
		{Name: "work_list", Description: "分页查询当前授权发起的工作单，含状态和审批链接，不含原始参数。", ReadOnly: true, InputSchema: mcpObject(map[string]any{"page": map[string]any{"type": "integer", "minimum": 1, "maximum": 10000}, "status": mcpString("可选状态，例如 pending、submitted、completed")})},
	}
}

func (s *Service) mcpAdditionalTools(has func(string) bool, restricted bool) []MCPServerTool {
	if restricted || !slices.ContainsFunc(mcpWorkScopes, has) {
		return nil
	}
	var tools []MCPServerTool
	add := func(defs []MCPServerTool) {
		for _, d := range defs {
			if slices.ContainsFunc(d.Scopes, func(scope string) bool { return !has(scope) }) {
				continue
			}
			tools = append(tools, d)
		}
	}
	add(mcpCatalogTools())
	add(mcpWorkStatusTools())
	if has("drama_read") || has("bridge_read") {
		if f, err := s.FeatureAvailability(); err == nil && f != nil {
			if f.ShortDramaEnabled && has("drama_read") {
				add(mcpDramaTools())
			}
			if f.LocalBridgeEnabled && has("bridge_read") {
				add(mcpDeviceTools())
			}
		}
	}
	if has("remake_read") || has("digital_human_read") {
		add(mcpRecordTools())
		if has("remake_read") {
			add(mcpRemakeTools())
		}
		if has("digital_human_read") {
			add(mcpPersonaTools())
		}
		add(mcpResultTools())
	}
	if has("transfer") {
		add(mcpTransferTools())
	}
	return tools
}

type mcpWorkDescribe func(*Service, context.Context, string, string, map[string]any) (mcpWorkSpec, error)
type mcpWorkExecute func(*Service, context.Context, *model.MCPWorkAction, map[string]any) (any, error)
type mcpWorkCall func(*Service, context.Context, *MCPAccessPrincipal, string, map[string]any) (any, error)

type mcpWorkModule struct {
	call     mcpWorkCall
	describe mcpWorkDescribe
	execute  mcpWorkExecute
}

func mcpAdditionalModule(name string) mcpWorkModule {
	switch {
	case name == "model_catalog" || name == "model_schema" || name == "model_quote" || strings.HasPrefix(name, "account_"):
		return mcpWorkModule{call: (*Service).mcpCatalogTool}
	case name == "work_get" || name == "work_list":
		return mcpWorkModule{call: (*Service).mcpWorkStatus}
	case strings.HasPrefix(name, "work_task_"):
		return mcpWorkModule{call: (*Service).mcpResultTool}
	case strings.HasPrefix(name, "drama_") && name != "drama_get_context":
		return mcpWorkModule{(*Service).mcpDramaTool, (*Service).describeDramaWork, (*Service).executeDramaWork}
	case strings.HasPrefix(name, "remake_record_"), strings.HasPrefix(name, "remake_template_"), strings.HasPrefix(name, "persona_record_"), strings.HasPrefix(name, "persona_performance_"):
		return mcpWorkModule{(*Service).mcpRecordTool, (*Service).describeRecordWork, (*Service).executeRecordWork}
	case strings.HasPrefix(name, "remake_"):
		return mcpWorkModule{(*Service).mcpRemakeTool, (*Service).describeRemakeWork, (*Service).executeRemakeWork}
	case strings.HasPrefix(name, "persona_"):
		return mcpWorkModule{(*Service).mcpPersonaTool, (*Service).describePersonaWork, (*Service).executePersonaWork}
	case strings.HasPrefix(name, "transfer_"):
		return mcpWorkModule{(*Service).mcpTransferTool, (*Service).describeTransferWork, (*Service).executeTransferWork}
	case strings.HasPrefix(name, "bridge_"):
		return mcpWorkModule{(*Service).mcpDeviceTool, (*Service).describeDeviceWork, (*Service).executeDeviceWork}
	}
	return mcpWorkModule{}
}

func (s *Service) callAdditionalTool(ctx context.Context, p *MCPAccessPrincipal, module mcpWorkModule, name string, args map[string]any, raw json.RawMessage) (any, error) {
	if len(p.CanvasIDs) != 0 {
		return nil, Forbidden("此工具需要独立的账号级授权")
	}
	// Validate the original decimal, before converting service arguments to float64.
	if _, ok := args["maxCredits"]; ok {
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(raw, &fields); err != nil {
			return nil, BadAuthRequest("积分上限格式无效")
		}
		exact, err := mcpGenerationBudget(fields["maxCredits"])
		if err != nil {
			return nil, err
		}
		parsed, err := mcpWorkCap(args)
		if err != nil || parsed != exact {
			return nil, BadAuthRequest("积分上限精度超出范围")
		}
	}
	if err := validateCreationContent(args); err != nil {
		return nil, err
	}
	if module.execute != nil && args["idempotencyKey"] != nil && args["quoteOnly"] != true {
		if result, found, err := s.replayMCPWork(ctx, p, name, args); err != nil || found {
			return result, err
		}
	}
	return module.call(s, ctx, p, name, args)
}

func (s *Service) mcpWorkStatus(ctx context.Context, p *MCPAccessPrincipal, name string, args map[string]any) (any, error) {
	if name == "work_list" {
		return s.listMCPWork(ctx, p.UserID, p, stringValue(args["status"]), max(1, mcpInt(args, "page")))
	}
	row, err := s.repo.WithContext(ctx).MCPWorkAction(p.UserID, stringValue(args["workId"]))
	if err != nil {
		return nil, err
	}
	if !s.canReadMCPWork(p, row) {
		return nil, NotFound("该授权下找不到工作单")
	}
	return mcpWorkView(row, false, true)
}

func (s *Service) canReadMCPWork(p *MCPAccessPrincipal, row *model.MCPWorkAction) bool {
	if p == nil || row == nil || row.UserID != p.UserID || row.SourceType != "mcp" || row.SourceID != p.TokenID || row.SourceRevision != p.Revision || len(p.CanvasIDs) != 0 || row.CredentialID != p.CredentialID {
		return false
	}
	for _, def := range s.mcpAdditionalTools(p.HasScope, false) {
		if def.Name == row.ToolName {
			return true
		}
	}
	return false
}

func mcpWorkCap(args map[string]any) (int64, error) {
	raw, err := json.Marshal(args["maxCredits"])
	if err != nil {
		return 0, BadAuthRequest("请填写本次积分上限")
	}
	return mcpGenerationBudget(raw)
}

func (s *Service) replayMCPWork(ctx context.Context, p *MCPAccessPrincipal, name string, args map[string]any) (any, bool, error) {
	key, err := mcpWorkKey(args)
	if err != nil {
		return nil, false, err
	}
	row, err := s.repo.WithContext(ctx).MCPWorkByKey(p.UserID, "mcp", p.TokenID, key)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	if !s.canReadMCPWork(p, row) || row.ToolName != name || row.ArgumentsHash != mcpWorkFingerprint(args) {
		return nil, false, repository.ErrMCPOperationConflict
	}
	v, err := mcpWorkView(row, false, true)
	return v, true, err
}
