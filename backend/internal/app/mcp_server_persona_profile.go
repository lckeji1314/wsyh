package app

import (
	"context"
	"encoding/json"
	"maps"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"yingce/backend/internal/model"
)

// 档案和作品使用同一组字段。只有作品快照含人物编号、名称和版本。
type mcpPersona struct {
	ID      string `json:"id"`
	Version int64  `json:"version"`
	Name    string `json:"name"`
	mcpPersonaData
}

type mcpPersonaData struct {
	Source             string              `json:"source"`
	Consent            bool                `json:"consent"`
	IdentityLocked     bool                `json:"identityLocked,omitempty"`
	VoiceLocked        bool                `json:"voiceLocked,omitempty"`
	CharacterID        string              `json:"characterId,omitempty"`
	CharacterVersionID string              `json:"characterVersionId,omitempty"`
	Identity           string              `json:"identity"`
	Appearance         string              `json:"appearance"`
	Performance        string              `json:"performance"`
	Camera             string              `json:"camera"`
	Background         string              `json:"background"`
	LockBackground     bool                `json:"lockBackground"`
	Outfits            []mcpPersonaOutfit  `json:"outfits"`
	ImageID            string              `json:"imageResourceId,omitempty"`
	MotionID           string              `json:"motionResourceId,omitempty"`
	SampleID           string              `json:"sampleResourceId,omitempty"`
	VoiceModel         string              `json:"voiceModel,omitempty"`
	VoiceID            string              `json:"voiceId,omitempty"`
	PresetVoice        string              `json:"presetVoice,omitempty"`
	VoiceInstructions  string              `json:"voiceInstructions"`
	Language           string              `json:"language,omitempty"`
	Speed              string              `json:"speed"`
	ImageDefaults      *mcpPersonaDefaults `json:"imageDefaults,omitempty"`
	VideoDefaults      *mcpPersonaDefaults `json:"videoDefaults,omitempty"`
}

type mcpPersonaDefaults struct {
	Model      string `json:"model"`
	Ratio      string `json:"ratio,omitempty"`
	Resolution string `json:"resolution,omitempty"`
	Seconds    string `json:"seconds,omitempty"`
}

type mcpPersonaOutfit struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	ImageID   string `json:"imageResourceId"`
	Clothing  string `json:"clothing,omitempty"`
	Hairstyle string `json:"hairstyle,omitempty"`
	Posture   string `json:"posture,omitempty"`
	FrontID   string `json:"frontResourceId,omitempty"`
	SideID    string `json:"sideResourceId,omitempty"`
	BackID    string `json:"backResourceId,omitempty"`
	UseAngles bool   `json:"useAngles,omitempty"`
}

func (p mcpPersona) requiresConsent() bool {
	return p.Source == "authorized" || p.CharacterID != "" || p.MotionID != "" || p.SampleID != "" || p.VoiceID != "" || len(p.Outfits) > 0
}

func (p mcpPersona) approval() map[string]any {
	return map[string]any{"personaId": p.ID, "version": p.Version, "name": mcpEcommerceText(p.Name), "source": p.Source,
		"characterId": p.CharacterID, "characterVersionId": p.CharacterVersionID, "outfits": p.Outfits,
		"identityLocked": p.IdentityLocked, "voiceLocked": p.VoiceLocked,
		"imageResourceId": p.ImageID, "motionResourceId": p.MotionID, "sampleResourceId": p.SampleID,
		"identity": p.Identity, "appearance": p.Appearance, "performance": p.Performance, "camera": p.Camera,
		"background": p.Background, "lockBackground": p.LockBackground, "language": p.Language, "voiceInstructions": p.VoiceInstructions,
		"voiceModel": p.VoiceModel, "voice": firstNonEmpty(p.VoiceID, p.PresetVoice), "speed": p.Speed}
}

func mcpPersonaJoin(parts ...string) string {
	return strings.Join(slices.DeleteFunc(parts, func(s string) bool { return s == "" }), "，")
}

