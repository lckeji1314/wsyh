package app

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"path"
	"strings"
	"time"
	"unicode/utf8"

	"yingce/backend/internal/assettable"
	"yingce/backend/internal/imagelimit"
	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
)

const DramaSpreadsheetMaxBytes = 50 << 20

type DramaSpreadsheetImportOptions struct {
	PreviewDigest   string `json:"previewDigest"`
	DryRun          bool   `json:"dryRun"`
	ReplaceExisting bool   `json:"replaceExisting"`
}

type DramaSpreadsheetImportRow struct {
	Key       string   `json:"key"`
	Sheet     string   `json:"sheet"`
	Row       int      `json:"row"`
	Name      string   `json:"name"`
	Kind      string   `json:"kind"`
	State     string   `json:"state"`
	Aliases   []string `json:"aliases,omitempty"`
	ImageName string   `json:"imageName,omitempty"`
	Action    string   `json:"action"` // create | update | skip | error
	CastID    string   `json:"castId,omitempty"`
	Errors    []string `json:"errors,omitempty"`
}

type DramaSpreadsheetImportResult struct {
	PreviewDigest string                      `json:"previewDigest"`
	DryRun        bool                        `json:"dryRun"`
	TotalRows     int                         `json:"totalRows"`
	ValidRows     int                         `json:"validRows"`
	ErrorRows     int                         `json:"errorRows"`
	Imported      int                         `json:"imported"`
	Updated       int                         `json:"updated"`
	Skipped       int                         `json:"skipped"`
	Warnings      []string                    `json:"warnings,omitempty"`
	Rows          []DramaSpreadsheetImportRow `json:"rows"`
}

func dramaCastKindFromAssetTable(category string) string {
	switch category {
	case "character":
		return "character"
	case "environment":
		return "scene"
	case "prop":
		return "prop"
	default:
		return ""
	}
}

func dramaCastLookupKey(kind, name string) string {
	key := production.NormalizeName(name)
	if key == "" {
		return ""
	}
	return strings.ToLower(strings.TrimSpace(kind)) + "::" + key
}

