package app

import (
	"context"
	"strconv"
	"strings"
	"unicode/utf8"
)

type mcpRemakeTemplateRef struct {
	ID      string `json:"id"`
	Version int64  `json:"version"`
}

type mcpRemakeTemplate struct {
	ref   mcpRemakeTemplateRef
	name  string
	plan  mcpRemakePlan
	slots map[string]bool
}

type mcpRemakeProduct struct {
	id   string
	name string
}

// 批次与网页模板库同口径。一套模板可试多件商品，一件商品可比较多套同类模板，
// 不做多对多的隐式展开。保存清单不调用模型，审批只覆盖后续明确指定的行。
func (s *Service) buildRemakeBatch(ctx context.Context, userID string, args map[string]any) (*mcpRemakeData, error) {
	inputs, _ := args["templates"].([]any)
	products, _ := args["products"].([]any)
	if len(inputs) == 0 || len(products) == 0 || len(inputs) > 1 && len(products) > 1 {
		return nil, BadAuthRequest("请选择一个模板搭配多件商品，或一件商品搭配多个模板")
	}
	seen := map[string]bool{}
	templates := make([]*mcpRemakeTemplate, 0, len(inputs))
	for _, input := range inputs {
		ref, _ := input.(map[string]any)
		template, err := s.readRemakeTemplate(ctx, userID, ref)
		if err != nil {
			return nil, err
		}
		if seen[template.ref.ID] {
			return nil, BadAuthRequest("同一批次请勿重复选择模板")
		}
		seen[template.ref.ID] = true
		templates = append(templates, template)
	}
	imageIDs := map[string]bool{}
	items := make([]mcpRemakeProduct, 0, len(products))
	for _, raw := range products {
		value, _ := raw.(map[string]any)
		item := mcpRemakeProduct{id: stringValue(value["resourceId"]), name: stringValue(value["name"])}
		if item.id == "" || item.name == "" || imageIDs[item.id] || strings.Contains(item.name, "{{") || strings.Contains(item.name, "}}") {
			return nil, BadAuthRequest("请核对商品名称与主图，移除重复主图和未填变量")
		}
		imageIDs[item.id] = true
		items = append(items, item)
	}
	if err := s.checkMCPRecordMedia(ctx, userID, "image", imageIDs); err != nil {
		return nil, err
	}
	settings, profile, err := s.remakeSettings(userID, templates[0].plan.Kind, args)
	if err != nil {
		return nil, err
	}
	values, _ := args["values"].(map[string]any)
	return mcpRemakeBatchRows(ctx, settings, profile, templates, items, values)
}

func mcpRemakeBatchRows(ctx context.Context, settings *mcpRemakeSettings, profile *ModelCapabilityConfig, templates []*mcpRemakeTemplate, products []mcpRemakeProduct, values map[string]any) (*mcpRemakeData, error) {
	kind := templates[0].plan.Kind
	data := &mcpRemakeData{Type: "production", Settings: settings, Draft: mcpRemakeDraft{Source: mcpRemakeSource{Kind: kind, Name: "商品批量复刻"}}}
	budget := 2 << 20
	used := map[string]bool{}
	for _, t := range templates {
		if t.plan.Kind != kind || kind == "text" {
			return nil, BadAuthRequest("请选择同类型的图片或视频模板")
		}
		field := "商品"
		if !t.slots[field] {
			field = "主体"
		}
		if !t.slots[field] {
			return nil, BadAuthRequest("批量模板应包含商品或主体变量")
		}
		fill := map[string]any{}
		for key := range t.slots {
			if key != field {
				fill[key] = values[key]
				used[key] = true
			}
		}
		base, err := t.filled(fill, field)
		if err != nil {
			return nil, err
		}
		// 工作台恢复批次时显示已填写的共享字段，只有商品变量由各行独立解析。
		if len(data.Rows) == 0 {
			data.Draft.Original, data.Draft.Plan = base, base
		}
		for _, product := range products {
			plan := base.reusable()
			if err = plan.replace(map[string]string{"{{商品}}": product.name}); err != nil {
				return nil, err
			}
			draft := mcpRemakeDraft{Plan: plan, Replacements: map[string]string{"productResourceId": product.id}}
			// 先为每行末尾的商品名称和保真要求留出篇幅，再按余量添加可选规则。
			instruction := "只展示本次商品「" + product.name + "」，商品细节以本次实拍图为准，不沿用案例中的品牌、价格和功效承诺。"
			rows, err := draft.productionRows(ctx, settings, profile, &budget, 1+utf8.RuneCountInString(instruction))
			if err != nil {
				return nil, err
			}
			for _, row := range rows {
				row.ID = strconv.Itoa(len(data.Rows) + 1)
				row.Title = mcpRemakeJoin(" · ", t.name, product.name, row.Title)
				row.Template, row.SourceResourceID = &t.ref, product.id
				budget -= len(instruction) + len(t.name) + len(product.name)
				if budget < 0 {
					return nil, BadAuthRequest("制作清单过大，请减少模板或商品数量")
				}
				row.Job.Prompt += "\n" + instruction
				data.Rows = append(data.Rows, row)
			}
		}
	}
	if len(used) != len(values) {
		return nil, BadAuthRequest("values 只需填写商品或主体以外的实际模板变量")
	}
	return data, nil
}
