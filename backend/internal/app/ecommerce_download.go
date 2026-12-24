package app

import (
	"archive/zip"
	"context"
	"fmt"
	"io"
	"path/filepath"
	"strings"

	"yingce/backend/internal/model"
)

type ecommerceDownloadFile struct {
	id   string
	name string
}

// Validate every resource before response headers. Bytes use the existing
// authenticated storage reader and flow directly into the ZIP, without buffering
// all full-resolution pictures or waiting for browser-side image conversion.
func (s *Service) EcommerceDownloadResources(userID string, ids, groups []string) ([]ecommerceDownloadFile, error) {
	if len(ids) == 0 || len(ids) > 500 {
		return nil, BadAuthRequest("请选择1到500张图片")
	}
	if len(groups) != 0 && len(groups) != len(ids) {
		return nil, BadAuthRequest("下载分组与作品数量不一致")
	}
	byID, err := s.repo.EcommerceDownloadResources(userID, ids)
	folders := map[string]string{"main": "01_商品主图/", "set": "02_产品套图/", "detail": "03_商品详情页/", "other": "04_其他作品/"}
	numbers := make(map[string]int)
	files := make([]ecommerceDownloadFile, 0, len(ids))
	seen := map[string]bool{}
	var size int64
	for index, id := range ids {
		folder := ""
		if len(groups) > 0 {
			folder = folders[groups[index]]
			if folder == "" {
				return nil, BadAuthRequest("下载分组无效")
			}
		}
		if seen[id] {
			return nil, BadAuthRequest("下载图片不能重复")
		}
		seen[id] = true
		resource := byID[id]
		if err != nil || resource == nil || resource.Kind != "image" || resource.Status != model.ResourceStatusReady {
			return nil, NotFound("下载图片不存在或不可用")
		}
		size += resource.Size
		if size > 2<<30 {
			return nil, BadAuthRequest("本次下载超过2GB，请分批选择图片")
		}
		ext := strings.ToLower(filepath.Ext(resource.ObjectKey))
		switch resource.MimeType {
		case "image/png":
			ext = ".png"
		case "image/jpeg":
			ext = ".jpg"
		case "image/webp":
			ext = ".webp"
		}
		if len(ext) > 8 || strings.ContainsAny(ext, "/\\") || ext == "" {
			ext = ".png"
		}
		numbers[folder]++
		files = append(files, ecommerceDownloadFile{id: id, name: fmt.Sprintf("%s%02d%s", folder, numbers[folder], ext)})
	}
	return files, nil
}

func (s *Service) WriteEcommerceDownload(ctx context.Context, userID string, files []ecommerceDownloadFile, out io.Writer) error {
	archive := zip.NewWriter(out)
	for _, file := range files {
		if err := ctx.Err(); err != nil {
			return err
		}
		entry, err := archive.CreateHeader(&zip.FileHeader{Name: file.name, Method: zip.Store})
		if err != nil {
			return err
		}
		_, body, err := s.OpenResource(userID, file.id)
		if err != nil {
			return err
		}
		_, copyErr := io.Copy(entry, body)
		closeErr := body.Close()
		if copyErr != nil {
			return copyErr
		}
		if closeErr != nil {
			return closeErr
		}
		if err := archive.Flush(); err != nil {
			return err
		}
	}
	return archive.Close()
}
