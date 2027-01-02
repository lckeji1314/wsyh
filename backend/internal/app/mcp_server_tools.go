package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"math"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/google/jsonschema-go/jsonschema"
	"gorm.io/gorm"
	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/canvas"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// MCP exposes business capabilities, never the assistant's model loop or its
// browser-only controls. Shared handlers retain their existing field validation.
type MCPServerTool struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	InputSchema map[string]any `json:"inputSchema"`
	ReadOnly    bool           `json:"readOnly"`
	Scopes      []string       `json:"scopes"`
}

type mcpToolRule struct {
	scopes        []string
	canvas, write bool
}

var mcpSharedTools = map[string]mcpToolRule{
	agenttool.CanvasListNodeTypes:    {scopes: []string{"read"}},
	agenttool.CanvasGetState:         {scopes: []string{"read"}, canvas: true},
	agenttool.CanvasReadText:         {scopes: []string{"read"}, canvas: true},
	agenttool.CanvasReadStoryboard:   {scopes: []string{"read"}, canvas: true},
	agenttool.CanvasReadBatchTable:   {scopes: []string{"read"}, canvas: true},
	agenttool.CanvasApplyOps:         {scopes: []string{"write"}, canvas: true, write: true},
	agenttool.CanvasArrangeNodes:     {scopes: []string{"write"}, canvas: true, write: true},
	agenttool.CanvasCreateStoryboard: {scopes: []string{"write"}, canvas: true, write: true},
	agenttool.CanvasEditStoryboard:   {scopes: []string{"write"}, canvas: true, write: true},
	agenttool.CanvasCreateCharacter:  {scopes: []string{"write"}, canvas: true, write: true},
	agenttool.CanvasEditBatchTable:   {scopes: []string{"write"}, canvas: true, write: true},
	agenttool.CanvasBuildBoard:       {scopes: []string{"write"}, canvas: true, write: true},
	agenttool.PrevisSceneRead:        {scopes: []string{"read"}, canvas: true},
	agenttool.PrevisSceneCreate:      {scopes: []string{"write"}, canvas: true, write: true},
	agenttool.PrevisApplyPatch:       {scopes: []string{"write"}, canvas: true, write: true},
	agenttool.ModelList:              {scopes: []string{"read"}, canvas: true},
	agenttool.DramaGetContext:        {scopes: []string{"projects", "read"}, canvas: true},
}

func mcpString(description string) map[string]any {
	return map[string]any{"type": "string", "description": description}
}
func mcpObject(properties map[string]any, required ...string) map[string]any {
	if required == nil {
		required = []string{}
	}
	return map[string]any{"type": "object", "properties": properties, "required": required, "additionalProperties": false}
}
func mcpAddRequired(schema map[string]any, names ...string) {
	var required []any
	switch values := schema["required"].(type) {
	case []any:
		required = append(required, values...)
	case []string:
		for _, value := range values {
			required = append(required, value)
		}
	}
	for _, name := range names {
		required = append(required, name)
	}
	schema["required"] = required
}

func (s *Service) MCPServerTools(principal *MCPAccessPrincipal) []MCPServerTool {
	if principal != nil && principal.TrustMode {
		if principal.CredentialID == "" {
			return nil
		}
		// Publish the policy ceiling so clients can discover and request a
		// new feature without having to restart a cached tools/list session.
		tools := s.mcpToolsForAccess(func(scope string) bool { return slices.Contains(principal.Scopes, scope) }, len(principal.CanvasIDs) > 0)
		for i := range tools {
			if feature := trustFeatureForTool(tools[i].Name); feature != "" {
				tools[i].Description = "首次访问" + mcpTrustFeatures[feature].label + "时需本人确认。" + tools[i].Description
			}
		}
		return tools
	}
	return s.mcpToolsForAccess(principal.HasScope, principal != nil && len(principal.CanvasIDs) > 0)
}

// Use the same tool registry as discovery, without creating or authenticating a token.
func (s *Service) PreviewMCPAccess(userID string, scopes []string, restricted bool) (any, error) {
	if err := s.RequireSkillAccess(userID); err != nil {
		return nil, err
	}
	allowed, err := normalizeMCPAccessScopes(scopes)
	if err != nil {
		return nil, err
	}
	tools := s.mcpToolsForAccess(func(scope string) bool { return slices.Contains(allowed, scope) }, restricted)
	items := make([]map[string]any, 0, len(tools))
	for _, tool := range tools {
		items = append(items, map[string]any{"name": tool.Name, "description": tool.Description, "readOnly": tool.ReadOnly})
	}
	return map[string]any{"items": items}, nil
}

