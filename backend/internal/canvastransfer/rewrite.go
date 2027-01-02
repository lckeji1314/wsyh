package canvastransfer

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"time"

	"yingce/backend/internal/assets"
)

// Sanitize 只处理结构化字段，提示词中的普通文本不会做全局替换。
func Sanitize(value any) any {
	switch item := value.(type) {
	case map[string]any:
		result := Document{}
		for key, child := range item {
			normalized := strings.ToLower(strings.NewReplacer("_", "", "-", "").Replace(key))
			switch normalized {
			case "apikey", "secretkey", "secret", "password", "credentials", "accesskeysecret", "sessiontoken", "token", "accesstoken", "refreshtoken", "cookie", "authorization", "headers", "customheaders", "channelconfig", "providerconfig", "fileupload", "taskid", "taskids", "taskstatus", "taskerror", "error", "errordetails", "generationbatch", "generationcontinuation", "runid", "approval", "lease", "editproofs", "userid", "ownerid", "createdby", "projectid", "folderid", "chatsessions", "activechatid":
				continue
			}
			if strings.Contains(normalized, "apikey") || strings.Contains(normalized, "authorization") || strings.Contains(normalized, "secretkey") {
				continue
			}
			result[key] = Sanitize(child)
		}
		return result
	case []any:
		result := make([]any, 0, len(item))
		for _, child := range item {
			result = append(result, Sanitize(child))
		}
		return result
	default:
		return item
	}
}

func NewIdentityMap(snapshot Snapshot, newID func() string) IdentityMap {
	ids := IdentityMap{Resources: map[string]string{}, Assets: map[string]string{}, Versions: map[string]string{}, Projects: map[string]string{}, Objects: map[string]map[string]string{}}
	for _, file := range snapshot.Files {
		ids.Resources[file.ID] = newID()
		for _, alias := range file.Aliases {
			ids.Resources[alias] = ids.Resources[file.ID]
		}
	}
	for _, asset := range snapshot.Assets {
		ids.Assets[asset.ID] = newID()
		for _, version := range asset.Versions {
			ids.Versions[version.ID] = newID()
		}
		ids.Objects["asset:"+asset.ID] = collectIdentities(asset.Payload, newID)
	}
	for _, project := range snapshot.Projects {
		id, _ := project["id"].(string)
		ids.Projects[id] = newID()
		ids.Objects[id] = collectIdentities(project, newID)
	}
	for _, objects := range ids.Objects {
		for old := range objects {
			if strings.HasPrefix(old, "canvas-model:") {
				if resource := ids.Resources[strings.TrimPrefix(old, "canvas-model:")]; resource != "" {
					objects[old] = "canvas-model:" + resource
				}
			}
		}
	}
	return ids
}

func collectIdentities(value any, newID func() string) map[string]string {
	result := map[string]string{}
	_ = inspect(value, func(field, value string) error {
		if (field == "id" || field == "nodeId" || field == "drawingId" || field == "groupId") && value != "" {
			if result[value] == "" {
				result[value] = newID()
				if separator := strings.IndexByte(value, ':'); separator > 0 {
					result[value] = value[:separator+1] + result[value]
				}
			}
		}
		return nil
	})
	return result
}

func Rewrite(snapshot Snapshot, ids IdentityMap) (Snapshot, error) {
	result := Snapshot{Projects: []Document{}, Assets: []Asset{}, Files: []File{}}
	// 准备之后仍需保护持久会话及直接调用方，不能把损坏载荷补成空资产。
	if err := ValidateSnapshot(snapshot); err != nil {
		return result, err
	}
	for _, project := range snapshot.Projects {
		old, _ := project["id"].(string)
		rewritten, err := rewriteValue(Sanitize(project), "", ids, ids.Objects[old])
		if err != nil {
			return result, err
		}
		item := rewritten.(map[string]any)
		rewriteCanvasBindings(item, ids.Objects[old])
		item["id"] = ids.Projects[old]
		item["revision"] = 0
		item["createdAt"] = time.Now().UTC().Format(time.RFC3339Nano)
		item["updatedAt"] = item["createdAt"]
		item["chatSessions"] = []any{}
		result.Projects = append(result.Projects, item)
	}
	for _, asset := range snapshot.Assets {
		rewritten, err := rewriteValue(Sanitize(asset.Payload), "", ids, ids.Objects["asset:"+asset.ID])
		if err != nil {
			return result, err
		}
		payload := rewritten.(map[string]any)
		payload["id"] = ids.Assets[asset.ID]
		payload["status"] = "confirmed"
		payload["createdAt"] = time.Now().UTC().Format(time.RFC3339Nano)
		payload["updatedAt"] = payload["createdAt"]
		payload["transferSource"] = Document{"sourceAssetId": asset.ID}
		saved := Asset{ID: ids.Assets[asset.ID], Payload: payload, Versions: []Version{}}
		for _, version := range asset.Versions {
			var definition any
			if err := json.Unmarshal(version.Definition, &definition); err != nil {
				return result, err
			}
			definition, err = rewriteValue(Sanitize(definition), "", ids, ids.Objects["asset:"+asset.ID])
			if err != nil {
				return result, err
			}
			raw, _ := json.Marshal(definition)
			version.ID = ids.Versions[version.ID]
			version.Status = "confirmed"
			version.Definition = raw
			version.Representations = append([]Representation(nil), version.Representations...)
			for index := range version.Representations {
				representation := &version.Representations[index]
				if representation.ResourceID != "" {
					mapped := ids.Resources[representation.ResourceID]
					if mapped == "" {
						return result, fmt.Errorf("缺少资产表现媒体映射")
					}
					representation.ResourceID = mapped
				}
				if representation.Metadata != nil {
					next, err := rewriteValue(Sanitize(representation.Metadata), "", ids, ids.Objects["asset:"+asset.ID])
					if err != nil {
						return result, err
					}
					representation.Metadata = next.(map[string]any)
				}
			}
			saved.Versions = append(saved.Versions, version)
		}
		result.Assets = append(result.Assets, saved)
	}
	return result, nil
}

