package app

import (
	"bytes"
	"context"
	"encoding/json"
	"maps"
	"slices"
	"strings"

	"yingce/backend/internal/model"
)

// Directory selections are also accepted by the non-canvas creative tools.
// A selection identifies a published model only. It never carries credentials.
func mcpModelSelectionSchema() map[string]any {
	id := map[string]any{"type": "string", "minLength": 1, "maxLength": 36}
	schema := mcpObject(map[string]any{
		"logicalModelId": id, "channelId": id,
		"model": map[string]any{"type": "string", "minLength": 1, "maxLength": 120},
	})
	schema["description"] = "完整复制 model_catalog 返回的 selection。逻辑模型仅传 logicalModelId，系统模型传 channelId 和 model。"
	schema["oneOf"] = []map[string]any{
		{"required": []string{"logicalModelId"}, "maxProperties": 1},
		{"required": []string{"channelId", "model"}, "maxProperties": 2},
	}
	return schema
}

func mcpModelIdentifier(value string, limit int) bool {
	return validateCloudAgentID(value, "模型标识", limit) == nil && !strings.Contains(value, "://") &&
		!strings.HasPrefix(value, "//") && !mcpEcommercePrivateText(value)
}

func mcpParseModelSelection(args map[string]any) (modelKey, channelID, logicalID string, err error) {
	selection, _ := args["selection"].(map[string]any)
	logicalID, _ = selection["logicalModelId"].(string)
	modelKey, _ = selection["model"].(string)
	channelID, _ = selection["channelId"].(string)
	if len(selection) == 1 && mcpModelIdentifier(logicalID, 36) {
		return "", "", logicalID, nil
	}
	if len(selection) == 2 && mcpModelIdentifier(channelID, 36) && mcpModelIdentifier(modelKey, 120) {
		return modelKey, channelID, "", nil
	}
	return "", "", "", cloudAgentFieldError("selection", "invalid_value", "请原样复制 model_catalog 中的一种 selection，不可混用两种模型或传入连接信息")
}

func mcpCatalogTools() []MCPServerTool {
	read := func(name, description, scope string, schema map[string]any) MCPServerTool {
		return MCPServerTool{Name: name, Description: description, Scopes: []string{scope}, InputSchema: schema, ReadOnly: true}
	}
	count := map[string]any{"type": "integer", "minimum": 0, "maximum": 128}
	durations := map[string]any{"type": "array", "maxItems": 128, "items": map[string]any{"type": "integer", "minimum": 1, "maximum": maxQuoteReferenceVideoMillis}, "description": "按参考顺序传毫秒时长，数量须与 inputs 对应"}
	return []MCPServerTool{
		read("account_whoami", "查看当前授权的个人账号、昵称、角色与有效用户组。", "account", mcpObject(map[string]any{})),
		read("account_balance", "查询个人积分的可用与冻结余额。通用积分按赠送、充值和历史来源拆分，另列图片和视频专用积分。", "account", mcpObject(map[string]any{})),
		read("model_catalog", "按当前账号的渠道权限和价格分页查询可用模型，每页 30 条。复制 selection 给 model_schema、model_quote 或创作工具。画布生成仍用 model_list。", "read", mcpObject(map[string]any{
			"capability": map[string]any{"type": "string", "enum": []string{"text", "vision", "image", "video", "audio", "model"}, "description": "vision 为支持图片或视频理解的文本模型，model 为 3D 模型"},
			"source":     map[string]any{"type": "string", "enum": []string{"system", "logical"}},
			"search":     map[string]any{"type": "string", "maxLength": 160, "description": "模型名或模型标识关键词"},
			"page":       map[string]any{"type": "integer", "minimum": 1, "maximum": 10000},
		})),
		read("model_schema", "查询一个可用模型的输入限制、规格和默认值、可用参数组合及当前分组价格档。", "read", mcpObject(map[string]any{"selection": mcpModelSelectionSchema()}, "selection")),
		read("model_quote", "按所选模型、规格与参考数量试算一次费用。不会调用上游、创建任务、冻结或扣除积分。文本按默认 Token 预算估算，实际结算以任务为准。", "read", mcpObject(map[string]any{
			"selection":                 mcpModelSelectionSchema(),
			"operation":                 map[string]any{"type": "string", "minLength": 1, "maxLength": 64, "description": "模型支持的操作。视频和 3D 未指定时按参考数量推导。"},
			"inputs":                    mcpObject(map[string]any{"image": count, "video": count, "audio": count}),
			"referenceVideoDurationsMs": durations, "referenceAudioDurationsMs": durations,
			"prompt":  map[string]any{"type": "string", "maxLength": 16000, "description": "按输入文本计价的音频模型使用的台词"},
			"options": mcpQuoteOptionsSchema(),
		}, "selection")),
	}
}

