package app

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

const maxAgentProfessionalSources = 8

type agentProfessionalArgs struct {
	SourceIndex *int   `json:"sourceIndex"`
	Mode        string `json:"mode,omitempty"`
}

func parseAgentProfessionalArgs(call cloudAgentCall) (agentProfessionalArgs, error) {
	var args agentProfessionalArgs
	if err := decodeCloudAgentJSONObject(call.Function.Arguments, &args); err != nil {
		return args, cloudAgentJSONArgumentError(err)
	}
	if args.SourceIndex == nil || *args.SourceIndex < 0 || *args.SourceIndex >= maxAgentProfessionalSources {
		return args, cloudAgentFieldError("sourceIndex", "invalid_value", "请选择本轮绑定的来源序号")
	}
	if call.Function.Name == agenttool.EcommerceGetDelivery || call.Function.Name == agenttool.EcommerceQualityCheck {
		if args.Mode == "" {
			args.Mode = "standard"
		}
		if args.Mode != "standard" && args.Mode != "deep" {
			return args, cloudAgentFieldError("mode", "invalid_value", "请选择 standard 或 deep")
		}
	} else if args.Mode != "" {
		return args, cloudAgentFieldError("mode", "invalid_value", "该操作不接受质检模式")
	}
	return args, nil
}

// The browser selects records. The model receives only opaque indexes and
// cannot supply a different user, record, output or quote during execution.
func attachAgentProfessionalSources(req *canonicalAgentRequest, state *cloudAgentRuntime) {
	if req == nil || state == nil || len(state.Request.ProfessionalSources) == 0 {
		return
	}
	type label struct {
		Index      int    `json:"sourceIndex"`
		Kind       string `json:"type"`
		Delivery   bool   `json:"hasDelivery,omitempty"`
		ID         string `json:"id"`
		SubID      string `json:"subId,omitempty"`
		VariantID  string `json:"variantId,omitempty"`
		ResourceID string `json:"resourceId,omitempty"`
	}
	items := make([]label, 0, len(state.Request.ProfessionalSources))
	for i, src := range state.Request.ProfessionalSources {
		items = append(items, label{Index: i, Kind: src.Type, Delivery: src.Type == "ecommerce" && src.VariantID != "", ID: src.ID, SubID: src.SubID, VariantID: src.VariantID, ResourceID: src.ResourceID})
	}
	raw, _ := json.Marshal(items)
	insertCloudAgentContextMessage(req, "professional_sources", "本轮用户选定的专业来源目录，仅供按序号读取。目录不证明已经查看图片、实际采用作品或同意付费。\n"+string(raw))
}

func (s *Service) validateAgentProfessionalSources(userID string, req *CloudAgentRequest) error {
	if req == nil || len(req.ProfessionalSources) == 0 {
		return nil
	}
	if len(req.ProfessionalSources) > maxAgentProfessionalSources {
		return BadAuthRequest("每轮最多选择八项专业资料")
	}
	frozen := make([]AgentMemorySource, 0, len(req.ProfessionalSources))
	seen := map[string]bool{}
	for _, src := range req.ProfessionalSources {
		bound, err := s.professionalSource(userID, src, false)
		if err != nil {
			return err
		}
		if seen[bound.source.Version] {
			return BadAuthRequest("请勿重复绑定同一份专业资料")
		}
		seen[bound.source.Version] = true
		frozen = append(frozen, bound.source)
	}
	req.ProfessionalSources = frozen
	return nil
}

type professionalBinding struct {
	source  AgentMemorySource
	version string
	detail  agentMemoryResolution
}