var canvasNodeMention = regexp.MustCompile(`@\[node:[^\[\]\r\n]+\]`)

// 生成协议优先读取 generationSpec.prompt，编辑器还会读取平铺的草稿字段。
// 只处理完整的节点标记，保留正文、成品对应的原始提示词和本画布之外的编号。
func rewriteMediaPromptMentions(meta Document, objects, nodeTypes map[string]string) {
	rewrite := func(owner Document, key string) {
		prompt, _ := owner[key].(string)
		if !strings.Contains(prompt, "@[node:") {
			return
		}
		owner[key] = canvasNodeMention.ReplaceAllStringFunc(prompt, func(token string) string {
			old := token[len("@[node:") : len(token)-1]
			if next := objects[old]; next != "" && nodeTypes[next] != "" {
				return "@[node:" + next + "]"
			}
			return token
		})
	}
	spec, _ := meta["generationSpec"].(Document)
	rewrite(spec, "prompt")
	rewrite(meta, "composerContent")
	content, _ := meta["content"].(string)
	storageKey, _ := meta["storageKey"].(string)
	if content == "" && storageKey == "" {
		rewrite(meta, "prompt")
	}
}

// 通用遍历已改写 id 和 parentId。其余引用只在所属场景、动画或画布节点范围内解析，
// 避免合并回原画布时错误地引用原件，也不触碰插件的同名字段。
func rewritePrevisBindings(scene Document, objects, originals, nodeTypes map[string]string) {
	actorsAndProps := collection(scene["objects"])
	objectIDs := make(map[string]bool, len(actorsAndProps))
	for _, value := range actorsAndProps {
		obj, _ := value.(Document)
		if id, _ := obj["id"].(string); id != "" {
			objectIDs[id] = true
		}
	}
	remapSubject := func(owner Document, key string) bool {
		old, _ := owner[key].(string)
		if next := objects[old]; objectIDs[next] {
			owner[key] = next
			return true
		}
		delete(owner, key)
		return false
	}
	restorePathIDs := func(owner Document) {
		id, _ := owner["id"].(string)
		old := originals[id]
		if old == "" {
			return
		}
		for _, value := range collection(owner["keyframes"]) {
			frame, _ := value.(Document)
			key, _ := frame["id"].(string)
			// 轨迹编辑器用所属对象的前缀区分烘焙帧与手工帧。
			if suffix, ok := strings.CutPrefix(originals[key], old+"-path-"); ok {
				frame["id"] = id + "-path-" + suffix
			}
		}
	}
	for _, value := range actorsAndProps {
		obj, _ := value.(Document)
		restorePathIDs(obj)
		if binding, ok := obj["characterBinding"].(Document); ok {
			ref, _ := binding["referenceNodeId"].(string)
			if next := objects[ref]; nodeTypes[next] != "" {
				binding["referenceNodeId"] = next
			} else {
				delete(obj, "characterBinding")
			}
		}
		if binding, ok := obj["binding"].(Document); ok {
			parent, _ := binding["parentId"].(string)
			if !objectIDs[parent] || parent == obj["id"] {
				delete(obj, "binding")
			}
		}
		if old, ok := obj["activeMotionClipId"].(string); ok {
			delete(obj, "activeMotionClipId")
			for _, clip := range collection(obj["motionClips"]) {
				motion, _ := clip.(Document)
				if next := objects[old]; next != "" && motion["id"] == next {
					obj["activeMotionClipId"] = next
					break
				}
			}
		}
	}
	for _, value := range collection(scene["cameras"]) {
		camera, _ := value.(Document)
		restorePathIDs(camera)
		if !remapSubject(camera, "focusSubjectId") {
			delete(camera, "subjectHeightRatio")
		}
		for _, segment := range collection(camera["moves"]) {
			move, _ := segment.(Document)
			remapSubject(move, "subjectId")
		}
	}
	source, _ := scene["dramaSource"].(Document)
	if refs, ok := source["referenceNodeIds"].([]any); ok {
		kept := refs[:0]
		for _, ref := range refs {
			if id, _ := ref.(string); nodeTypes[id] != "" {
				kept = append(kept, id)
			}
		}
		source["referenceNodeIds"] = kept
	}
}

