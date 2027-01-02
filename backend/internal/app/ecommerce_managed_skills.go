package app

import (
	"encoding/json"
	"fmt"
	"strings"

	"yingce/backend/internal/ecommerceagent"
	"yingce/backend/internal/ecommercecatalog"
	"yingce/backend/internal/ecommerceskills"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
	"yingce/backend/internal/skills"
)

const ecommerceManagedSkillSettingPrefix = "ecommerce_managed_skill."

type EcommerceManagedSkill struct {
	ecommerceskills.ManagedSkill
	CurrentVersionID string                      `json:"currentVersionId,omitempty"`
	Enabled          bool                        `json:"enabled"`
	AutoUpdate       bool                        `json:"autoUpdate"`
	LastCheckedAt    string                      `json:"lastCheckedAt"`
	SyncError        string                      `json:"syncError"`
	ScriptManifest   *skills.SkillScriptManifest `json:"scriptManifest,omitempty"`
}

func (s *Service) ecommerceManagedSkillPolicy() (map[string]bool, error) {
	settings, err := s.repo.SystemSettingsWithPrefix(ecommerceManagedSkillSettingPrefix, 10000)
	if err != nil {
		return nil, err
	}
	result := map[string]bool{}
	for _, setting := range settings {
		var value struct {
			Enabled bool `json:"enabled"`
		}
		if err := json.Unmarshal([]byte(setting.ValueJSON), &value); err != nil {
			return nil, fmt.Errorf("电商技能设置损坏：%w", err)
		}
		result[strings.TrimPrefix(setting.Key, ecommerceManagedSkillSettingPrefix)] = value.Enabled
	}
	return result, nil
}

func (s *Service) EcommerceManagedSkills(actor *model.User) ([]EcommerceManagedSkill, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	policy, err := s.ecommerceManagedSkillPolicy()
	if err != nil {
		return nil, err
	}
	items, err := s.ecommerceAvailableSkills()
	if err != nil {
		return nil, err
	}
	listed := make(map[string]bool, len(items))
	for index := range items {
		enabled, set := policy[items[index].ID]
		items[index].Enabled = !set || enabled
		listed[items[index].ID] = true
	}
	// 没有可核验旧快照时，仅管理员可看到待处理占位，不把新版本正文交给策划。
	for _, seed := range ecommerceskills.ManagedCatalog() {
		if !listed[seed.ID] {
			note := "旧版电商方法无法还原，已暂停使用，请审核新版后启用"
			if seed.Offline {
				note = "新增离线方法，审核随版本提供的技能后可用"
			}
			items = append(items, EcommerceManagedSkill{
				ManagedSkill: ecommerceskills.ManagedSkill{
					ID: seed.ID, Name: seed.Name, Origin: seed.Origin, Group: seed.Group,
					Terms: []string{}, Types: []string{}, Categories: []string{}, Platforms: []string{}, Modes: []string{}, RootIDs: []string{},
				},
				SyncError: note,
			})
		}
	}
	return items, nil
}

func (s *Service) ecommerceAvailableSkills() ([]EcommerceManagedSkill, error) {
	items, err := s.ecommerceCuratedSkills()
	if err != nil {
		return nil, err
	}
	installed, err := s.ecommerceInstalledSkills()
	if err != nil {
		return nil, err
	}
	for _, installedSkill := range installed {
		installedSkill.ManagedSkill.SourceRef = installedSkill.SourceRef
		installedSkill.SourceSubdir = installedSkill.Subdir
		items = append(items, EcommerceManagedSkill{
			ManagedSkill: installedSkill.ManagedSkill, AutoUpdate: installedSkill.AutoUpdate,
			CurrentVersionID: installedSkill.revisionID(),
			LastCheckedAt:    installedSkill.LastCheckedAt.Format("2006-01-02 15:04 UTC"), SyncError: installedSkill.SyncError,
			ScriptManifest: installedSkill.ScriptManifest,
		})
	}
	return items, nil
}