// Resolve the original business record each time. A pending or revoked record
// never falls back to another SKU, portrait, frame or historical version.
func (s *Service) professionalSource(userID string, src AgentMemorySource, frozen bool) (professionalBinding, error) {
	var b professionalBinding
	if userID == "" || strings.HasPrefix(userID, "t:") {
		return b, Forbidden("专业资料仅允许本人在个人空间使用")
	}
	if src.Type != "persona" && src.Type != "ecommerce" && src.Type != "remake" {
		return b, BadAuthRequest("请选择数字人、商品或复刻记录")
	}
	if src.ID == "" || src.TimeMS < 0 || (src.Type != "remake" && src.TimeMS != 0) || (src.Type != "ecommerce" && src.hasDeliverySelector()) {
		return b, BadAuthRequest("专业资料定位信息不完整或不匹配")
	}
	for _, id := range []string{src.ID, src.SubID, src.VariantID, src.ResourceID, src.RoundID, src.TaskID, src.SourceResourceID, src.DeliverableID, src.Version} {
		if id != "" {
			if err := validateMemorySelector(id, 256); err != nil {
				return b, err
			}
		}
	}
	expected := src.Version
	src.Version = ""
	var err error
	switch src.Type {
	case "persona":
		b.detail, err = s.resolvePersonaMemory(context.Background(), userID, "description", src)
		b.version = b.detail.Version
	case "remake":
		b.detail, err = s.resolveRemakeMemory(context.Background(), userID, "description", src)
		if err == nil {
			// A selected frame or production row has a version derived from
			// both its record and its source media.
			row, e := s.mcpReadCreativeRecord(context.Background(), userID, "remake", src.ID, 0)
			if e != nil {
				return b, e
			}
			b.version = fmt.Sprint(row.Version)
		}
	case "ecommerce":
		b.detail, err = s.resolveEcommerceMemory(userID, "description", src)
		if err == nil {
			if b.detail.Ecommerce != nil {
				src = *b.detail.Ecommerce
			}
			project, e := s.repo.EcommerceProject(userID, src.ID)
			if e != nil {
				return b, wrapEcommerceNotFound(e)
			}
			b.version = fmt.Sprint(project.Revision)
		}
	}
	if err != nil {
		return b, err
	}
	if b.detail.Version == "" || b.version == "" || (src.ResourceID != "" && src.ResourceID != b.detail.ResourceID) ||
		(src.TimeMS != 0 && src.TimeMS != b.detail.TimeMS) {
		return b, creationConflict("专业资料或关联素材已更新，请重新选择")
	}
	src.ResourceID, src.TimeMS = b.detail.ResourceID, b.detail.TimeMS
	var signature string
	if src.ResourceID != "" {
		image, e := s.repo.ResourceForUser(userID, src.ResourceID)
		if e != nil {
			return b, projectMemoryLookup(e)
		}
		if image.Status != model.ResourceStatusReady || image.Kind != "image" {
			return b, projectMemoryMissing()
		}
		signature = projectVisionImageSignature(image)
	}
	src.Version = b.detail.Version
	fingerprint := creationHash([]any{src, b.version, signature})
	if expected != fingerprint && (frozen || expected != "" && expected != b.version && expected != b.detail.Version) {
		return b, creationConflict("本轮专业来源已变化，请重新选取当前版本")
	}
	src.Version = fingerprint
	b.source = src
	return b, nil
}

func (s *Service) boundProfessionalSource(userID string, req CloudAgentRequest, index int, tool string) (professionalBinding, error) {
	if index < 0 || index >= len(req.ProfessionalSources) || index >= maxAgentProfessionalSources {
		return professionalBinding{}, Forbidden("该来源不在本轮授权范围")
	}
	src := req.ProfessionalSources[index]
	permitted := false
	switch tool {
	case agenttool.PersonaGetProfile:
		permitted = src.Type == "persona"
	case agenttool.RemakeGetAnalysis:
		permitted = src.Type == "remake"
	case agenttool.EcommerceGetProduct:
		permitted = src.Type == "ecommerce"
	case agenttool.EcommerceGetDelivery, agenttool.EcommerceQualityCheck:
		permitted = src.Type == "ecommerce" && src.VariantID != ""
	}
	if !permitted {
		return professionalBinding{}, Forbidden("工具与本轮选定的专业来源不匹配")
	}
	if req.CanvasID != "" {
		canvas, err := s.repo.CanvasProjectMetadataForUser(userID, req.CanvasID)
		if err != nil {
			return professionalBinding{}, projectMemoryLookup(err)
		}
		if req.MemoryScope != "" && req.MemoryScope != cloudAgentMemoryScope(req, canvas) {
			return professionalBinding{}, creationConflict("画布项目归属已变化，请重新选择专业来源")
		}
	}
	if req.PageContext != nil {
		if err := s.authorizeAgentPage(userID, req.PageContext); err != nil {
			return professionalBinding{}, err
		}
	}
	return s.professionalSource(userID, src, true)
}

