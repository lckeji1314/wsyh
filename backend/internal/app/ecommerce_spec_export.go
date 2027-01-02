package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"image"
	"io"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"

	_ "golang.org/x/image/webp"

	"yingce/backend/internal/imagelimit"
)

const ecommerceSpecSourceLimit = 32 << 20

var (
	ecommerceSpecUsers sync.Map
	ecommerceSpecSlots = make(chan struct{}, 2)
)

type ecommerceSpecImage struct {
	image.Image
	original []byte
	origin   string
	meta     ecommerceSpecCheck
}

func (s *Service) readEcommerceSpecImage(userID string, source ecommerceSpecSource) (*ecommerceSpecImage, error) {
	res, body, err := s.OpenResource(userID, source.ResourceID)
	if err != nil {
		return nil, errors.New("图片不存在或暂时无法读取")
	}
	defer body.Close()
	if res.UserID != userID || res.Kind != "image" || res.Size < 1 || res.Size > ecommerceSpecSourceLimit {
		return nil, errors.New("仅支持本人已保存且不超过 32 MiB 的图片")
	}
	var raw bytes.Buffer
	img, format, err := imagelimit.DecodeLimited(io.TeeReader(body, &raw), ecommerceSpecSourceLimit, imagelimit.MaxPixels)
	if errors.Is(err, imagelimit.ErrTooManyPixels) || errors.Is(err, imagelimit.ErrTooLarge) {
		return nil, errors.New("原图超过解码上限，请先拆分或缩小图片")
	}
	if err != nil || int64(raw.Len()) != res.Size || !slices.Contains([]string{"png", "jpeg", "webp"}, format) || "image/"+format != strings.ToLower(res.MimeType) {
		return nil, errors.New("原图损坏、格式不符或读取不完整，仅支持 JPEG、PNG 和 WebP")
	}
	hash := fmt.Sprintf("%x", sha256.Sum256(raw.Bytes()))
	if res.ContentSHA256 != "" && !strings.EqualFold(hash, res.ContentSHA256) {
		return nil, errors.New("文件内容已变化，请重新核对原图")
	}
	if format == "jpeg" {
		format = "jpg"
	}
	return &ecommerceSpecImage{Image: img, original: raw.Bytes(), origin: creationHash([]any{source, hash}), meta: ecommerceSpecCheck{
		Name: source.Product, ListingID: source.projectID, ResourceID: source.ResourceID, GroupID: source.Group, SourceWidth: img.Bounds().Dx(), SourceHeight: img.Bounds().Dy(), SourceFormat: format,
		SourceBytes: res.Size, SourceTransparent: !imageIsOpaque(img),
	}}, nil
}

func (img *ecommerceSpecImage) render(ctx context.Context, index int, specs []ecommerceSpecTarget) (specEntryKey, []byte, ecommerceSpecCheck, error) {
	c := img.meta
	c.Kind = map[string]string{"main": "主图", "set": "套图", "detail": "详情页", "sku": "SKU图", "secondary": "副图", "white": "白底图", "poster": "活动海报", "marketing": "营销物料", "social": "社交电商图", "amazon-a-plus": "A+素材"}[c.GroupID]
	if c.Kind == "" {
		c.Kind = "其他"
	}
	key := specEntryKey{resourceID: c.ResourceID, target: index}
	if index < 0 {
		c.Platform = "原图"
		c.Width, c.Height, c.Bytes, c.Format, c.Transparent = c.SourceWidth, c.SourceHeight, c.SourceBytes, c.SourceFormat, c.SourceTransparent
		return key, img.original, c, nil
	}
	target := specs[index]
	if target.Kind == "" {
		target.White = c.GroupID == "white" || (target.White && c.GroupID == "main")
	}
	c.Platform = target.Platform
	key.detail = target.Kind == "" && c.GroupID == "detail"
	c.Kind = firstNonEmpty(target.Kind, c.Kind)
	raw, result, err := renderEcommerceSpec(ctx, img.Image, target, key.detail)
	if err != nil {
		return key, nil, c, err
	}
	c.Width, c.Height, c.Bytes, c.Format, c.Warning, c.Transparent = result.Width, result.Height, result.Bytes, result.Format, result.Warning, result.Transparent
	switch {
	case target.Square && c.Width != c.Height:
		return key, nil, c, errors.New("该规格要求方形图片，请调整目标尺寸或用途")
	case min(c.Width, c.Height) < target.MinSide:
		return key, nil, c, fmt.Errorf("成品短边小于 %d 像素，请调整尺寸", target.MinSide)
	case target.MaxSide > 0 && max(c.Width, c.Height) > target.MaxSide:
		return key, nil, c, fmt.Errorf("成品长边超过 %d 像素，请调整尺寸", target.MaxSide)
	}
	return key, raw, c, nil
}

func (s *Service) PreviewEcommerceSpecs(ctx context.Context, userID string, req EcommerceSpecRequest) (*ecommerceSpecPreview, error) {
	return s.buildEcommerceSpecs(ctx, userID, req, ecommerceSpecPart{}, nil)
}

