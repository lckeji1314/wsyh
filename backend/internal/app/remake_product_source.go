package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"

	"yingce/backend/internal/assets"
	"yingce/backend/internal/model"
	"yingce/backend/internal/workbench"
)

type RemakeProductRequest struct {
	Context    string `json:"context"`
	ResourceID string `json:"resourceId"`
	Kind       string `json:"kind"`
	CanvasID   string `json:"canvasId,omitempty"`
	ProjectID  string `json:"projectId,omitempty"`
	SkuID      string `json:"skuId,omitempty"`
	Frame      *struct {
		ShotIndex          int    `json:"shotIndex"`
		AnalysisMode       string `json:"analysisMode,omitempty"`
		RenderedResourceID string `json:"renderedResourceId,omitempty"`
		ResourceID         string `json:"resourceId"`
		TimeMs             *int64 `json:"timeMs"`
	} `json:"frame,omitempty"`
	Product *struct {
		ProjectRevision int64                        `json:"projectRevision"`
		RoundID         string                       `json:"roundId"`
		TaskID          string                       `json:"taskId,omitempty"`
		OutputIndex     *int                         `json:"outputIndex,omitempty"`
		Script          *EcommerceVideoQualityScript `json:"script,omitempty"`
	} `json:"product,omitempty"`
	Edit *productEdit `json:"edit,omitempty"`
}
type productEdit struct {
	Revision string `json:"revision"`
	LayerID  string `json:"layerId"`
	Text     string `json:"text"`
}

type productPhoto struct {
	ResourceID string `json:"resourceId"`
	Role       string `json:"role"`
	Version    string `json:"version"`
	SHA256     string `json:"sha256,omitempty"`
	Acquired   string `json:"acquired,omitempty"`
}

type productSelection struct {
	Scope      string         `json:"scope"`
	Photos     []productPhoto `json:"photos"`
	FrameIndex *int           `json:"frameIndex,omitempty"`
	Bound      bool           `json:"bound"`
	ReadOnly   bool           `json:"readOnly"`
	Edit       *productEdit   `json:"edit,omitempty"`
}

func productResourceVersion(r *model.Resource) string {
	return creationHash([]any{r.UserID, r.ID, r.ObjectID, r.ETag, r.ContentSHA256, r.Size, r.Width, r.Height, r.DurationMs, r.MimeType, r.Kind, r.Status})
}

func (s *Service) productFrame(userID string, req RemakeProductRequest) (string, error) {
	f := req.Frame
	if f == nil || f.TimeMs == nil || *f.TimeMs < 0 || f.ResourceID == "" || f.ShotIndex < 1 || req.Edit != nil {
		return "", BadAuthRequest("请选择已取证的单帧，视频画面不可编辑")
	}
	clip, err := s.remakeSourceRecord(userID, req.ResourceID)
	if err != nil {
		return "", err
	}
	variant := remakeVariant
	if f.AnalysisMode == "professional" && req.Product == nil {
		var other *model.Resource
		if f.RenderedResourceID != "" {
			other, err = s.remakeSourceRecord(userID, f.RenderedResourceID)
			if err != nil {
				return "", err
			}
		}
		variant = professionalVariant(clip, other)
	} else if f.AnalysisMode != "" && f.AnalysisMode != "standard" || f.RenderedResourceID != "" {
		return "", BadAuthRequest("请核对视频取证方式")
	}
	// No audio extraction request is made here. An existing job may have
	// requested audio even when its input had no audio track.
	variants := []string{variant}
	if req.Product == nil {
		variants = append(variants, variant+"-audio")
	}
	for _, v := range variants {
		job, err := s.repo.RemakeMediaSource(userID, req.ResourceID, v)
		if err != nil {
			return "", err
		}
		if job == nil || job.Status != "completed" {
			continue
		}
		state, err := s.remakeStatus(job)
		if err != nil {
			return "", err
		}
		media := state.Result
		if f.AnalysisMode == "professional" && (media == nil || media.Enhancement == nil || media.Enhancement.RequestedMode != "professional" ||
			media.Enhancement.Status != "fallback" && !reusableProfessional(job, media, f.RenderedResourceID)) {
			continue
		}
		if media == nil || media.DurationMs <= *f.TimeMs || f.ShotIndex > len(media.Shots) {
			continue
		}
		if clip.DurationMs > 0 && math.Abs(float64(clip.DurationMs-media.DurationMs)) > 500 {
			continue
		}
		shot := media.Shots[f.ShotIndex-1]
		if shot.Index != f.ShotIndex || *f.TimeMs < shot.StartMs || *f.TimeMs >= shot.EndMs {
			continue
		}
		for _, sample := range append([]RemakeMediaFrame{shot.First, shot.Middle, shot.Last}, shot.Samples...) {
			if sample.ResourceID == f.ResourceID && sample.TimeMs == *f.TimeMs {
				return creationHash([]any{job.ID, job.Variant, productResourceVersion(clip), shot}), nil
			}
		}
	}
	return "", creationConflict("所选关键帧与当前成片取证不一致，请重新准备")
}