// 节点与分镜行的 id 已由通用遍历重写。只在画布自己的字段中校对引用，
// 同名的插件配置、素材定义和普通文案不属于这张画布的节点空间。
func rewriteCanvasBindings(project Document, objects map[string]string) {
	nodes := collection(project["nodes"])
	nodeTypes := make(map[string]string, len(nodes))
	rows := map[string]map[string]bool{}
	for _, value := range nodes {
		node, _ := value.(Document)
		id, _ := node["id"].(string)
		kind, _ := node["type"].(string)
		if id == "" {
			continue
		}
		nodeTypes[id] = kind
		if kind == "script" {
			meta, _ := node["metadata"].(Document)
			board, _ := meta["storyboard"].(Document)
			rows[id] = map[string]bool{}
			for _, item := range collection(board["rows"]) {
				row, _ := item.(Document)
				if rowID, _ := row["id"].(string); rowID != "" {
					rows[id][rowID] = true
				}
			}
		}
	}

	// 缺失的输出不能再指向旧 ID，否则合入原画布后回写会覆盖原件。
	remapOutput := func(owner Document, field, kind string) bool {
		old, _ := owner[field].(string)
		if next := objects[old]; next != "" && nodeTypes[next] == kind {
			owner[field] = next
			return true
		}
		delete(owner, field)
		return false
	}
	scenes := collection(project["previsScenes"])
	originals := map[string]string{}
	if len(scenes) != 0 {
		for original, imported := range objects {
			originals[imported] = original
		}
	}
	for _, value := range scenes {
		scene, _ := value.(Document)
		rewritePrevisBindings(scene, objects, originals, nodeTypes)
		for _, item := range collection(scene["shots"]) {
			shot, _ := item.(Document)
			remapOutput(shot, "previewNodeId", "image")
			remapOutput(shot, "depthNodeId", "image")
			remapOutput(shot, "normalNodeId", "image")
			if pair, ok := shot["composition"].(Document); ok {
				if !remapOutput(pair, "imageNodeId", "image") || !remapOutput(pair, "videoNodeId", "video") {
					delete(shot, "composition")
				}
			}
		}
	}
	for _, value := range nodes {
		node, _ := value.(Document)
		meta, _ := node["metadata"].(Document)
		if node["type"] == "image" || node["type"] == "video" {
			rewriteMediaPromptMentions(meta, objects, nodeTypes)
		}
		if node["type"] == "video" {
			remapOutput(meta, "previsPreviewNodeId", "image")
			remapOutput(meta, "previsDepthNodeId", "image")
			remapOutput(meta, "previsNormalNodeId", "image")
			remapOutput(meta, "previsClayVideoNodeId", "video")
			remapOutput(meta, "previsDepthVideoNodeId", "video")
		}
		if refs, ok := meta["referenceAssetNodeIds"].([]any); ok {
			kept := refs[:0]
			for _, ref := range refs {
				old, _ := ref.(string)
				if next := objects[old]; next != "" && nodeTypes[next] != "" {
					kept = append(kept, next)
				}
			}
			meta["referenceAssetNodeIds"] = kept
		}
	}

	// 复刻分镜的行引用和端口必须指向同一行，批量表等其他端口不参与。
	for _, value := range collection(project["connections"]) {
		edge, _ := value.(Document)
		row, _ := edge["storyboardRowId"].(string)
		next := objects[row]
		if next == "" {
			continue
		}
		for _, end := range []string{"from", "to"} {
			node, _ := edge[end+"NodeId"].(string)
			if rows[node][next] && edge[end+"HandleId"] == "row:"+row {
				edge["storyboardRowId"] = next
				edge[end+"HandleId"] = "row:" + next
			}
		}
	}
}

func rewriteValue(value any, field string, ids IdentityMap, objects map[string]string) (any, error) {
	return rewriteValueContext(value, field, ids, objects, false)
}