func (s *Service) buildEcommerceSpecs(ctx context.Context, userID string, req EcommerceSpecRequest, requested ecommerceSpecPart, output io.Writer) (*ecommerceSpecPreview, error) {
	if _, loaded := ecommerceSpecUsers.LoadOrStore(userID, true); loaded {
		return nil, RateLimited("已有规格检查或导出正在处理，请稍后重试")
	}
	defer ecommerceSpecUsers.Delete(userID)
	select {
	case ecommerceSpecSlots <- struct{}{}:
		defer func() { <-ecommerceSpecSlots }()
	case <-ctx.Done():
		return nil, ctx.Err()
	default:
		return nil, RateLimited("图片处理繁忙，请稍后重试")
	}
	sources, skipped, err := s.ecommerceSpecSources(ctx, userID, req)
	if err != nil {
		return nil, err
	}
	preview := &ecommerceSpecPreview{Parts: []ecommerceSpecPart{}, Checks: []ecommerceSpecCheck{}, Skipped: skipped}
	requestKey := creationHash([]any{"commerce-spec-v1", userID, req})
	selected := make(map[string]bool, len(requested.Entries))
	for _, entry := range requested.Entries {
		selected[entry] = true
	}
	archive := newSpecArchive(max(requested.Part, 1), output)
	var selection []int
	conflict := creationConflict("来源图片、规格或审核状态已变化，请重新检查后下载")
	first := 0
	if req.IncludeOriginal {
		first = -1
	}
	for i, src := range sources {
		var img *ecommerceSpecImage
		for target := first; target < len(req.Specs); target++ {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			entry := strconv.Itoa(i) + "." + strconv.Itoa(target)
			if output != nil && !selected[entry] {
				continue
			}
			if img == nil {
				img, err = s.readEcommerceSpecImage(userID, src)
				if err != nil {
					if output != nil {
						return nil, conflict
					}
					preview.Skipped = append(preview.Skipped, ecommerceArchiveOmission{src.ItemID, src.Product, err.Error()})
					break
				}
				if output != nil {
					selection = append(selection, i)
				}
			}
			key, data, check, err := img.render(ctx, target, req.Specs)
			if err != nil {
				if ctx.Err() != nil {
					return nil, ctx.Err()
				}
				if output != nil {
					return nil, conflict
				}
				preview.Skipped = append(preview.Skipped, ecommerceArchiveOmission{src.ItemID, src.Product + " · " + check.Platform, err.Error()})
				continue
			}
			if !archive.fits(key, len(data)) {
				if output != nil {
					return nil, conflict
				}
				part, err := archive.finish(requestKey)
				if err != nil {
					return nil, err
				}
				preview.Parts = append(preview.Parts, part)
				archive = newSpecArchive(part.Part+1, nil)
			}
			if err := archive.add(key, entry, i, src, check, data, img.origin); err != nil {
				return nil, err
			}
			if target >= 0 && output == nil {
				preview.Checks = append(preview.Checks, check)
			}
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if len(archive.part.Entries) > 0 {
		part, err := archive.finish(requestKey)
		if err != nil {
			return nil, err
		}
		preview.Parts = append(preview.Parts, part)
	}
	if output != nil {
		if len(preview.Parts) != 1 || preview.Parts[0].Version != requested.Version || !slices.Equal(preview.Parts[0].Entries, requested.Entries) {
			return nil, conflict
		}
		// Conversion can take minutes. Catch new adoptions and revoked approvals
		// before exposing even the first byte of the prepared volume.
		latest, _, err := s.ecommerceSpecSources(ctx, userID, req)
		if err != nil {
			return nil, err
		}
		for _, i := range selection {
			if i >= len(latest) || creationHash(sources[i]) != creationHash(latest[i]) {
				return nil, conflict
			}
		}
	}
	return preview, nil
}

type ecommerceSpecAttachment struct {
	*os.File
	Filename      string
	Bytes         int64
	pendingDelete bool
}

func (a *ecommerceSpecAttachment) Close() error {
	err := a.File.Close()
	if a.pendingDelete {
		if removeErr := os.Remove(a.File.Name()); removeErr != nil && !os.IsNotExist(removeErr) {
			return removeErr
		}
	}
	return err
}

// Do not send successful attachment headers before the selected ZIP is verified.
// Only this volume is spooled during the request. No derivative enters the resource library.
func (s *Service) PrepareEcommerceSpecs(ctx context.Context, userID string, req EcommerceSpecRequest, part int, version string, entries []string) (*ecommerceSpecAttachment, error) {
	if part < 1 || part > 39000 || len(version) != 64 || len(entries) == 0 || len(entries) > 500 {
		return nil, BadAuthRequest("请重新核对导出清单与分卷")
	}
	if err := req.validate(); err != nil {
		return nil, err
	}
	file, err := os.CreateTemp("", "yingce-spec-*.zip")
	if err != nil {
		return nil, err
	}
	// Where supported, unlink immediately so an interrupted process leaves no archive.
	attachment := &ecommerceSpecAttachment{File: file, Filename: fmt.Sprintf("按规格导出_%03d.zip", part), pendingDelete: os.Remove(file.Name()) != nil}
	ready := false
	defer func() {
		if !ready {
			_ = attachment.Close()
		}
	}()
	_, err = s.buildEcommerceSpecs(ctx, userID, req, ecommerceSpecPart{Part: part, Entries: entries, Version: version}, file)
	if err != nil {
		return nil, err
	}
	attachment.Bytes, err = file.Seek(0, io.SeekCurrent)
	if err != nil {
		return nil, err
	}
	if _, err = file.Seek(0, io.SeekStart); err != nil {
		return nil, err
	}
	ready = true
	return attachment, nil
}