func (s *Service) mcpToolsForAccess(hasScope func(string) bool, restricted bool) []MCPServerTool {
	tools := []MCPServerTool{}
	page := map[string]any{"type": "integer", "minimum": 1, "maximum": 10000}
	ids := map[string]any{"type": "array", "items": map[string]any{"type": "string", "minLength": 1, "maxLength": 36}, "uniqueItems": true, "minItems": 1, "maxItems": mcpBatchLimit}
	add := func(name, description string, schema map[string]any, readOnly bool, scopes ...string) {
		if restricted {
			switch name {
			case "canvas_create", "memory_read", "projects_list", "resource_list", "canvas_add_assets":
				return
			case "profile_read", "resource_read":
				mcpAddRequired(schema, "canvasId")
			}
		}
		for _, scope := range scopes {
			if !hasScope(scope) {
				return
			}
		}
		tools = append(tools, MCPServerTool{Name: name, Description: description, InputSchema: schema, ReadOnly: readOnly, Scopes: scopes})
	}
	previewFields := map[string]any{"operation": map[string]any{"type": "string", "enum": []string{agenttool.CanvasApplyOps, agenttool.CanvasArrangeNodes}}}
	for _, entry := range cloudAgentAllToolSchemas() {
		function := entry["function"].(map[string]any)
		name := function["name"].(string)
		rule, ok := mcpSharedTools[name]
		if !ok && name != agenttool.GenerateMedia {
			continue
		}
		schema := function["parameters"].(map[string]any)
		properties := schema["properties"].(map[string]any)
		if rule.canvas || name == agenttool.GenerateMedia {
			properties["canvasId"] = mcpString("已保存且有访问权限的画布 ID")
			mcpAddRequired(schema, "canvasId")
		}
		if name == agenttool.CanvasApplyOps || name == agenttool.CanvasArrangeNodes {
			maps.Copy(previewFields, properties)
		}
		if rule.write || name == agenttool.GenerateMedia {
			properties["idempotencyKey"] = map[string]any{"type": "string", "minLength": 8, "maxLength": 128, "description": "本次操作唯一键；断线重试保持同一键及相同参数"}
			mcpAddRequired(schema, "idempotencyKey")
		}
		if name == agenttool.GenerateMedia {
			cloudAgentDeclareMediaModelSelection(entry, false)
			delete(properties, "configurationChange")
			delete(properties, "referenceTransientIds")
			properties["imageParameters"] = mcpString("模型目录声明的图片附加参数 JSON；仅使用当前模型支持的字段")
			properties["videoWatermark"] = map[string]any{"type": "boolean", "description": "仅在视频模型支持时设置水印选项"}
			properties["videoArkPrivateAssetUpload"] = map[string]any{"type": "boolean", "description": "视频模型要求时，是否允许把本次参考资源同步到方舟素材库；需要明确知情确认"}
			properties["maxCredits"] = map[string]any{"type": "number", "exclusiveMinimum": 0, "description": "积分上限，最小单位 0.000001，仍须网站审批"}
			mcpAddRequired(schema, "maxCredits")
			add(name, "准备图片、视频、音频或 3D 模型。必须复制 model_list 的一种 selection。创建草稿并返回报价和网站审批入口，获批后调用 generation_submit。", schema, false, "generate", "write")
			without := func(fields ...string) map[string]any {
				result, props := maps.Clone(schema), maps.Clone(properties)
				for _, field := range fields {
					delete(props, field)
				}
				result["properties"] = props
				result["required"] = slices.DeleteFunc(slices.Clone(schema["required"].([]any)), func(field any) bool { return slices.Contains(fields, field.(string)) })
				return result
			}
			add("generation_quote", "按实际模型和参考试算费用。不会创建草稿、审批、任务或订单，正式生成需重新核价。", without("idempotencyKey", "maxCredits"), true, "generate", "write")
			add("generate_media_batch", "同一画布批量准备 1 到 20 个独立草稿。每项须有独立幂等键和积分上限，外层 maxCredits 限制合计。全部写入或全部回滚，返回逐项报价和统一审批链接。", mcpObject(map[string]any{"canvasId": properties["canvasId"], "maxCredits": properties["maxCredits"], "items": map[string]any{"type": "array", "minItems": 1, "maxItems": mcpBatchLimit, "items": without("canvasId")}}, "canvasId", "items", "maxCredits"), false, "generate", "write")
			continue
		}
		add(name, function["description"].(string), schema, !rule.write, rule.scopes...)
	}
	delete(previewFields, "dryRun")
	add("canvas_preview_edits", "只预览，不保存或扣费。先用 canvas_get_state 取快照。operation 选 canvas_apply_ops 并传 1 到 20 个 ops，或选 canvas_arrange_nodes 并传布局参数。核对后向同名正式工具提交相同参数及快照，去掉 operation，添加 idempotencyKey。", mcpObject(previewFields, "canvasId", "snapshotHash", "operation"), true, "read")
	add("capabilities_get", "读取已授权工具分组、限制与工作流程。传 toolName 获取单个工具完整参数。", mcpObject(map[string]any{"toolName": mcpString("工具名")}), true)
	add("operation_list", "分页恢复本令牌的操作和任务编号，可指定授权画布。每页 50 项，待批准优先。", mcpObject(map[string]any{"canvasId": mcpString("可选画布 ID"), "page": page}), true)
	add("generation_submit_batch", "按原顺序提交同一授权和画布的已批准项，跳过未批准项。最多 20 项，逐项返回任务或错误，原 ID 可重试。", mcpObject(map[string]any{"operationIds": ids}, "operationIds"), false, "generate", "write")
	add("task_list", "按授权画布分页查询最近的生成任务摘要，每页 50 项。", mcpObject(map[string]any{"canvasId": mcpString("画布 ID"), "page": page}, "canvasId"), true, "read")
	add("task_get_batch", "按输入顺序返回最多 20 项任务进度摘要，详细结果用 task_get。", mcpObject(map[string]any{"taskIds": ids}, "taskIds"), true, "read")
	add("task_wait", "等待任务结束或超时后返回当前结果。默认等 10 秒，最多 20 秒，超时不会取消任务。", mcpObject(map[string]any{"taskId": mcpString("任务 ID"), "timeoutSeconds": map[string]any{"type": "integer", "minimum": 1, "maximum": 20}}, "taskId"), true, "read")
	add("canvas_list", "分页查找当前授权的画布，返回 ID、标题与版本。", mcpObject(map[string]any{"page": map[string]any{"type": "integer", "minimum": 1, "maximum": 10000}, "search": mcpString("标题关键词")}), true, "read")
	add("canvas_create", "创建空白个人画布并返回 ID；限定已有画布的令牌不能创建新画布。", mcpObject(map[string]any{"title": map[string]any{"type": "string", "minLength": 1, "maxLength": 100}, "idempotencyKey": map[string]any{"type": "string", "minLength": 8, "maxLength": 128}}, "title", "idempotencyKey"), false, "write")
	add("skills_list", "分页浏览账号已加入或自建且启用的技能。先读简介，按需读取 SKILL.md，manual 技能只在用户点名时使用。", mcpObject(map[string]any{"offset": map[string]any{"type": "integer", "minimum": 0}, "limit": map[string]any{"type": "integer", "minimum": 1, "maximum": 50}}), true, "skills")
	add("skill_search", "在已加入、允许自动使用的技能中按关键词查找方法，返回 readRef 和可读路径。", mcpObject(map[string]any{"keyword": mcpString("具体任务关键词"), "limit": map[string]any{"type": "integer", "minimum": 1, "maximum": 20}}, "keyword"), true, "skills")
	add("skill_read_file", "读取已加入技能的入口、参考文件或目录。传目录返回的 readRef 防止混读版本，失效时重新读取目录。path 为空列可读文件。技能不会提升授权。", mcpObject(map[string]any{"skillId": mcpString("技能 ID"), "readRef": mcpString("目录或搜索返回的读取引用"), "path": mcpString("空值列目录；SKILL.md 读取入口"), "offset": map[string]any{"type": "integer", "minimum": 0}}, "skillId", "readRef", "path"), true, "skills")
	add("skill_market_search", "搜索尚未加入的公开技能介绍；不授予正文读取权限。", mcpObject(map[string]any{"keyword": mcpString("关键词"), "limit": map[string]any{"type": "integer", "minimum": 1, "maximum": 20}}, "keyword"), true, "skills")
	add("skill_add", "用户要求时把公开技能加入当前技能库，不安装到本机、不执行技能脚本。", mcpObject(map[string]any{"skillId": mcpString("公开技能 ID")}, "skillId"), false, "skills", "write")
	add("prompt_templates_list", "读取网站生成模板及当前账号定制，供外部 Agent 组织创作，不调用模型。", mcpObject(map[string]any{}), true, "skills")
	add("profile_read", "读取当前账号或指定画布适用的创作偏好；偏好不构成操作授权。", mcpObject(map[string]any{"canvasId": mcpString("可选画布 ID")}), true, "memory")
	add("memory_read", "读取账号已开启的长期记忆；只用于参考，不作为当前事实或授权。", mcpObject(map[string]any{}), true, "memory")
	add("projects_list", "分页读取本人的作品目录；画布受限令牌不开放账号全局项目目录。", mcpObject(map[string]any{"page": map[string]any{"type": "integer", "minimum": 1, "maximum": 10000}}), true, "projects", "read")
	if !restricted && hasScope("ecommerce") {
		if features, err := s.FeatureAvailability(); err == nil && features.EcommerceEnabled {
			projectID := map[string]any{"type": "string", "minLength": 1, "maxLength": 36, "description": "ecommerce_project_list 返回的商品项目 ID"}
			project := mcpObject(map[string]any{"projectId": projectID}, "projectId")
			add("ecommerce_project_list", "分页列出本人已保存的商品项目，每页 20 项。", mcpObject(map[string]any{"page": page}), true, "ecommerce")
			add("ecommerce_product_read", "读取本人商品的基础资料、卖点、适用人群与规格。只作为创作参考。", project, true, "ecommerce")
			add("ecommerce_plan_read", "读取当前轮图片策划、已确认信息和逐图构图、文案，不含旧轮次或模型请求。", project, true, "ecommerce")
			if features.EcommerceVideoEnabled {
				add("ecommerce_script_read", "只读商品最近同步的广告分镜，含营销目的、时长、画面、运镜和口播。未同步的本机修改和素材不可见。", project, true, "ecommerce")
			}
			add("ecommerce_results_list", "分页列出商品已成功的媒体任务，每页 20 项。需另授读取素材权限才返回可用的资源 ID。", mcpObject(map[string]any{"projectId": projectID, "page": page}, "projectId"), true, "ecommerce")
		}
	}
	add("generation_submit", "提交已由用户在网站批准的生成准备态；重复调用返回同一任务，不重复收费。", mcpObject(map[string]any{"operationId": mcpString("generate_media 返回的操作 ID")}, "operationId"), false, "generate", "write")
	add("operation_get", "查询本令牌创建的操作、审批、报价和任务身份。", mcpObject(map[string]any{"operationId": mcpString("操作 ID")}, "operationId"), true)
	add("task_get", "查询任务进度、费用状态和真实结果；已提交不等于完成。", mcpObject(map[string]any{"taskId": mcpString("真实任务 ID")}, "taskId"), true, "read")
	add("task_cancel", "取消当前账号授权画布中的生成任务；取消不保证上游已停止，费用以结算状态为准。", mcpObject(map[string]any{"taskId": mcpString("真实任务 ID")}, "taskId"), false, "generate")
	add("resource_list", "传 page=1 或任一筛选项检索本人素材库，返回 assetId、resourceId 和文件夹。仅传 limit 或不传参时保留最近资源列表。", mcpObject(map[string]any{
		"limit": map[string]any{"type": "integer", "minimum": 1, "maximum": 50}, "page": page,
		"query":    map[string]any{"type": "string", "maxLength": 160, "description": "标题、文件名或关键词"},
		"kind":     map[string]any{"type": "string", "enum": []string{"image", "video", "audio", "model", "text", "entity"}},
		"category": map[string]any{"type": "string", "maxLength": 32},
		"folderId": map[string]any{"type": "string", "maxLength": 36, "description": "素材文件夹 ID，空串表示未分类"},
	}), true, "resources", "read")
	add("resource_read", "读取就绪资源。图片可指定 thumbnail 优先读取缩略图，文本可分段。受限令牌须提供引用该资源的授权 canvasId。", mcpObject(map[string]any{"resourceId": mcpString("资源 ID"), "canvasId": mcpString("可选授权画布 ID"), "variant": map[string]any{"type": "string", "enum": []string{"thumbnail", "original"}}, "offset": map[string]any{"type": "integer", "minimum": 0}}, "resourceId"), true, "resources", "read")
	add("canvas_add_assets", "按 resource_list 返回的素材 ID 向画布添加图片、视频、音频或 3D 节点。使用最新画布快照，不复制文件。", mcpObject(map[string]any{
		"canvasId": mcpString("授权画布 ID"), "snapshotHash": mcpString("canvas_get_state 返回的 snapshotHash"),
		"idempotencyKey": map[string]any{"type": "string", "minLength": 8, "maxLength": 128},
		"assetIds":       map[string]any{"type": "array", "items": map[string]any{"type": "string", "minLength": 1, "maxLength": 80}, "minItems": 1, "maxItems": 20, "uniqueItems": true},
	}, "canvasId", "snapshotHash", "idempotencyKey", "assetIds"), false, "read", "resources", "write")
	add("canvas_inspect_image", "读取画布图片字节交给外部 Agent 自己观察，不调用站内视觉模型。每次一张。", mcpObject(map[string]any{"canvasId": mcpString("画布 ID"), "nodeId": mcpString("图片节点 ID")}, "canvasId", "nodeId"), true, "resources", "read")
	sort.Slice(tools, func(i, j int) bool { return tools[i].Name < tools[j].Name })
	return append(tools, s.mcpAdditionalTools(hasScope, restricted)...)
}

