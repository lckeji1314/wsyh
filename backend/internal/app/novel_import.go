package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type NovelProjectImportPreviewRequest struct {
	Package json.RawMessage `json:"package"`
}
type NovelProjectImportRequest struct {
	Package     json.RawMessage `json:"package"`
	Name        string          `json:"name"`
	RequestID   string          `json:"requestId"`
	PackageHash string          `json:"packageHash"`
}
type NovelProjectImportNotice struct {
	Code    string `json:"code"`
	Path    string `json:"path"`
	Message string `json:"message"`
}
type NovelProjectImportPreview struct {
	PackageHash   string                     `json:"packageHash"`
	FormatVersion int                        `json:"formatVersion"`
	ExportedAt    time.Time                  `json:"exportedAt"`
	ProjectName   string                     `json:"projectName"`
	Language      string                     `json:"language"`
	Counts        NovelProjectExportCounts   `json:"counts"`
	CanImport     bool                       `json:"canImport"`
	Issues        []NovelProjectImportNotice `json:"issues"`
	Warnings      []NovelProjectImportNotice `json:"warnings"`
}
type NovelProjectImportResult struct {
	ProjectID   string    `json:"projectId"`
	ProjectName string    `json:"projectName"`
	RequestID   string    `json:"requestId"`
	CreatedAt   time.Time `json:"createdAt"`
}

func novelImportError(status int, reason, message string) error {
	return &AppError{Status: status, Code: status, Reason: ErrorReason(reason), Message: message}
}
func novelImportTooLarge() error {
	return novelImportError(413, "novel_import_too_large", "项目资料包超过导入限制：每类最多 10,000 条，合计最多 50,000 条，JSON 最多 64 MiB。")
}
func novelImportRepositoryError(err error) error {
	if errors.Is(err, repository.ErrNovelImportProjectDeleted) {
		return novelImportError(410, "novel_import_project_deleted", "此请求导入的作品已经删除，请重新选择资料包开始新的导入。")
	}
	return err
}
func (s *Service) requireNovelImport(ctx context.Context, userID string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if strings.TrimSpace(userID) == "" {
		return BadAuthRequest("请先登录")
	}
	return s.RequireFeature(FeatureNovel)
}

func decodeNovelImport(raw json.RawMessage) (*NovelProjectExport, string, error) {
	if len(raw) > novelExportMaxBytes {
		return nil, "", novelImportTooLarge()
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	var data *NovelProjectExport
	if err := decoder.Decode(&data); err != nil || data == nil {
		return nil, "", novelImportError(400, "novel_import_invalid_package", "资料包不是有效的项目 JSON，或包含不支持的字段。")
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return nil, "", novelImportError(400, "novel_import_invalid_package", "资料包只能包含一个 JSON 对象。")
	}
	encoded, err := json.Marshal(data)
	if err != nil {
		return nil, "", err
	}
	if len(encoded) > novelExportMaxBytes {
		return nil, "", novelImportTooLarge()
	}
	collections := novelImportCollections(data)
	total := 0
	for _, collection := range collections {
		if collection.rows.Len() > novelExportCollectionLimit {
			return nil, "", novelImportTooLarge()
		}
		total += collection.rows.Len()
	}
	if total > novelExportTotalLimit {
		return nil, "", novelImportTooLarge()
	}
	return data, novelStoryContentHash(string(encoded)), nil
}
func (s *Service) PreviewNovelProjectImport(ctx context.Context, userID string, req NovelProjectImportPreviewRequest) (*NovelProjectImportPreview, error) {
	if err := s.requireNovelImport(ctx, userID); err != nil {
		return nil, err
	}
	data, hash, err := decodeNovelImport(req.Package)
	if err != nil {
		return nil, err
	}
	check := checkNovelImport(ctx, data, hash)
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return check.preview, nil
}
func novelImportResult(receipt *model.NovelProjectImportReceipt) *NovelProjectImportResult {
	return &NovelProjectImportResult{ProjectID: receipt.ProjectID, ProjectName: receipt.ProjectName, RequestID: receipt.RequestID, CreatedAt: receipt.CreatedAt}
}
func (s *Service) NovelProjectImportResult(ctx context.Context, userID, requestID string) (*NovelProjectImportResult, error) {
	if err := s.requireNovelImport(ctx, userID); err != nil {
		return nil, err
	}
	if !novelImportRequestIDValid(requestID) {
		return nil, BadAuthRequest("导入请求标识无效")
	}
	receipt, err := s.repo.WithContext(ctx).NovelProjectImportReceipt(userID, requestID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, novelImportError(404, "novel_import_not_found", "尚未找到已提交的导入结果，请使用原请求重试。")
	}
	if err != nil {
		return nil, novelImportRepositoryError(err)
	}
	return novelImportResult(receipt), nil
}
func novelImportRequestIDValid(id string) bool {
	return strings.TrimSpace(id) == id && id != "" && len(id) <= 128 && !strings.ContainsRune(id, 0)
}
func (s *Service) ImportNovelProject(ctx context.Context, userID string, req NovelProjectImportRequest) (*NovelProjectImportResult, error) {
	if err := s.requireNovelImport(ctx, userID); err != nil {
		return nil, err
	}
	name := strings.TrimSpace(req.Name)
	if !novelImportRequestIDValid(req.RequestID) || name == "" || utf8.RuneCountInString(name) > 160 || strings.ContainsRune(name, 0) {
		return nil, BadAuthRequest("请提供有效请求标识和 1 至 160 字的作品名")
	}
	data, hash, err := decodeNovelImport(req.Package)
	if err != nil {
		return nil, err
	}
	if req.PackageHash != hash {
		return nil, novelImportError(409, "novel_import_package_changed", "资料包已变化，请重新预检后导入。")
	}
	payloadHash := novelReferenceHash(struct {
		PackageHash string `json:"packageHash"`
		Name        string `json:"name"`
	}{hash, name})
	repo := s.repo.WithContext(ctx)
	receipt, err := repo.NovelProjectImportReceipt(userID, req.RequestID)
	if err == nil {
		if receipt.PayloadHash != payloadHash {
			return nil, novelImportError(409, "novel_import_request_conflict", "此导入请求已用于其他内容，请重新选择资料包。")
		}
		return novelImportResult(receipt), nil
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, novelImportRepositoryError(err)
	}
	check := checkNovelImport(ctx, data, hash)
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !check.preview.CanImport {
		return nil, &AppError{Status: 400, Code: 400, Reason: "novel_import_invalid_package", Message: "资料包校验未通过，请查看预检问题。", Details: map[string]any{"issues": check.preview.Issues}}
	}
	rows, err := remapNovelImport(ctx, data, check, userID, name)
	if err != nil {
		return nil, err
	}
	receipt = &model.NovelProjectImportReceipt{ID: newID(), UserID: userID, RequestID: req.RequestID, PayloadHash: payloadHash, ProjectID: rows.Project.ID, ProjectName: name, CreatedAt: time.Now().UTC()}
	receipt, err = repo.CreateNovelProjectImport(rows, receipt)
	if errors.Is(err, repository.ErrNovelImportRequestConflict) {
		return nil, novelImportError(409, "novel_import_request_conflict", "此导入请求已用于其他内容，请重新选择资料包。")
	}
	if err != nil {
		return nil, novelImportRepositoryError(err)
	}
	return novelImportResult(receipt), nil
}