func professionalText(value string) string {
	value = strings.Join(strings.Fields(value), " ")
	if value == "" || mcpRecordPrivate(value) || !agentMemoryProposalTextSafe(value) || strings.ContainsAny(value, "{}") || strings.Contains(value, "://") {
		return ""
	}
	return cloudAgentTruncateRunes(value, 320)
}

func (b professionalBinding) summary(index int) map[string]any {
	src := b.source
	out := map[string]any{"sourceIndex": index, "type": src.Type, "id": src.ID, "version": b.version, "verified": true, "evidence": "metadata", "adopted": b.detail.Adopted}
	if text := professionalText(b.detail.Value); text != "" {
		out["description"] = text
	}
	if src.ResourceID != "" {
		out["resourceId"] = src.ResourceID
	}
	if src.Type == "ecommerce" {
		if src.SubID != "" {
			out["skuId"] = src.SubID
		}
		if src.OutputIndex != nil && src.SelectionRevision != nil {
			out["roundId"], out["imageId"], out["taskId"] = src.RoundID, src.VariantID, src.TaskID
			out["outputIndex"], out["selectionRevision"] = *src.OutputIndex, *src.SelectionRevision
			out["sourceResourceId"], out["routeRun"] = src.SourceResourceID, src.RouteRun
			out["deliverableId"], out["deliverableVersion"] = src.DeliverableID, src.DeliverableVersion
		}
	} else {
		if src.SubID != "" {
			out["subId"] = src.SubID
		}
		if src.VariantID != "" {
			out["variantId"] = src.VariantID
		}
		if src.Type == "remake" && (src.VariantID == "first" || src.VariantID == "middle" || src.VariantID == "last") {
			out["frameTimeMs"] = src.TimeMS
		}
	}
	return out
}

func (s *Service) professionalSourceResult(userID string, req CloudAgentRequest, index int, tool, mode string) (map[string]any, error) {
	b, err := s.boundProfessionalSource(userID, req, index, tool)
	if err != nil {
		return nil, err
	}
	out := b.summary(index)
	src := b.source
	if tool == agenttool.EcommerceGetDelivery || tool == agenttool.EcommerceQualityCheck {
		request, err := b.qualityRequest(mode)
		if err != nil {
			return nil, err
		}
		view, err := s.EcommerceQualityStatus(userID, src.ID, request)
		if err != nil {
			return nil, err
		}
		addProfessionalQualityResult(out, view)
		return out, nil
	}
	src.Version = ""
	facets := map[string][]string{"persona": {"appearance", "clothing", "hair"}, "ecommerce": {"appearance", "material", "packaging"}, "remake": {"layout", "continuity"}}
	if src.Type == "remake" && src.VariantID != "" && src.VariantID != "first" && src.VariantID != "middle" && src.VariantID != "last" {
		return out, nil
	}
	for _, facet := range facets[src.Type] {
		var res agentMemoryResolution
		switch src.Type {
		case "persona":
			res, err = s.resolvePersonaMemory(context.Background(), userID, facet, src)
		case "ecommerce":
			res, err = s.resolveEcommerceMemory(userID, facet, src)
		case "remake":
			res, err = s.resolveRemakeMemory(context.Background(), userID, facet, src)
		}
		if err != nil {
			return nil, err
		}
		if res.Version != b.detail.Version || res.ResourceID != b.detail.ResourceID {
			return nil, creationConflict("专业资料在读取期间已变化")
		}
		if value := professionalText(res.Value); value != "" {
			out[facet] = value
		}
	}
	return out, nil
}

func cloudAgentReadProfessional(_ *repository.Repository, userID string, state *cloudAgentRuntime, call cloudAgentCall, services ...*Service) (any, error) {
	s := cloudAgentToolService(services)
	if s == nil || state == nil {
		return nil, Forbidden("专业工具需要已验证的运行上下文")
	}
	args, err := parseAgentProfessionalArgs(call)
	if err != nil {
		return nil, err
	}
	if call.Function.Name == agenttool.EcommerceQualityCheck {
		return s.submitProfessionalQuality(userID, state, call, args)
	}
	return s.professionalSourceResult(userID, state.Request, *args.SourceIndex, call.Function.Name, args.Mode)
}
