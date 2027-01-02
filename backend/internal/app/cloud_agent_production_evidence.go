package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// The image service owns recognition, editable layers and PNG readback.
// No model-supplied file, URL, pixels or storage key enters this path.
type productionImageEdit struct {
	Edit          *productEdit `json:"edit,omitempty"`
	PreviewSHA256 string       `json:"previewSha256,omitempty"`
}

func (s *Service) productionImageEvidence(ctx context.Context, a productionAction, src productionRemakeSource) (productionResult, error) {
	var out productionResult
	var p productionImageEdit
	if err := commerceParams(a, &p); err != nil {
		return out, err
	}
	save := a.Action == "ocr_save"
	if src.media.Kind != "image" || save && (p.Edit == nil || !remakeDigest(p.PreviewSHA256)) || !save && p.PreviewSHA256 != "" || p.Edit != nil && mcpRecordPrivate(p.Edit.Text) {
		return out, BadAuthRequest("请选择图片。另存须提供可编辑行和回读成功的预览摘要")
	}
	req := RemakeProductRequest{ResourceID: src.media.ResourceID, Kind: "image", Context: "remake", Edit: p.Edit}
	if src.record == nil {
		req.Context, req.CanvasID = "canvas", a.State.Request.CanvasID
	}
	v, err := s.RemakeProductEvidence(ctx, a.UserID, req)
	if err != nil {
		return out, err
	}
	data := map[string]any{"resourceId": req.ResourceID, "status": v.Status, "reason": v.Reason, "revision": v.Revision, "width": v.Width, "height": v.Height, "modelCalls": 0, "saved": false}
	out.Data, out.Version = data, src.version
	preview := v.Preview
	if preview != nil {
		data["previewSha256"], data["readback"] = preview.SHA256, preview.Readback
	}
	if !save {
		data["lines"], data["layout"] = v.Lines, v.Layout
		return out, nil
	}
	if v.Status != "review" || preview == nil || len(preview.PNG) == 0 || preview.Readback != p.Edit.Text || preview.SHA256 != p.PreviewSHA256 {
		return productionResult{}, creationConflict(firstNonEmpty(v.Reason, "预览或文字回读不一致，请重新识别并核对"))
	}
	out.Version = creationHash([]any{src.version, p})
	data["layerId"] = p.Edit.LayerID
	for _, line := range v.Lines {
		if line.LayerID == p.Edit.LayerID && line.Editable {
			data["original"] = line.Text
		}
	}
	if a.Mode == "prepare" {
		return out, nil
	}
	if err := validateProductionReworkBinding(a, out.Version, 0); err != nil {
		return productionResult{}, err
	}
	repo := s.runnerRepo(a.State).WithContext(ctx)
	if err := repo.Transaction(func(tx *repository.Repository) error { return checkProductionRemakeGrant(tx, a) }); err != nil {
		return productionResult{}, err
	}
	latest, err := s.productionRemakeSource(ctx, a)
	if err != nil {
		return productionResult{}, err
	}
	if latest.version != src.version {
		return productionResult{}, creationConflict("原图已变更，请重新预览")
	}
	if err := ctx.Err(); err != nil {
		return productionResult{}, err
	}
	resource, err := s.UploadGeneratedResourceFile(a.UserID, "ocr.png", int64(len(preview.PNG)), "image", v.Width, v.Height, 0, bytes.NewReader(preview.PNG), productionOCRKey(a.OperationKey))
	if err != nil {
		return productionResult{}, err
	}
	if err := s.verifyProductionPNG(a.UserID, resource.ID, p.PreviewSHA256); err != nil {
		return productionResult{}, err
	}
	data["saved"], data["savedResourceId"] = true, resource.ID
	out.ReceiptRef = resource.ID
	next := *a.Binding
	err = repo.Transaction(func(tx *repository.Repository) error {
		if err := checkProductionRemakeGrant(tx, a); err != nil {
			return err
		}
		return saveRemakeReceipt(tx, &next, out)
	})
	if err != nil {
		return productionResult{}, err
	}
	*a.Binding = next
	return out, nil
}

func productionOCRKey(operation string) string { return "agent-ocr:" + operation }

func (s *Service) verifyProductionPNG(userID, id, digest string) error {
	r, body, err := s.OpenResource(userID, id)
	if err != nil {
		return err
	}
	defer body.Close()
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(body, (10<<20)+1))
	if err != nil {
		return err
	}
	if r.Kind != "image" || r.MimeType != "image/png" || r.Status != model.ResourceStatusReady || n > 10<<20 || n != r.Size || fmt.Sprintf("%x", h.Sum(nil)) != digest {
		return creationConflict("另存图片无法匹配已审批的预览")
	}
	return nil
}

// Storage and the approval database have separate commit points. Also
// allow a read-only lookup by the original grant after an interruption.
func (s *Service) productionOCRResult(ctx context.Context, a productionAction, src productionRemakeSource) (productionResult, error) {
	var out productionResult
	var p struct {
		BindingID string `json:"bindingId"`
	}
	if err := commerceParams(a, &p); err != nil {
		return out, err
	}
	return s.productionOCRByID(ctx, a, src, p.BindingID)
}