func (p *mcpPersona) importCharacter(detail CharacterAssetSummary) {
	card := detail.Character
	p.Name = detail.Asset.Title
	p.CharacterID, p.CharacterVersionID = detail.Asset.ID, card.VersionID
	describe := func(keys ...string) string {
		parts := make([]string, 0, len(keys))
		for _, k := range keys {
			if v, ok := card.Definition[k].(string); ok && strings.TrimSpace(v) != "" {
				parts = append(parts, strings.TrimSpace(v))
			}
		}
		return mcpPersonaJoin(parts...)
	}
	p.Identity = describe("role", "personality")
	p.Appearance = describe("appearance", "physique", "clothing", "props", "consistencyPrompt")
	p.Language = describe("voiceLanguage")
	p.VoiceInstructions = describe("voiceAge", "voiceTimbre")
	if card.Voice != nil {
		p.SampleID = card.Voice.Profile.SampleResourceID
		p.Language = firstNonEmpty(card.Voice.Profile.Language, p.Language)
		p.VoiceInstructions = mcpPersonaJoin(p.VoiceInstructions, card.Voice.Instructions)
	}

	// 角色设定中的造型只能引用该版本实际拥有的图片。
	images := map[string]bool{}
	for _, r := range card.Representations {
		if r.MediaType == "image" && r.ResourceID != "" {
			images[r.ResourceID] = true
		}
	}
	add := func(id, name, clothing string) {
		if images[id] {
			p.Outfits = append(p.Outfits, mcpPersonaOutfit{ImageID: id, Name: firstNonEmpty(name, "角色造型"), Clothing: clothing})
			delete(images, id)
		}
	}
	for _, o := range creationMaps(card.Definition["outfits"]) {
		add(stringValue(o["resourceId"]), stringValue(o["name"]), stringValue(o["clothing"]))
	}
	if len(p.Outfits) == 0 {
		labels := map[string]string{"primary": "主形象", "front": "正面", "side": "侧面", "back": "背面", "turnaround_sheet": "三视图", "expression_sheet": "表情图"}
		for _, r := range card.Representations {
			add(r.ResourceID, labels[r.Role], "")
		}
		if len(p.Outfits) > 0 {
			main := &p.Outfits[0]
			for _, r := range card.Representations {
				if r.MediaType != "image" || r.ResourceID == main.ImageID {
					continue
				}
				switch r.Role {
				case "front":
					main.FrontID = firstNonEmpty(main.FrontID, r.ResourceID)
				case "side":
					main.SideID = firstNonEmpty(main.SideID, r.ResourceID)
				case "back":
					main.BackID = firstNonEmpty(main.BackID, r.ResourceID)
				}
			}
		}
	}
	if len(p.Outfits) > 0 {
		p.ImageID = p.Outfits[0].ImageID
	}
}

func (s *Service) mcpPersonaCurrent(ctx context.Context, userID string, args map[string]any) (mcpPersona, error) {
	var person mcpPersona
	id := stringValue(args["personaId"])
	version := int64(mcpInt(args, "version"))
	if id == "" || version < 1 {
		return person, BadAuthRequest("请选择数字人和当前版本")
	}
	row, err := s.mcpReadCreativeRecord(ctx, userID, "persona", id, 0)
	if err != nil {
		return person, err
	}
	if row.Version != version {
		return person, creationConflict("数字人档案已更新，请重新读取并核对版本")
	}
	person.ID, person.Version, person.Name = row.ID, row.Version, row.Name
	person.Speed, person.LockBackground = "1", true
	if json.Unmarshal(row.Data, &person.mcpPersonaData) != nil {
		return person, BadAuthRequest("数字人档案格式异常，请先在网站检查")
	}
	return person, nil
}