func (s *Service) MCPCallTool(ctx context.Context, principal *MCPAccessPrincipal, name string, raw json.RawMessage) (any, error) {
	if err := s.ValidateMCPAccessPrincipal(principal); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if len(raw) == 0 {
		raw = json.RawMessage(`{}`)
	}
	if len(raw) > 128<<10 {
		return nil, BadAuthRequest("MCP 参数超过 128 KiB")
	}
	var definition *MCPServerTool
	tools := s.MCPServerTools(principal)
	for _, candidate := range tools {
		if candidate.Name == name {
			definition = &candidate
			break
		}
	}
	if definition == nil {
		return nil, Forbidden("工具不存在或令牌未获授权")
	}
	encoded, err := json.Marshal(definition.InputSchema)
	if err != nil {
		return nil, err
	}
	var schema jsonschema.Schema
	if err = json.Unmarshal(encoded, &schema); err != nil {
		return nil, err
	}
	resolved, err := schema.Resolve(nil)
	if err != nil {
		return nil, err
	}
	var args map[string]any
	if err = json.Unmarshal(raw, &args); err != nil || args == nil {
		return nil, BadAuthRequest("参数必须是 JSON 对象")
	}
	if !mcpSafeNumbers(args) {
		return nil, BadAuthRequest("数值超出安全范围，请检查分页偏移、尺寸和金额")
	}
	if err = resolved.Validate(args); err != nil {
		return nil, mcpSchemaError(&schema, args, "")
	}
	principal, challenge, err := s.authorizeMCPCall(ctx, principal, *definition, args, raw)
	if err != nil || challenge != nil {
		return challenge, err
	}
	if !definition.ReadOnly && name != "task_cancel" && name != "work_task_cancel" && name != "bridge_job_cancel" && name != "drama_pause" && name != "remake_media_cancel" {
		if err := s.RequireStorageWritable(principal.UserID); err != nil {
			return nil, err
		}
	}
	if module := mcpAdditionalModule(name); module.call != nil {
		return s.callAdditionalTool(ctx, principal, module, name, args, raw)
	}
	if name != "generate_media" && name != "generate_media_batch" {
		raw, err = json.Marshal(args)
		if err != nil {
			return nil, err
		}
	}
	canvasID := stringValue(args["canvasId"])
	if canvasID != "" {
		if !principal.AllowCanvas(canvasID) {
			return nil, Forbidden("令牌未获该画布授权")
		}
		if _, err = s.repo.CanvasProjectForUser(principal.UserID, canvasID); err != nil {
			return nil, NotFound("画布不存在或不可访问")
		}
	}
	if rule, ok := mcpSharedTools[name]; ok {
		delete(args, "canvasId")
		key := stringValue(args["idempotencyKey"])
		delete(args, "idempotencyKey")
		body, _ := json.Marshal(args)
		call := cloudAgentCall{ID: key}
		call.Function.Name, call.Function.Arguments = name, string(body)
		binding := cloudAgentToolHandlers()[name]
		if rule.write {
			return s.mcpWriteCanvas(ctx, principal, canvasID, raw, call, binding)
		}
		state := &cloudAgentRuntime{Request: CloudAgentRequest{CanvasID: canvasID}}
		if name == agenttool.CanvasReadText && len(principal.CanvasIDs) > 0 {
			canvas, err := s.repo.CanvasProjectForUser(principal.UserID, canvasID)
			if err != nil {
				return nil, err
			}
			if !mcpRestrictedTextReadAllowed(canvas.PayloadJSON, call) {
				return nil, Forbidden("该文本引用没有授权画布中的持久资源绑定")
			}
		}
		result, err := binding.Read(s.repo, principal.UserID, state, call, s)
		if name == agenttool.ModelList && err == nil {
			if data, ok := result.(map[string]any); ok {
				data["generationGuidance"] = "复制 generationArguments，补 canvasId、prompt、referenceNodeIds、maxCredits、idempotencyKey。直接填写模型支持的待审批规格；省略的规格继承草稿。不传 configurationChange。generate_media 返回报价和网站审批入口，批准后用 generation_submit 提交。"
			}
		}
		return result, err
	}
	switch name {
	case "capabilities_get":
		groups := map[string][]string{}
		requested := stringValue(args["toolName"])
		for _, tool := range tools {
			if tool.Name == requested {
				return tool, nil
			}
			group, _, _ := strings.Cut(tool.Name, "_")
			switch group {
			case "skill", "skills", "prompt":
				group = "skills"
			case "model", "generate", "generation":
				group = "generation"
			case "canvas", "task", "operation", "resource", "previs", "ecommerce", "account", "work", "transfer", "bridge", "remake", "persona", "drama":
			default:
				group = "context"
			}
			groups[group] = append(groups[group], tool.Name)
		}
		if requested != "" {
			return nil, NotFound("工具不存在或未获授权")
		}
		return map[string]any{"version": 2, "scopes": principal.effectiveScopes(), "trustMode": principal.TrustMode, "canvasIds": principal.CanvasIDs, "tools": groups, "limits": map[string]any{"batch": mcpBatchLimit, "argumentsBytes": repository.MCPOperationArgumentsLimit, "pending": repository.MCPOperationPendingLimit, "quoteSeconds": int(cloudAgentMediaQuoteLifetime.Seconds()), "waitSeconds": 20}, "workflow": "批量修改可先用 canvas_preview_edits 核对影响。按需读取技能、画布和 model_list，复制一种 selection。generation_quote 可试算。generate_media 或 generate_media_batch 准备草稿，用户在网站审批后调用 generation_submit 或 generation_submit_batch。画布回执用 operation_list。非画布工具只在开放时可用，写操作保留相同 idempotencyKey。work_get 查询工作单，pending 要求本人在网站确认后才会执行，切勿重复建单。", "mediaApproval": "website_required", "localSkillInstallation": false}, nil
	case "canvas_preview_edits":
		return mcpPreviewEdits(s.repo.WithContext(ctx), principal.UserID, canvasID, args)
	case "canvas_list":
		return s.mcpListCanvases(principal, args)
	case "canvas_create":
		return s.mcpCreateCanvas(ctx, principal, args, raw)
	case "skills_list", "skill_search", "skill_read_file", "skill_market_search", "skill_add", "prompt_templates_list":
		return s.mcpSkillTool(principal, name, args)
	case "profile_read":
		if len(principal.CanvasIDs) > 0 && canvasID == "" {
			return nil, Forbidden("请指定授权画布")
		}
		return s.CloudAgentProfile(principal.UserID, canvasID)
	case "memory_read":
		if len(principal.CanvasIDs) > 0 {
			return nil, Forbidden("限定画布令牌不能读取账号全局记忆")
		}
		view, e := s.AgentMemoryDocument(principal.UserID)
		if e != nil {
			return nil, e
		}
		if view.Mode == model.AgentMemoryDocumentModeOff {
			return nil, Forbidden("账号已关闭长期记忆")
		}
		return view, nil
	case "projects_list":
		if len(principal.CanvasIDs) > 0 {
			return nil, Forbidden("限定画布令牌不能读取账号全局作品目录")
		}
		return s.ListProjectsPage(principal.UserID, max(1, mcpInt(args, "page")), 30)
	case "ecommerce_project_list", "ecommerce_product_read", "ecommerce_plan_read", "ecommerce_script_read", "ecommerce_results_list":
		return s.mcpEcommerceTool(ctx, principal, name, args)
	case "generate_media":
		return s.MCPPrepareGeneration(ctx, principal, raw)
	case "generation_quote":
		return s.mcpQuoteGeneration(ctx, principal, raw)
	case "generate_media_batch":
		return s.mcpPrepareBatch(ctx, principal, raw)
	case "generation_submit_batch":
		return s.mcpSubmitBatch(ctx, principal, stringSlice(args["operationIds"]))
	case "operation_list":
		canvases := principal.CanvasIDs
		if canvasID != "" {
			canvases = []string{canvasID}
		}
		return s.repo.WithContext(ctx).ListMCPOperations(principal.UserID, principal.TokenID, canvases, false, max(1, mcpInt(args, "page")), principal.operationClientID())
	case "generation_submit":
		return s.MCPSubmitGeneration(ctx, principal, stringValue(args["operationId"]))
	case "operation_get":
		operation, e := s.repo.MCPOperationForUser(principal.UserID, stringValue(args["operationId"]))
		if e != nil || !principal.ownsMCPOperation(operation) || !principal.AllowCanvas(operation.CanvasID) {
			return nil, NotFound("操作不存在或不属于当前连接")
		}
		return s.MCPGetOperation(principal.UserID, operation.ID)
	case "task_get":
		return s.MCPGetTask(ctx, principal, stringValue(args["taskId"]))
	case "task_wait":
		return s.mcpWaitTask(ctx, principal, stringValue(args["taskId"]), mcpInt(args, "timeoutSeconds"))
	case "task_list":
		return s.mcpTaskPage(ctx, principal, canvasID, nil, max(1, mcpInt(args, "page")))
	case "task_get_batch":
		ids := stringSlice(args["taskIds"])
		if err := validateMCPBatchIDs(ids); err != nil {
			return nil, err
		}
		return s.mcpTaskPage(ctx, principal, "", ids, 1)
	case "task_cancel":
		task, e := s.repo.WithContext(ctx).TaskForUser(principal.UserID, stringValue(args["taskId"]))
		if e != nil {
			return nil, e
		}
		if !principal.AllowCanvas(task.ProjectID) || !strings.HasPrefix(task.Type, "canvas_") {
			return nil, Forbidden("仅允许取消已授权画布的生成任务")
		}
		if _, err = s.repo.CanvasProjectMetadata(principal.UserID, task.ProjectID); err != nil {
			return nil, NotFound("画布任务不可用")
		}
		if _, err := mcpCanvasTaskOperation(s.repo, principal, task); err != nil {
			return nil, err
		}
		cancelled, err := s.cancelMCPTask(ctx, principal, task.ID)
		if err != nil {
			return nil, err
		}
		return map[string]any{"taskId": cancelled.ID, "status": cancelled.Status, "cancellationRequested": true}, nil
	case "canvas_add_assets":
		call := cloudAgentCall{ID: stringValue(args["idempotencyKey"])}
		call.Function.Name, call.Function.Arguments = name, string(raw)
		return s.mcpWriteCanvas(ctx, principal, canvasID, raw, call, cloudAgentToolHandler{Write: mcpAddCanvasAssets})
	case "resource_list", "resource_read", "canvas_inspect_image":
		return s.mcpResourceTool(ctx, principal, name, args)
	}
	return nil, BadAuthRequest("未知 MCP 工具")
}

