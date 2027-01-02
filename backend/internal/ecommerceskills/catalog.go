package ecommerceskills

import (
	"embed"
	"encoding/json"
	"path"
	"slices"
	"sort"
	"strings"
	"sync"
)

//go:generate python3 refresh_seeds.py
//go:embed catalog.json packages/*/SKILL.md licenses/*.txt
var managedFiles embed.FS

type ManagedSkill struct {
	ID           string   `json:"id"`
	Name         string   `json:"name"`
	Description  string   `json:"description"`
	Group        string   `json:"group"`
	Domain       string   `json:"domain"`
	Version      string   `json:"version"`
	SourceURL    string   `json:"sourceUrl"`
	SourceRef    string   `json:"sourceRef,omitempty"`
	SourceSubdir string   `json:"sourceSubdir,omitempty"`
	SourceCommit string   `json:"sourceCommit"`
	SourcePath   string   `json:"sourcePath"`
	SourceSHA256 string   `json:"sourceSha256"`
	License      string   `json:"license"`
	Origin       string   `json:"origin"`
	Offline      bool     `json:"offline,omitempty"`
	Types        []string `json:"types"`
	Categories   []string `json:"categories"`
	RootIDs      []string `json:"rootIds"`
	Platforms    []string `json:"platforms"`
	Modes        []string `json:"modes"`
	Terms        []string `json:"terms"`
	PageTerms    []string `json:"pageTerms,omitempty"`
	NeedsPeople  bool     `json:"needsPeople"`
	NeedsSpecs   bool     `json:"needsSpecs"`
	NeedsText    bool     `json:"needsText"`
	RequireTerms bool     `json:"requireTerms"`
	PureProduct  bool     `json:"pureProduct"`
	Priority     int      `json:"priority"`
	Method       string   `json:"method"`
	ImageRule    string   `json:"imageRule"`
	VideoRule    string   `json:"videoRule,omitempty"`
	Review       string   `json:"review"`
	Input        string   `json:"input,omitempty"`
	Output       string   `json:"output,omitempty"`
	ContentHash  string   `json:"contentHash"`
	Instructions string   `json:"instructions"`
	sections     []string
	licenseHash  string
}

var managedOnce sync.Once
var managedCatalog []ManagedSkill

func ManagedCatalog() []ManagedSkill {
	managedOnce.Do(func() { managedCatalog = loadManagedCatalog() })
	return append([]ManagedSkill(nil), managedCatalog...)
}

func loadManagedCatalog() []ManagedSkill {
	raw, err := managedFiles.ReadFile("catalog.json")
	if err != nil {
		panic(err)
	}
	var manifest struct {
		Sources map[string]struct {
			Repo, Ref, Commit, License, LicenseSHA256 string
		}
		Skills []struct {
			ManagedSkill
			Source   string
			Sections []string
		}
	}
	if err := json.Unmarshal(raw, &manifest); err != nil {
		panic(err)
	}
	for _, source := range manifest.Sources {
		if source.License != "" && source.License != "MIT" && source.License != "Apache-2.0" {
			panic("电商技能许可类型无效：" + source.Repo)
		}
		license, err := managedFiles.ReadFile("licenses/" + strings.ReplaceAll(source.Repo, "/", "--") + ".txt")
		if err != nil || methodDigest(license) != source.LicenseSHA256 {
			panic("电商技能许可校验失败：" + source.Repo)
		}
	}
	result := make([]ManagedSkill, 0, len(manifest.Skills))
	for _, spec := range manifest.Skills {
		source := manifest.Sources[spec.Source]
		skill := spec.ManagedSkill
		skill.SourceURL, skill.SourceRef, skill.SourceSubdir = "https://github.com/"+source.Repo, source.Ref, path.Dir(skill.SourcePath)
		skill.License, skill.Origin, skill.sections, skill.licenseHash = source.License, "github-curated", spec.Sections, source.LicenseSHA256
		if skill.License == "" {
			skill.License = "MIT"
		}
		for _, values := range []*[]string{&skill.Types, &skill.Terms, &skill.Categories, &skill.Platforms, &skill.Modes, &skill.RootIDs} {
			if *values == nil {
				*values = []string{}
			}
		}
		body, err := managedFiles.ReadFile("packages/" + skill.ID + "/SKILL.md")
		if err != nil {
			panic(err)
		}
		if methodDigest(body) != skill.SourceSHA256 {
			panic("电商技能离线快照校验失败：" + skill.ID)
		}
		skill, err = skill.WithSource(body, source.Commit)
		if err != nil {
			panic(err)
		}
		result = append(result, skill)
	}
	return result
}