func (s *Service) SetEcommerceManagedSkillEnabled(actor *model.User, id string, enabled bool) error {
	if err := s.RequireAdmin(actor); err != nil {
		return err
	}
	found := false
	installed, err := s.ecommerceInstalledSkills()
	if err != nil {
		return err
	}
	for _, skill := range installed {
		found = found || skill.ID == id
	}
	for _, skill := range ecommerceskills.ManagedCatalog() {
		found = found || skill.ID == id
	}
	if !found {
		return BadAuthRequest("电商技能不存在")
	}
	raw, _ := json.Marshal(map[string]bool{"enabled": enabled})
	// Separate setting keys prevent concurrent switches on different skills
	// from overwriting one another's administrator choices.
	key := ecommerceManagedSkillSettingPrefix + id
	event, err := newAdminAuditEvent(actor, "ecommerce_skill.enabled", "ecommerce_skill", id, "更新电商技能开关", map[string]bool{"enabled": enabled})
	if err != nil {
		return err
	}
	return s.repo.Transaction(func(tx *repository.Repository) error {
		row := model.SystemSetting{Key: key, ValueJSON: string(raw), UpdatedBy: actor.ID}
		old, err := tx.SystemSettingOptional(key)
		if err != nil {
			return err
		}
		if old != nil {
			row.CreatedAt = old.CreatedAt
		}
		if err := tx.SaveSystemSetting(&row); err != nil {
			return err
		}
		return tx.AppendAdminAudit(event)
	})
}

func ecommerceSkillImageType(draft EcommerceDraft, kind string) string {
	if ecommerceagent.ListingMainImage(draft.Platform, kind, draft.TypeOptions["purpose"]) {
		return "white"
	}
	return kind
}

// Capture only product facts and the user's request. Skill bodies never enter
// the public task prompt or metadata when the task is submitted for approval.
func ecommerceSkillMatch(draft EcommerceDraft, strategy map[string]any, request string, video bool) ecommerceskills.ManagedInput {
	category := draft.Category
	if brief, ok := strategy["brief"].(map[string]any); ok {
		category = stringValue(brief["category"]) + " " + category
	}
	query := ecommerceDraftKnowledgeRequest(draft)
	query.Category = category
	style := ecommerceDirectionLabel(strategy, draft) + " " + draft.Style + " " + draft.StylePrompt
	if rec := strategy["direction"]; rec != nil {
		raw, _ := json.Marshal(rec)
		style += " " + string(raw)
	}
	// The video workbench appends the seller's brief after its shot schema
	// and potentially long product descriptions. Give that brief priority.
	if i := strings.LastIndex(request, "\n{"); video && i >= 0 {
		var brief struct {
			Goal     string `json:"广告目标"`
			Buyer    string `json:"目标买家"`
			Platform string `json:"平台"`
			Need     string `json:"成片需求"`
		}
		if json.Unmarshal([]byte(request[i+1:]), &brief) == nil && (brief.Need != "" || brief.Goal != "") {
			request = strings.Join([]string{brief.Need, brief.Goal, brief.Buyer, brief.Platform, ecommerceTruncate(request, 240)}, " ")
		}
	}
	text := ecommerceTruncate(strings.Join([]string{draft.Materials, draft.Packaging, draft.Description, draft.Claims, draft.Specifications, draft.Colors, draft.Audience, draft.Scene, draft.Language}, " "), 640)
	intent := ecommerceTruncate(draft.Instruction, 800)
	var groupTypes []string
	// The draft may contain multiple styles of the same product.
	for _, sku := range draft.Skus {
		if draft.ImageType == "sku" && sku.Count == 0 && !video {
			continue
		}
		text += " " + ecommerceTruncate(strings.Join([]string{sku.Name, sku.Color, sku.Spec, sku.Claims}, " "), 120)
	}
	if video {
		intent = ecommerceTruncate(request, 1200)
	} else {
		for _, group := range draft.ProductionGroups {
			groupTypes = append(groupTypes, ecommerceSkillImageType(draft, group.ID))
			intent += "\n" + group.ID + " " + ecommerceTruncate(group.Instruction, 500)
		}
	}
	if draft.ModelEnabled {
		text += " 模特"
	}
	roles := []string{}
	for _, ref := range draft.References {
		roles = append(roles, ref.Role)
	}
	if len(draft.LayoutReferences) > 0 || draft.LayoutReferenceID != "" {
		roles = append(roles, "layout")
	}
	noText := ecommerceNoNewText(draft, draft.ImageType)
	people := ecommercePeopleAllowed(draft)
	if len(groupTypes) > 0 {
		noText, people = true, false
		for _, group := range draft.ProductionGroups {
			page := group.draft(draft)
			noText = noText && ecommerceNoNewText(page, page.ImageType)
			people = people || ecommercePeopleAllowed(page)
		}
	}
	match := ecommercecatalog.ResolveProduct(category, draft.ProductName)
	if video {
		noText = draft.NoText
	}
	return ecommerceskills.ManagedInput{
		RootID: match.Node.RootID, Category: ecommerceProductCategory(query),
		Text:   "商品：" + draft.ProductName + " " + category + "\n本轮请求：" + ecommerceTruncate(request, 2000) + "\n资料：" + ecommerceTruncate(text, 2200),
		Intent: intent, GroupTypes: groupTypes,
		ImageType: ecommerceSkillImageType(draft, draft.ImageType), Platform: draft.Platform, ReferenceMode: draft.ReferenceMode, ReferenceRoles: roles,
		Style: ecommerceTruncate(style, 480), PeopleAllowed: people, NoText: noText, Video: video,
		HasSpecs: strings.TrimSpace(draft.Specifications+draft.Dimensions) != "",
	}
}

