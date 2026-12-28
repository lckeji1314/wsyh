package app

import (
	"fmt"
	"strings"

	"yingce/backend/internal/model"
	"yingce/backend/internal/protocol"
)

// 只使用已登记的个人资源，不把页面传来的地址、时长、媒体类型当作准入依据。
type seriesPartMedia struct {
	first, last            map[string]any
	images, videos, audios []any
}

func (s *Service) seriesPartReferences(userID string, part VideoSeriesPart, tailID string) (seriesPartMedia, error) {
	var media seriesPartMedia
	refs := part.References
	if part.Link {
		if tailID != "" {
			refs = append([]VideoSeriesReference{{ResourceID: tailID, Kind: "image", Role: "first_frame"}}, refs...)
		} else {
			// 仅在试算时计入首帧槽位。没有可供读取或执行的伪资源、链接或 storageKey。
			media.first = map[string]any{"role": "first_frame"}
		}
	}
	ids := make([]string, 0, len(refs))
	seen := make(map[string]bool, len(refs))
	for _, ref := range refs {
		id := ref.ResourceID
		if id == "" || len(id) > 36 || strings.ContainsAny(id, " /\\?#:") || seen[id] {
			return media, BadAuthRequest("参考素材编号无效或重复，请重新选择")
		}
		ids = append(ids, id)
		seen[id] = true
	}
	rows, err := s.repo.ResourcesForUserIDs(userID, ids)
	if err != nil {
		return media, err
	}
	owned := make(map[string]model.Resource, len(rows))
	for _, row := range rows {
		owned[row.ID] = row
	}
	for i, ref := range refs {
		row, ok := owned[ref.ResourceID]
		if !ok || row.Status != model.ResourceStatusReady || row.Kind != ref.Kind || !strings.HasPrefix(strings.ToLower(row.MimeType), ref.Kind+"/") {
			return media, BadAuthRequest(fmt.Sprintf("第 %d 个参考素材不可用、类型不符或不属于当前账号", i+1))
		}
		data := map[string]any{
			"id": row.ID, "resourceId": row.ID, "storageKey": "resource:" + row.ID,
			"name": fmt.Sprintf("%s-%d", row.Kind, i+1), "role": "reference", "type": row.MimeType, "mimeType": row.MimeType,
		}
		switch ref.Role {
		case "", "reference", "reference_" + ref.Kind:
		case "first_frame", "last_frame":
			if ref.Kind != "image" {
				return media, BadAuthRequest("只有图片可指定为首尾帧")
			}
			data["role"] = ref.Role
		default:
			return media, BadAuthRequest("参考素材的角色与类型不匹配")
		}
		switch ref.Kind {
		case "image":
			switch ref.Role {
			case "first_frame":
				if media.first != nil {
					return media, BadAuthRequest("本段已有首帧，续接时不能再指定首帧")
				}
				media.first = data
			case "last_frame":
				if media.last != nil {
					return media, BadAuthRequest("每段只能指定一张尾帧")
				}
				media.last = data
			default:
				media.images = append(media.images, data)
			}
		case "video":
			media.videos = append(media.videos, data)
		case "audio":
			media.audios = append(media.audios, data)
		default:
			return media, BadAuthRequest("只支持图片、视频和音频参考")
		}
	}
	if media.last != nil && media.first == nil {
		return media, BadAuthRequest("设置尾帧时需要同时指定首帧或接续上一段")
	}
	return media, nil
}

func (m seriesPartMedia) apply(input map[string]any) {
	images := make([]any, 0, len(m.images)+2)
	if m.first != nil {
		images = append(images, m.first)
	}
	if m.last != nil {
		images = append(images, m.last)
	}
	input["referenceImages"] = append(images, m.images...)
	input["referenceVideos"] = m.videos
	input["referenceAudios"] = m.audios
}

type seriesVideoMode struct {
	operation         string
	firstAsReference  bool
	onlyImageAsFirst  bool
	haryaiSingleFrame bool
}