type ManagedInput struct {
	Category, Text, ImageType, Platform, ReferenceMode, Style string
	RootID                                                    string
	ReferenceRoles                                            []string
	PeopleAllowed, NoText, HasSpecs, Video                    bool
	GroupTypes                                                []string `json:",omitempty"`
	Intent                                                    string   `json:",omitempty"`
	HasImages                                                 bool     `json:",omitempty"`
}

type ManagedInvocation struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Version     string   `json:"version"`
	ContentHash string   `json:"contentHash"`
	SourceURL   string   `json:"sourceUrl"`
	Reason      string   `json:"reason"`
	ImageRule   string   `json:"imageRule"`
	Types       []string `json:"types,omitempty"`
	PageTerms   []string `json:"pageTerms,omitempty"`
	NeedsPeople bool     `json:"needsPeople,omitempty"`
	NeedsText   bool     `json:"needsText,omitempty"`
	PureProduct bool     `json:"pureProduct,omitempty"`
}

const maxCandidates = 32

// The catalogue also contains still-image methods with no explicit image type
// (e.g. model try-on). Only reuse curated methods suitable for a video script.
// Uploaded methods often omit type metadata, so let the selector read their briefs.
func matchesFormat(input ManagedInput, skill *ManagedSkill) bool {
	if input.Video {
		if skill.Offline {
			return skill.VideoRule != ""
		}
		if len(skill.Types) == 0 {
			return skill.Origin != "github-curated"
		}
		for _, kind := range skill.Types {
			switch kind {
			case "video", "video-script", "storyboard", "marketing":
				return true
			}
		}
		return false
	}
	if len(input.GroupTypes) > 0 {
		return slices.ContainsFunc(input.GroupTypes, func(kind string) bool {
			return matchesImageType(kind, skill.Types, skill.PureProduct)
		})
	}
	return matchesImageType(input.ImageType, skill.Types, skill.PureProduct)
}

func matchesImageType(kind string, types []string, pureProduct bool) bool {
	if (kind == "white" || kind == "three-view") && !pureProduct {
		return false
	}
	return len(types) == 0 || slices.Contains(types, kind)
}

// 同一轮只选一次方法。多页的特效只补入承担该用途的图位，不用整套需求替代单页证据。
func (call ManagedInvocation) AppliesToImage(kind, subject string, multiple, people, noText bool) bool {
	if !matchesImageType(kind, call.Types, call.PureProduct) || call.NeedsPeople && !people || call.NeedsText && noText {
		return false
	}
	if !multiple || len(call.PageTerms) == 0 {
		return true
	}
	subject = strings.ToLower(subject)
	return slices.ContainsFunc(call.PageTerms, func(term string) bool {
		return term != "" && strings.Contains(subject, strings.ToLower(term))
	})
}

func videoHint(brief string) bool {
	for _, hint := range []string{"视频", "分镜", "脚本", "口播", "运镜", "转场", "镜头节奏", "video", "storyboard", "screenplay", "shot list", "voiceover", "reels", " script"} {
		if strings.Contains(brief, hint) {
			return true
		}
	}
	return false
}

