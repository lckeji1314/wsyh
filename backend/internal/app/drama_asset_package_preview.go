package app

import (
	"encoding/json"
	"errors"
	"strings"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"

	"gorm.io/gorm"
)

type DramaAssetPackageIssue struct {
	Kind   string `json:"kind"`
	Label  string `json:"label"`
	Reason string `json:"reason"`
}

type DramaAssetPackagePreview struct {
	Revision          string                   `json:"revision"`
	MediaBytes        int64                    `json:"mediaBytes"`
	ManifestBytes     int                      `json:"manifestBytes"`
	AvailableSegments int                      `json:"availableSegments"`
	TotalSegments     int                      `json:"totalSegments"`
	MissingCount      int                      `json:"missingCount"`
	StaleCount        int                      `json:"staleCount"`
	Issues            []DramaAssetPackageIssue `json:"issues"`
}

type dramaAssetPackagePlan struct {
	archive      *DramaArchive
	manifest     dramaAssetManifest
	preview      DramaAssetPackagePreview
	media        map[string]*model.Resource
	fingerprints []string
}

func (s *Service) PreviewDramaAssetPackage(userID, projectID string, req DramaAssetPackageRequest) (*DramaAssetPackagePreview, error) {
	plan, err := s.planDramaAssetPackage(userID, projectID, req)
	if err != nil {
		return nil, err
	}
	return &plan.preview, nil
}

func (s *Service) PrepareDramaAssetPackage(userID, projectID string, req DramaAssetPackageRequest) (*DramaArchive, error) {
	if req.Revision == "" {
		return nil, NewAppError(409, "请先检查资产包内容再下载")
	}
	plan, err := s.planDramaAssetPackage(userID, projectID, req)
	if err != nil {
		return nil, err
	}
	if req.Revision != plan.preview.Revision {
		return nil, NewAppError(409, "资产包内容已变化，请重新检查后再下载")
	}
	if plan.preview.MissingCount > 0 && !req.AllowIncomplete {
		return nil, BadAuthRequest("部分素材不可用，请确认跳过缺失的素材")
	}
	if plan.preview.StaleCount > 0 && !req.AllowStale {
		return nil, BadAuthRequest("部分素材已过期，请确认打包旧版本")
	}
	return plan.archive, nil
}

func (p *dramaAssetPackagePlan) finish(userID, projectID, root string, episodeIDs []string) error {
	p.manifest.Issues = p.preview.Issues
	// 只绑定本次选集、清单及实际媒体版本。导出时间每次都不同，不能参与确认。
	p.preview.Revision = dramaDigest([]any{userID, projectID, episodeIDs, p.manifest, p.fingerprints})
	p.manifest.ExportedAt = p.archive.modified.In(dramaExportLocation).Format(time.RFC3339)
	encoded, err := json.MarshalIndent(p.manifest, "", "  ")
	if err != nil {
		return err
	}
	p.preview.ManifestBytes = len(encoded)
	if int64(len(encoded)) > dramaArchiveMaxBytes-p.archive.size {
		return BadAuthRequest("本次导出超过 8GB，请减少剧集或取消包含媒体文件后重试")
	}
	p.archive.entries = append([]dramaArchiveEntry{{path: root + "/" + dramaAssetManifestFile, data: encoded}}, p.archive.entries...)
	p.archive.size += int64(len(encoded))
	return nil
}

func (p *dramaAssetPackagePlan) missing(label, reason string) {
	p.preview.MissingCount++
	p.preview.Issues = append(p.preview.Issues, DramaAssetPackageIssue{Kind: "missing", Label: label, Reason: reason})
}

type dramaPackageMedia struct {
	id, kind, label, base string
	stale                 bool
}

func (s *Service) packDramaMedia(userID string, plan *dramaAssetPackagePlan, item dramaPackageMedia) (string, error) {
	resource, known := plan.media[item.id]
	if !known {
		var err error
		resource, err = s.repo.ResourceForUser(userID, item.id)
		if errors.Is(err, gorm.ErrRecordNotFound) || errors.Is(err, repository.ErrResourceObjectUnavailable) {
			resource = nil
		} else if err != nil {
			return "", err
		}
		if resource != nil && (resource.Status != model.ResourceStatusReady || resource.Size <= 0 || !s.dramaDraftResourceReadable(userID, resource)) {
			resource = nil
		}
		plan.media[item.id] = resource
	}
	if resource == nil || (resource.Kind != item.kind && !strings.HasPrefix(resource.MimeType, item.kind+"/")) {
		plan.missing(item.label, "素材缺失、类型不符或文件不可读取")
		return "", nil
	}
	ext := map[string]string{"video": ".mp4", "image": ".png", "audio": ".mp3"}[item.kind]
	path := item.base + dramaResourceExtension(resource, ext)
	if err := plan.archive.addResource(path, resource); err != nil {
		return "", err
	}
	plan.fingerprints = append(plan.fingerprints, dramaDigest([]any{path, resource.ID, resource.ObjectID, resource.ObjectKey, resource.ETag, resource.ContentSHA256, resource.Size}))
	plan.preview.MediaBytes += resource.Size
	if item.stale {
		plan.preview.StaleCount++
		plan.preview.Issues = append(plan.preview.Issues, DramaAssetPackageIssue{Kind: "stale", Label: item.label, Reason: "当前文件为修改前的旧版本"})
	}
	return path, nil
}
