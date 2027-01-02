package app

import (
	"fmt"
	"strings"

	"yingce/backend/internal/model"
)

// 由单次列表或召回读取持有，不保存在 Service、会话或进程级缓存中。
// 文档及索引仅供顺序只读；换分支或作用域须整份丢弃，资源仍逐项复验。
type productionMemoryCache struct {
	scope     model.AgentProjectMemoryScope
	doc       map[string]any
	nodes     map[string]map[string]any
	err       error
	resources map[string]*model.Resource
	sources   map[projectMemorySourceKey]projectMemoryEvidence
}

func (s *Service) productionMemoryDocument(scope model.AgentProjectMemoryScope) (map[string]any, error) {
	if scope.CanvasID == "" {
		return nil, BadAuthRequest("请指定已同步的画布")
	}
	canvas, err := s.repo.CanvasProjectForUser(scope.OwnerKey, scope.CanvasID)
	if err != nil {
		return nil, projectMemoryLookup(err)
	}
	if scope.ProjectKind == "canvas" {
		if canvas.ID != scope.ProjectID || canvas.ProjectID != "" {
			return nil, BadAuthRequest("画布归属已经变化")
		}
	} else if (scope.ProjectKind != "project" && scope.ProjectKind != "drama") || canvas.ProjectID != scope.ProjectID {
		return nil, BadAuthRequest("画布不属于当前项目")
	}
	return creationDocument(canvas.PayloadJSON)
}

func (c *productionMemoryCache) canvasNodes() (map[string]map[string]any, error) {
	if c.nodes == nil {
		nodes, err := creationObjects(c.doc["nodes"])
		if err != nil {
			return nil, err
		}
		c.nodes = nodes
	}
	return c.nodes, nil
}

func (s *Service) resolveCanvasMemory(scope model.AgentProjectMemoryScope, kind, id, facet string, src AgentMemorySource, cache *productionMemoryCache) (agentMemoryResolution, error) {
	var result agentMemoryResolution
	if cache == nil {
		cache = &productionMemoryCache{}
	}
	if cache.scope != scope {
		*cache = productionMemoryCache{scope: scope}
	}
	if cache.doc == nil && cache.err == nil {
		cache.doc, cache.err = s.productionMemoryDocument(scope)
	}
	if cache.err != nil {
		return result, cache.err
	}
	if src.Type == "previs" {
		return s.resolvePrevisMemory(scope.OwnerKey, cache, kind, id, facet, src)
	}
	nodes, err := cache.canvasNodes()
	if err != nil {
		return result, err
	}
	node := nodes[src.ID]
	if node == nil || src.VariantID != "" {
		return result, BadAuthRequest("当前画布没有指定的节点或版本")
	}
	if src.SubID != "" {
		if kind != "shot" || id != src.SubID {
			return result, BadAuthRequest("分镜行与记忆对象不匹配")
		}
		_, _, rows, err := storyboardNodeFromDocument(cache.doc, src.ID)
		if err != nil {
			return result, err
		}
		for _, row := range rows {
			if stringField(row, "id") != id {
				continue
			}
			switch facet {
			case "continuity":
				result.Value = strings.Join(nonEmpty(stringField(row, "continuityOut"), stringField(row, "camera"), stringField(row, "motion"), stringField(row, "plotDescription")), " · ")
			case "description":
				result.Value = strings.Join(nonEmpty(stringField(row, "plotDescription"), stringField(row, "shotSize"), stringField(row, "dialogue")), " · ")
			case "reference":
				return s.resolveBoundMemoryMedia(scope.OwnerKey, nodes, node, row, src.ResourceID, false, cache)
			}
			result.Version = creationHash(node)
			return result, nil
		}
		return result, BadAuthRequest("分镜行已移除")
	}
	if cloudAgentCharacterNode(node) {
		if kind != "character" {
			return result, BadAuthRequest("角色卡仅能在所属个人空间读取")
		}
		return s.resolveCanvasCharacterMemory(scope.OwnerKey, node, id, facet)
	}
	if id != src.ID && !(kind == "project" && id == scope.ProjectID) {
		return result, BadAuthRequest("画布节点与记忆对象不匹配")
	}
	title := stringField(node, "title")
	switch facet {
	case "reference":
		ref, _, err := cloudAgentReferenceWithLookup(cache.lookup(s), scope.OwnerKey, node)
		if err != nil {
			return result, err
		}
		result.ResourceID = canvasResourceID(stringField(ref, "storageKey"))
		result.Value = strings.Join(nonEmpty("画布素材", title, stringField(ref, "mimeType")), " · ")
	case "description":
		result.Value = title
		if stringField(node, "type") == "text" {
			meta, _ := node["metadata"].(map[string]any)
			content := firstNonEmpty(stringField(node, "content"), stringField(meta, "content"))
			result.Value = strings.Join(nonEmpty(title, content), " · ")
		}
	}
	result.Version = creationHash(node)
	return result, nil
}