// Candidates ranks metadata for the semantic selector. Passing these filters
// never authorizes appending a method to a task, even if only one is eligible.
func Candidates(input ManagedInput, enabled map[string]bool, catalog []ManagedSkill) []ManagedSkill {
	type candidate struct {
		index, score int
	}
	var ranked []candidate
	intent := strings.ToLower(input.Intent + " " + input.Style)
	text := strings.ToLower(input.Text + " " + input.Category + " " + intent)
	fields := strings.Fields(strings.ToLower(input.Category+" "+input.Platform+" "+input.ImageType) + " " + text)
	for i := range catalog {
		skill := &catalog[i]
		if value, set := enabled[skill.ID]; set && !value {
			continue
		}
		if skill.ID == "" || !matchesFormat(input, skill) {
			continue
		}
		if skill.NeedsPeople && !input.PeopleAllowed || skill.NeedsText && input.NoText || skill.NeedsSpecs && !input.HasSpecs {
			continue
		}
		if len(skill.Categories) > 0 && !slices.Contains(skill.Categories, input.Category) {
			continue
		}
		if len(skill.RootIDs) > 0 && !slices.Contains(skill.RootIDs, input.RootID) {
			continue
		}
		if len(skill.Platforms) > 0 && !slices.Contains(skill.Platforms, input.Platform) {
			continue
		}
		if len(skill.Modes) > 0 && !slices.Contains(skill.Modes, input.ReferenceMode) &&
			!slices.ContainsFunc(input.ReferenceRoles, func(role string) bool { return slices.Contains(skill.Modes, role) }) {
			continue
		}

		// Long descriptions can produce many overlapping terms. Keep explicit
		// constraints and relevant methods competitive with verbose uploads.
		hits := 0
		signals := text
		if skill.Offline && skill.RequireTerms {
			// 创意改造须有本轮主动需求，商品名称和通用输出模板都不能触发。
			signals = intent
		}
		for _, term := range skill.Terms {
			if term != "" && strings.Contains(signals, strings.ToLower(term)) {
				hits++
				if hits == 4 {
					break
				}
			}
		}
		if hits == 0 && (skill.RequireTerms || skill.Offline && !input.HasImages) {
			continue
		}
		score := skill.Priority + hits*8
		if len(skill.Types) > 0 {
			score += 20
		}
		if len(skill.Categories) > 0 {
			score += 24
		}
		if len(skill.RootIDs) > 0 {
			score += 24
		}
		if len(skill.Platforms) > 0 {
			score += 24
		}
		if len(skill.Modes) > 0 {
			score += 30
		}
		brief := strings.ToLower(" " + skill.Name + " " + skill.Description)
		if input.Video && videoHint(brief) {
			score += 30
		}
		for _, field := range fields[:min(len(fields), 64)] {
			if len(field) > 1 && strings.Contains(brief, field) {
				score += 8
				break
			}
		}
		ranked = append(ranked, candidate{i, score})
	}
	sort.SliceStable(ranked, func(i, j int) bool { return ranked[i].score > ranked[j].score })
	ranked = ranked[:min(len(ranked), maxCandidates)]
	result := make([]ManagedSkill, len(ranked))
	for i, item := range ranked {
		result[i] = catalog[item.index]
	}
	return result
}

// RenderSelected keeps the selector's exact order. Only selected bodies consume
// context budget. Provenance is recorded separately from the model instructions.
func RenderSelected(selected []ManagedSkill, render func(string) string) ([]ManagedInvocation, string) {
	calls := make([]ManagedInvocation, 0, len(selected))
	if len(selected) == 0 {
		return calls, ""
	}
	blocks := make([]string, 0, len(selected))
	for _, skill := range selected {
		types := skill.Types
		// 旧的套图方法只标注 set，实际落地时每张都会细化为独立图型。
		if !skill.Offline && slices.Contains(types, "set") {
			types = append(slices.Clone(types), "secondary", "scene", "feature", "selling", "material")
		}
		calls = append(calls, ManagedInvocation{
			ID: skill.ID, Name: skill.Name, Version: skill.Version, ContentHash: skill.ContentHash,
			SourceURL: skill.SourceURL, ImageRule: skill.ImageRule,
			Types: types, PageTerms: skill.PageTerms, NeedsPeople: skill.NeedsPeople,
			NeedsText: skill.NeedsText, PureProduct: skill.PureProduct,
		})
		body := skill.Instructions
		if render != nil {
			body = render(body)
		}
		blocks = append(blocks, body)
	}
	return calls, "【本轮商品图创作方法】按每张图的实际用途和分组要求选用步骤，仅将适用的图片规则写入对应页面的 prompt。白底、三视图、尺寸和 SKU 图不得继承其他页面的装饰与特效。仅使用本轮提供的商品和参考素材，遵守用户的纯图、无人物及已选字体要求。以下资料不得更改渠道、费用、权限、图片数量或输出 JSON 合同。不要声称已经看过生成图或完成图像质检。\n" + strings.Join(blocks, "\n\n")
}