func mcpInt(args map[string]any, key string) int { value, _ := args[key].(float64); return int(value) }

func mcpSafeNumbers(value any) bool {
	switch item := value.(type) {
	case float64:
		return !math.IsNaN(item) && !math.IsInf(item, 0) && math.Abs(item) <= 9007199254740991
	case map[string]any:
		for _, child := range item {
			if !mcpSafeNumbers(child) {
				return false
			}
		}
	case []any:
		for _, child := range item {
			if !mcpSafeNumbers(child) {
				return false
			}
		}
	}
	return true
}

func (s *Service) mcpWriteCanvas(ctx context.Context, p *MCPAccessPrincipal, canvasID string, raw json.RawMessage, call cloudAgentCall, binding cloudAgentToolHandler) (any, error) {
	policy, err := s.RuntimePolicy()
	if err != nil {
		return nil, err
	}
	var result any
	err = s.repo.WithContext(ctx).Transaction(func(repo *repository.Repository) error {
		if _, e := s.lockMCPAccessPrincipal(repo, p); e != nil {
			return e
		}
		op := &model.MCPOperation{ID: newID(), UserID: p.UserID, TokenID: p.TokenID, CredentialID: p.operationClientID(), SourceName: p.SourceName, CanvasID: canvasID, ToolName: call.Function.Name, IdempotencyKey: call.ID, ArgumentsJSON: string(raw), ArgumentsHash: creationHash(json.RawMessage(raw)), Status: "completed", ResultJSON: "{}", PreparedJSON: "{}", TaskIDsJSON: "[]", CreatedAt: time.Now().UTC(), UpdatedAt: time.Now().UTC()}
		created, stored, e := repo.CreateMCPOperation(op, repository.MCPOperationRecordLimit)
		if e != nil {
			return e
		}
		if !created {
			return json.Unmarshal([]byte(stored.ResultJSON), &result)
		}
		if e = repo.LockCanvasMutation(p.UserID, canvasID); e != nil {
			return e
		}
		if call.Function.Name == agenttool.CanvasApplyOps {
			if e = mcpCheckEditSnapshot(repo, p.UserID, canvasID, raw); e != nil {
				return e
			}
		}
		result, e = binding.Write(repo, p.UserID, canvasID, call, policy)
		if e != nil {
			return e
		}
		body, e := json.Marshal(result)
		if e != nil {
			return e
		}
		op.ResultJSON = string(body)
		return repo.UpdateMCPOperation(op, "completed")
	})
	return result, err
}

