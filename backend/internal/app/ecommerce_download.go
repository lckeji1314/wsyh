package app

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"path/filepath"
	"slices"
	"strings"
	"unicode"

	"yingce/backend/internal/model"
)

type ecommerceDownloadFile struct {
	id     string
	name   string
	inline []byte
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
		if file.inline != nil {
			if _, err = entry.Write(file.inline); err != nil {
				return err
			}
			continue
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

// Each volume is an independent, side-effect-free preview. The posted selection is
// reconstructed from owned batch rows and revalidated before streaming any bytes.
type EcommerceBatchArchiveRequest struct {
	ItemIDs      []string `json:"itemIds,omitempty"`
	ApprovedOnly bool     `json:"approvedOnly,omitempty"`
}

type EcommerceBatchArchivePart struct {
	Part    int      `json:"part"`
	ItemIDs []string `json:"itemIds"`
	Files   int      `json:"files"`
	Bytes   int64    `json:"bytes"`
	Version string   `json:"version"`
}

type ecommerceArchiveOmission struct {
	ItemID string `json:"itemId"`
	Name   string `json:"name"`
	Reason string `json:"reason"`
}

type EcommerceBatchArchivePreview struct {
	Parts   []EcommerceBatchArchivePart `json:"parts"`
	Skipped []ecommerceArchiveOmission  `json:"skipped"`
}

type ecommerceArchiveRow struct {
	ItemID            string                  `json:"itemId"`
	Product           string                  `json:"product"`
	SKU               string                  `json:"sku"`
	Language          string                  `json:"language"`
	Group             string                  `json:"group"`
	Version           string                  `json:"version"`
	Path              string                  `json:"path"`
	ResourceID        string                  `json:"resourceId"`
	SourceTaskID      string                  `json:"sourceTaskId"`
	DeliverableID     string                  `json:"deliverableId,omitempty"`
	RoundID           string                  `json:"roundId"`
	ImageID           string                  `json:"imageId"`
	SelectionRevision int64                   `json:"selectionRevision"`
	DecisionRevision  int64                   `json:"decisionRevision"`
	ReviewID          string                  `json:"reviewId,omitempty"`
	Status            string                  `json:"status"`
	Report            *EcommerceQualityReport `json:"report,omitempty"`
	Decision          string                  `json:"decision"`
	Note              string                  `json:"note,omitempty"`
	size              int64
	projectID         string
	skuID             string
}

func archiveComponent(s, fallback string) string {
	// Use a bounded component even on Windows; callers prefix directory/file
	// names with a label or ordinal to avoid special device names.
	name := strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) || strings.ContainsRune("/\\:*?\"<>|", r) {
			return '_'
		}
		return r
	}, s)
	runes := []rune(name)
	name = strings.TrimSpace(strings.Trim(string(runes[:min(30, len(runes))]), " ."))
	if name == "" || name == "." || name == ".." {
		return fallback
	}
	return name
}

func archiveCSVCell(value string) string {
	if trimmed := strings.TrimSpace(value); trimmed != "" && strings.ContainsAny(trimmed[:1], "=+-@") {
		return "'" + value
	}
	return value
}

func archivePath(item model.EcommerceBatchItem, version, extension string) string {
	folder := map[string]string{"main": "01_商品主图", "set": "02_产品套图", "detail": "03_商品详情页"}[item.GroupID]
	if folder == "" {
		folder = "04_其他作品"
	}
	return fmt.Sprintf("商品_%s/SKU_%s/语言_%s/%s/%04d_%s_%s%s",
		archiveComponent(item.ProjectName, "未命名"), archiveComponent(firstNonEmpty(item.SkuName, item.SkuID), "通用"),
		archiveComponent(item.Language, "未指定"), folder, item.Ordinal+1, archiveComponent(item.ImageName, "作品"), version, extension)
}

func (s *Service) PreviewEcommerceBatchArchive(ctx context.Context, userID, batchID string, req EcommerceBatchArchiveRequest) (*EcommerceBatchArchivePreview, error) {
	plan, _, err := s.planEcommerceArchive(ctx, userID, batchID, req, 0)
	return plan, err
}

func (s *Service) PrepareEcommerceBatchArchive(ctx context.Context, userID, batchID string, req EcommerceBatchArchiveRequest, part int, version string) ([]ecommerceDownloadFile, string, error) {
	if part < 1 || part > 3000 || len(version) != 64 || len(req.ItemIDs) == 0 || len(req.ItemIDs) > 500 {
		return nil, "", BadAuthRequest("请重新核对交付分卷")
	}
	plan, rows, err := s.planEcommerceArchive(ctx, userID, batchID, req, part)
	if err != nil {
		return nil, "", err
	}
	if len(plan.Parts) != 1 || len(plan.Skipped) > 0 || plan.Parts[0].Version != version {
		return nil, "", creationConflict("成品或质检确认已变化，请重新核对交付清单")
	}
	files, err := archiveEntries(rows)
	return files, fmt.Sprintf("电商交付_%03d.zip", part), err
}

