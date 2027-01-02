package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"image"
	"image/draw"
	"image/png"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	_ "golang.org/x/image/webp"
	"yingce/backend/internal/imagelimit"
	"yingce/backend/internal/model"
)

type ecommerceOCRLine struct {
	Text string     `json:"text"`
	Box  productBox `json:"box"`
}

type ecommerceOCRPage struct {
	Width  int                `json:"width"`
	Height int                `json:"height"`
	Lines  []ecommerceOCRLine `json:"lines"`
}

// The saved original is the only input. Each overlapping strip stays in a private
// worker directory, never enters the resource catalogue and is never editable.
func (s *Service) EcommerceTranslationOCR(ctx context.Context, userID, resourceID string) (*ecommerceOCRPage, error) {
	if err := s.ecommerceBatchAccess(userID); err != nil {
		return nil, err
	}
	if resourceID == "" || len(resourceID) > 80 || strings.TrimSpace(resourceID) != resourceID {
		return nil, BadAuthRequest("请选择已保存的图片")
	}
	r, err := s.repo.ResourceForUser(userID, resourceID)
	if err != nil || r.UserID != userID || r.Kind != "image" || r.Status != model.ResourceStatusReady {
		return nil, NotFound("图片不存在或无权读取")
	}
	if r.Size <= 0 || r.Size > 30<<20 || (r.MimeType != "image/jpeg" && r.MimeType != "image/png" && r.MimeType != "image/webp") {
		return nil, BadAuthRequest("离线识字仅支持 30 MB 以内的 PNG、JPEG 或 WebP 静图")
	}
	if ocrInterpreter() == "" {
		return nil, NewAppError(http.StatusServiceUnavailable, "主机未启用离线识字，请手动校对或另选识别方式")
	}
	if _, loaded := productInFlight.LoadOrStore(userID, struct{}{}); loaded {
		return nil, RateLimited("当前已有离线识别在运行")
	}
	defer productInFlight.Delete(userID)
	select {
	case remakeMediaSlots <- struct{}{}:
		defer func() { <-remakeMediaSlots }()
	default:
		return nil, RateLimited("后台媒体处理繁忙，请稍后重试")
	}

	ctx, cancel := context.WithTimeout(ctx, 4*time.Minute)
	defer cancel()
	version := productResourceVersion(r)
	src, err := s.translationOCRSource(ctx, userID, resourceID, version)
	if err != nil {
		return nil, err
	}
	w, h := src.Bounds().Dx(), src.Bounds().Dy()
	page := &ecommerceOCRPage{Width: w, Height: h, Lines: []ecommerceOCRLine{}}

	// Bound the padded crop by the OCR worker's 2.5 Mpx and 8000px limits.
	// Assign by the centre of the detected line to avoid repeating seam text.
	maxHeight := min(8000, 2_500_000/w)
	padding := min(128, maxHeight/8)
	count := 1
	if h > maxHeight {
		step := maxHeight - 2*padding
		count = (h + step - 1) / step
	}
	if count > 8 {
		return nil, BadAuthRequest("长图超过 8 个识别分段，请先拆分")
	}
	var reason string
	for i := 0; i < count; i++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		top, bottom := i*h/count, (i+1)*h/count
		rect := image.Rect(0, max(0, top-padding), w, min(h, bottom+padding))
		part, err := translationOCRStrip(ctx, src, rect, resourceID, version)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, NewAppError(http.StatusServiceUnavailable, "未能完整识别图片，请检查离线识字环境或手动校对")
		}
		if part.Reason != "" {
			reason = part.Reason
		}
		for _, line := range part.Lines {
			box := line.Box
			box[1] += rect.Min.Y
			box[3] += rect.Min.Y
			if center := (box[1] + box[3]) / 2; center >= top && center < bottom {
				page.Lines = append(page.Lines, ecommerceOCRLine{Text: line.Text, Box: box})
			}
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	latest, err := s.repo.ResourceForUser(userID, resourceID)
	if err != nil || productResourceVersion(latest) != version {
		return nil, creationConflict("识别期间原图已变化，请重新选择")
	}
	if len(page.Lines) == 0 && reason != "" {
		return nil, BadAuthRequest(reason)
	}
	slices.SortStableFunc(page.Lines, func(a, b ecommerceOCRLine) int {
		if a.Box[1] == b.Box[1] {
			return a.Box[0] - b.Box[0]
		}
		return a.Box[1] - b.Box[1]
	})
	return page, nil
}