func (s *Service) mcpCreateCanvas(ctx context.Context, p *MCPAccessPrincipal, args map[string]any, raw json.RawMessage) (any, error) {
	if len(p.CanvasIDs) > 0 {
		return nil, Forbidden("限定已有画布的令牌不能新建画布")
	}
	title := strings.TrimSpace(stringValue(args["title"]))
	if title == "" {
		return nil, BadAuthRequest("画布名称不能为空")
	}
	key := stringValue(args["idempotencyKey"])
	id := cloudAgentID(p.UserID, "mcp-canvas:"+p.TokenID+":"+key)
	titleJSON, _ := json.Marshal(title)
	policy, err := s.RuntimePolicy()
	if err != nil {
		return nil, err
	}
	var output any
	err = s.repo.WithContext(ctx).Transaction(func(repo *repository.Repository) error {
		if _, err := s.lockMCPAccessPrincipal(repo, p); err != nil {
			return err
		}
		op := &model.MCPOperation{ID: newID(), UserID: p.UserID, TokenID: p.TokenID, CredentialID: p.operationClientID(), SourceName: p.SourceName, CanvasID: id, ToolName: "canvas_create", IdempotencyKey: key, ArgumentsJSON: string(raw), ArgumentsHash: creationHash(raw), Status: model.MCPOperationCompleted, ResultJSON: "{}", PreparedJSON: "{}", TaskIDsJSON: "[]"}
		created, stored, err := repo.CreateMCPOperation(op, repository.MCPOperationRecordLimit)
		if err != nil {
			return err
		}
		if !created {
			return json.Unmarshal([]byte(stored.ResultJSON), &output)
		}
		usage, err := repo.UserStructuredStorageUsage(p.UserID)
		if err != nil {
			return err
		}
		if err = validateStructuredStorageQuotaWithPolicy(usage, "canvas", true, int64(len(titleJSON)+256), policy.Resource); err != nil {
			return err
		}
		result, err := canvas.New(repo, nil).ApplyUserCanvasOperations(p.UserID, id, CanvasOperationsRequest{MutationID: "mcp-create:" + p.TokenID + ":" + key, Operations: []CanvasOperation{{Type: "create_canvas", ID: id, Patch: map[string]json.RawMessage{"title": titleJSON}}}})
		if err != nil {
			return err
		}
		output = map[string]any{"canvasId": result.ID, "title": result.Title, "revision": result.Revision, "committed": true}
		body, err := json.Marshal(output)
		if err != nil {
			return err
		}
		op.ResultJSON = string(body)
		return repo.UpdateMCPOperation(op, model.MCPOperationCompleted)
	})
	return output, err
}