func rewriteValueContext(value any, field string, ids IdentityMap, objects map[string]string, plainText bool) (any, error) {
	switch item := value.(type) {
	case map[string]any:
		plainText = plainText || item["type"] == "text" || item["kind"] == "text"
		result := Document{}
		for key, child := range item {
			// 与依赖检查保持一致：文本正文中的资源字面量不代表媒体引用。
			if key == "content" && plainText {
				result[key] = child
				continue
			}
			childObjects := objects
			if key == "drawingDocument" {
				// 固定身份只在绘图协议的独立命名空间保留，不影响同名画布节点的隔离。
				childObjects = make(map[string]string, len(objects)+3)
				for id, mapped := range objects {
					childObjects[id] = mapped
				}
				for _, id := range []string{"document:document", "instance:instance", "pointer:pointer"} {
					childObjects[id] = id
				}
			}
			next, err := rewriteValueContext(child, key, ids, childObjects, plainText)
			if err != nil {
				return nil, err
			}
			if mapped := objects[key]; mapped != "" && (field == "store" || field == "files" || field == "records") {
				result[mapped] = next
			} else {
				result[key] = next
			}
		}
		if status, ok := result["status"].(string); ok && (status == "generating" || status == "loading" || status == "running" || status == "pending" || status == "error") {
			if result["storageKey"] != nil || result["content"] != nil {
				result["status"] = "success"
			} else {
				result["status"] = "idle"
			}
		}
		return result, nil
	case []any:
		result := make([]any, 0, len(item))
		for _, child := range item {
			next, err := rewriteValueContext(child, field, ids, objects, plainText)
			if err != nil {
				return nil, err
			}
			result = append(result, next)
		}
		return result, nil
	case string:
		// 完整包上传后才确定最终资源 ID，导演台身份必须使用提交时的映射。
		if strings.HasPrefix(item, "canvas-model:") && objects[item] != "" {
			if resource := ids.Resources[strings.TrimPrefix(item, "canvas-model:")]; resource != "" {
				return "canvas-model:" + resource, nil
			}
		}
		if isAssetField(field) && item != "" {
			if id := ids.Assets[item]; id != "" {
				return id, nil
			}
			if strings.HasPrefix(item, "asset:") && objects[item] != "" {
				return objects[item], nil
			}
			return nil, fmt.Errorf("资产映射缺失")
		}
		if field == "assetVersionId" || field == "primaryVersionId" || field == "versionId" || field == "characterVersionId" || field == "requestedVersionId" {
			if id := ids.Versions[item]; id != "" {
				return id, nil
			}
		}
		if isMediaField(field) {
			if field == "resourceId" && strings.HasPrefix(item, "canvas-model:") {
				if mapped := objects[item]; mapped != "" {
					return mapped, nil
				}
				return nil, fmt.Errorf("缺少导演台模型资源映射")
			}
			resourceID := assets.ResourceID(item)
			if resourceID == "" && ids.Resources[item] != "" {
				resourceID = item
			}
			if resourceID != "" {
				id := ids.Resources[resourceID]
				if id == "" {
					return nil, fmt.Errorf("媒体映射缺失：%s", resourceID)
				}
				if strings.HasSuffix(field, "Id") || strings.HasSuffix(field, "Ids") {
					return id, nil
				}
				if field == "storageKey" || strings.HasSuffix(field, "StorageKey") {
					return "resource:" + id, nil
				}
				url := "/api/resources/" + id + "/file"
				if strings.Contains(item, "variant=thumbnail") || strings.Contains(item, "/thumbnail") {
					url += "?variant=thumbnail"
				} else if strings.Contains(item, "variant=playback") {
					url += "?variant=playback"
				}
				return url, nil
			}
		}
		switch field {
		case "id", "from", "to", "source", "target", "nodeId", "nodeIds", "fromNodeId", "toNodeId", "sourceNodeId", "targetNodeId", "parentId", "groupId", "frameId", "drawingId", "clipId", "sceneId", "shotId", "cameraId", "objectId", "actorId", "trackId", "fileId", "selectedNodeIds", "memberIds", "videoStartFrameNodeId", "videoEndFrameNodeId", "videoFrameSourceNodeId", "sourceLayerId", "sourceGroupId", "batchInputNodeIds", "referenceNodeIds", "versionOfNodeId", "copiedFromNodeId", "imageEditSourceNodeId":
			if id := objects[item]; id != "" {
				return id, nil
			}
		case "pageId", "currentPageId", "selectedShapeIds", "hintingShapeIds", "erasingShapeIds", "editingShapeId", "croppingShapeId", "hoveredShapeId", "focusedGroupId", "fromId", "toId", "shapeId", "targetId", "activeShotId", "activeCameraId", "activeSceneId", "previsSceneId", "previsShotId", "objectIds", "cameraIds", "selectedObjectIds", "targetObjectId", "lookAtObjectId", "sceneIds", "clipIds", "trackIds", "currentMediaVersionId":
			if id := objects[item]; id != "" {
				return id, nil
			}
		}
		return item, nil
	default:
		return item, nil
	}
}