func (s *Service) productReferences(userID string, req RemakeProductRequest, sel *productSelection) (string, error) {
	p := req.Product
	if req.Context != "ecommerce" || req.Kind != "video" || req.SkuID == "" || p.ProjectRevision < 1 ||
		(p.TaskID == "") != (p.OutputIndex == nil) || p.OutputIndex != nil && *p.OutputIndex < 0 {
		return "", BadAuthRequest("请重新选择商品、款式和实际成片版本")
	}
	target := EcommerceVideoQualityRequest{PolicyVersion: commerceVideoPolicyVersion, ProjectRevision: p.ProjectRevision, RoundID: p.RoundID,
		ResourceID: req.ResourceID, TaskID: p.TaskID, SkuID: req.SkuID, Script: p.Script}
	if p.OutputIndex != nil {
		target.OutputIndex = *p.OutputIndex
	}
	basis, err := s.videoQualitySelection(userID, req.ProjectID, target)
	if err != nil {
		return "", err
	}
	if err = s.validateEcommerceDraftSkus(userID, &basis.draft); err != nil {
		return "", err
	}
	if basis.sku == nil || len(basis.photos) < 2 || basis.photos[1].ResourceID != basis.sku.ResourceID {
		return "", BadAuthRequest("请先保存当前款式的主图和专图")
	}
	// A library selection has no independently bound output. Script text
	// participates in revision checks only, never in visual inference.
	if p.TaskID != "" {
		task, err := s.repo.TaskForUser(userID, p.TaskID)
		if err != nil {
			return "", wrapEcommerceNotFound(err)
		}
		var in struct {
			Metadata struct {
				RoundID, SkuID, EcommerceProjectID string
				EcommerceVideoBinding              *workbench.EcommerceVideoBinding
				EcommerceVideoBindingHash          string
			}
		}
		if task.InputJSON != "" && json.Unmarshal([]byte(task.InputJSON), &in) != nil {
			return "", BadAuthRequest("成片任务的商品依据不可读")
		}
		m := in.Metadata
		if m.RoundID != "" && m.RoundID != p.RoundID || m.SkuID != "" && m.SkuID != req.SkuID || m.EcommerceProjectID != "" && m.EcommerceProjectID != req.ProjectID {
			return "", creationConflict("成片的商品、轮次或款式不一致")
		}
		// Legacy metadata and an after-the-fact SKU choice are not generation evidence.
		if m.EcommerceVideoBindingHash != "" {
			b := m.EcommerceVideoBinding
			if b == nil || m.EcommerceProjectID != req.ProjectID || b.RoundID == "" || b.RoundID != p.RoundID ||
				b.SkuID != req.SkuID || b.ProjectRevision != p.ProjectRevision ||
				m.EcommerceVideoBindingHash != ecommerceVideoBindingHash(task, b, basis.photos[0], basis.sku) {
				return "", creationConflict("成片生成时的商品、轮次或款式与当前选择不一致，请重新核对")
			}
			sel.Bound = true
		}
	}
	add := func(id, role string) { sel.Photos = append(sel.Photos, productPhoto{ResourceID: id, Role: role}) }
	add(basis.photos[0].ResourceID, "primary")
	add(basis.sku.ResourceID, "sku")
	// A generic side view cannot disambiguate multiple SKUs.
	if len(basis.draft.Skus) == 1 {
		for _, r := range basis.photos[2:] {
			if r.View == "side" && (r.Role == "primary" || r.Role == "detail") {
				add(r.ResourceID, "side")
			}
		}
	}
	for _, other := range basis.draft.Skus {
		if other.ID != req.SkuID && other.ResourceID != "" {
			add(other.ResourceID, "alternate")
		}
	}
	if len(sel.Photos) > 13 {
		return "", BadAuthRequest("本次对照图过多，请人工核对")
	}
	return creationHash([]any{target, basis.draft, basis.plan.ConfirmedFacts, sel.Bound}), nil
}

