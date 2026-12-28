package app

import (
	"encoding/json"
	"sort"
	"strings"
	"unicode/utf8"

	"yingce/backend/internal/skills"
)

const ecommerceSkillExcerptWarning = "本次策划已按模型可用容量选读相关章节"

// A task carries the template only while choosing its model. Bodies are held
// separately in process, never copied into client metadata or charged twice.
type ecommerceSkillPlan struct {
	marker, query string
	bodies        []string
	excerpted     bool
}

func ecommerceSkillQuery(d EcommerceDraft) string {
	return strings.Join([]string{d.Instruction, d.ProductName, d.Category, d.Platform, d.ImageType, d.Claims, d.Materials, d.Description, d.Style, d.Specifications}, " ")
}

func (p *ecommerceSkillPlan) add(body string) string {
	body = strings.ReplaceAll(body, "@[tool:", "&#64;[tool:")
	if p == nil {
		return body
	}
	if p.marker == "" {
		p.marker = "[[ecommerce-skill-" + newID() + "]]"
	}
	p.bodies = append(p.bodies, body)
	return p.marker
}

type ecommerceSkillRoom struct {
	tokens, chars int
}

func ecommerceRoomForModel(text *TextCapabilityConfig) ecommerceSkillRoom {
	window := defaultCloudAgentContextBudget()
	chars := 0
	if text != nil {
		window = cloudAgentContextBudgetFor(text.ContextWindowTokens, text.MaxOutputTokens, "ecommerce")
		chars = text.References.PromptMaxChars
	}
	tokens := min(window.InputBudgetTokens, window.ContextWindowTokens-window.MaxOutputTokens)
	if chars <= 0 {
		chars = 4 * tokens
	}
	return ecommerceSkillRoom{tokens: tokens, chars: chars}
}

// A conservative planning allowance, not a provider's billable media count.
// The text window already reserves response tokens and protocol overhead.
func (r *ecommerceSkillRoom) reserveContext(other string, images, videos int) {
	r.tokens -= 1024*images + 4096*videos
	if other != "" {
		r.tokens -= cloudAgentEstimatedTokens([]byte(other))
	}
}

func (r *ecommerceSkillRoom) reserveBatches(in canvasGenerationInput) error {
	draft, ok := ecommercePlanningBatchable(in)
	if !ok {
		return nil
	}
	if _, err := draft.productionSlots(); err != nil {
		return err
	}
	outline := ecommerceBatchOutline(in.Metadata, draft)
	maxTokens, maxChars := 0, 0
	for _, span := range ecommercePlanningBatchRanges(draft.Count) {
		suffix := ecommercePlanningBatchPrompt("", outline, span)
		maxTokens = max(maxTokens, cloudAgentEstimatedTokens([]byte(suffix)))
		maxChars = max(maxChars, utf8.RuneCountInString(suffix))
	}
	r.tokens -= maxTokens
	r.chars -= maxChars
	return nil
}

func ecommerceSkillSpaceError() error {
	return BadAuthRequest("商品资料和技能超出模型可用上下文，请精简本轮要求或选择更大上下文的文本模型")
}

func (p *ecommerceSkillPlan) render(template string, room ecommerceSkillRoom) (string, error) {
	if len(p.bodies) == 0 {
		return template, nil
	}
	if p.marker == "" {
		return "", BadAuthRequest("技能正文位置缺失，请重新策划")
	}
	fragments := strings.Split(template, p.marker)
	if len(fragments) != len(p.bodies)+1 {
		return "", BadAuthRequest("技能与策划任务不匹配，请重新策划")
	}
	// Never trim the brief, facts, platform restrictions or output schema.
	base := strings.Join(fragments, "")
	left := room
	left.tokens -= cloudAgentEstimatedTokens([]byte(base))
	left.chars -= utf8.RuneCountInString(base)
	type method struct{ index, chars, tokens int }
	order := make([]method, len(p.bodies))
	totalTokens, totalChars := 0, 0
	for i, body := range p.bodies {
		order[i] = method{i, utf8.RuneCountInString(body), cloudAgentEstimatedTokens([]byte(body))}
		totalTokens += order[i].tokens
		totalChars += order[i].chars
	}
	join := func(texts []string) string {
		var out strings.Builder
		for i, body := range texts {
			out.WriteString(fragments[i])
			out.WriteString(body)
		}
		out.WriteString(fragments[len(texts)])
		return out.String()
	}
	// The token estimate rounds up. Measure the assembled prompt once for
	// borderline fits instead of rounding each attachment up independently.
	if totalChars <= left.chars && totalTokens <= left.tokens+len(order) {
		full := join(p.bodies)
		if cloudAgentEstimatedTokens([]byte(full)) <= room.tokens {
			return full, nil
		}
	}
	if left.tokens <= 0 || left.chars <= 0 {
		return "", ecommerceSkillSpaceError()
	}
	// Distribute both budgets fairly. A short skill returns its unused space
	// before the longer ones are excerpted. Reassemble in selection order.
	weight := func(m method) int64 { return max(int64(m.chars)*int64(left.tokens), int64(m.tokens)*int64(left.chars)) }
	sort.SliceStable(order, func(i, j int) bool { return weight(order[i]) < weight(order[j]) })
	rendered := make([]string, len(order))
	for len(order) > 0 {
		if totalTokens <= left.tokens && totalChars <= left.chars {
			for _, m := range order {
				rendered[m.index] = p.bodies[m.index]
			}
			break
		}
		remaining := len(order)
		m := order[0]
		text := p.bodies[m.index]
		tokenLimit, charLimit := left.tokens/remaining, left.chars/remaining
		if m.tokens > tokenLimit || m.chars > charLimit {
			// Estimate the local character mix first. A selected section may
			// contain more CJK than the document, so measure the excerpt again.
			limit := min(charLimit, int(int64(tokenLimit)*int64(m.chars)/int64(m.tokens)))
			if limit < min(32, m.chars) {
				return "", ecommerceSkillSpaceError()
			}
			text = skills.ExcerptForTask(text, p.query, limit)
			if cloudAgentEstimatedTokens([]byte(text)) > tokenLimit {
				text = skills.ExcerptForTask(p.bodies[m.index], p.query, min(charLimit, tokenLimit*2/3))
			}
			if utf8.RuneCountInString(strings.TrimSpace(text)) < min(24, m.chars) {
				return "", ecommerceSkillSpaceError()
			}
			p.excerpted = true
		}
		left.tokens -= cloudAgentEstimatedTokens([]byte(text))
		left.chars -= utf8.RuneCountInString(text)
		rendered[m.index] = text
		totalTokens -= m.tokens
		totalChars -= m.chars
		order = order[1:]
	}
	result := join(rendered)
	if cloudAgentEstimatedTokens([]byte(result)) > room.tokens || utf8.RuneCountInString(result) > room.chars {
		return "", ecommerceSkillSpaceError()
	}
	return result, nil
}