// 对有多条供应线路的逻辑模型，选模前和实际路由确定后都要核对首帧语义。
func (m seriesPartMedia) mode(v *VideoCapabilityConfig, link bool) (seriesVideoMode, error) {
	p := dramaVideoProfile{video: v, Operations: v.Operations}
	var result seriesVideoMode
	extra := len(m.images)+len(m.videos)+len(m.audios) > 0
	n := len(m.images)
	if m.last != nil {
		n++
	}
	if m.first != nil {
		n++
		if link && !p.supportsTailFrame() {
			return result, ModelCapabilityNotSupported("所选协议不支持上一段尾帧续接，请选择独立生成或更换模型")
		}
		mode := p.tailFrameMode()
		result.operation = "image_to_video"
		if link || mode == protocol.DramaTailFrameOmni {
			result.operation = p.tailFrameOperation(extra)
			result.firstAsReference = result.operation == "reference_to_video" && mode == protocol.DramaTailFrameReference
		}
		if result.firstAsReference && m.last != nil {
			return result, BadAuthRequest("当前模型将上一段尾帧作为普通参考图，无法同时指定结束帧")
		}
		if mode == protocol.DramaTailFrameReference && !result.firstAsReference && extra {
			return result, BadAuthRequest("当前模型不支持首尾帧与普通参考素材混用，请调整参考或更换模型")
		}
	} else {
		switch {
		case n == 1 && len(m.videos) == 0 && len(m.audios) == 0 && !p.supports("reference_to_video") && p.supports("image_to_video"):
			result.operation = "image_to_video"
			result.onlyImageAsFirst = true
		case n > 0 || len(m.videos) > 0:
			result.operation = "reference_to_video"
		case len(m.audios) > 0:
			result.operation = cloudAgentVideoOperation(v.Operations, v.DefaultOperation, 0, 0, len(m.audios))
		default:
			result.operation = "text_to_video"
		}
	}
	if result.operation == "" || !p.supports(result.operation) {
		return result, ModelCapabilityNotSupported("所选视频模型不支持本段素材组合，请更换模型或调整衔接方式")
	}
	result.haryaiSingleFrame = v.providerID == "haryai-video" && result.operation == "image_to_video" && n == 1 && !result.firstAsReference
	if err := m.checkRoles(v, result, n); err != nil {
		return result, err
	}
	if limit := v.maxImagesFor(result.operation); n > limit {
		return result, BadAuthRequest(fmt.Sprintf("本段含首尾帧共 %d 张图片，当前模式最多 %d 张，请更换模型或调整衔接方式", n, limit))
	}
	return result, nil
}

// 部分插件只在构造上游请求时声明角色互斥，单靠媒体数量无法发现。
// 这里在冻结积分前拒绝不合法的混用，不自动删除已选的人物、商品或音视频参考。
func (m seriesPartMedia) checkRoles(v *VideoCapabilityConfig, mode seriesVideoMode, images int) error {
	frame := m.first != nil && !mode.firstAsReference
	mixed := frame && len(m.images)+len(m.audios)+len(m.videos) > 0
	switch v.providerID {
	case string(model.ChannelInterfaceAgnesVideo), "seedance-v2-gateway":
		if mixed {
			return BadAuthRequest("当前视频协议不允许首尾帧与其他参考素材混用，请调整衔接方式")
		}
	case "coolhs-wan3-relay":
		if frame && len(m.images) > 0 {
			return BadAuthRequest("当前视频协议不能同时使用首尾帧和普通参考图")
		}
	case "wenew-h3-video":
		if frame && len(m.images)+len(m.audios) > 0 {
			return BadAuthRequest("当前视频协议不允许首尾帧与参考图片或音频混用")
		}
		if images == 0 && len(m.audios) > 0 {
			return BadAuthRequest("当前模型使用参考音频时必须同时提供图片")
		}
	case "kling-v4-official":
		if len(m.audios) > 0 {
			return BadAuthRequest("当前视频协议不接受原始音频参考")
		}
		if m.last != nil && v.providerModel == "kling-4.0-flash" {
			return BadAuthRequest("当前视频型号不支持结束帧")
		}
	}
	return nil
}

func (m seriesPartMedia) bind(metadata map[string]any, mode seriesVideoMode) {
	metadata["videoEditOperation"] = mode.operation
	first := m.first
	if mode.onlyImageAsFirst {
		first = m.images[0].(map[string]any)
		first["role"] = "first_frame"
	}
	if mode.firstAsReference {
		first["role"] = "reference"
	} else if id := stringValue(first["id"]); id != "" {
		// HaryAI 的 ratio 绑定以 first-frame 逻辑 ID 识别单帧续接。资源编号和存储键保持不变。
		if mode.haryaiSingleFrame {
			id = "first-frame"
			first["id"] = id
		}
		metadata["videoStartFrameNodeId"] = id
	}
	if id := stringValue(m.last["id"]); id != "" {
		metadata["videoEndFrameNodeId"] = id
	}
}