func (s *Service) productSelection(userID string, req RemakeProductRequest) (*productSelection, error) {
	if strings.TrimSpace(userID) == "" || req.ResourceID == "" || len(req.ResourceID) > 36 || req.Kind != "image" && req.Kind != "video" {
		return nil, BadAuthRequest("请选择已保存的个人图片或视频")
	}
	if req.Context != "canvas" && req.CanvasID != "" || req.Context != "ecommerce" && (req.ProjectID != "" || req.SkuID != "") {
		return nil, BadAuthRequest("请核对素材来源")
	}
	var origin string
	switch req.Context {
	case "canvas":
		if strings.TrimSpace(req.CanvasID) == "" {
			return nil, BadAuthRequest("请先保存画布")
		}
		doc, err := s.UserCanvasProject(userID, req.CanvasID)
		if err != nil {
			return nil, err
		}
		if !assets.DocumentReferences(string(doc), map[string]struct{}{req.ResourceID: {}}) {
			return nil, creationConflict("画布未引用该素材，请重新选择")
		}
		origin = creationHash(doc)
	case "ecommerce":
		if err := s.RequireFeature(FeatureEcommerce); err != nil {
			return nil, err
		}
		if req.ProjectID != "" && req.Product == nil {
			project, err := s.repo.EcommerceProject(userID, req.ProjectID)
			if err != nil {
				return nil, wrapEcommerceNotFound(err)
			}
			origin = creationHash([]any{project.ID, project.Revision, project.ActiveRoundID})
		}
	case "remake":
	default:
		return nil, BadAuthRequest("素材来源无效")
	}
	source := req.ResourceID
	var frame, basis string
	var err error
	if req.Kind == "video" {
		frame, err = s.productFrame(userID, req)
		if err != nil {
			return nil, err
		}
		source = req.Frame.ResourceID
	} else if req.Frame != nil || req.Product != nil {
		return nil, BadAuthRequest("图片不能绑定视频帧")
	}
	sel := &productSelection{ReadOnly: req.Kind == "video", Photos: []productPhoto{{ResourceID: source, Role: "observation"}}, Edit: req.Edit}
	if req.Product != nil {
		basis, err = s.productReferences(userID, req, sel)
		if err != nil {
			return nil, err
		}
	}
	ids := make([]string, 0, len(sel.Photos))
	for _, p := range sel.Photos {
		ids = append(ids, p.ResourceID)
	}
	rows, err := s.repo.ResourcesForUserIDs(userID, ids)
	if err != nil {
		return nil, err
	}
	if len(rows) != len(ids) {
		return nil, NotFound("素材缺失、重复或无权使用")
	}
	byID := map[string]model.Resource{}
	for _, r := range rows {
		if err := s.repo.ResolveResourceObject(&r); err != nil {
			return nil, err
		}
		byID[r.ID] = r
	}
	for i, p := range sel.Photos {
		r := byID[p.ResourceID]
		if r.UserID != userID || r.Kind != "image" || r.Status != model.ResourceStatusReady || r.Size <= 0 || r.Size > 10<<20 ||
			r.MimeType != "image/png" && r.MimeType != "image/jpeg" {
			return nil, BadAuthRequest("仅支持本人已保存且不超过 10 MB 的 PNG 或 JPEG 图片")
		}
		sel.Photos[i].Version = productResourceVersion(&r)
	}
	req.Edit = nil
	sel.Scope = creationHash([]any{userID, req, origin, frame, basis, sel.Photos})
	for i := range sel.Photos {
		p := &sel.Photos[i]
		if p.Role == "side" || p.Role == "alternate" {
			p.Acquired = fmt.Sprintf("%x", sha256.Sum256([]byte(sel.Scope+":"+p.Role)))
		}
	}
	return sel, nil
}

// shots-v2 stores a rounded presentation time. Recover a decoder index only
// when exactly one showinfo timestamp maps to it, never from average FPS.
var productPTS = regexp.MustCompile(`\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:\s*([^\s]+)`)

func (s *Service) productFrameIndex(ctx context.Context, userID, dir string, req RemakeProductRequest) *int {
	ctx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	if err := s.writeRemakeSource(ctx, userID, req.ResourceID, dir, &professionalSource{}); err != nil {
		return nil
	}
	var log bytes.Buffer
	stop := strconv.FormatFloat(float64(*req.Frame.TimeMs)/1000+1, 'f', 3, 64)
	if err := decodeRemake(ctx, dir, &remakeLog{&log, 16 << 20}, "-map", "0:v:0", "-an", "-vf", "scale=16:10:flags=area,format=rgb24,showinfo=checksum=0", "-vsync", "0", "-t", stop, "-frames:v", "72001", "-threads", "1", "-f", "null", "-"); err != nil {
		return nil
	}
	var found *int
	for i, m := range productPTS.FindAllSubmatch(log.Bytes(), -1) {
		n, err := strconv.Atoi(string(m[1]))
		t, e := strconv.ParseFloat(string(m[3]), 64)
		if err != nil || e != nil || i != n || math.IsNaN(t) || math.IsInf(t, 0) {
			return nil
		}
		if int64(math.RoundToEven(max(t, 0)*1000)) == *req.Frame.TimeMs {
			if found != nil {
				return nil
			}
			found = &n
		}
	}
	return found
}
