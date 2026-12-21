package app

import (
	_ "embed"
	"encoding/json"
	"regexp"
	"slices"
	"strings"
	"sync"
)

//go:embed previs_model_library.json
var cloudAgentPrevisModelJSON []byte

type cloudAgentPrevisModel struct {
	ID       string
	Group    string
	Name     string
	Original string
	Keywords string
	Size     [3]float64
	Scene    bool
	Clips    int

	title string
	terms string
}

type cloudAgentPrevisModelIndex struct {
	Groups []struct{ ID, Category, Name string }
	Items  []cloudAgentPrevisModel
	byID   map[string]*cloudAgentPrevisModel
}

// 只在查询、摆放或读取内置模型时建立共享索引。以目录顺序打破同分，保持相同查询的结果稳定。
var cloudAgentPrevisModels = sync.OnceValue(func() *cloudAgentPrevisModelIndex {
	var index cloudAgentPrevisModelIndex
	if err := json.Unmarshal(cloudAgentPrevisModelJSON, &index); err != nil {
		panic(err)
	}
	groups := make(map[string]string, len(index.Groups))
	for _, group := range index.Groups {
		groups[group.ID] = group.Category + " / " + group.Name
	}
	validID := regexp.MustCompile(`^[a-z0-9_-]{1,40}$`)
	index.byID = make(map[string]*cloudAgentPrevisModel, len(index.Items))
	for i := range index.Items {
		item := &index.Items[i]
		group, ok := groups[item.Group]
		_, isProp := cloudAgentPrevisFindProp(item.ID)
		if !ok || !validID.MatchString(item.ID) || isProp || index.byID[item.ID] != nil || item.Name == "" || slices.Min(item.Size[:]) <= 0 {
			panic("invalid built-in previs model: " + item.ID)
		}
		item.Group = group
		item.title = strings.ToLower(item.Name + " " + item.Original)
		item.terms = strings.ToLower(item.ID + " " + group + " " + item.Keywords)
		index.byID[item.ID] = item
	}
	return &index
})

// 只从随应用发布的目录投影尺寸和身份。静态文件的实际地址由前端解析。
func (model *cloudAgentPrevisModel) project(target map[string]any) {
	target["libraryId"] = model.ID
	target["modelSize"] = cloudAgentPrevisVec3(model.Size[:])
	if model.Scene {
		target["modelScene"] = true
	} else {
		delete(target, "modelScene")
	}
}

func cloudAgentPrevisSearchModels(query string) map[string]any {
	type match struct {
		model *cloudAgentPrevisModel
		score int
	}
	index := cloudAgentPrevisModels()
	query = strings.ToLower(query)
	words := strings.Fields(query)
	var matches []match
search:
	for i := range index.Items {
		item := &index.Items[i]
		score := 0
		for _, word := range words {
			if word == "整景" || word == "场景" || word == "scene" {
				if !item.Scene {
					continue search
				}
				continue
			}
			if strings.Contains(item.title, word) {
				score += 2
			} else if !strings.Contains(item.terms, word) {
				continue search
			}
		}
		if item.Scene {
			score++
		}
		if item.ID == query || strings.EqualFold(item.Name, query) || strings.EqualFold(item.Original, query) {
			score += 100
		}
		matches = append(matches, match{item, score})
	}
	slices.SortStableFunc(matches, func(a, b match) int { return b.score - a.score })
	limit := min(12, len(matches))
	items := make([]map[string]any, 0, limit)
	for _, hit := range matches[:limit] {
		item := hit.model
		items = append(items, map[string]any{
			"propId": item.ID, "name": item.Name, "group": item.Group,
			"sizeMeters": item.Size, "scene": item.Scene, "clips": item.Clips,
		})
	}
	return map[string]any{
		"total": len(matches), "items": items,
		"guidance": "最多展示 12 项。整景可加空格和“场景”，零命中请简化关键词。另读 sceneId 获取快照后用 object_add kind=prop 和结果中的 propId，尺寸为宽高深（米），底面中心为原点。",
	}
}
