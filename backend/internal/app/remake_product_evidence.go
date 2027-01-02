package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	_ "image/jpeg"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

type productBox [4]int

type productReading struct {
	LayerID  string     `json:"layerId"`
	Text     string     `json:"text"`
	Box      productBox `json:"box"`
	Editable bool       `json:"editable"`
}

type productDifference struct {
	Field        string     `json:"field"`
	Before       string     `json:"before"`
	After        string     `json:"after"`
	ReferenceBox productBox `json:"referenceBox"`
	Box          productBox `json:"box"`
}

type productFinding struct {
	Identity     string              `json:"identity"`
	Reason       string              `json:"reason"`
	FrameIndex   *int                `json:"frameIndex,omitempty"`
	ROI          *productBox         `json:"roi,omitempty"`
	ReferenceID  string              `json:"referenceId"`
	Sides        int                 `json:"sides"`
	Alternatives int                 `json:"alternatives"`
	Differences  []productDifference `json:"differences,omitempty"`
}

type productPreview struct {
	PNG      []byte `json:"png,omitempty"`
	SHA256   string `json:"sha256"`
	Readback string `json:"readback"`
}

type RemakeProductResult struct {
	Status   string           `json:"status"`
	Reason   string           `json:"reason,omitempty"`
	Revision string           `json:"revision,omitempty"`
	Width    int              `json:"width"`
	Height   int              `json:"height"`
	Layout   []productBox     `json:"layout,omitempty"`
	Lines    []productReading `json:"lines,omitempty"`
	Product  *productFinding  `json:"product,omitempty"`
	Preview  *productPreview  `json:"preview,omitempty"`
}

func (s *Service) copyProductPhoto(ctx context.Context, userID, dir string, index int, photo *productPhoto) (int, error) {
	r, body, err := s.OpenResource(userID, photo.ResourceID)
	if err != nil {
		return 0, err
	}
	defer body.Close()
	stop := context.AfterFunc(ctx, func() { _ = body.Close() })
	defer stop()
	if r.UserID != userID || r.Kind != "image" || r.Size <= 0 || r.Size > 10<<20 || productResourceVersion(r) != photo.Version {
		return 0, creationConflict("复核原图已变化，请重新选择")
	}
	b, err := io.ReadAll(io.LimitReader(body, r.Size+1))
	if err != nil || int64(len(b)) != r.Size {
		return 0, BadAuthRequest("复核图片读取不完整")
	}
	photo.SHA256 = fmt.Sprintf("%x", sha256.Sum256(b))
	if r.ContentSHA256 != "" && !strings.EqualFold(r.ContentSHA256, photo.SHA256) {
		return 0, creationConflict("图片内容与登记摘要不一致")
	}
	cfg, format, err := image.DecodeConfig(bytes.NewReader(b))
	if err != nil || "image/"+format != r.MimeType || min(cfg.Width, cfg.Height) < 24 || max(cfg.Width, cfg.Height) > 8000 || cfg.Width*cfg.Height > 2500000 {
		return 0, BadAuthRequest("离线复核仅支持 250 万像素以内、短边至少 24 像素的 PNG 或 JPEG 原图")
	}
	path := filepath.Join(dir, fmt.Sprintf("input-%d.bin", index))
	return cfg.Width * cfg.Height, os.WriteFile(path, b, 0600)
}

func (box productBox) valid(w, h int) bool {
	return box[0] >= 0 && box[1] >= 0 && box[0] < box[2] && box[1] < box[3] && box[2] <= w && box[3] <= h
}

