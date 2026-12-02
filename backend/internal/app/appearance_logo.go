package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"image"
	_ "image/jpeg"
	"image/png"
	"io"
	"os"
	"os/exec"
	"sync"
	"time"

	"golang.org/x/image/draw"
	_ "golang.org/x/image/webp"
	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/platform"
	"yingce/backend/internal/storage"
)

const appearanceLogoEdge = 512
const appearanceLogoMaxPixels = 20 << 20

type appearanceLogo struct {
	data     []byte
	mimeType string
	revision string
}

type appearanceLogoCache struct {
	once        sync.Once
	cache       *platform.BoundedReadCache[string, *appearanceLogo]
	conversions chan struct{}
}

func (cache *appearanceLogoCache) init() {
	cache.once.Do(func() {
		cache.cache = platform.NewBoundedReadCache[string, *appearanceLogo](4, 8<<20, 2, 24*time.Hour)
		cache.conversions = make(chan struct{}, 2)
	})
}

func (s *Service) buildAppearanceLogo(ctx context.Context, data []byte) (*appearanceLogo, error) {
	s.appearanceLogos.init()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	select {
	case s.appearanceLogos.conversions <- struct{}{}:
		defer func() { <-s.appearanceLogos.conversions }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	return buildAppearanceLogo(ctx, data)
}

// AppearanceLogo only exposes the resources currently assigned to the two
// public logo slots. The source resource and its deletion references stay intact.
func (s *Service) AppearanceLogo(slot string) ([]byte, string, string, error) {
	if slot != AppearanceAssetLogo && slot != AppearanceAssetDarkLogo {
		return nil, "", "", NotFound("未配置该 Logo")
	}
	_, value, err := s.readAppearance()
	if err != nil {
		return nil, "", "", err
	}
	resourceID := appearanceResourceID(value, slot)
	if resourceID == "" {
		return nil, "", "", NotFound("未配置该 Logo")
	}
	resource, err := s.repo.Resource(resourceID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, "", "", NotFound("Logo 资源不存在")
		}
		return nil, "", "", err
	}
	if err := validateAppearanceResourceType(slot, resource); err != nil {
		return nil, "", "", err
	}
	logo, err := s.prepareAppearanceLogo(context.Background(), resource, nil)
	if err != nil {
		return nil, "", "", err
	}
	return logo.data, logo.mimeType, logo.revision, nil
}