func (s *Service) planEcommerceArchive(ctx context.Context, userID, batchID string, req EcommerceBatchArchiveRequest, requestedPart int) (*EcommerceBatchArchivePreview, []ecommerceArchiveRow, error) {
	batch, err := s.EcommerceBatch(userID, batchID)
	if err != nil {
		return nil, nil, err
	}
	if req.ItemIDs != nil && (len(req.ItemIDs) == 0 || len(req.ItemIDs) > len(batch.Items)) {
		return nil, nil, BadAuthRequest("请检查所选交付项")
	}
	selected := make(map[string]bool, len(req.ItemIDs))
	for _, id := range req.ItemIDs {
		if id == "" || selected[id] {
			return nil, nil, BadAuthRequest("交付项为空或重复")
		}
		selected[id] = true
	}
	var items []model.EcommerceBatchItem
	var tasks []string
	for _, item := range batch.Items {
		if req.ItemIDs != nil && !selected[item.ID] {
			continue
		}
		items = append(items, item)
		if item.Status == "succeeded" && item.TaskID != "" && item.ResourceID != "" {
			tasks = append(tasks, item.TaskID)
		}
	}
	if req.ItemIDs != nil && len(items) != len(selected) {
		return nil, nil, NotFound("所选交付项已不存在")
	}
	sources, reviews, err := s.repo.EcommerceArchiveInputs(ctx, userID, batchID, tasks)
	if err != nil {
		return nil, nil, err
	}
	adopted, err := s.ecommerceBatchDeliverables(userID, items)
	if err != nil {
		return nil, nil, err
	}
	ids := make([]string, 0, len(tasks))
	for _, item := range items {
		if d := adopted[item.ID]; d.ID != "" {
			ids = append(ids, d.ResourceID)
		} else if src := sources[item.TaskID]; src != "" {
			ids = append(ids, src)
		}
	}
	resources := make(map[string]*model.Resource, len(ids))
	for chunk := range slices.Chunk(ids, 500) {
		part, err := s.repo.EcommerceDownloadResources(userID, chunk)
		if err != nil {
			return nil, nil, err
		}
		maps.Copy(resources, part)
	}
	plan := &EcommerceBatchArchivePreview{Parts: []EcommerceBatchArchivePart{}, Skipped: []ecommerceArchiveOmission{}}
	var rows []ecommerceArchiveRow
	for _, item := range items {
		if err := ctx.Err(); err != nil {
			return nil, nil, err
		}
		row, reason := s.ecommerceArchiveItem(userID, item, sources[item.TaskID], adopted[item.ID], resources, reviews[item.TaskID], req.ApprovedOnly)
		if reason != "" {
			plan.Skipped = append(plan.Skipped, ecommerceArchiveOmission{item.ID, item.ProjectName + " · " + item.ImageName, reason})
			continue
		}
		rows = append(rows, row)
	}
	plan.Parts, err = archiveParts(batchID, req.ApprovedOnly, rows, max(1, requestedPart))
	return plan, rows, err
}