func mcpQuoteOptionsSchema() map[string]any {
	flag := map[string]any{"type": "boolean"}
	parameters := map[string]any{"type": "object", "maxProperties": 128, "description": "仅传 model_schema 声明的模型参数"}
	priceFields := map[string]any{}
	for name, choices := range modelPriceOptions {
		if slices.Equal(choices, []string{"true", "false"}) {
			priceFields[name] = flag
		} else {
			priceFields[name] = map[string]any{"type": "string", "enum": choices}
		}
	}
	fields := map[string]any{
		"count":               map[string]any{"type": "integer", "minimum": 1},
		ImageOptionLayerCount: map[string]any{"type": "integer", "minimum": 1},
		"fpsBand":             map[string]any{"type": "string", "enum": videoProcessingFPSBands},
		"imageParameters":     parameters, "audioParameters": parameters, "modelParameters": mcpObject(priceFields),
	}
	creative := mcpCreativeOptionFields()
	for _, key := range []string{"size", "quality", "imageResolution", "transparentBackground", "durationSeconds", "resolution", "generateAudio", "promptOptimization", "watermark"} {
		fields[key] = creative[key]
	}
	return mcpObject(fields)
}

func (s *Service) mcpCatalogTool(ctx context.Context, p *MCPAccessPrincipal, name string, args map[string]any) (any, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	switch name {
	case "account_whoami", "account_balance":
		if !p.HasScope("account") || len(p.CanvasIDs) > 0 {
			return nil, Forbidden("当前授权不能读取个人账号信息")
		}
		if name == "account_balance" {
			return s.mcpAccountBalance(ctx, p.UserID)
		}
		user, err := s.repo.WithContext(ctx).User(p.UserID)
		if err != nil {
			return nil, err
		}
		return map[string]any{"userId": user.ID, "username": mcpEcommerceText(user.Username), "displayName": mcpEcommerceText(user.DisplayName), "role": user.Role, "userGroup": s.PublicUserGroupFor(user)}, nil
	case "model_catalog", "model_schema", "model_quote":
		if !p.HasScope("read") || len(p.CanvasIDs) > 0 {
			return nil, Forbidden("当前授权不能读取账号模型目录")
		}
	default:
		return nil, BadAuthRequest("未知的账号或模型工具")
	}
	return s.mcpReadCatalog(ctx, p.UserID, name, args)
}

func (s *Service) mcpAccountBalance(ctx context.Context, userID string) (any, error) {
	features, err := s.FeatureAvailability()
	if err != nil {
		return nil, err
	}
	if !features.CreditsEnabled {
		return map[string]any{"creditsEnabled": false}, nil
	}
	// CreditAccount initializes missing wallets. This read must not create one.
	account, err := s.repo.WithContext(ctx).CreditAccountByID(model.PersonalCreditAccountID(userID))
	if err != nil {
		return nil, err
	}
	if account.Kind != model.CreditAccountPersonal || account.UserID != userID {
		return nil, Forbidden("无法读取个人积分账户")
	}
	balance := func(available, reserved int64) map[string]any {
		return map[string]any{"availableMicrocredits": available, "reservedMicrocredits": reserved,
			"availableCredits": formatCreditAmount(available), "reservedCredits": formatCreditAmount(reserved)}
	}
	return map[string]any{
		"creditsEnabled": true, "pricingScale": CreditScale,
		"total":   balance(account.AvailableMicrocredits+account.ImageAvailableMicrocredits+account.VideoAvailableMicrocredits, account.ReservedMicrocredits+account.ImageReservedMicrocredits+account.VideoReservedMicrocredits),
		"general": balance(account.AvailableMicrocredits, account.ReservedMicrocredits),
		"generalSources": map[string]any{
			"gift":   balance(account.GiftAvailableMicrocredits, account.GiftReservedMicrocredits),
			"topup":  balance(account.TopupAvailableMicrocredits, account.TopupReservedMicrocredits),
			"legacy": balance(account.LegacyAvailableMicrocredits, account.LegacyReservedMicrocredits),
		},
		"image": balance(account.ImageAvailableMicrocredits, account.ImageReservedMicrocredits),
		"video": balance(account.VideoAvailableMicrocredits, account.VideoReservedMicrocredits),
	}, nil
}