func productResult(raw []byte, dir string, sel *productSelection) (*RemakeProductResult, error) {
	var out struct {
		Scope string `json:"scope"`
		RemakeProductResult
	}
	if json.Unmarshal(raw, &out) != nil || out.Scope != sel.Scope || out.Status != "review" ||
		out.Width < 24 || out.Height < 24 || max(out.Width, out.Height) > 8000 || out.Width*out.Height > 2500000 ||
		len(out.Revision) != 64 || len(out.Lines) > 256 || len(out.Layout) > 512 || (out.Product != nil) != (len(sel.Photos) > 1) {
		return nil, errRemakeUntrusted
	}
	for _, b := range out.Layout {
		if !b.valid(out.Width, out.Height) {
			return nil, errRemakeUntrusted
		}
	}
	var editable bool
	for i, line := range out.Lines {
		if !line.Box.valid(out.Width, out.Height) || line.LayerID == "" || line.Text == "" {
			return nil, errRemakeUntrusted
		}
		if sel.ReadOnly || len(sel.Photos) > 1 {
			out.Lines[i].Editable = false
		}
		if sel.Edit != nil && line.LayerID == sel.Edit.LayerID && line.Editable && line.Text != sel.Edit.Text {
			editable = true
		}
	}
	if p := out.Product; p != nil {
		if len(sel.Photos) < 3 || p.ReferenceID != sel.Photos[2].ResourceID || p.ROI != nil && !p.ROI.valid(out.Width, out.Height) ||
			p.Identity != "consistent" && p.Identity != "unknown" && p.Identity != "wrong_color" && p.Identity != "wrong_variant" {
			return nil, errRemakeUntrusted
		}
		p.FrameIndex = sel.FrameIndex
		if !sel.Bound || sel.FrameIndex == nil || p.ROI == nil {
			p.Identity = "unknown"
			if !sel.Bound {
				p.Reason = "缺少成片输出与本轮款式的独立绑定，请人工对照。"
			} else if sel.FrameIndex == nil {
				p.Reason = "无法唯一核实原片帧号，请人工回看。"
			}
		}
	}
	if sel.Edit != nil && sel.Edit.Revision != out.Revision {
		return nil, creationConflict("原图、文字或识别环境已变化，请重新识别")
	}
	if p := out.Preview; p != nil {
		if !editable || sel.Edit == nil || sel.Edit.Text != p.Readback || len(p.PNG) != 0 {
			return nil, errRemakeUntrusted
		}
		path := filepath.Join(dir, "preview.png")
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() || info.Size() < 1 || info.Size() > 10<<20 {
			return nil, errRemakeUntrusted
		}
		data, err := os.ReadFile(path)
		if err != nil || fmt.Sprintf("%x", sha256.Sum256(data)) != p.SHA256 || p.SHA256 == sel.Photos[0].SHA256 {
			return nil, errRemakeUntrusted
		}
		cfg, err := png.DecodeConfig(bytes.NewReader(data))
		if err != nil || cfg.Width != out.Width || cfg.Height != out.Height {
			return nil, errRemakeUntrusted
		}
		p.PNG = data
	}
	return &out.RemakeProductResult, nil
}

var productInFlight sync.Map

// Read-only, request-scoped inspection. No new task, approval, model request,
// resource write or billing event is made on this route.
func (s *Service) RemakeProductEvidence(ctx context.Context, userID string, req RemakeProductRequest) (*RemakeProductResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if edit := req.Edit; edit != nil && (req.Kind != "image" || len(edit.Revision) != 64 || edit.LayerID == "" || len(edit.LayerID) > 32 || strings.TrimSpace(edit.Text) == "" || utf8.RuneCountInString(edit.Text) > 80) {
		return nil, BadAuthRequest("请核对原图版本和待修改的文字")
	}
	if _, loaded := productInFlight.LoadOrStore(userID, struct{}{}); loaded {
		return nil, RateLimited("当前已有离线复核在运行")
	}
	defer productInFlight.Delete(userID)
	sel, err := s.productSelection(userID, req)
	if err != nil {
		return nil, err
	}
	unavailable := func(reason string) (*RemakeProductResult, error) {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return &RemakeProductResult{Status: "unavailable", Reason: reason}, nil
	}
	if ocrInterpreter() == "" {
		return unavailable("主机未启用离线分析，原图与原版本已保留。")
	}
	select {
	case remakeMediaSlots <- struct{}{}:
		defer func() { <-remakeMediaSlots }()
	default:
		return nil, RateLimited("后台媒体处理繁忙，请稍后重试")
	}
	ctx, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()
	dir, err := os.MkdirTemp("", "yingce-evidence-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	pixels := 0
	for i := range sel.Photos {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		count, err := s.copyProductPhoto(ctx, userID, dir, i, &sel.Photos[i])
		if err != nil {
			return nil, err
		}
		pixels += count
		if pixels > 12000000 {
			return nil, BadAuthRequest("复核图片总像素过大，请人工核对")
		}
	}
	if req.Product != nil {
		sel.FrameIndex = s.productFrameIndex(ctx, userID, dir, req)
	}
	payload, err := json.Marshal(sel)
	if err != nil {
		return nil, err
	}
	raw, err := runRemakeProfessional(ctx, "product_ocr", dir, payload)
	if err != nil {
		if errors.Is(err, errRemakeUnavailable) {
			return unavailable("离线运行环境不可用，原图与原版本已保留。")
		}
		return unavailable("本次离线复核无法完成，请人工核对原图。")
	}
	if err = ctx.Err(); err != nil {
		return nil, err
	}
	latest, err := s.productSelection(userID, req)
	if err != nil {
		return nil, err
	}
	if latest.Scope != sel.Scope {
		return nil, creationConflict("复核期间版本发生变化，请重新选择")
	}
	result, err := productResult(raw, dir, sel)
	if errors.Is(err, errRemakeUntrusted) {
		return unavailable("无法核实本次复核结果，原图与原版本已保留。")
	}
	return result, err
}