func (s *Service) translationOCRSource(ctx context.Context, userID, resourceID, version string) (image.Image, error) {
	r, body, err := s.OpenResource(userID, resourceID)
	if err != nil {
		return nil, err
	}
	defer body.Close()
	stop := context.AfterFunc(ctx, func() { _ = body.Close() })
	defer stop()
	if r.UserID != userID || productResourceVersion(r) != version {
		return nil, creationConflict("原图已变化，请重新选择")
	}
	data, err := io.ReadAll(io.LimitReader(body, r.Size+1))
	if err != nil || int64(len(data)) != r.Size || r.ContentSHA256 != "" && !strings.EqualFold(r.ContentSHA256, fmt.Sprintf("%x", sha256.Sum256(data))) {
		return nil, creationConflict("无法核对原图内容，请重新选择")
	}
	cfg, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || "image/"+format != r.MimeType || min(cfg.Width, cfg.Height) < 24 || cfg.Width > 4096 || cfg.Height > 32767 ||
		imagelimit.ValidateConfig(cfg.Width, cfg.Height, 12_000_000) != nil {
		return nil, BadAuthRequest("请使用有效的静图，短边至少 24 像素、宽不超过 4096、高不超过 32767，总像素不超过 1200 万")
	}
	if format == "png" && bytes.Contains(data, []byte("\x00\x00\x00\x08acTL")) || format == "webp" && len(data) > 20 && string(data[12:16]) == "VP8X" && data[20]&2 != 0 {
		return nil, BadAuthRequest("离线识别不支持动画，请先选取静图")
	}
	img, actual, err := image.Decode(bytes.NewReader(data))
	if err != nil || actual != format || img.Bounds() != image.Rect(0, 0, cfg.Width, cfg.Height) {
		return nil, BadAuthRequest("原图无法解码，请重新选择")
	}
	return img, nil
}

func translationOCRStrip(ctx context.Context, src image.Image, rect image.Rectangle, resourceID, version string) (*RemakeProductResult, error) {
	dir, err := os.MkdirTemp("", "yingce-translation-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	strip := image.NewRGBA(image.Rect(0, 0, rect.Dx(), rect.Dy()))
	draw.Draw(strip, strip.Bounds(), image.White, image.Point{}, draw.Src)
	draw.Draw(strip, strip.Bounds(), src, rect.Min, draw.Over)
	var buf bytes.Buffer
	if err := png.Encode(&buf, strip); err != nil {
		return nil, err
	}
	if buf.Len() > 10<<20 {
		return nil, errRemakeUntrusted
	}
	if err := os.WriteFile(filepath.Join(dir, "input-0.bin"), buf.Bytes(), 0600); err != nil {
		return nil, err
	}
	photo := productPhoto{ResourceID: resourceID, Role: "observation", Version: version, SHA256: fmt.Sprintf("%x", sha256.Sum256(buf.Bytes()))}
	sel := &productSelection{Scope: creationHash([]any{"translation", photo, rect}), Photos: []productPhoto{photo}, ReadOnly: true}
	request, err := json.Marshal(sel)
	if err != nil {
		return nil, err
	}
	raw, err := runRemakeProfessional(ctx, "product_ocr", dir, request)
	if err != nil {
		return nil, err
	}
	result, err := productResult(raw, dir, sel)
	if err != nil || result.Width != rect.Dx() || result.Height != rect.Dy() {
		return nil, errRemakeUntrusted
	}
	return result, nil
}