// Only these fields are included in pages. Details come from the already
// group-filtered public projections, never from the channel or routing records.
type mcpCatalogModel struct {
	Source              string         `json:"source"`
	Name                string         `json:"name"`
	Selection           map[string]any `json:"selection"`
	Capability          string         `json:"capability"`
	SupportsVision      bool           `json:"supportsVision,omitempty"`
	PriceLabel          string         `json:"priceLabel,omitempty"`
	BillingMode         string         `json:"billingMode,omitempty"`
	DisplayPriceCredits string         `json:"displayPriceCredits,omitempty"`
	channel             *PublicChannelModel
	logical             *PublicLogicalModel
}

func (s *Service) mcpReadCatalog(ctx context.Context, userID, name string, args map[string]any) (any, error) {
	source, capability, keyword := stringValue(args["source"]), stringValue(args["capability"]), strings.ToLower(stringValue(args["search"]))
	var selection map[string]any
	if name != "model_catalog" {
		_, _, logicalID, err := mcpParseModelSelection(args)
		if err != nil {
			return nil, err
		}
		selection = args["selection"].(map[string]any)
		source = "system"
		if logicalID != "" {
			source = "logical"
		}
	}
	features, err := s.FeatureAvailability()
	if err != nil {
		return nil, err
	}
	access, err := s.userGroupAccess(userID)
	if err != nil {
		return nil, err
	}
	models := []mcpCatalogModel{}
	add := func(item mcpCatalogModel, price *int64) {
		if selection != nil && !maps.Equal(item.Selection, selection) {
			return
		}
		if normalizeCapability(item.Capability) == "" || capability != "" && capability != item.Capability && !(capability == "vision" && item.SupportsVision) {
			return
		}
		if keyword != "" && !strings.Contains(strings.ToLower(item.Name+" "+stringValue(item.Selection["model"])+" "+stringValue(item.Selection["logicalModelId"])), keyword) {
			return
		}
		if !features.CreditsEnabled {
			item.PriceLabel, item.BillingMode = "未启用积分计费", ""
		} else if price != nil && item.BillingMode != "token" {
			item.DisplayPriceCredits = formatCreditAmount(*price)
		}
		models = append(models, item)
	}
	if source != "system" && features.FrontendModelsEnabled {
		logical, err := s.PublicLogicalModels(access, nil)
		if err != nil {
			return nil, err
		}
		for i := range logical {
			m := &logical[i]
			if !m.Available || !mcpModelIdentifier(m.ID, 36) {
				continue
			}
			mode := m.BillingMode
			if m.PricePolicy == "channel" {
				mode = ""
				if len(m.PriceTiers) == 1 {
					mode = m.PriceTiers[0].BillingMode
				}
			}
			inputs := m.CapabilitySpec.Inputs
			add(mcpCatalogModel{Source: "logical", Name: mcpEcommerceText(m.Name), Capability: m.Capability, logical: m,
				Selection: map[string]any{"logicalModelId": m.ID}, PriceLabel: m.PriceLabel, BillingMode: mode,
				SupportsVision: m.Capability == "text" && (inputs["image"].Max > 0 || inputs["video"].Max > 0)}, m.DisplayPrice)
		}
	}
	if source != "logical" {
		channels, err := s.publicSystemChannelCatalog(access, nil)
		if err != nil {
			return nil, err
		}
		for _, channel := range channels {
			if !mcpModelIdentifier(channel.ID, 36) {
				continue
			}
			for i := range channel.Models {
				m := &channel.Models[i]
				if !m.Available || !mcpModelIdentifier(m.ModelKey, 120) {
					continue
				}
				mode := ""
				if len(m.PriceTiers) == 1 {
					mode = m.PriceTiers[0].BillingMode
				}
				profile, _ := m.CapabilityConfig["text"].(map[string]any)
				refs, _ := profile["references"].(map[string]any)
				add(mcpCatalogModel{Source: "system", Name: mcpEcommerceText(m.ChannelLabel), Capability: m.Capability, channel: m,
					Selection: map[string]any{"channelId": channel.ID, "model": m.ModelKey}, PriceLabel: m.PriceLabel, BillingMode: mode,
					SupportsVision: m.Capability == "text" && (mcpInt(refs, "maxImages") > 0 || mcpInt(refs, "maxVideos") > 0)}, m.DisplayPrice)
			}
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if name == "model_catalog" {
		const pageSize = 30
		page := max(1, mcpInt(args, "page"))
		start := min(len(models), (page-1)*pageSize)
		end := min(len(models), start+pageSize)
		return map[string]any{"models": models[start:end], "total": len(models), "page": page, "hasMore": end < len(models), "pricingScale": CreditScale, "creditsEnabled": features.CreditsEnabled}, nil
	}
	if len(models) != 1 {
		return nil, NotFound("模型不可用或当前账号未获得访问权限")
	}
	if name == "model_schema" {
		return s.mcpModelSchema(ctx, models[0], features.CreditsEnabled)
	}
	return s.mcpModelQuote(userID, models[0], args, features.CreditsEnabled)
}

func (s *Service) mcpModelSchema(ctx context.Context, item mcpCatalogModel, creditsEnabled bool) (any, error) {
	result := map[string]any{"name": item.Name, "source": item.Source, "selection": item.Selection, "capability": item.Capability,
		"supportsVision": item.SupportsVision, "pricingScale": CreditScale, "pricingUnit": "credits", "creditsEnabled": creditsEnabled}
	if m := item.logical; m != nil {
		result["options"], result["profiles"], result["defaults"] = m.CapabilitySpec, m.CapabilityProfiles, m.DefaultOptions
		tiers := m.PriceTiers
		if m.PricePolicy == "unified" {
			tiers = []PublicLogicalModelPriceTier{{
				BillingMode: m.BillingMode, PriceCurrency: model.PriceCurrencyCredits, ImagePricing: m.ImagePricing,
				UnitPriceMicrocredits: m.UnitPriceMicrocredits, InputTokenPriceMicrocredits: m.InputPriceMicrocredits,
				OutputTokenPriceMicrocredits: m.OutputPriceMicrocredits, CachedTokenPriceMicrocredits: m.CachedPriceMicrocredits,
				CacheWriteTokenPriceMicrocredits: m.CacheWritePriceMicrocredits, PromptOptimizationPriceMicrocredits: m.PromptOptimizationPriceMicrocredits,
			}}
		}
		result["priceTiers"] = cloudAgentPriceTiersWithCredits(tiers)
	} else {
		m := item.channel
		result["options"], result["defaults"] = m.CapabilityConfig, m.DefaultOptions
		result["priceTiers"] = cloudAgentChannelPriceTiersWithCredits(m.PriceTiers)
		if m.Capability == "video" {
			result["referenceVideoBilling"] = m.ReferenceVideoBilling
		}
		if m.Capability == "model" {
			// The active plugin release may differ from the one pinned to this model.
			selected, err := s.repo.WithContext(ctx).ChannelModel(m.ID)
			if err != nil {
				return nil, err
			}
			if !selected.Enabled || selected.ModelKey != m.ModelKey || selected.ChannelID != item.Selection["channelId"] || selected.Protocol != m.Protocol {
				return nil, NotFound("模型配置已变更，请重新查询目录")
			}
			release, err := selectModelRelease(s.protocolRegistry(), string(m.Protocol), selected.ProtocolRelease)
			if err != nil {
				return nil, InvalidModelSelection("模型参数版本不可用，请重新查询目录")
			}
			if adapter, ok := release.Registry.Resolve(string(m.Protocol)); ok {
				result["parameters"] = adapter.Metadata().Parameters
			}
			spec, err := CapabilitySpecFromModelCapabilityConfig(nil, "model")
			if err != nil {
				return nil, err
			}
			result["options"] = spec
		}
	}
	if !creditsEnabled {
		delete(result, "priceTiers")
	}
	// Avoid mutating cached logical profiles. Exclude provider mappings from
	// protocol metadata and sanitize model-defined labels, choices and defaults.
	encoded, err := json.Marshal(result)
	if err != nil {
		return nil, err
	}
	var view map[string]any
	decoder := json.NewDecoder(bytes.NewReader(encoded))
	decoder.UseNumber()
	if err = decoder.Decode(&view); err != nil {
		return nil, err
	}
	mcpFilterModelSchema(view)
	if item.Capability == "video" {
		// Public defaults can be passed straight back to model_quote.
		defaults, _ := view["defaults"].(map[string]any)
		for public, key := range mcpVideoQuoteKeys {
			if choice, ok := defaults[key]; ok {
				defaults[public] = choice
				delete(defaults, key)
			}
		}
	}
	return view, nil
}

func mcpFilterModelSchema(value any) any {
	switch node := value.(type) {
	case map[string]any:
		for key, child := range node {
			switch key {
			case "binding", "mapping", "models", "referenceByModel", "mediaTransport", "switch", "intensity", "baseUrl", "headers", "providerModelKey":
				delete(node, key)
			default:
				if sensitiveProtocolField(key) || mcpEcommercePrivateText(key) {
					delete(node, key)
					continue
				}
				node[key] = mcpFilterModelSchema(child)
			}
		}
	case []any:
		public := node[:0]
		for _, item := range node {
			if entry, ok := item.(map[string]any); ok {
				name := stringValue(entry["name"])
				if sensitiveProtocolField(name) || systemChannelConfigResetKeys[name] || mcpEcommercePrivateText(name) {
					continue
				}
			}
			public = append(public, mcpFilterModelSchema(item))
		}
		return public
	case string:
		return mcpEcommerceText(node)
	}
	return value
}

// The names on creative tools follow the canvas options contract. The price
// service accepts the task option names, with media parameters in distinct maps.
var mcpVideoQuoteKeys = map[string]string{
	"durationSeconds": "videoSeconds", "resolution": "vquality", "generateAudio": "videoGenerateAudio",
	"promptOptimization": "videoPromptOptimization", "watermark": "videoWatermark",
}

// Only declared parameters can be folded into a quote. An arbitrary map
// here would otherwise become part of the channel's task configuration.
func (m mcpCatalogModel) declaresQuoteParameter(name string) bool {
	if m.Capability == "model" {
		return modelPriceOptions[name] != nil
	}
	if m.logical != nil {
		spec := m.logical.CapabilitySpec
		if m.Capability == "audio" && spec.Audio != nil {
			for _, field := range spec.Audio.Parameters {
				if field.Name == name && field.IsEnabled() {
					return true
				}
			}
		}
		for _, field := range spec.ImageParameters {
			if field.Name == name && field.IsEnabled() {
				return true
			}
		}
	}
	if m.channel != nil {
		profile, _ := m.channel.CapabilityConfig[m.Capability].(map[string]any)
		for _, field := range creationMaps(profile["parameters"]) {
			if field["name"] == name && field["enabled"] != false {
				return true
			}
		}
	}
	return false
}

func mcpModelQuoteIntent(item mcpCatalogModel, args map[string]any) (ModelRequestIntent, error) {
	var intent ModelRequestIntent
	raw, err := json.Marshal(args)
	if err != nil || json.Unmarshal(raw, &intent) != nil {
		return intent, BadAuthRequest("模型报价参数无效")
	}
	intent.Capability = item.Capability
	if err := validateQuoteIntent(intent); err != nil {
		return intent, err
	}
	if intent.Prompt != "" && intent.Capability != "audio" {
		return intent, BadAuthRequest("报价中的 prompt 只用于音频台词计价")
	}
	if intent.Operation != "" && !mcpModelIdentifier(intent.Operation, 64) {
		return intent, BadAuthRequest("模型操作名称无效")
	}
	if intent.Operation == "" {
		switch intent.Capability {
		case "model":
			intent.Operation = "text_to_model"
			if intent.Inputs["image"] == 1 {
				intent.Operation = "image_to_model"
			}
			if intent.Inputs["image"] > 1 {
				intent.Operation = "multiview_to_model"
			}
		case "video":
			var operations []string
			var defaultOperation string
			if item.logical != nil {
				operations = item.logical.CapabilitySpec.Operations
			} else {
				video, _ := item.channel.CapabilityConfig["video"].(map[string]any)
				operations, defaultOperation = stringSlice(video["operations"]), stringValue(video["defaultOperation"])
			}
			intent.Operation = cloudAgentVideoOperation(operations, defaultOperation, intent.Inputs["image"], intent.Inputs["video"], intent.Inputs["audio"])
			if intent.Operation == "" {
				return intent, ModelCapabilityNotSupported("所选视频模型不支持当前参考素材组合")
			}
		}
	}
	options := intent.Options
	intent.Options = map[string]any{}
	for name, value := range options {
		if name == intent.Capability+"Parameters" {
			fields, ok := value.(map[string]any)
			if !ok {
				return intent, BadAuthRequest("模型参数必须为对象")
			}
			for field, choice := range fields {
				if sensitiveProtocolField(field) || systemChannelConfigResetKeys[field] || mcpEcommercePrivateText(field) || mcpEcommercePrivateText(stringValue(choice)) {
					return intent, BadAuthRequest("模型参数不能包含密钥或连接信息")
				}
				if _, duplicate := options[field]; duplicate {
					return intent, BadAuthRequest("请勿重复指定同一规格")
				}
				if !item.declaresQuoteParameter(field) {
					return intent, BadAuthRequest("请只提供当前模型已声明的报价参数")
				}
			}
			if intent.Capability == "audio" {
				intent.AudioParameters = fields
			} else {
				maps.Copy(intent.Options, fields)
			}
			continue
		}
		if str, ok := value.(string); ok && (mcpEcommercePrivateText(str) || strings.Contains(str, "://")) {
			return intent, BadAuthRequest("模型规格不能包含密钥或连接信息")
		}
		if key := mcpVideoQuoteKeys[name]; key != "" {
			name = key
		}
		if !isCapabilityOptionFor(intent.Capability, name) {
			return intent, BadAuthRequest("规格与所选模型能力不匹配")
		}
		intent.Options[name] = value
	}
	return intent, nil
}

func (s *Service) mcpModelQuote(userID string, item mcpCatalogModel, args map[string]any, creditsEnabled bool) (any, error) {
	intent, err := mcpModelQuoteIntent(item, args)
	if err != nil {
		return nil, err
	}
	var quote *LogicalModelQuote
	if item.logical != nil {
		quote, err = s.QuoteLogicalModel(userID, item.logical.ID, intent)
	} else {
		quote, err = s.QuoteChannelModel(userID, ChannelModelQuoteRequest{ChannelID: stringValue(item.Selection["channelId"]), ModelKey: item.channel.ModelKey, Intent: intent})
	}
	if err != nil {
		return nil, err
	}
	if !creditsEnabled {
		// Keep the same capability validation even when taskBillingOrder skips billing.
		quote = &LogicalModelQuote{LogicalModelID: quote.LogicalModelID}
	}
	return struct {
		*LogicalModelQuote
		CreditsEnabled bool           `json:"creditsEnabled"`
		AmountCredits  json.Number    `json:"amountCredits"`
		Selection      map[string]any `json:"selection"`
		Capability     string         `json:"capability"`
		Operation      string         `json:"operation,omitempty"`
		Binding        bool           `json:"binding"`
		TaskSubmitted  bool           `json:"taskSubmitted"`
	}{LogicalModelQuote: quote, CreditsEnabled: creditsEnabled, AmountCredits: json.Number(formatCreditAmount(quote.AmountMicrocredits)), Selection: item.Selection, Capability: item.Capability, Operation: intent.Operation}, nil
}