func (s *Service) mcpPersonaDraft(ctx context.Context, userID, tool string, args map[string]any) (mcpPersona, error) {
	p := mcpPersona{mcpPersonaData: mcpPersonaData{Source: "original", Speed: "1", LockBackground: true, Outfits: []mcpPersonaOutfit{}}}
	switch tool {
	case "persona_import_character":
		id, version := stringValue(args["characterId"]), stringValue(args["characterVersionId"])
		if id == "" || version == "" {
			return p, BadAuthRequest("请选择角色库的角色和当前版本")
		}
		detail, err := s.Character(userID, id)
		if err != nil {
			return p, creationError(err)
		}
		if detail.Character.VersionID != version {
			return p, creationConflict("角色版本已变化，请重新选择")
		}
		p.importCharacter(detail)
	case "persona_save":
		if args["personaId"] != nil || args["version"] != nil {
			current, err := s.mcpPersonaCurrent(ctx, userID, args)
			if err != nil {
				return p, err
			}
			p = current
		}
		patch, _ := args["profile"].(map[string]any)
		if len(patch) == 0 && args["name"] == nil {
			return p, BadAuthRequest("请提供要保存的名称或档案字段")
		}
		if err := s.patchMCPPersona(ctx, userID, &p, maps.Clone(patch)); err != nil {
			return p, err
		}
	default:
		return p, BadAuthRequest("未知数字人保存操作")
	}
	if args["name"] != nil {
		p.Name = stringValue(args["name"])
	}
	// 稳定造型标识使相同提案在审批、提交时得到相同指纹。
	for i := range p.Outfits {
		if p.Outfits[i].ID == "" {
			p.Outfits[i].ID = cloudAgentID(userID, "persona-outfit:"+p.Outfits[i].ImageID)
		}
	}
	p.Consent = false
	return p, s.checkMCPPersona(ctx, userID, p)
}

func (s *Service) patchMCPPersona(ctx context.Context, userID string, p *mcpPersona, patch map[string]any) error {
	if patch["consent"] != nil || patch["audioConsent"] != nil {
		return BadAuthRequest("请由本人在网站确认使用授权")
	}
	if p.IdentityLocked && patch["identityLocked"] != false {
		for _, field := range []string{"source", "identity", "appearance", "imageResourceId", "outfits", "background", "lockBackground"} {
			if patch[field] != nil {
				return BadAuthRequest("形象已锁定，请先解锁再修改造型、身份或背景")
			}
		}
	}
	if p.VoiceLocked && patch["voiceLocked"] != false && (patch["voiceSelection"] != nil || patch["voiceId"] != nil || patch["presetVoice"] != nil || patch["sampleResourceId"] != nil) {
		return BadAuthRequest("声线已锁定，请先解锁再修改模型、音色或样本")
	}
	if speed, ok := patch["speed"].(float64); ok {
		patch["speed"] = strconv.FormatFloat(speed, 'f', -1, 64)
	}
	if patch["outfits"] != nil {
		p.Outfits = nil
	}
	if stringValue(patch["voiceId"]) != "" && stringValue(patch["presetVoice"]) != "" {
		return BadAuthRequest("请只选择一种授权音色或系统音色")
	}
	if stringValue(patch["voiceId"]) != "" && patch["presetVoice"] == nil {
		p.PresetVoice = ""
	}
	if stringValue(patch["presetVoice"]) != "" && patch["voiceId"] == nil {
		p.VoiceID = ""
	}
	selection, _ := patch["voiceSelection"].(map[string]any)
	delete(patch, "voiceSelection")
	raw, err := json.Marshal(patch)
	if err != nil || json.Unmarshal(raw, &p.mcpPersonaData) != nil {
		return BadAuthRequest("数字人档案字段无效")
	}
	if selection != nil || ((patch["voiceId"] != nil || patch["presetVoice"] != nil || patch["voiceLocked"] == true) && (p.VoiceID != "" || p.PresetVoice != "")) {
		if selection == nil {
			if p.VoiceModel == "" {
				return BadAuthRequest("选择音色时请一并提供 voiceSelection")
			}
			if channel, key, ok := strings.Cut(p.VoiceModel, "::"); ok {
				selection = map[string]any{"channelId": channel, "model": key}
			} else {
				selection = map[string]any{"logicalModelId": p.VoiceModel}
			}
		}
		view, err := s.mcpPersonaVoices(ctx, userID, map[string]any{"selection": selection})
		if err != nil {
			return err
		}
		p.VoiceModel = view.Model
		if p.VoiceID != "" || p.PresetVoice != "" {
			return view.check(*p)
		}
	}
	return nil
}

