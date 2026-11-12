package app

import (
	"strings"
	"unicode/utf8"

	"yingce/backend/internal/model"
	"yingce/backend/internal/workbench"
)

// Video drafts contain editable inputs only; execution checkpoints belong to runs.
type EcommerceVideoDraft struct {
	ToolID         string                    `json:"toolId,omitempty"`
	PresetID       string                    `json:"presetId,omitempty"`
	Prompt         string                    `json:"prompt"`
	ModelSelection string                    `json:"modelSelection"`
	TargetSeconds  int                       `json:"targetSeconds"`
	Count          int                       `json:"count"`
	Parameters     map[string]any            `json:"parameters"`
	References     []workbench.TaskReference `json:"references"`
	SkillRefs      []model.SkillSourceRef    `json:"skillRefs"`
}

func (s *Service) validateEcommerceVideoDraft(userID string, draft *EcommerceVideoDraft) error {
	if draft == nil {
		return nil
	}
	if draft.TargetSeconds < 1 || draft.TargetSeconds > 60 || draft.Count < 1 || draft.Count > 8 || len(draft.References) > 20 || utf8.RuneCountInString(draft.Prompt) > 32000 {
		return BadAuthRequest("商品视频草稿的时长、数量、描述或素材超过限制")
	}
	for _, value := range []string{draft.ToolID, draft.PresetID, draft.ModelSelection} {
		if len(value) > 512 || strings.ContainsAny(value, "\r\n\x00") || strings.Contains(value, "://") {
			return BadAuthRequest("商品视频草稿的工具或模型标识无效")
		}
	}
	var err error
	draft.Parameters, err = workbench.NormalizeTaskParameters(workbench.KindVideo, draft.Parameters)
	if err != nil {
		return err
	}
	delete(draft.Parameters, "seconds")
	if draft.SkillRefs != nil {
		draft.SkillRefs, err = workbench.NormalizeSkillSourceRefs(draft.SkillRefs)
		if err != nil {
			return err
		}
	}
	seen := make(map[string]bool, len(draft.References))
	frames := map[string]bool{}
	for i := range draft.References {
		ref := &draft.References[i]
		ref.ResourceID, ref.SlotKey = strings.TrimSpace(ref.ResourceID), strings.TrimSpace(ref.SlotKey)
		key := ecommercePrecisionReferenceKey(*ref)
		if ref.ResourceID == "" || len(ref.ResourceID) > 80 || len(ref.SlotKey) > 80 || seen[key] || (ref.Kind != "image" && ref.Kind != "video" && ref.Kind != "audio") {
			return BadAuthRequest("商品视频草稿的素材或槽位无效")
		}
		if ref.Role != "" && ref.Role != "reference" {
			if ref.Kind != "image" || (ref.Role != "first_frame" && ref.Role != "last_frame") || frames[ref.Role] {
				return BadAuthRequest("商品视频草稿的首尾帧设置无效")
			}
			frames[ref.Role] = true
		}
		resource, err := s.repo.ResourceForUser(userID, ref.ResourceID)
		if err != nil || resource.Kind != ref.Kind || resource.Status != model.ResourceStatusReady {
			return BadAuthRequest("草稿素材不存在、未就绪或不属于当前用户")
		}
		seen[key] = true
	}
	return nil
}