// ImportDramaCastSpreadsheet 解析带图 .xlsx 资产表格并预览或写入短剧设定（角色/场景/道具）。
// 写路径遇到单行校验不通过时记录行级错误并跳过；资源落盘或数据库写入失败时立即返回明确错误。
func (s *Service) ImportDramaCastSpreadsheet(userID, projectID string, reader io.ReaderAt, size int64, opts DramaSpreadsheetImportOptions) (DramaSpreadsheetImportResult, error) {
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return DramaSpreadsheetImportResult{}, err
	}
	if size <= 0 || size > DramaSpreadsheetMaxBytes {
		return DramaSpreadsheetImportResult{}, BadAuthRequest("资产表格大小须在 1 字节至 50 MB 之间")
	}
	zipReader, err := zip.NewReader(reader, size)
	if err != nil {
		return DramaSpreadsheetImportResult{}, BadAuthRequest("无法读取 .xlsx 文件，请确认是标准 Excel 表格")
	}
	workbook, err := assettable.Parse(zipReader)
	if err != nil {
		return DramaSpreadsheetImportResult{}, BadAuthRequest(err.Error())
	}
	existingCasts, err := s.repo.DramaCasts(project.ID)
	if err != nil {
		return DramaSpreadsheetImportResult{}, err
	}
	existingByKey := make(map[string]model.DramaCast, len(existingCasts))
	ambiguous := map[string]bool{}
	for _, cast := range existingCasts {
		if cast.ParentID == "" {
			key := dramaCastLookupKey(cast.Kind, cast.Name)
			if _, found := existingByKey[key]; found {
				ambiguous[key] = true
			}
			existingByKey[key] = cast
		}
	}

	result := DramaSpreadsheetImportResult{
		DryRun:    opts.DryRun,
		TotalRows: len(workbook.Rows),
		Warnings:  workbook.Warnings,
		Rows:      make([]DramaSpreadsheetImportRow, 0, len(workbook.Rows)),
	}
	seenInSheet := make(map[string]bool, len(workbook.Rows))
	inspected := map[string]string{}
	busy, err := busyDramaCastIDs(s.repo, project.ID)
	if err != nil {
		return DramaSpreadsheetImportResult{}, err
	}

	for _, row := range workbook.Rows {
		kind := dramaCastKindFromAssetTable(row.Category)
		name := strings.TrimSpace(row.Name)
		state := strings.TrimSpace(row.State)
		rowErrors := append([]string(nil), row.Errors...)
		if utf8.RuneCountInString(name) > 60 {
			rowErrors = append(rowErrors, "名称最多 60 字")
		}
		if utf8.RuneCountInString(state) > 1000 {
			rowErrors = append(rowErrors, "形态描述最多 1000 字")
		}
		lookupKey := dramaCastLookupKey(kind, name)
		if lookupKey == "" {
			rowErrors = append(rowErrors, "名称不能仅包含空白或标点")
		} else if kind != "" {
			if seenInSheet[lookupKey] {
				rowErrors = append(rowErrors, "表格内存在重复的同名同类型设定")
			}
			seenInSheet[lookupKey] = true
		}

		existing, exists := existingByKey[lookupKey]
		if exists && opts.ReplaceExisting {
			if ambiguous[lookupKey] {
				rowErrors = append(rowErrors, "作品中有多条同名同类型设定，无法确定要替换的图片")
			} else if busy[existing.ID] || existing.ImageStatus == model.DramaMediaRunning || existing.ImageStatus == model.DramaMediaQueued {
				rowErrors = append(rowErrors, "设定正在生成，请完成后再导入")
			}
		}
		if len(row.Images) != 1 && len(rowErrors) == 0 {
			rowErrors = append(rowErrors, "每行须在图片列嵌入一张图片")
		}
		if len(rowErrors) == 0 {
			entry := row.Images[0].Entry
			problem, checked := inspected[entry]
			if !checked {
				if _, err := spreadsheetImage(zipReader, entry); err != nil {
					problem = "图片内容无效或无法完整解码"
					if errors.Is(err, imagelimit.ErrTooManyPixels) {
						problem = "图片像素数超过解码上限"
					}
				}
				inspected[entry] = problem
			}
			if problem != "" {
				rowErrors = append(rowErrors, problem)
			}
		}
		item := DramaSpreadsheetImportRow{
			Key:     row.Key,
			Sheet:   row.Sheet,
			Row:     row.Row,
			Name:    name,
			Kind:    kind,
			State:   state,
			Aliases: row.Aliases,
			Errors:  rowErrors,
		}
		if len(row.Images) > 0 {
			item.ImageName = path.Base(row.Images[0].Entry)
		}
		if len(rowErrors) > 0 || kind == "" {
			item.Action = "error"
			result.ErrorRows++
			result.Rows = append(result.Rows, item)
			continue
		}
		result.ValidRows++
		switch {
		case exists && !opts.ReplaceExisting:
			item.Action = "skip"
			item.CastID = existing.ID
			result.Skipped++
		case exists:
			item.Action = "update"
			item.CastID = existing.ID
		default:
			item.Action = "create"
		}
		result.Rows = append(result.Rows, item)
	}

	hash := sha256.New()
	if n, err := io.Copy(hash, io.NewSectionReader(reader, 0, size)); err != nil || n != size {
		return DramaSpreadsheetImportResult{}, BadAuthRequest("读取资产表格失败")
	}
	fileHash := fmt.Sprintf("%x", hash.Sum(nil))
	result.PreviewDigest, err = spreadsheetSnapshot(fileHash, userID, project.ID, opts.ReplaceExisting, existingCasts, result.Rows)
	if err != nil {
		return DramaSpreadsheetImportResult{}, err
	}
	if opts.DryRun {
		return result, nil
	}
	if opts.PreviewDigest != result.PreviewDigest {
		return DramaSpreadsheetImportResult{}, dramaCastImportConflict("表格或作品设定已变化，请重新预览")
	}
	if err := s.applySpreadsheet(userID, project.ID, fileHash, opts.ReplaceExisting, zipReader, workbook, &result); err != nil {
		return DramaSpreadsheetImportResult{}, err
	}
	return result, nil
}

func spreadsheetSnapshot(fileHash, userID, projectID string, replace bool, target []model.DramaCast, rows []DramaSpreadsheetImportRow) (string, error) {
	keys := make(map[string]bool, len(rows))
	for _, row := range rows {
		keys[dramaCastLookupKey(row.Kind, row.Name)] = true
	}
	versions := map[string]model.DramaCast{}
	for _, cast := range target {
		if cast.ParentID == "" && keys[dramaCastLookupKey(cast.Kind, cast.Name)] {
			versions[cast.ID] = cast
		}
	}
	data, err := json.Marshal([]any{fileHash, userID, projectID, replace, versions, rows})
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%x", sha256.Sum256(data)), nil
}

func spreadsheetImage(reader *zip.Reader, entry string) ([]byte, error) {
	body, size, err := assettable.OpenImage(reader, entry)
	if err != nil {
		return nil, err
	}
	defer body.Close()
	data, err := io.ReadAll(io.LimitReader(body, assettable.MaxImageBytes+1))
	if err != nil || size <= 0 || int64(len(data)) != size || size > assettable.MaxImageBytes {
		return nil, BadAuthRequest("图片为空、损坏或超过 20 MB")
	}
	mimeType, err := detectUploadedMimeType(bytes.NewReader(data))
	if err != nil || uploadedResourceKind(mimeType) != "image" {
		return nil, BadAuthRequest("嵌入内容不是可用图片")
	}
	if _, _, err := imagelimit.DecodeLimited(bytes.NewReader(data), assettable.MaxImageBytes, imagelimit.MaxPixels); err != nil {
		return nil, err
	}
	return data, nil
}

