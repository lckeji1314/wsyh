package app

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"math"
	"strconv"
	"strings"

	"golang.org/x/image/draw"

	"yingce/backend/internal/imagelimit"
)

// 裁切时允许绘制区域超出画布，缩放器只写入交集，不分配完整的放大长图。
func ecommerceSpecPlacement(size image.Point, target ecommerceSpecTarget, detail bool) (image.Rectangle, image.Rectangle, error) {
	w, h := target.Width, target.Height
	if target.Fit == "convert" {
		w, h = size.X, size.Y
	} else if detail {
		if !target.AllowUpscale {
			w = min(w, size.X)
		}
		h = max(1, int(math.Round(float64(w)*float64(size.Y)/float64(size.X))))
	}
	if max(w, h) > 65535 || imagelimit.ValidateConfig(w, h, imagelimit.MaxPixels) != nil {
		return image.Rectangle{}, image.Rectangle{}, errors.New("成品尺寸过大，请缩小目标尺寸或拆分长图")
	}
	canvas := image.Rect(0, 0, w, h)
	if target.Fit == "convert" || detail {
		return canvas, canvas, nil
	}
	sx, sy := float64(w)/float64(size.X), float64(h)/float64(size.Y)
	scale := min(sx, sy)
	if target.Fit == "crop" {
		scale = max(sx, sy)
		if scale > 1 && !target.AllowUpscale {
			return canvas, image.Rectangle{}, errors.New("裁切需放大原图，请减小目标尺寸、改用补边或确认允许放大")
		}
	} else if !target.AllowUpscale {
		scale = min(1, scale)
	}
	iw := max(1, int(math.Round(float64(size.X)*scale)))
	ih := max(1, int(math.Round(float64(size.Y)*scale)))
	content := image.Rect(0, 0, iw, ih).Add(image.Pt((w-iw)/2, (h-ih)/2))
	return canvas, content, nil
}

func ecommerceSpecCanvas(src image.Image, target ecommerceSpecTarget, canvas, content image.Rectangle) (image.Image, error) {
	var dst draw.Image
	op := draw.Src
	if target.Format == "png" && target.Background == "transparent" {
		dst = image.NewNRGBA(canvas)
	} else {
		rgb, err := strconv.ParseUint(strings.TrimPrefix(target.Background, "#"), 16, 24)
		if err != nil {
			return nil, errors.New("请选择有效的铺底颜色")
		}
		dst = image.NewRGBA(canvas)
		fill := color.RGBA{R: uint8(rgb >> 16), G: uint8(rgb >> 8), B: uint8(rgb), A: 255}
		draw.Draw(dst, canvas, image.NewUniform(fill), image.Point{}, draw.Src)
		op = draw.Over
	}
	if content.Size() == src.Bounds().Size() {
		draw.Draw(dst, content, src, src.Bounds().Min, op)
	} else if content.In(canvas) && int64(content.Dx())*int64(src.Bounds().Dy()) <= 2<<20 {
		// CatmullRom 的中间缓冲每像素 32 字节，限制在 64 MiB 以内。
		draw.CatmullRom.Scale(dst, content, src, src.Bounds(), op, nil)
	} else {
		draw.ApproxBiLinear.Scale(dst, content, src, src.Bounds(), op, nil)
	}
	return dst, nil
}

func encodeEcommerceSpec(ctx context.Context, img image.Image, target ecommerceSpecTarget) ([]byte, error) {
	var out bytes.Buffer
	fits := func() bool { return target.MaxBytes == 0 || int64(out.Len()) <= target.MaxBytes }
	switch target.Format {
	case "jpg":
		for _, quality := range []int{92, 84, 76, 68, 60} {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			out.Reset()
			if err := jpeg.Encode(&out, img, &jpeg.Options{Quality: quality}); err != nil {
				return nil, errors.New("JPEG 编码失败，请核对图片尺寸")
			}
			if fits() {
				return out.Bytes(), nil
			}
		}
		return nil, errors.New("JPEG 已压缩至画质下限仍超出体积，请调整尺寸或文件上限")
	case "png":
		for _, level := range []png.CompressionLevel{png.DefaultCompression, png.BestCompression} {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			out.Reset()
			encoder := png.Encoder{CompressionLevel: level}
			if err := encoder.Encode(&out, img); err != nil {
				return nil, errors.New("PNG 编码失败，请核对图片尺寸")
			}
			if fits() {
				return out.Bytes(), nil
			}
		}
		return nil, errors.New("PNG 无损压缩后仍超出体积，请调整文件上限或改用 JPEG")
	default:
		return nil, errors.New("仅支持导出 JPEG 或 PNG")
	}
}

func ecommerceSpecWhiteEdge(img image.Image, rect image.Rectangle) bool {
	white := func(x, y int) bool {
		r, g, b, a := img.At(x, y).RGBA()
		return r == 0xffff && g == 0xffff && b == 0xffff && a == 0xffff
	}
	for x := rect.Min.X; x < rect.Max.X; x++ {
		if !white(x, rect.Min.Y) || !white(x, rect.Max.Y-1) {
			return false
		}
	}
	for y := rect.Min.Y; y < rect.Max.Y; y++ {
		if !white(rect.Min.X, y) || !white(rect.Max.X-1, y) {
			return false
		}
	}
	return true
}

func renderEcommerceSpec(ctx context.Context, src image.Image, target ecommerceSpecTarget, detail bool) ([]byte, ecommerceSpecCheck, error) {
	var check ecommerceSpecCheck
	if err := ctx.Err(); err != nil {
		return nil, check, err
	}
	if src == nil || src.Bounds().Empty() || max(src.Bounds().Dx(), src.Bounds().Dy()) > 65535 {
		return nil, check, errors.New("原图尺寸不支持处理，请先拆分长图")
	}
	canvas, content, err := ecommerceSpecPlacement(src.Bounds().Size(), target, detail)
	if err != nil {
		return nil, check, err
	}
	result, err := ecommerceSpecCanvas(src, target, canvas, content)
	if err != nil {
		return nil, check, err
	}
	data, err := encodeEcommerceSpec(ctx, result, target)
	if err != nil {
		return nil, check, err
	}
	if err := ctx.Err(); err != nil {
		return nil, check, err
	}
	// 复验本函数按像素上限刚编码的成品，尤其是 JPEG 压缩后的实际边缘。
	final, format, err := image.Decode(bytes.NewReader(data))
	if format == "jpeg" {
		format = "jpg"
	}
	if err != nil || format != target.Format || final.Bounds() != canvas || len(data) == 0 || (target.MaxBytes > 0 && int64(len(data)) > target.MaxBytes) {
		return nil, check, errors.New("导出文件复验失败，请重新核对图片规格")
	}
	check.Width, check.Height = final.Bounds().Dx(), final.Bounds().Dy()
	check.Bytes, check.Format = int64(len(data)), format
	check.Transparent = !imageIsOpaque(final)
	if target.White {
		visible := content.Intersect(canvas)
		if !ecommerceSpecWhiteEdge(final, canvas) || (visible != canvas && !ecommerceSpecWhiteEdge(final, visible)) {
			check.Warning = "画面边缘存在非纯白像素，请核对背景及商品占比"
		} else {
			check.Warning = "画面边缘为纯白，整体背景及商品占比仍需人工核对"
		}
	}
	return data, check, nil
}