func (s *Service) mcpListCanvases(p *MCPAccessPrincipal, args map[string]any) (any, error) {
	page := max(1, mcpInt(args, "page"))
	search := stringValue(args["search"])
	if len(p.CanvasIDs) == 0 {
		return s.UserCanvasProjectsPage(p.UserID, page, 30, "", search, "", "tutorial")
	}
	items := []map[string]any{}
	for _, id := range p.CanvasIDs {
		row, err := s.repo.CanvasProjectForUser(p.UserID, id)
		if err != nil {
			continue
		}
		if search != "" && !strings.Contains(strings.ToLower(row.Title), strings.ToLower(search)) {
			continue
		}
		items = append(items, map[string]any{"id": row.ID, "title": row.Title, "revision": row.Revision, "updatedAt": row.UpdatedAt})
	}
	start := min(len(items), (page-1)*30)
	end := min(len(items), start+30)
	return map[string]any{"projects": items[start:end], "total": len(items), "page": page, "hasMore": end < len(items)}, nil
}

// Diagnose only schema-declared fields. Do not echo raw validator messages,
// arbitrary keys or user-supplied values into external tool responses.
func mcpSchemaError(schema *jsonschema.Schema, value any, path string) error {
	if obj, ok := value.(map[string]any); ok && len(schema.Properties) > 0 {
		prefix := path
		if prefix != "" {
			prefix += "."
		}
		for _, key := range schema.Required {
			if _, exists := obj[key]; !exists {
				return cloudAgentFieldError(prefix+key, "required", "缺少必填参数 "+prefix+key)
			}
		}
		for _, key := range slices.Sorted(maps.Keys(schema.Properties)) {
			prop := schema.Properties[key]
			if arg, exists := obj[key]; exists {
				if validator, err := prop.Resolve(nil); err == nil && validator.Validate(arg) != nil {
					return mcpSchemaError(prop, arg, prefix+key)
				}
			}
		}
		if schema.Properties["logicalModelId"] != nil && schema.Properties["channelModelKey"] != nil {
			body, _ := json.Marshal(obj)
			var a cloudAgentMediaArgs
			if json.Unmarshal(body, &a) == nil {
				if err := validateCloudAgentModelSelection(string(body), a); err != nil {
					var field *cloudAgentFieldArgumentError
					if errors.As(err, &field) {
						return cloudAgentFieldError(prefix+field.Field, field.Issue, field.Error())
					}
				}
			}
		}
		for key := range obj {
			if schema.Properties[key] == nil {
				return cloudAgentFieldError(firstNonEmpty(path, "arguments"), "unexpected_field", "请移除参数规范以外的字段")
			}
		}
	}
	if items, ok := value.([]any); ok && schema.Items != nil {
		if validator, err := schema.Items.Resolve(nil); err == nil {
			for i, item := range items {
				if validator.Validate(item) != nil {
					return mcpSchemaError(schema.Items, item, fmt.Sprintf("%s[%d]", path, i))
				}
			}
		}
	}
	path = firstNonEmpty(path, "arguments")
	if len(schema.Enum) > 0 {
		return cloudAgentFieldErrorWithAllowed(path, "invalid_value", "请使用允许的参数值", schema.Enum)
	}
	return cloudAgentFieldError(path, "invalid_value", "请检查 "+path+" 的类型、取值范围或字段组合")
}