func (s *Service) ecommerceArchiveItem(userID string, item model.EcommerceBatchItem, source string, d model.EcommerceDeliverable, resources map[string]*model.Resource, reviews []model.EcommerceQualityReview, approvedOnly bool) (ecommerceArchiveRow, string) {
	var row ecommerceArchiveRow
	if item.Status != "succeeded" {
		return row, "尚未生成成功"
	}
	if item.UserID != userID || item.ProjectID == "" || item.TaskID == "" || source == "" || source != item.ResourceID {
		return row, "项目或任务原图不可用"
	}
	// Batch outputs are single images. Each placement has its own selection, even
	// if another round reuses the same task. Legacy archived round IDs can be
	// remapped by ecommerceBatchDeliverables, but may never change the slot.
	if d.OutputIndex != 0 || d.ImageID != "" && d.ImageID != item.ImageID {
		return row, "成品与本批次图位不匹配"
	}
	roundID := firstNonEmpty(d.RoundID, item.RoundID)
	id, version := source, "原图_v01"
	if d.ID != "" {
		if d.UserID != userID || d.ProjectID != item.ProjectID || d.SourceResourceID != source || d.TaskID != item.TaskID || !d.Adopted {
			return row, "成品与生成版本不匹配"
		}
		id, version = d.ResourceID, fmt.Sprintf("成品_v%02d", d.Version)
	} else if item.LayoutMode == "precise" {
		return row, "待完成精确排版并采用成品"
	}
	file := resources[id]
	if file == nil || file.Kind != "image" || file.Status != model.ResourceStatusReady || file.Size <= 0 || file.Size > 2<<30 {
		return row, "文件不存在或超出单卷容量"
	}
	ext := map[string]string{"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp"}[strings.ToLower(file.MimeType)]
	if ext == "" {
		return row, "文件格式不可交付"
	}
	row = ecommerceArchiveRow{ItemID: item.ID, Product: item.ProjectName, SKU: firstNonEmpty(item.SkuName, item.SkuID), Language: item.Language, Group: item.GroupID,
		projectID: item.ProjectID, skuID: item.SkuID,
		RoundID: roundID, ImageID: item.ImageID, SelectionRevision: d.SelectionRevision,
		Version: version, Path: archivePath(item, version, ext), ResourceID: id, SourceTaskID: item.TaskID, DeliverableID: d.ID, Status: "idle", Decision: "pending", size: file.Size}
	// The newest matching report takes precedence. Never promote an old approval
	// when the current reference set, SKU, materialized file or evidence changed.
	// An old round can have a newer decision with the same mode and task ID.
	// Preserve review ordering by matching the actual report ID, not just its mode.
	latest := make(map[string]*EcommerceQualityView, 2)
	for _, candidate := range reviews {
		if candidate.ProjectID != item.ProjectID || candidate.ImageID != item.ImageID || candidate.DeliverableID != d.ID {
			continue
		}
		view := latest[candidate.Mode]
		if view == nil {
			var err error
			view, err = s.EcommerceQualityStatus(userID, item.ProjectID, EcommerceQualityRequest{
				ImageID: item.ImageID, RoundID: roundID, TaskID: item.TaskID, Mode: candidate.Mode,
				DeliverableID: d.ID, SelectionRevision: &d.SelectionRevision, SourceResourceID: source,
			})
			if err != nil || view == nil {
				row.Status = "unavailable"
				break
			}
			latest[candidate.Mode] = view
		}
		if view.ReviewID == "" || view.ReviewID != candidate.ID {
			continue
		}
		row.DecisionRevision = view.DecisionRevision
		row.ReviewID, row.Status, row.Report, row.Note = view.ReviewID, view.Status, view.Report, view.Note
		if view.Decision != "" {
			row.Decision = view.Decision
		}
		break
	}
	if approvedOnly && (row.Decision != "approved" || (row.Status != "succeeded" && row.Status != "unavailable") || row.Report == nil) {
		return row, "当前成品未获人工确认"
	}
	return row, ""
}

// One manifest row per requested item, one stored file per resource within each volume.
func archiveParts(batchID string, approvedOnly bool, rows []ecommerceArchiveRow, first int) ([]EcommerceBatchArchivePart, error) {
	parts := []EcommerceBatchArchivePart{}
	for len(rows) > 0 {
		part := EcommerceBatchArchivePart{Part: first + len(parts)}
		seen := map[string]string{}
		for i := range rows {
			row := &rows[i]
			path, reused := seen[row.ResourceID]
			if i >= 500 || (!reused && part.Bytes+row.size > 2<<30) {
				break
			}
			if reused {
				row.Path = path
			} else {
				seen[row.ResourceID] = row.Path
				part.Bytes += row.size
				part.Files++
			}
			part.ItemIDs = append(part.ItemIDs, row.ItemID)
		}
		n := len(part.ItemIDs)
		if n == 0 {
			return nil, BadAuthRequest("文件超过单卷上限")
		}
		h := sha256.New()
		fmt.Fprintf(h, "%s/%t/%d/%d/", batchID, approvedOnly, part.Part, part.Bytes)
		if err := json.NewEncoder(h).Encode(rows[:n]); err != nil {
			return nil, err
		}
		part.Version = fmt.Sprintf("%x", h.Sum(nil))
		parts = append(parts, part)
		rows = rows[n:]
	}
	return parts, nil
}

func archiveEntries(rows []ecommerceArchiveRow) ([]ecommerceDownloadFile, error) {
	files := make([]ecommerceDownloadFile, 0, len(rows)+2)
	seen := make(map[string]bool, len(rows))
	var manifest bytes.Buffer
	manifest.WriteString("\ufeff")
	csvOut := csv.NewWriter(&manifest)
	csvOut.UseCRLF = true
	if err := csvOut.Write([]string{"商品", "SKU", "语言", "用途", "版本", "文件路径", "检查状态", "视觉结论", "人工决定", "交付项"}); err != nil {
		return nil, err
	}
	for _, r := range rows {
		if !seen[r.ResourceID] {
			files = append(files, ecommerceDownloadFile{id: r.ResourceID, name: r.Path})
			seen[r.ResourceID] = true
		}
		verdict := ""
		if r.Report != nil {
			verdict = r.Report.Verdict
		}
		values := []string{r.Product, r.SKU, r.Language, r.Group, r.Version, r.Path, r.Status, verdict, r.Decision, r.ItemID}
		for i, v := range values {
			values[i] = archiveCSVCell(v)
		}
		if err := csvOut.Write(values); err != nil {
			return nil, err
		}
	}
	csvOut.Flush()
	if err := csvOut.Error(); err != nil {
		return nil, err
	}
	reports, err := json.Marshal(rows)
	if err != nil {
		return nil, err
	}
	files = append(files, ecommerceDownloadFile{name: "交付清单.csv", inline: manifest.Bytes()}, ecommerceDownloadFile{name: "质检报告.json", inline: reports})
	return files, nil
}