func (s *Service) productionOCRByID(ctx context.Context, a productionAction, src productionRemakeSource, id string) (productionResult, error) {
	var out productionResult
	if id == "" || src.media.Kind != "image" {
		return out, BadAuthRequest("请指定原图和另存步骤编号")
	}
	b, err := s.repo.WithContext(ctx).AgentProductionBindingByID(a.UserID, a.ProductionID, id)
	if err != nil {
		return out, projectMemoryLookup(err)
	}
	payload, err := decodeProductionPayload(b)
	var edit productionImageEdit
	if err != nil || b.Domain != "remake" || b.Action != "ocr_save" || b.ApprovalID == "" || b.OperationKey == "" || commerceParams(payload.Action, &edit) != nil ||
		edit.Edit == nil || b.ObjectVersion != creationHash([]any{src.version, edit}) {
		return out, Forbidden("请核对原图、审批与另存版本")
	}
	key := normalizedResourceUploadKey([]string{productionOCRKey(b.OperationKey)})
	r, err := s.resourceForUploadKey(a.UserID, key)
	if err != nil {
		return out, err
	}
	if r == nil || b.ReceiptRef != "" && r.ID != b.ReceiptRef {
		return out, creationConflict("没有可核实的另存结果，请检查原步骤")
	}
	if err := s.verifyProductionPNG(a.UserID, r.ID, edit.PreviewSHA256); err != nil {
		return out, err
	}
	out.Data = map[string]any{"savedResourceId": r.ID, "readback": edit.Edit.Text, "previewSha256": edit.PreviewSHA256, "originalReceipt": b.ReceiptRef != "", "verified": true}
	out.ReceiptRef, out.Version = r.ID, b.ObjectVersion
	return out, nil
}

func (s *Service) productionSKUFrame(ctx context.Context, a productionAction, c commerceProductionSource) (productionResult, error) {
	var out productionResult
	var p struct {
		commerceVideoParams
		MediaID   string `json:"mediaId"`
		ShotIndex int    `json:"shotIndex"`
		Position  string `json:"position"`
	}
	if err := commerceParams(a, &p); err != nil {
		return out, err
	}
	if c.selected.ID != a.ProjectID || c.selected.SubID == "" || c.selected.SubID != p.SKU || c.selected.VariantID != "" || p.SeriesID != "" || p.MediaID == "" || p.ShotIndex < 1 {
		return out, Forbidden("请明确绑定原商品款式、成片任务及该成片的基础取证编号")
	}
	origin, err := s.commerceVideoRequest(a, c, p.commerceVideoParams)
	if err != nil {
		return out, err
	}
	job, err := s.repo.WithContext(ctx).RemakeMediaByID(a.UserID, p.MediaID)
	if err != nil {
		return out, projectMemoryLookup(err)
	}
	if job.ResourceID != origin.ResourceID || job.Variant != remakeVariant || origin.TaskID == "" {
		return out, creationConflict("商品与原成片取证不符")
	}
	status, err := s.productionMediaStatus(job, productionExtraction{variant: remakeVariant})
	if err != nil {
		return out, err
	}
	if status.Status != "completed" || p.ShotIndex > len(status.Result.Shots) {
		return out, creationConflict("请核对成片取证状态及镜号")
	}
	shot := status.Result.Shots[p.ShotIndex-1]
	frame, ok := map[string]RemakeMediaFrame{"first": shot.First, "middle": shot.Middle, "last": shot.Last}[p.Position]
	if !ok {
		return out, BadAuthRequest("请指定首帧、中帧或尾帧")
	}
	req := RemakeProductRequest{Context: "ecommerce", Kind: "video", ResourceID: origin.ResourceID, ProjectID: a.ProjectID, SkuID: p.SKU}
	// Project the server-resolved fields into the native request. No frame
	// identifier, timestamp, round or project revision comes from the model.
	raw, _ := json.Marshal(map[string]any{
		"frame":   map[string]any{"shotIndex": p.ShotIndex, "analysisMode": "standard", "resourceId": frame.ResourceID, "timeMs": frame.TimeMs},
		"product": map[string]any{"projectRevision": origin.ProjectRevision, "roundId": origin.RoundID, "taskId": origin.TaskID, "outputIndex": origin.OutputIndex},
	})
	if err := json.Unmarshal(raw, &req); err != nil {
		return out, err
	}
	sel, err := s.productSelection(a.UserID, req)
	if err != nil {
		return out, err
	}
	if !sel.Bound {
		return out, Forbidden("生成时未绑定当前商品版本和款式，不能作单帧核对")
	}
	evidence, err := s.RemakeProductEvidence(ctx, a.UserID, req)
	if err != nil {
		return out, err
	}
	current, err := s.repo.WithContext(ctx).RemakeMediaByID(a.UserID, p.MediaID)
	if err != nil || current.Status != "completed" || current.Variant != job.Variant || current.ResourceID != job.ResourceID || current.ResultJSON != job.ResultJSON {
		return out, creationConflict("原取证已变更，请重新核对")
	}
	out.Version = sel.Scope
	out.Data = map[string]any{"mediaId": job.ID, "skuId": p.SKU, "taskId": origin.TaskID, "shotIndex": p.ShotIndex, "frame": frame, "status": evidence.Status, "reason": evidence.Reason, "product": evidence.Product, "modelCalls": 0, "scope": "single_frame_only"}
	return out, nil
}