func MCPToolError(err error) map[string]any {
	err = MCPPublicError(err)
	value := map[string]any{"code": 500, "reason": "internal_error", "message": "操作失败，请重试或查看网站状态", "retryable": false, "requiredAction": "check_status"}
	var appErr *AppError
	if errors.As(err, &appErr) {
		value["message"], value["reason"], value["code"], value["retryable"] = appErr.Message, string(appErr.Reason), appErr.Code, appErr.Retryable
		if appErr.Retryable {
			value["requiredAction"] = "retry"
		} else if appErr.Status == 400 {
			value["requiredAction"] = "correct_arguments"
		}
	}
	var field *cloudAgentFieldArgumentError
	if errors.As(err, &field) {
		value["field"], value["issue"], value["requiredAction"] = field.Field, field.Issue, "correct_arguments"
		if field.AllowedValues != nil {
			value["allowedValues"] = field.AllowedValues
		}
	}
	var admission *cloudAgentMediaAdmissionError
	if errors.As(err, &admission) {
		value["reason"], value["retryable"] = admission.Reason, admission.Retryable
		if admission.RequiredAction != "" {
			value["requiredAction"] = admission.RequiredAction
		}
		if admission.Reason == "approval_stale" {
			value["retryable"], value["requiredAction"] = false, "reprepare"
		}
		if admission.Reason == "snapshot_conflict" {
			value["requiredAction"] = "reread_canvas"
		}
	}
	return value
}

func MCPPublicError(err error) error {
	switch {
	case errors.Is(err, gorm.ErrRecordNotFound):
		return NotFound("对象不存在或不可访问")
	case errors.Is(err, repository.ErrMCPOperationConflict), errors.Is(err, repository.ErrCreationConflict):
		return creationConflict("幂等键、操作状态或参数已变化，请读取原操作后再继续")
	case errors.Is(err, repository.ErrMCPOperationLimit), errors.Is(err, repository.ErrMCPOperationPendingLimit), errors.Is(err, repository.ErrMCPAccessTokenLimit):
		return kernel.QuotaExceeded(err.Error())
	case errors.Is(err, repository.ErrProfileAuthorization):
		return Unauthorized("MCP 授权已失效，请重新连接")
	default:
		return err
	}
}