func (s *Service) resolveCanvasCharacterMemory(owner string, node map[string]any, id, facet string) (agentMemoryResolution, error) {
	var result agentMemoryResolution
	character, err := cloudAgentResolveCharacter(s.repo, owner, node)
	if err != nil {
		return result, err
	}
	if id != character.AssetID && id != stringField(node, "id") {
		return result, BadAuthRequest("角色卡已更换绑定")
	}
	outfit := character.selectedOutfitInfo()
	if character.SelectedOutfitID != "" && character.SelectedOutfitID != stringField(outfit, "id") {
		return result, BadAuthRequest("原选造型已失效，请重新选择")
	}
	definition := character.definition()
	switch facet {
	case "appearance", "clothing":
		result.Value = stringField(definition, facet)
	case "hair":
		result.Value = firstNonEmpty(stringField(character.Card.Definition, "hairstyle"), stringField(character.Card.Definition, "hair"))
	case "description":
		result.Value = strings.Join(nonEmpty(character.Name, stringField(definition, "role"), stringField(definition, "appearance")), " · ")
	case "voice":
		if voice := character.Card.Voice; voice != nil {
			result.Value = strings.Join(nonEmpty(voice.Profile.Name, voice.Profile.Language, voice.Profile.Timbre, voice.Instructions), " · ")
			result.ResourceID = voice.Profile.SampleResourceID
		}
	case "reference":
		ref, err := cloudAgentCharacterImageReference(s.repo, owner, stringField(node, "id"), character)
		if err != nil {
			return result, err
		}
		result.ResourceID = canvasResourceID(stringField(ref, "storageKey"))
		if outfit != nil && result.ResourceID != stringField(outfit, "resourceId") {
			return result, BadAuthRequest("角色造型图片失效，不能改用其他参考图")
		}
		result.Value = strings.Join(nonEmpty(character.Name, stringField(outfit, "name"), "角色卡参考图"), " · ")
	}
	result.Version = creationHash([]any{node, character.Card.VersionID, character.AssetID, result.Value, result.ResourceID})
	return result, nil
}

// 镜头引用仅从原分镜行或 composition 中读取。白膜、深度等控制图不是普通构图。
// 绑定节点可在原 ID 上换图，故指向的节点内容也必须参与版本校验。
func (s *Service) resolveBoundMemoryMedia(owner string, nodes map[string]map[string]any, source, binding map[string]any, resourceID string, paired bool, cache *productionMemoryCache) (agentMemoryResolution, error) {
	var result agentMemoryResolution
	version := []any{source}
	for _, kind := range []string{"image", "video"} {
		nodeID := stringField(binding, kind+"NodeId")
		if nodeID == "" && !paired {
			continue
		}
		node := nodes[nodeID]
		if node == nil || stringField(node, "type") != kind {
			return result, BadAuthRequest("构图或分镜素材绑定已失效")
		}
		ref, _, err := cloudAgentReferenceWithLookup(cache.lookup(s), owner, node)
		if err != nil {
			return result, err
		}
		version = append(version, node)
		if candidate := canvasResourceID(stringField(ref, "storageKey")); candidate != "" && (resourceID == "" || candidate == resourceID) && result.ResourceID == "" {
			result.ResourceID = candidate
			result.Value = strings.Join(nonEmpty("镜头绑定素材", stringField(node, "title"), stringField(ref, "mimeType")), " · ")
		}
	}
	result.Version = creationHash(version)
	return result, nil
}