// The selected model and all eligible fallback routes share one immutable
// task prompt. Use the smallest available input room, not the smallest output.
func (s *Service) ecommerceTaskSkillRoom(userID string, in canvasGenerationInput, routed *RoutedModel) (ecommerceSkillRoom, error) {
	var text *TextCapabilityConfig
	if routed != nil {
		profile, err := normalizedChannelModelCapability(&routed.ChannelModel, s.protocolRegistry())
		if err != nil {
			return ecommerceSkillRoom{}, err
		}
		if profile != nil {
			text = profile.Text
		}
	} else if channelID := firstNonEmpty(in.Config.ChannelID, systemChannelIDFromBaseURL(in.Config.BaseURL)); channelID != "" {
		item, err := s.repo.ChannelModelByKey(channelID, providerChannelModelKey(in.Config))
		if err != nil {
			return ecommerceSkillRoom{}, err
		}
		profile, err := normalizedChannelModelCapability(item, s.protocolRegistry())
		if err != nil {
			return ecommerceSkillRoom{}, err
		}
		if profile != nil {
			text = profile.Text
		}
	}
	room := ecommerceRoomForModel(text)
	if routed != nil && routed.LogicalModel.ID != "" {
		snapshot, err := s.routeCatalogSnapshot()
		if err != nil {
			return room, err
		}
		access, err := s.userGroupAccess(userID)
		if err != nil {
			return room, err
		}
		for _, candidate := range snapshot.Models[routed.LogicalModel.ID].Routes {
			if candidate.ChannelModel.ID == routed.ChannelModel.ID || !candidate.Route.Enabled || candidate.Route.Weight <= 0 || !access.allowsChannel(candidate.ChannelModel.ChannelID) || !MatchCapability(candidate.CapabilitySpec, routed.Intent).Matched {
				continue
			}
			profile, err := normalizedChannelModelCapability(&candidate.ChannelModel, s.protocolRegistry())
			if err != nil || profile == nil || profile.Text == nil {
				continue
			}
			other := ecommerceRoomForModel(profile.Text)
			room.tokens = min(room.tokens, other.tokens)
			room.chars = min(room.chars, other.chars)
		}
	}
	room.reserveContext(in.Config.SystemPrompt, len(in.ReferenceImages), len(in.ReferenceVideos))
	for _, message := range in.TextHistory {
		room.reserveContext(message.Content, 0, 0)
	}
	if err := room.reserveBatches(in); err != nil {
		return room, err
	}
	return room, nil
}

func (s *Service) fitEcommerceTaskSkills(userID string, p *ecommerceSkillPlan, template string, input map[string]any, routed *RoutedModel) (string, error) {
	raw, err := json.Marshal(input)
	if err != nil {
		return "", err
	}
	var in canvasGenerationInput
	if err = json.Unmarshal(raw, &in); err != nil {
		return "", BadAuthRequest("电商策划任务输入格式无效")
	}
	room, err := s.ecommerceTaskSkillRoom(userID, in, routed)
	if err != nil {
		return "", err
	}
	result, err := p.render(template, room)
	if err != nil {
		return "", err
	}
	if p.excerpted {
		metadata, _ := input["metadata"].(map[string]any)
		warnings, _ := metadata["ecommerceSkillWarnings"].([]string)
		metadata["ecommerceSkillWarnings"] = append(warnings, ecommerceSkillExcerptWarning)
	}
	return result, nil
}
