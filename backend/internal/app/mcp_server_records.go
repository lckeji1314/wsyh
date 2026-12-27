package app

import (
	"context"
	"encoding/json"
	"maps"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type mcpRecordType struct {
	kind, prefix, label, scope string
}

var mcpRecordTypes = []mcpRecordType{
	{"persona", "persona_record_", "数字人档案", "digital_human"},
	{"performance", "persona_performance_", "数字人作品", "digital_human"},
	{"template", "remake_template_", "复刻模板", "remake"},
	{"remake", "remake_record_", "复刻记录", "remake"},
}

func mcpRecordAction(name string) (mcpRecordType, string) {
	for _, item := range mcpRecordTypes {
		if action, ok := strings.CutPrefix(name, item.prefix); ok {
			return item, action
		}
	}
	return mcpRecordType{}, ""
}

func mcpRecordTools() []MCPServerTool {
	id := map[string]any{"type": "string", "minLength": 1, "maxLength": 64, "description": "记录 ID"}
	version := map[string]any{"type": "integer", "minimum": 1}
	page := map[string]any{"type": "integer", "minimum": 1, "maximum": 10000}
	offset := map[string]any{"type": "integer", "minimum": 0, "description": "沿用上页 nextOffset，并指定同一 version"}
	key := map[string]any{"type": "string", "minLength": 8, "maxLength": 128}
	var tools []MCPServerTool
	for _, item := range mcpRecordTypes {
		add := func(action, description string, schema map[string]any, readOnly bool) {
			scopes := []string{item.scope + "_read"}
			if !readOnly {
				scopes = append(scopes, item.scope+"_write")
			}
			tools = append(tools, MCPServerTool{Name: item.prefix + action, Description: description, InputSchema: schema, ReadOnly: readOnly, Scopes: scopes})
		}
		history := "只保留最新进度。"
		if item.kind == "persona" || item.kind == "template" {
			history = "按版本从新到旧排列。"
		}
		add("list", "列出个人"+item.label+"，每页 20 条摘要。", mcpObject(map[string]any{"page": page}), true)
		add("versions", "列出"+item.label+"版本，每页 20 条。"+history, mcpObject(map[string]any{"recordId": id, "page": page}, "recordId"), true)
		add("get", "读取"+item.label+"，默认当前版本。大记录按 nextOffset 拼接 dataJSON。含素材需 resources，含数字人需 digital_human_read。", mcpObject(map[string]any{"recordId": id, "version": version, "offset": offset}, "recordId"), true)
		add("delete", "申请删除"+item.label+"及全部历史版本，需本人在网站确认。保留素材和已提交任务。", mcpObject(map[string]any{"recordId": id, "version": version, "idempotencyKey": key}, "recordId", "version", "idempotencyKey"), false)
		// 数字人档案使用 persona_save 的造型、音色和来源校验，不开放原始 JSON 写入。
		if item.kind == "persona" {
			continue
		}
		data, description := mcpRecordDataSchema(item.kind)
		add("save", "保存"+item.label+"。新建传 name 和 data，修改须附 recordId 和当前 version，可仅改名。"+description, mcpObject(map[string]any{
			"recordId": id, "version": version, "idempotencyKey": key,
			"name": map[string]any{"type": "string", "minLength": 1, "maxLength": 120}, "data": data,
		}, "name", "idempotencyKey"), false)
	}
	return tools
}

func mcpRecordDataSchema(kind string) (map[string]any, string) {
	str := map[string]any{"type": "string"}
	id := map[string]any{"type": "string", "minLength": 1, "maxLength": 64}
	medium := map[string]any{"type": "string", "enum": []string{"image", "video", "text"}}
	person := mcpObject(map[string]any{"id": id, "version": map[string]any{"type": "integer", "minimum": 1}}, "id", "version")
	person["description"] = "本人已保存的数字人档案 ID 和版本，需 digital_human_read"
	if kind == "performance" {
		segment := mcpObject(map[string]any{"text": str, "audioResourceId": id}, "text")
		return mcpObject(map[string]any{
			"person": person, "format": map[string]any{"type": "string", "enum": []string{"act", "speak", "silent", "drive", "image", "audio"}},
			"model": str, "seconds": str, "ratio": str, "resolution": str, "direction": str, "useMotion": map[string]any{"type": "boolean"},
			"audioResourceId": id, "segments": map[string]any{"type": "array", "minItems": 1, "items": segment},
		}, "person", "format", "model", "segments"), "仅保存未生成的片段，使用指定档案快照。素材需 resources，肖像及音频授权由本人在网站确认。"
	}
	ms := map[string]any{"type": "integer", "minimum": 0}
	shot := map[string]any{"id": id, "startMs": ms, "endMs": ms, "durationMs": ms}
	for _, key := range []string{"title", "prompt", "motion", "action", "light", "rhythm"} {
		shot[key] = str
	}
	if kind == "remake" {
		for _, key := range []string{"facts", "uncertainty", "subject", "scene", "props", "sound", "copy", "firstPrompt", "lastPrompt"} {
			shot[key] = str
		}
		shot["firstResourceId"], shot["middleResourceId"], shot["lastResourceId"] = id, id, id
	}
	fields := map[string]any{
		"kind": medium, "summary": str, "prompt": str, "style": str, "continuity": str,
		"shots": map[string]any{"type": "array", "items": mcpObject(shot, "id", "title", "prompt", "startMs", "endMs")},
	}
	if kind == "remake" {
		fields["hook"], fields["copy"], fields["uncertainty"] = str, str, str
	}
	plan := mcpObject(fields, "kind", "summary", "prompt", "shots")
	if kind == "template" {
		return mcpObject(map[string]any{
			"kind": medium, "plan": plan, "slots": map[string]any{"type": "array", "items": str},
			"origin": map[string]any{"type": "string", "enum": []string{"commerce", "remake"}},
		}, "kind", "plan"), "用 {{主体}} 等占位符，slots 按内容重新提取。不要带素材、价格、联系方式或凭证。"
	}
	draft := mcpObject(map[string]any{
		"source": mcpObject(map[string]any{"kind": medium, "resourceId": id, "text": str, "name": str}, "kind", "name"),
		"plan":   plan, "original": plan, "persona": map[string]any{"anyOf": []any{person, map[string]any{"type": "null"}}, "description": "只指定档案 ID 和版本，传 null 移除人物"},
		"replacements": mcpObject(map[string]any{"subjectResourceId": id, "productResourceId": id, "sceneResourceId": id, "styleResourceId": id}),
	}, "plan")
	return mcpObject(map[string]any{"type": map[string]any{"type": "string", "enum": []string{"draft"}}, "draft": draft}, "type", "draft"),
		"仅编辑草稿。新建须有 source，original 默认取 plan。更新保留原片、分析证据和原稿。引用素材需 resources，引用数字人需 digital_human_read。"
}

func (s *Service) mcpRecordTool(ctx context.Context, p *MCPAccessPrincipal, name string, args map[string]any) (any, error) {
	item, action := mcpRecordAction(name)
	if item.kind == "" || !p.HasScope(item.scope+"_read") || len(p.CanvasIDs) > 0 {
		return nil, Forbidden("当前授权不能访问个人创作记录")
	}
	id := stringValue(args["recordId"])
	version := int64(mcpInt(args, "version"))
	switch action {
	case "list", "versions":
		if action == "versions" && id == "" {
			return nil, BadAuthRequest("请选择记录")
		}
		const size = 20
		page := max(1, mcpInt(args, "page"))
		rows, err := s.repo.WithContext(ctx).MCPCreativeRecordPage(p.UserID, item.kind, id, page, size)
		if err != nil {
			return nil, err
		}
		if id != "" && page == 1 && len(rows) == 0 {
			return nil, NotFound("记录不存在或无权访问")
		}
		items := make([]map[string]any, 0, min(size, len(rows)))
		for _, row := range rows[:min(size, len(rows))] {
			items = append(items, map[string]any{"recordId": row.ID, "kind": row.Kind, "name": mcpRecordName(row.Name), "version": row.Version, "createdAt": row.CreatedAt, "updatedAt": row.UpdatedAt})
		}
		return map[string]any{"page": page, "items": items, "hasMore": len(rows) > size}, nil
	case "get":
		offset := mcpInt(args, "offset")
		if offset > 0 && version == 0 {
			return nil, BadAuthRequest("分段读取时请指定首段返回的版本")
		}
		record, err := s.mcpCreativeRecord(ctx, p, item.kind, id, version)
		if err != nil {
			return nil, err
		}
		return mcpRecordPage(record, offset)
	case "save", "delete":
		if !p.HasScope(item.scope+"_write") || (action == "save" && item.kind == "persona") {
			return nil, Forbidden("当前授权不能修改这类记录")
		}
		if action == "save" {
			if err := s.checkMCPRecordWriteAccess(ctx, p, item.kind, id, version, args); err != nil {
				return nil, err
			}
		}
		return s.prepareMCPWork(ctx, p, name, args)
	}
	return nil, BadAuthRequest("未知创作记录操作")
}

// 供已验证工作单使用。账号、记录类型和版本必须同时匹配，素材仍需属于本人且可用。
func (s *Service) mcpReadCreativeRecord(ctx context.Context, userID, kind, id string, version int64) (*CreativeRecordOutput, error) {
	if userID == "" || !creativeKind(kind) || version < 0 || validateCloudAgentID(id, "记录 ID", 64) != nil {
		return nil, BadAuthRequest("请核对记录类型、编号和版本")
	}
	repo := s.repo.WithContext(ctx)
	row, err := repo.MCPCreativeRecord(userID, kind, id, version)
	if err != nil {
		return nil, creationError(err)
	}
	record := &CreativeRecordOutput{
		ID: row.ID, CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt,
		CreativeRecordInput: CreativeRecordInput{Kind: row.Kind, Name: row.Name, Version: row.Version, Data: json.RawMessage(row.DataJSON)},
	}
	ids, err := creativeResourceIDs(record.CreativeRecordInput)
	if err != nil {
		return nil, err
	}
	if ready, err := repo.RemakeMediaReady(userID, ids); err != nil {
		return nil, err
	} else if !ready {
		return nil, NotFound("记录引用的素材不可用")
	}
	return record, nil
}

func (s *Service) mcpCreativeRecord(ctx context.Context, p *MCPAccessPrincipal, kind, id string, version int64) (*CreativeRecordOutput, error) {
	scope := "remake_read"
	if kind == "persona" || kind == "performance" {
		scope = "digital_human_read"
	}
	if !p.HasScope(scope) || len(p.CanvasIDs) > 0 {
		return nil, Forbidden("当前授权不能读取这类记录")
	}
	record, err := s.mcpReadCreativeRecord(ctx, p.UserID, kind, id, version)
	if err != nil {
		return nil, err
	}
	var data map[string]any
	if err := json.Unmarshal(record.Data, &data); err != nil {
		return nil, err
	}
	if err := mcpRecordDataAccess(p, data); err != nil {
		return nil, err
	}
	// 先检查完整文本，再对同一份规范化 JSON 分段，避免凭证或链接跨越两个分段。
	if mcpRecordPrivate(data) {
		return nil, Forbidden("记录含外部链接或敏感内容，请在网站核对后再读取")
	}
	record.Data, err = json.Marshal(data)
	if err != nil {
		return nil, err
	}
	return record, nil
}

var mcpRecordField = strings.NewReplacer("_", "", "-", "")

func mcpRecordDataAccess(p *MCPAccessPrincipal, data any) error {
	return checkMCPRecordScopes(p.HasScope, data)
}

func checkMCPRecordScopes(hasScope func(string) bool, data any) error {
	switch v := data.(type) {
	case map[string]any:
		for key, child := range v {
			field := strings.ToLower(mcpRecordField.Replace(key))
			if child != nil && (field == "persona" || field == "person" || field == "voiceid" || field == "voicemodel" || field == "outfits") && !hasScope("digital_human_read") {
				return Forbidden("记录含数字人信息，需要数字人读取权限")
			}
			if !hasScope("resources") && child != nil && child != "" && (strings.HasSuffix(field, "resourceid") || strings.HasSuffix(field, "resourceids") || field == "storagekey") {
				return Forbidden("记录含素材引用，需要素材读取权限")
			}
			if err := checkMCPRecordScopes(hasScope, child); err != nil {
				return err
			}
		}
	case []any:
		for _, child := range v {
			if err := checkMCPRecordScopes(hasScope, child); err != nil {
				return err
			}
		}
	case string:
		if !hasScope("resources") && strings.Contains(strings.ToLower(v), "resource:") {
			return Forbidden("记录含素材引用，需要素材读取权限")
		}
	}
	return nil
}

func (s *Service) checkMCPRecordWriteAccess(ctx context.Context, p *MCPAccessPrincipal, kind, id string, version int64, args map[string]any) error {
	data, _ := args["data"].(map[string]any)
	if err := mcpRecordDataAccess(p, data); err != nil {
		return err
	}
	draft, _ := data["draft"].(map[string]any)
	ref, _ := draft["persona"].(map[string]any)
	if kind == "performance" {
		ref, _ = data["person"].(map[string]any)
	}
	if ref != nil && !p.HasScope("resources") {
		if _, err := s.mcpCreativeRecord(ctx, p, "persona", stringValue(ref["id"]), int64(mcpInt(ref, "version"))); err != nil {
			return err
		}
	}
	if id != "" && version > 0 && (!p.HasScope("resources") || (kind == "remake" && !p.HasScope("digital_human_read"))) {
		// 修改时可能会继承旧记录的素材、数字人和分析证据。
		row, err := s.mcpCreativeRecord(ctx, p, kind, id, 0)
		if err != nil {
			return err
		}
		if row.Version != version {
			return creationConflict("记录已更新，请读取最新版本")
		}
	}
	return nil
}

func mcpRecordName(name string) string {
	if strings.Contains(name, "wsyh_setup_") || strings.Contains(strings.ToLower(name), "resource:") {
		return "[名称已隐藏]"
	}
	return mcpEcommerceText(name)
}

func mcpRecordPage(record *CreativeRecordOutput, offset int) (any, error) {
	out := map[string]any{"recordId": record.ID, "kind": record.Kind, "version": record.Version, "name": mcpRecordName(record.Name), "createdAt": record.CreatedAt, "updatedAt": record.UpdatedAt}
	content := record.Data
	if offset < 0 || offset >= len(content) || !utf8.RuneStart(content[offset]) {
		return nil, BadAuthRequest("读取位置无效，请使用上页返回的 nextOffset")
	}
	const limit = 48 << 10
	if len(content) <= limit && offset == 0 {
		out["data"], out["hasMore"] = content, false
		return out, nil
	}
	end := min(offset+limit, len(content))
	for end < len(content) && !utf8.RuneStart(content[end]) {
		end--
	}
	out["dataJSON"], out["offset"], out["nextOffset"], out["hasMore"] = string(content[offset:end]), offset, end, end < len(content)
	return out, nil
}

func mcpRecordPrivate(value any) bool {
	switch v := value.(type) {
	case map[string]any:
		for k, child := range v {
			if mcpRecordPrivate(k) || mcpRecordPrivate(child) {
				return true
			}
		}
	case []any:
		for _, child := range v {
			if mcpRecordPrivate(child) {
				return true
			}
		}
	case string:
		return mcpEcommercePrivateText(v) || strings.Contains(v, "wsyh_setup_")
	}
	return false
}

// 同一份记录准备逻辑用于预览和执行。指纹覆盖实际将保存的人物快照，客户端无权写入授权字段、回执或任务状态。
type mcpRecordChange struct {
	item            mcpRecordType
	id              string
	req             CreativeRecordInput
	remove, consent bool
	resources       string
	resourceIDs     []string
	details         map[string]any
}

func (c *mcpRecordChange) spec() mcpWorkSpec {
	title := "新建" + c.item.label
	summary := mcpRecordName(c.req.Name)
	if c.remove {
		title = "删除" + c.item.label
		summary += "。同时移除全部历史版本，无法恢复。保留素材和已提交的任务。"
	} else if c.id != "" {
		title = "更新" + c.item.label
	}
	details := map[string]any{"kind": c.item.kind, "recordId": c.id, "version": c.req.Version, "name": mcpRecordName(c.req.Name)}
	maps.Copy(details, c.details)
	return mcpWorkSpec{
		Title: title, Summary: summary, TargetID: c.id, PersonConsent: c.consent, Direct: !c.remove && !c.consent && c.id == "",
		Fingerprint: mcpWorkFingerprint([]any{c.id, c.req, c.remove, c.consent, c.resources}),
		Details:     details,
	}
}

func (s *Service) describeRecordWork(ctx context.Context, userID, tool string, args map[string]any) (mcpWorkSpec, error) {
	change, err := s.planRecordWork(ctx, userID, tool, args)
	if err != nil {
		return mcpWorkSpec{}, err
	}
	return change.spec(), nil
}

func (s *Service) planRecordWork(ctx context.Context, userID, tool string, args map[string]any) (*mcpRecordChange, error) {
	item, action := mcpRecordAction(tool)
	if userID == "" || (action != "save" && action != "delete") || (action == "save" && item.kind == "persona") {
		return nil, BadAuthRequest("不支持的记录操作")
	}
	id, version := stringValue(args["recordId"]), int64(mcpInt(args, "version"))
	change := &mcpRecordChange{item: item, id: id, remove: action == "delete", details: map[string]any{}}
	if (id == "") != (version == 0) || (id == "" && (change.remove || args["recordId"] != nil)) {
		return nil, BadAuthRequest("新建请省略记录 ID 和版本，更新或删除请同时提供两项")
	}
	input, _ := args["data"].(map[string]any)
	var current map[string]any
	if id != "" {
		row, err := s.repo.WithContext(ctx).MCPCreativeRecord(userID, item.kind, id, 0)
		if err != nil {
			return nil, creationError(err)
		}
		if row.Version != version {
			return nil, creationConflict("记录已更新，请读取最新版本")
		}
		if err := json.Unmarshal([]byte(row.DataJSON), &current); err != nil {
			return nil, err
		}
		if err := mcpCheckRecordState(current, version, input != nil); err != nil {
			return nil, err
		}
		change.details["currentName"] = mcpRecordName(row.Name)
		change.req = CreativeRecordInput{Kind: item.kind, Name: row.Name, Version: row.Version, Data: json.RawMessage(row.DataJSON)}
		if change.remove {
			return change, nil
		}
	}
	name := stringValue(args["name"])
	if name == "" || utf8.RuneCountInString(name) > 120 || mcpRecordPrivate(name) || mcpRecordPrivate(input) {
		return nil, BadAuthRequest("请填写 1 至 120 字的记录名称，并移除外部链接和敏感内容")
	}
	if input["consent"] != nil || input["audioConsent"] != nil {
		return nil, BadAuthRequest("请由本人在网站确认使用授权")
	}
	if item.kind == "template" && mcpTemplatePrivate.MatchString(name) {
		return nil, BadAuthRequest("请移除模板名称中的价格、库存、联系方式和素材编号")
	}
	change.req.Kind, change.req.Name = item.kind, name
	if input == nil {
		if id == "" {
			return nil, BadAuthRequest("新建记录需提供 data")
		}
		// 只改名称时保留全部原始字段，包括生成历史、分析证据及网页专用设置。
		return change, nil
	}
	var err error
	switch item.kind {
	case "performance":
		change.consent = true
		change.req.Data, err = s.mcpNewPerformance(ctx, userID, input, change.details)
	case "template":
		change.req.Data, err = mcpNewTemplate(name, input)
		plan, _ := input["plan"].(map[string]any)
		change.details["mediaKind"], change.details["prompt"] = input["kind"], mcpEcommerceText(stringValue(plan["prompt"]))
	case "remake":
		change.req.Data, change.consent, err = s.mcpNewRemakeDraft(ctx, userID, current, input, change.details)
	}
	if err != nil {
		return nil, err
	}
	ids, err := creativeResourceIDs(change.req)
	if err != nil {
		return nil, err
	}
	if len(ids) > 0 {
		change.resourceIDs = ids
		change.resources, err = mcpCreativeResourceSnapshot(s.repo.WithContext(ctx), userID, ids)
		if err != nil {
			return nil, err
		}
		change.details["resourceCount"] = len(ids)
	}
	return change, nil
}

func mcpCheckRecordState(current map[string]any, version int64, editBody bool) error {
	active, _ := current["pendingAnalysis"].(map[string]any)
	if int64(mcpInt(active, "version")) == version {
		return creationConflict("记录正在分析，请先同步进度")
	}
	if editBody && current["type"] == "production" {
		return creationConflict("制作清单仅支持改名，请另建草稿")
	}
	for _, key := range []string{"segments", "rows"} {
		rows, _ := current[key].([]any)
		for _, value := range rows {
			row, _ := value.(map[string]any)
			if row["state"] == "pending" {
				return creationConflict("已有任务待同步，请先读取最新进度")
			}
			if editBody && (row["state"] != "ready" || row["operationId"] != nil || row["taskId"] != nil || row["resourceId"] != nil) {
				return creationConflict("不能覆盖已有制作进度，请另存新记录")
			}
		}
	}
	return nil
}

func (s *Service) mcpRecordPerson(ctx context.Context, userID string, ref map[string]any) (map[string]any, error) {
	version := int64(mcpInt(ref, "version"))
	if version < 1 || len(ref) != 2 {
		return nil, BadAuthRequest("请只指定数字人档案的 ID 和版本")
	}
	row, err := s.mcpReadCreativeRecord(ctx, userID, "persona", stringValue(ref["id"]), version)
	if err != nil {
		return nil, err
	}
	person := mcpPersona{ID: row.ID, Name: row.Name, Version: row.Version}
	person.Speed, person.LockBackground = "1", true
	if err := json.Unmarshal(row.Data, &person.mcpPersonaData); err != nil {
		return nil, BadAuthRequest("数字人档案格式异常，请先在网站检查")
	}
	if err := s.checkMCPPersona(ctx, userID, person); err != nil {
		return nil, err
	}
	raw, err := json.Marshal(person)
	if err != nil {
		return nil, err
	}
	var snapshot map[string]any
	if err := json.Unmarshal(raw, &snapshot); err != nil {
		return nil, err
	}
	return snapshot, nil
}

// 同一音轨或关键帧可以复用。分批核对类型，避免为每个片段单独查询。
func (s *Service) checkMCPRecordMedia(ctx context.Context, userID, kind string, ids map[string]bool) error {
	delete(ids, "")
	for chunk := range slices.Chunk(slices.Collect(maps.Keys(ids)), 400) {
		rows, err := s.repo.WithContext(ctx).ResourcesForUserIDs(userID, chunk)
		if err != nil {
			return err
		}
		for _, row := range rows {
			if row.Kind == kind && row.Status == model.ResourceStatusReady {
				delete(ids, row.ID)
			}
		}
	}
	if len(ids) != 0 {
		return BadAuthRequest("参考素材类型不符、尚未就绪或不可访问")
	}
	return nil
}

func (s *Service) mcpNewPerformance(ctx context.Context, userID string, input, details map[string]any) (json.RawMessage, error) {
	ref, _ := input["person"].(map[string]any)
	person, err := s.mcpRecordPerson(ctx, userID, ref)
	if err != nil {
		return nil, err
	}
	segments, _ := input["segments"].([]any)
	if stringValue(input["model"]) == "" || len(segments) == 0 {
		return nil, BadAuthRequest("请指定模型和作品片段")
	}
	if input["useMotion"] == true && stringValue(person["motionResourceId"]) == "" {
		return nil, BadAuthRequest("该档案没有动作参考")
	}
	data := maps.Clone(input)
	data["person"], data["direction"], data["useMotion"] = person, stringValue(input["direction"]), input["useMotion"] == true
	rows := make([]any, 0, len(segments))
	audio := stringValue(input["audioResourceId"])
	drive := input["format"] == "drive"
	clips := map[string]bool{}
	for _, item := range segments {
		segment, _ := item.(map[string]any)
		text, clip := stringValue(segment["text"]), stringValue(segment["audioResourceId"])
		row := map[string]any{"text": text, "state": "ready"}
		if drive {
			if audio != "" && (len(segments) != 1 || clip != "") {
				return nil, BadAuthRequest("请指定单条参考音频或分别指定片段音频")
			}
			if clip == "" && audio == "" {
				return nil, BadAuthRequest("请为每段指定参考音频")
			}
			clips[firstNonEmpty(clip, audio)] = true
			if clip != "" {
				row["audioResourceId"] = clip
			}
		} else if text == "" || clip != "" || audio != "" {
			return nil, BadAuthRequest("请填写每段内容，只有 drive 模式接受音频参考")
		}
		rows = append(rows, row)
	}
	details["personaId"], details["personaVersion"], details["personaName"] = person["id"], person["version"], mcpRecordName(stringValue(person["name"]))
	details["format"], details["segments"], details["useMotion"] = input["format"], len(rows), data["useMotion"]
	details["model"], details["direction"] = mcpEcommerceText(stringValue(input["model"])), mcpEcommerceText(stringValue(data["direction"]))
	if drive {
		details["audioResourceIds"] = slices.Sorted(maps.Keys(clips))
		if err := s.checkMCPRecordMedia(ctx, userID, "audio", clips); err != nil {
			return nil, err
		}
	}
	data["segments"] = rows
	return json.Marshal(data)
}

var mcpTemplatePrivate = regexp.MustCompile(`(?i)resource:|asset:|data:|blob:|api[-_ ]?key|authorization:|[a-f0-9]{32}|[￥¥$]\s*\d|\d+(?:\.\d+)?\s*(?:元|折|积分)|库存\s*\d|到手价|限时抢购|1[3-9]\d{9}`)

func mcpNewTemplate(name string, input map[string]any) (json.RawMessage, error) {
	raw, err := json.Marshal(input["plan"])
	var plan mcpRemakePlan
	if err != nil || json.Unmarshal(raw, &plan) != nil || !plan.valid() || plan.Kind != input["kind"] || strings.TrimSpace(plan.Prompt) == "" {
		return nil, BadAuthRequest("模板类型、提示词或分项格式无效")
	}
	for _, shot := range plan.Shots {
		if strings.TrimSpace(shot.Prompt) == "" {
			return nil, BadAuthRequest("请填写每一条分项提示词")
		}
	}
	plan = plan.reusable()
	seen := map[string]bool{}
	slots := []string{}
	parts := []string{name}
	for _, field := range plan.editable() {
		parts = append(parts, *field)
		for _, match := range mcpRemakeSlot.FindAllStringSubmatch(*field, -1) {
			if !seen[match[1]] {
				slots = append(slots, match[1])
				seen[match[1]] = true
			}
		}
	}
	rest := mcpRemakeSlot.ReplaceAllString(strings.Join(parts, "\n"), "")
	if len(slots) == 0 || strings.Contains(rest, "{{") || strings.Contains(rest, "}}") || mcpTemplatePrivate.MatchString(rest) {
		return nil, BadAuthRequest("请保留有效的 {{字段名}}，并移除价格、库存、联系方式、链接和素材编号")
	}
	return json.Marshal(map[string]any{"kind": plan.Kind, "plan": plan, "slots": slots, "origin": firstNonEmpty(stringValue(input["origin"]), "remake")})
}

func (s *Service) mcpNewRemakeDraft(ctx context.Context, userID string, current, input, details map[string]any) (json.RawMessage, bool, error) {
	fields, _ := input["draft"].(map[string]any)
	raw, err := json.Marshal(fields)
	var draft mcpRemakeDraft
	if err != nil || input["type"] != "draft" || json.Unmarshal(raw, &draft) != nil || !draft.Plan.valid() {
		return nil, false, BadAuthRequest("复刻草稿的方案或分镜无效")
	}
	if current == nil {
		if fields["original"] == nil {
			draft.Original = draft.Plan
		}
		source := draft.Source
		if strings.TrimSpace(source.Name) == "" || !draft.Original.valid() {
			return nil, false, BadAuthRequest("请填写复刻来源和原始方案")
		}
		switch source.Kind {
		case "text":
			if source.ResourceID != "" || strings.TrimSpace(source.Text) == "" {
				return nil, false, BadAuthRequest("文案草稿请填写原文")
			}
		case "image", "video":
			if source.Text != "" {
				return nil, false, BadAuthRequest("图片和视频来源请使用素材编号")
			}
			if _, err := s.remakeResource(ctx, userID, source.ResourceID, source.Kind); err != nil {
				return nil, false, err
			}
		default:
			return nil, false, BadAuthRequest("请指定文案、图片或视频来源")
		}
	} else {
		raw, err = json.Marshal(current["draft"])
		var previous mcpRemakeDraft
		if err != nil || current["type"] != "draft" || json.Unmarshal(raw, &previous) != nil || !previous.Original.valid() {
			return nil, false, BadAuthRequest("当前记录不是可编辑的分析草稿")
		}
		if (fields["source"] != nil && draft.Source != previous.Source) || (fields["original"] != nil && mcpWorkFingerprint(draft.Original) != mcpWorkFingerprint(previous.Original)) {
			return nil, false, BadAuthRequest("不能覆盖分析依据和原稿，请另建草稿")
		}
		draft.Source, draft.Original, draft.Options, draft.Evidence = previous.Source, previous.Original, previous.Options, previous.Evidence
		if _, provided := fields["persona"]; !provided {
			draft.Persona = previous.Persona
		}
		if fields["replacements"] == nil {
			draft.Replacements = previous.Replacements
		}
	}
	if fields["persona"] != nil {
		draft.Persona, err = s.mcpRecordPerson(ctx, userID, draft.Persona)
		if err != nil {
			return nil, false, err
		}
	}
	if _, err := s.remakeReplacements(ctx, userID, &draft, fields); err != nil {
		return nil, false, err
	}
	if draft.Persona != nil && draft.Replacements["subjectResourceId"] != "" {
		return nil, false, BadAuthRequest("请勿同时使用数字人和主体参考图")
	}
	frames := map[string]bool{}
	for _, plan := range []mcpRemakePlan{draft.Original, draft.Plan} {
		for _, shot := range plan.Shots {
			frames[shot.FirstResourceID], frames[shot.MiddleResourceID], frames[shot.LastResourceID] = true, true, true
		}
	}
	if err := s.checkMCPRecordMedia(ctx, userID, "image", frames); err != nil {
		return nil, false, err
	}
	details["mediaKind"], details["shots"], details["prompt"] = draft.Plan.Kind, len(draft.Plan.Shots), mcpEcommerceText(draft.Plan.Prompt)
	if draft.Persona != nil {
		details["personaId"], details["personaVersion"], details["personaName"] = draft.Persona["id"], draft.Persona["version"], mcpRecordName(stringValue(draft.Persona["name"]))
	}
	if len(draft.Replacements) > 0 {
		details["replacements"] = draft.Replacements
	}
	body, err := json.Marshal(mcpRemakeData{Type: "draft", Draft: draft})
	return body, draft.Persona != nil || draft.Replacements["subjectResourceId"] != "", err
}

func (s *Service) executeRecordWork(ctx context.Context, work *model.MCPWorkAction, args map[string]any) (any, error) {
	if work == nil || work.UserID == "" || work.Status != "executing" {
		return nil, Forbidden("记录操作尚未获准执行")
	}
	change, err := s.planRecordWork(ctx, work.UserID, work.ToolName, args)
	if err != nil {
		return nil, err
	}
	if change.spec().Fingerprint != work.Fingerprint {
		return nil, creationConflict("记录或授权内容已变化，请重新准备")
	}
	if change.item.kind == "performance" && !change.remove && args["data"] != nil {
		var data map[string]any
		if err := json.Unmarshal(change.req.Data, &data); err != nil {
			return nil, err
		}
		if data["format"] == "drive" {
			data["audioConsent"] = true
			change.req.Data, err = json.Marshal(data)
			if err != nil {
				return nil, err
			}
		}
	}
	_, receipt, err := s.persistMCPWorkRecord(ctx, work, change)
	return receipt, err
}

// 数字人编辑、角色导入、模板套用和复刻制作清单共用与网页相同的写入事务。
// 授权复核、记录写入和回执一起提交，避免临时断线留下已保存却找不到编号的新档案。
func (s *Service) persistMCPWorkRecord(ctx context.Context, work *model.MCPWorkAction, change *mcpRecordChange) (*CreativeRecordOutput, map[string]any, error) {
	if work == nil || work.ID == "" || work.UserID == "" || work.Status != "executing" || work.Fingerprint == "" {
		return nil, nil, Forbidden("记录操作尚未获准执行")
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		return nil, nil, err
	}
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	var saved *CreativeRecordOutput
	var current *model.MCPWorkAction
	var result map[string]any
	err = s.repo.WithContext(ctx).Transaction(func(tx *repository.Repository) error {
		if err := s.lockWorkSource(tx, work); err != nil {
			return err
		}
		locked, err := tx.LockMCPWorkAction(work.UserID, work.ID)
		if err != nil {
			return err
		}
		if locked.Status != "executing" || !locked.ExpiresAt.After(time.Now().UTC()) || locked.SourceType != work.SourceType || locked.SourceID != work.SourceID ||
			locked.SourceRevision != work.SourceRevision || locked.CredentialID != work.CredentialID || locked.ToolName != work.ToolName ||
			locked.TargetID != work.TargetID || locked.Fingerprint != work.Fingerprint || locked.ArgumentsHash != work.ArgumentsHash {
			return creationConflict("记录操作或授权已变化，请重新核对")
		}
		current = locked
		if change.remove {
			if err := deleteCreativeRecordTx(tx, work.UserID, change.id, change.req.Version); err != nil {
				return err
			}
			result = map[string]any{"recordId": change.id, "kind": change.req.Kind, "version": change.req.Version, "deleted": true}
		} else {
			saved, err = saveCreativeRecordTx(tx, work.UserID, change.id, change.req, policy)
			if err != nil {
				return err
			}
			// 保存过程已在事务内锁定所有素材，此时再次核对本人确认的文件版本。
			if change.resources != "" {
				hash, err := mcpCreativeResourceSnapshot(tx, work.UserID, change.resourceIDs)
				if err != nil {
					return err
				}
				if hash != change.resources {
					return creationConflict("记录使用的素材发生变化，请重新准备")
				}
			}
			result = map[string]any{"recordId": saved.ID, "kind": saved.Kind, "name": mcpRecordName(saved.Name), "version": saved.Version}
			switch saved.Kind {
			case "persona":
				result["personaId"] = saved.ID
			case "remake":
				var data struct {
					Type  string
					Draft struct {
						Plan struct{ Shots []json.RawMessage }
					}
					Rows []json.RawMessage
				}
				if err := json.Unmarshal(saved.Data, &data); err != nil {
					return err
				}
				result["type"], result["shots"], result["rows"] = data.Type, len(data.Draft.Plan.Shots), len(data.Rows)
			}
		}
		raw, err := json.Marshal(result)
		if err != nil {
			return err
		}
		current.Status, current.ResultJSON = "completed", string(raw)
		return tx.UpdateMCPWorkAction(current, "executing")
	})
	if err != nil {
		return nil, nil, creationError(err)
	}
	*work = *current
	return saved, result, nil
}