func (s *Service) prepareAppearanceLogo(ctx context.Context, resource *model.Resource, prepared *appearanceLogo) (*appearanceLogo, error) {
	s.appearanceLogos.init()
	key := fmt.Sprintf("%s:%s:%d:%d", resource.ID, resource.ObjectKey, resource.Size, resource.UpdatedAt.UnixNano())
	if resource.Provider == "local" {
		info, err := os.Stat(s.resourceObjectPath(resource.ObjectKey))
		if err != nil {
			return nil, err
		}
		key += fmt.Sprintf(":%d:%d", info.Size(), info.ModTime().UnixNano())
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	return s.appearanceLogos.cache.Get(ctx, key, func(ctx context.Context) (*appearanceLogo, int, error) {
		if prepared != nil {
			return prepared, len(prepared.data), nil
		}
		// The configuration's short wait must not cancel a shared conversion
		// that the subsequent image request is already waiting for.
		ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		var source io.ReadCloser
		var err error
		if resource.Provider == "local" {
			source, err = os.Open(s.resourceObjectPath(resource.ObjectKey))
		} else {
			setting, settingErr := s.ossSettingForResource(resource.UserID, resource)
			if settingErr != nil {
				return nil, 0, settingErr
			}
			stream, readErr := storage.GetOriginObjectRangeContext(ctx, s.storageSettingWithRuntimePolicy(setting), resource.ObjectKey, "")
			err = readErr
			if err == nil {
				source = stream.Body
			}
		}
		if err != nil {
			return nil, 0, err
		}
		defer source.Close()
		data, err := io.ReadAll(io.LimitReader(source, appearanceLogoMaxBytes+1))
		if err != nil {
			return nil, 0, err
		}
		logo, err := s.buildAppearanceLogo(ctx, data)
		if err != nil {
			return nil, 0, err
		}
		return logo, len(logo.data), nil
	})
}

func buildAppearanceLogo(ctx context.Context, data []byte) (*appearanceLogo, error) {
	if len(data) == 0 || int64(len(data)) > appearanceLogoMaxBytes {
		return nil, BadAuthRequest("Logo 大小必须在 5MB 以内")
	}
	metadata, _, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || metadata.Width <= 0 || metadata.Height <= 0 || metadata.Width > appearanceLogoMaxPixels/metadata.Height {
		return nil, BadAuthRequest("Logo 图片无效或像素数量超过限制")
	}
	source, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, BadAuthRequest("Logo 图片无法解码")
	}
	longest := max(metadata.Width, metadata.Height)
	width := max(1, metadata.Width*min(longest, appearanceLogoEdge)/longest)
	height := max(1, metadata.Height*min(longest, appearanceLogoEdge)/longest)
	target := image.NewNRGBA(image.Rect(0, 0, width, height))
	draw.CatmullRom.Scale(target, target.Bounds(), source, source.Bounds(), draw.Src, nil)
	var encoded bytes.Buffer
	encoder := png.Encoder{CompressionLevel: png.BestCompression}
	if err := encoder.Encode(&encoded, target); err != nil {
		return nil, err
	}
	output, mimeType := encoded.Bytes(), "image/png"
	// Feed FFmpeg a bounded, already-decoded PNG, preserving alpha. A native
	// development install without libwebp still serves the small PNG.
	if binary, err := exec.LookPath("ffmpeg"); err == nil {
		encodeCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
		defer cancel()
		cmd := hideCommandWindow(exec.CommandContext(encodeCtx, binary, "-nostdin", "-hide_banner", "-loglevel", "error",
			"-threads", "1", "-i", "pipe:0", "-frames:v", "1", "-threads", "1", "-c:v", "libwebp", "-lossless", "1", "-compression_level", "4", "-f", "webp", "pipe:1"))
		cmd.Stdin = bytes.NewReader(output)
		if webp, err := cmd.Output(); err == nil && len(webp) > 0 && len(webp) < len(output) {
			if config, format, err := image.DecodeConfig(bytes.NewReader(webp)); err == nil && format == "webp" && config.Width == width && config.Height == height {
				output, mimeType = webp, "image/webp"
			}
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	digest := sha256.Sum256(output)
	return &appearanceLogo{data: output, mimeType: mimeType, revision: hex.EncodeToString(digest[:])}, nil
}

func (s *Service) publicAppearanceWithLogos(setting *model.SystemSetting, value AppearanceSetting) *PublicAppearanceSetting {
	result := publicAppearanceSetting(setting, value)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	type preparedLogo struct {
		slot string
		logo *appearanceLogo
	}
	ready := make(chan preparedLogo, 2)
	pending := 0
	for _, slot := range []string{AppearanceAssetLogo, AppearanceAssetDarkLogo} {
		resourceID := appearanceResourceID(value, slot)
		if resourceID == "" {
			continue
		}
		setPublicAppearanceLogo(result, value, slot, "")
		pending++
		go func() {
			var logo *appearanceLogo
			resource, err := s.repo.WithContext(ctx).Resource(resourceID)
			if err == nil && validateAppearanceResourceType(slot, resource) == nil {
				logo, _ = s.prepareAppearanceLogo(ctx, resource, nil)
			}
			ready <- preparedLogo{slot, logo}
		}()
	}
	for range pending {
		select {
		case loaded := <-ready:
			if loaded.logo != nil {
				setPublicAppearanceLogo(result, value, loaded.slot, loaded.logo.revision)
			}
		case <-ctx.Done():
			// Slow or damaged logos must not hold up the configuration needed
			// to show the app. Their unversioned endpoint remains revalidated.
			return result
		}
	}
	return result
}

func setPublicAppearanceLogo(result *PublicAppearanceSetting, value AppearanceSetting, slot, revision string) {
	assetURL := appearanceAssetURL(slot, revision)
	if slot == AppearanceAssetLogo {
		result.LogoURL = assetURL
		if value.DarkLogoResourceID == "" {
			result.DarkLogoURL = assetURL
		}
	} else {
		result.DarkLogoURL = assetURL
		if value.LogoResourceID == "" {
			result.LogoURL = assetURL
		}
	}
}