var mcpPersonaVoiceID = regexp.MustCompile(`^(?:profile:)?[A-Za-z0-9_.-]{1,160}$`)

func (s *Service) checkMCPPersona(ctx context.Context, userID string, p mcpPersona) error {
	if strings.TrimSpace(p.Name) == "" || utf8.RuneCountInString(p.Name) > 120 || (p.Source != "original" && p.Source != "authorized") || p.Outfits == nil {
		return BadAuthRequest("请检查数字人的名称、来源及造型清单")
	}
	if (p.VoiceID != "" && !mcpPersonaVoiceID.MatchString(p.VoiceID)) || (p.VoiceID == "" && p.PresetVoice != "" && (!mcpPersonaVoiceID.MatchString(p.PresetVoice) || strings.HasPrefix(p.PresetVoice, "profile:"))) {
		return BadAuthRequest("请只选择一个有效的系统音色或授权音色")
	}
	if speed, err := strconv.ParseFloat(p.Speed, 64); err != nil || math.IsNaN(speed) || speed < 0.5 || speed > 2 {
		return BadAuthRequest("语速应在 0.5 至 2 倍之间")
	}
	refs := map[string]string{}
	ids := map[string]bool{}
	for _, o := range p.Outfits {
		if strings.TrimSpace(o.Name) == "" || o.ID == "" || ids[o.ID] || o.ImageID == "" || refs[o.ImageID] != "" {
			return BadAuthRequest("造型须有名称、独立编号及不重复的造型图片")
		}
		ids[o.ID], refs[o.ImageID] = true, "image"
	}
	if p.ImageID != "" && refs[p.ImageID] != "image" {
		return BadAuthRequest("主形象不在当前造型清单中")
	}
	if p.IdentityLocked && p.ImageID == "" {
		return BadAuthRequest("锁定形象前请先选择主图")
	}
	if p.VoiceLocked && (p.VoiceModel == "" || (p.VoiceID == "" && p.PresetVoice == "")) {
		return BadAuthRequest("锁定声线前请先选择配音模型和音色")
	}
	// 附加角度可以同时作为独立造型，但不得借它们绕过主形象归属检查。
	for _, o := range p.Outfits {
		for _, imageID := range []string{o.FrontID, o.SideID, o.BackID} {
			if imageID != "" {
				refs[imageID] = "image"
			}
		}
	}
	if refs[p.MotionID] != "" || refs[p.SampleID] != "" || (p.SampleID != "" && p.SampleID == p.MotionID) {
		return BadAuthRequest("造型、声音样本和动作不能使用同一素材")
	}
	if p.MotionID != "" {
		refs[p.MotionID] = "video"
	}
	if p.SampleID != "" {
		refs[p.SampleID] = "audio"
	}
	raw, err := json.Marshal(p)
	if err != nil || mcpRecordPrivate(string(raw)) {
		return BadAuthRequest("请移除档案中的链接和敏感信息")
	}
	for chunk := range slices.Chunk(slices.Collect(maps.Keys(refs)), 400) {
		resources, err := s.repo.WithContext(ctx).ResourcesForUserIDs(userID, chunk)
		if err != nil {
			return err
		}
		for _, r := range resources {
			if r.Status == model.ResourceStatusReady && refs[r.ID] == r.Kind {
				delete(refs, r.ID)
			}
		}
	}
	if len(refs) != 0 {
		return BadAuthRequest("造型、声音样本或动作素材类型不符，未就绪或不可访问")
	}
	return nil
}