// 只取当前已同步场景的结构数据。本机历史版本、实际渲染画面、末帧采样
// 均不是这里的证据。静态坐标不推断运动中的位置或画面可见性。
func (s *Service) resolvePrevisMemory(owner string, cache *productionMemoryCache, kind, id, facet string, src AgentMemorySource) (agentMemoryResolution, error) {
	var result agentMemoryResolution
	scenes, err := creationObjects(cache.doc["previsScenes"])
	if err != nil {
		return result, err
	}
	scene := scenes[src.ID]
	if scene == nil {
		return result, BadAuthRequest("世界引擎场景已移除")
	}
	title := stringField(scene, "title")
	var shot map[string]any
	if src.SubID != "" {
		shots, err := creationObjects(scene["shots"])
		if err != nil {
			return result, err
		}
		shot = shots[src.SubID]
		if shot == nil {
			return result, BadAuthRequest("镜头不属于该场景")
		}
	}
	result.Version = creationHash(scene)
	switch {
	case src.VariantID != "":
		objects, err := creationObjects(scene["objects"])
		if err != nil {
			return result, err
		}
		object := objects[src.VariantID]
		typ := stringField(object, "kind")
		if id != src.VariantID || !((kind == "character" && typ == "actor") || (kind == "product" && (typ == "prop" || typ == "model"))) {
			return result, BadAuthRequest("场景对象与角色或商品不匹配")
		}
		if facet == "layout" || facet == "description" {
			result.Value = previsMemoryObject(object)
		}
	case shot != nil:
		if kind != "shot" || id != src.SubID {
			return result, BadAuthRequest("预演镜头与记忆对象不匹配")
		}
		cameras, err := creationObjects(scene["cameras"])
		if err != nil {
			return result, err
		}
		camera := cameras[stringField(shot, "cameraId")]
		if camera == nil {
			return result, BadAuthRequest("镜头机位已失效")
		}
		switch facet {
		case "reference":
			nodes, err := cache.canvasNodes()
			if err != nil {
				return result, err
			}
			composition, _ := shot["composition"].(map[string]any)
			return s.resolveBoundMemoryMedia(owner, nodes, scene, composition, src.ResourceID, true, cache)
		case "description", "continuity", "layout":
			duration, fps := numberValue(shot["duration"], 0), numberValue(shot["fps"], 0)
			if duration <= 0 || fps <= 0 {
				return result, BadAuthRequest("镜头时长或帧率无效")
			}
			result.Value = strings.Join(nonEmpty(title, stringField(shot, "name"), stringField(shot, "shotSize"), stringField(shot, "cameraMove"), fmt.Sprintf("%g 秒，%g fps", duration, fps), previsMemoryObject(camera)), " · ")
		}
	default:
		if kind != "scene" || id != src.ID {
			return result, BadAuthRequest("世界引擎场景与记忆对象不匹配")
		}
		switch facet {
		case "description":
			result.Value = title
		case "layout":
			objects := creationMaps(scene["objects"])
			parts := []string{fmt.Sprintf("%s，场景对象共 %d 个", title, len(objects))}
			for _, object := range objects[:min(6, len(objects))] {
				parts = append(parts, previsMemoryObject(object))
			}
			result.Value = strings.Join(parts, " · ")
		}
	}
	return result, nil
}

func previsMemoryObject(object map[string]any) string {
	name := truncateRunes(stringField(object, "name"), 30)
	transform, _ := object["transform"].(map[string]any)
	position, _ := transform["position"].([]any)
	if len(position) == 3 {
		x, xOK := position[0].(float64)
		y, yOK := position[1].(float64)
		z, zOK := position[2].(float64)
		if xOK && yOK && zOK {
			return fmt.Sprintf("%s 静态坐标 (%g,%g,%g) 米", name, x, y, z)
		}
	}
	return name
}