func (s *Service) ecommerceCandidates(match ecommerceskills.ManagedInput) ([]ecommerceskills.ManagedSkill, error) {
	available, err := s.enabledEcommerceSkills()
	if err != nil {
		return nil, err
	}
	catalog := make([]ecommerceskills.ManagedSkill, 0, len(available))
	for _, item := range available {
		catalog = append(catalog, item.ManagedSkill)
	}
	return ecommerceskills.Candidates(match, nil, catalog), nil
}

func (s *Service) ecommerceTaxonomyContext(draft EcommerceDraft, strategy map[string]any) (string, error) {
	category := draft.Category
	if brief, ok := strategy["brief"].(map[string]any); ok {
		category = stringValue(brief["category"]) + " " + category
	}
	match := ecommercecatalog.ResolveProduct(category, draft.ProductName)
	policy, err := s.ecommerceManagedSkillPolicy()
	if err != nil {
		return "", err
	}
	context := ecommercecatalog.Context(match)
	if enabled, ok := policy["ecom-industry-"+match.Node.RootID]; ok && !enabled {
		context = ecommercecatalog.RoutingContext(match)
	}
	return context, nil
}

func ecommerceManagedImageRules(metadata map[string]any, draft EcommerceDraft, image *model.EcommercePlanTask) string {
	raw, err := json.Marshal(metadata["ecommerceManagedSkills"])
	if err != nil {
		return ""
	}
	var calls []ecommerceskills.ManagedInvocation
	if json.Unmarshal(raw, &calls) != nil {
		return ""
	}
	multiple := draft.Count > 1 || image.GroupID != "" || draft.ImageType == "set"
	draft.ImageType = ecommerceSkillImageType(draft, image.ImageType)
	subject := strings.Join([]string{image.Goal, image.Theme, image.MainVisual, image.DisplayAssignment, image.PerformanceAngle, image.Composition}, " ")
	people, noText := ecommercePeopleAllowed(draft), ecommerceNoNewText(draft, image.ImageType)
	var rules []string
	for _, call := range calls {
		if call.ImageRule != "" && call.AppliesToImage(draft.ImageType, subject, multiple, people, noText) {
			rules = append(rules, call.ImageRule)
		}
	}
	if len(rules) == 0 {
		return ""
	}
	return "【本轮图片执行约束；仅对适用页面执行】\n" + strings.Join(rules, "\n")
}