// 先通过常规上传通道检查容量并保存图片，再在同一事务中写入设定及版本。
// 上传和对象存储操作不占用作品调度锁。失败时只回收本批经复查未被引用的资源。
func (s *Service) applySpreadsheet(userID, projectID, fileHash string, replace bool, reader *zip.Reader, workbook assettable.Workbook, result *DramaSpreadsheetImportResult) (err error) {
	resources := map[string]string{}
	var staged []model.Resource
	defer func() {
		if err != nil && len(staged) > 0 {
			if cleanupErr := s.cleanupDetachedUserResources(userID, staged); cleanupErr != nil {
				slog.Warn("spreadsheet import cleanup pending", "count", len(staged))
			}
		}
	}()
	for i, item := range result.Rows {
		if item.Action != "create" && item.Action != "update" {
			continue
		}
		entry := workbook.Rows[i].Images[0].Entry
		if resources[entry] != "" {
			continue
		}
		data, err := spreadsheetImage(reader, entry)
		if err != nil {
			return BadAuthRequest("图片读取失败，请重新预览")
		}
		resource, err := s.UploadResourceFile(userID, item.ImageName, int64(len(data)), "image", 0, 0, 0, bytes.NewReader(data))
		if err != nil {
			return err
		}
		staged = append(staged, *resource)
		resources[entry] = resource.ID
	}
	if len(staged) == 0 {
		return nil
	}
	release, err := s.lockDramaSchedule(projectID)
	if err != nil {
		return err
	}
	defer release()
	return s.repo.Transaction(func(repo *repository.Repository) error {
		if err := repo.LockDramaCastImportTarget(userID, projectID); err != nil {
			return dramaLookupError(err)
		}
		production, err := repo.DramaProduction(projectID)
		if err != nil {
			return dramaLookupError(err)
		}
		if production.UserID != userID {
			return Forbidden("无权导入此作品")
		}
		target, err := repo.DramaCastsForUpdate(projectID)
		if err != nil {
			return err
		}
		current, err := spreadsheetSnapshot(fileHash, userID, projectID, replace, target, result.Rows)
		if err != nil {
			return err
		}
		if current != result.PreviewDigest {
			return dramaCastImportConflict("作品设定已变化，请重新预览")
		}
		busy, err := busyDramaCastIDs(repo, projectID)
		if err != nil {
			return err
		}
		positions := 0
		byID := map[string]model.DramaCast{}
		for _, cast := range target {
			if cast.ParentID == "" {
				positions = max(positions, cast.Position+1)
				byID[cast.ID] = cast
			}
		}
		for i := range result.Rows {
			item := &result.Rows[i]
			if item.Action != "create" && item.Action != "update" {
				continue
			}
			resourceID := resources[workbook.Rows[i].Images[0].Entry]
			if resourceID == "" {
				return BadAuthRequest("图片未就绪，请重新预览")
			}
			cast := model.DramaCast{ProjectID: projectID, Kind: item.Kind, Name: item.Name, Appearance: item.State, ImageResourceID: resourceID, ImageStatus: model.DramaMediaReady, Locked: true}
			if err := validateDramaImportMedia(repo, userID, cast); err != nil {
				return err
			}
			aliases, err := json.Marshal(item.Aliases)
			if err != nil {
				return err
			}
			cast.AliasesJSON = string(aliases)
			now := time.Now()
			if item.Action == "create" {
				cast.ID, cast.Position, cast.Revision, cast.ImageVersion = newID(), positions, 1, 1
				cast.CreatedAt, cast.UpdatedAt = now, now
				positions++
				if err := repo.CreateDramaCasts([]model.DramaCast{cast}); err != nil {
					return err
				}
				item.CastID = cast.ID
				result.Imported++
			} else {
				old, found := byID[item.CastID]
				if !replace || !found || busy[old.ID] || old.ImageStatus == model.DramaMediaRunning || old.ImageStatus == model.DramaMediaQueued {
					return dramaCastImportConflict("目标设定已变化或正在生成，请重新预览")
				}
				if err := repo.PreserveDramaCastImage(old); err != nil {
					return err
				}
				fields := map[string]any{
					"appearance": item.State, "aliases_json": cast.AliasesJSON, "locked": true,
					"image_resource_id": resourceID, "image_status": model.DramaMediaReady, "image_version": old.ImageVersion + 1,
				}
				if err := repo.UpdateDramaCastFields(old.ID, fields); err != nil {
					return err
				}
				result.Updated++
			}
			if err := repo.CreateDramaTake(&model.DramaTake{ID: newID(), ProjectID: projectID, OwnerID: item.CastID,
				Kind: "cast", ResourceID: resourceID, Prompt: dramaTakeUploadPrompt, CreatedAt: now}); err != nil {
				return err
			}
		}
		return nil
	})
}
