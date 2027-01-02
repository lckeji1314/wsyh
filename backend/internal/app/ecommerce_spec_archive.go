package app

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"io"
	"strconv"
	"strings"
)

type specEntryKey struct {
	resourceID string
	target     int
	detail     bool
}

type ecommerceSpecArchive struct {
	part             ecommerceSpecPart
	paths            map[specEntryKey]string
	stamps           []string
	zip              *zip.Writer
	manifest, checks [][]string
	reports          []ecommerceArchiveRow
}

func newSpecArchive(number int, output io.Writer) *ecommerceSpecArchive {
	a := &ecommerceSpecArchive{part: ecommerceSpecPart{Part: number}, paths: make(map[specEntryKey]string)}
	if output != nil {
		a.zip = zip.NewWriter(output)
		a.manifest = [][]string{{"商品", "商品货号", "SKU", "SKU编码", "语言", "平台", "用途", "来源版本", "文件路径", "来源检查状态", "来源视觉结论", "来源人工决定", "交付项"}}
		a.checks = [][]string{{"文件路径", "原图尺寸", "原图格式", "原图字节数", "原图含透明像素", "成品尺寸", "成品格式", "成品字节数", "成品含透明像素", "规格复验", "提示"}}
	}
	return a
}

func specLabel(v, fallback string, limit int) string {
	name := []rune(archiveComponent(v, fallback))
	return strings.TrimRight(string(name[:min(limit, len(name))]), " .")
}

func (s ecommerceSpecSource) specPath(order, target int, c ecommerceSpecCheck) string {
	folder := "原图"
	if target >= 0 {
		folder = fmt.Sprintf("%02d_%s", target+1, specLabel(c.Platform, "自定义", 22))
	}
	product := specLabel(s.ProductCode, "", 19)
	if product == "" {
		product = specLabel(s.Product, "商品", 13) + "_" + specLabel(firstNonEmpty(s.projectID, s.ResourceID), "无编号", 6)
	}
	sku := specLabel(firstNonEmpty(s.SKUCode, s.SKU), "通用", 16)
	kind := specLabel(c.Kind, "其他", 10)
	language := specLabel(s.Language, "未指定", 8)
	return fmt.Sprintf("%s/商品_%s/用途_%s/%s_%s_%s_%04d_%s.%s", folder, product, kind, product, sku, kind, order+1, language, c.Format)
}

func (a *ecommerceSpecArchive) write(name string, data []byte) error {
	w, err := a.zip.CreateHeader(&zip.FileHeader{Name: name, Method: zip.Store})
	if err != nil {
		return err
	}
	_, err = w.Write(data)
	return err
}

func (a *ecommerceSpecArchive) fits(key specEntryKey, n int) bool {
	return len(a.part.Entries) < 500 && (a.paths[key] != "" || a.part.Bytes+int64(n) <= 2<<30)
}

func (a *ecommerceSpecArchive) add(key specEntryKey, entry string, order int, src ecommerceSpecSource, c ecommerceSpecCheck, raw []byte, origin string) error {
	name := a.paths[key]
	if name == "" {
		name = src.specPath(order, key.target, c)
		a.paths[key] = name
		a.part.Files++
		a.part.Bytes += int64(len(raw))
		if a.zip != nil {
			if err := a.write(name, raw); err != nil {
				return err
			}
		}
	}
	// Both passes bind the exact source bytes and original approval, including reused placements.
	a.part.Entries = append(a.part.Entries, entry)
	a.stamps = append(a.stamps, creationHash([]any{origin, entry, name, c, sha256.Sum256(raw)}))
	if a.zip == nil {
		return nil
	}
	verdict := ""
	if src.Report != nil {
		verdict = src.Report.Verdict
	}
	a.manifest = append(a.manifest, []string{src.Product, src.ProductCode, src.SKU, src.SKUCode, src.Language, c.Platform, c.Kind, src.Version, name, src.Status, verdict, src.Decision, src.ItemID})
	status := "符合所选文件规格"
	if c.Warning != "" {
		status = "需人工核对"
	}
	if key.target < 0 {
		status = "保留来源文件"
	}
	a.checks = append(a.checks, []string{
		name, fmt.Sprintf("%d×%d", c.SourceWidth, c.SourceHeight), c.SourceFormat, strconv.FormatInt(c.SourceBytes, 10), strconv.FormatBool(c.SourceTransparent),
		fmt.Sprintf("%d×%d", c.Width, c.Height), c.Format, strconv.FormatInt(c.Bytes, 10), strconv.FormatBool(c.Transparent), status, c.Warning,
	})
	if len(a.reports) == 0 || a.reports[len(a.reports)-1].ItemID != src.ItemID {
		report := src.ecommerceArchiveRow
		report.Path = ""
		a.reports = append(a.reports, report)
	}
	if key.target < 0 {
		a.reports[len(a.reports)-1].Path = name
	}
	return nil
}

func (a *ecommerceSpecArchive) finish(requestKey string) (ecommerceSpecPart, error) {
	a.part.Version = creationHash([]any{requestKey, a.part.Part, a.stamps})
	if a.zip == nil {
		return a.part, nil
	}
	for _, sheet := range []struct {
		name string
		rows [][]string
	}{{"交付清单.csv", a.manifest}, {"规格检查报告.csv", a.checks}} {
		var data bytes.Buffer
		data.WriteString("\ufeff")
		out := csv.NewWriter(&data)
		out.UseCRLF = true
		for _, row := range sheet.rows {
			for i := range row {
				row[i] = archiveCSVCell(row[i])
			}
		}
		if err := out.WriteAll(sheet.rows); err != nil {
			return a.part, err
		}
		if err := a.write(sheet.name, data.Bytes()); err != nil {
			return a.part, err
		}
	}
	reports, err := json.Marshal(a.reports)
	if err != nil {
		return a.part, err
	}
	if err := a.write("质检报告.json", reports); err != nil {
		return a.part, err
	}
	return a.part, a.zip.Close()
}
