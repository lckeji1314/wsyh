package app

import (
	"archive/zip"
	"bytes"
	"encoding/binary"
	"hash/crc32"
	"image"
	"image/color"
	"image/png"
	"strings"
	"testing"

	"yingce/backend/internal/model"
)

func buildMinimalDramaSpreadsheet(t *testing.T) []byte {
	t.Helper()
	return buildDramaSpreadsheetFixture(t, nil)
}

func buildDramaSpreadsheetFixture(t *testing.T, edit func(map[string][]byte)) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 16, 16))
	img.Set(0, 0, color.RGBA{R: 200, G: 80, B: 60, A: 255})
	var pngBuf bytes.Buffer
	if err := png.Encode(&pngBuf, img); err != nil {
		t.Fatal(err)
	}
	var zipBuf bytes.Buffer
	zw := zip.NewWriter(&zipBuf)
	entries := map[string][]byte{
		"xl/workbook.xml":            []byte(`<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="角色资产" sheetId="1" r:id="rId1"/></sheets></workbook>`),
		"xl/_rels/workbook.xml.rels": []byte(`<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`),
		"xl/worksheets/sheet1.xml": []byte(`<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheetData>
			<row r="1"><c r="A1" t="inlineStr"><is><t>名称</t></is></c><c r="B1" t="inlineStr"><is><t>类型</t></is></c><c r="C1" t="inlineStr"><is><t>形态</t></is></c><c r="D1" t="inlineStr"><is><t>别名</t></is></c><c r="E1" t="inlineStr"><is><t>图片</t></is></c></row>
			<row r="2"><c r="A2" t="inlineStr"><is><t>阿宁</t></is></c><c r="B2" t="inlineStr"><is><t>角色</t></is></c><c r="C2" t="inlineStr"><is><t>风衣侦探</t></is></c><c r="D2" t="inlineStr"><is><t>宁姐</t></is></c><c r="E2"/></row>
			<row r="3"><c r="A3" t="inlineStr"><is><t>雨巷酒馆</t></is></c><c r="B3" t="inlineStr"><is><t>场景</t></is></c><c r="C3" t="inlineStr"><is><t>昏黄霓虹招牌</t></is></c><c r="D3" t="inlineStr"><is><t></t></is></c><c r="E3"/></row>
		</sheetData><drawing r:id="rIdDraw"/></worksheet>`),
		"xl/worksheets/_rels/sheet1.xml.rels": []byte(`<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdDraw" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/></Relationships>`),
		"xl/drawings/drawing1.xml": []byte(`<?xml version="1.0"?><xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
			<xdr:twoCellAnchor><xdr:from><xdr:col>4</xdr:col><xdr:row>1</xdr:row></xdr:from><xdr:pic><xdr:blipFill><a:blip r:embed="rIdImg1"/></xdr:blipFill></xdr:pic></xdr:twoCellAnchor>
			<xdr:twoCellAnchor><xdr:from><xdr:col>4</xdr:col><xdr:row>2</xdr:row></xdr:from><xdr:pic><xdr:blipFill><a:blip r:embed="rIdImg2"/></xdr:blipFill></xdr:pic></xdr:twoCellAnchor>
		</xdr:wsDr>`),
		"xl/drawings/_rels/drawing1.xml.rels": []byte(`<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
			<Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/aning.png"/>
			<Relationship Id="rIdImg2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/alley.png"/>
		</Relationships>`),
		"xl/media/aning.png": pngBuf.Bytes(),
		"xl/media/alley.png": pngBuf.Bytes(),
	}
	if edit != nil {
		edit(entries)
	}
	for name, data := range entries {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return zipBuf.Bytes()
}

func TestImportDramaCastSpreadsheetPreviewImportAndOwnership(t *testing.T) {
	svc, _ := newDramaTestService(t)
	svc.dataDir = t.TempDir()
	projectID := newDramaMaterialProject(t, svc, "短剧表格测试")
	const ownerID = "usr-drama"
	const otherID = "usr-sheet-other"
	raw := buildMinimalDramaSpreadsheet(t)
	plan := func(replace bool) DramaSpreadsheetImportOptions {
		t.Helper()
		opts := DramaSpreadsheetImportOptions{DryRun: true, ReplaceExisting: replace}
		items, err := svc.ImportDramaCastSpreadsheet(ownerID, projectID, bytes.NewReader(raw), int64(len(raw)), opts)
		if err != nil || len(items.PreviewDigest) != 64 {
			t.Fatalf("failed to preview spreadsheet: %v", err)
		}
		return DramaSpreadsheetImportOptions{PreviewDigest: items.PreviewDigest, ReplaceExisting: replace}
	}

	// Non-owner must be rejected.
	if _, err := svc.ImportDramaCastSpreadsheet(otherID, projectID, bytes.NewReader(raw), int64(len(raw)), DramaSpreadsheetImportOptions{DryRun: true}); err == nil {
		t.Fatal("expected non-owner import to fail")
	}

	// Dry-run previews 2 rows without writing casts.
	preview, err := svc.ImportDramaCastSpreadsheet(ownerID, projectID, bytes.NewReader(raw), int64(len(raw)), DramaSpreadsheetImportOptions{DryRun: true})
	if err != nil {
		t.Fatalf("dry-run failed: %v", err)
	}
	if preview.TotalRows != 2 || preview.ValidRows != 2 || preview.ErrorRows != 0 || preview.Imported != 0 {
		t.Fatalf("preview = %+v", preview)
	}
	casts, err := svc.repo.DramaCasts(projectID)
	if err != nil || len(casts) != 0 {
		t.Fatalf("dry-run should not write casts, got %d (%v)", len(casts), err)
	}

	if _, err := svc.ImportDramaCastSpreadsheet(ownerID, projectID, bytes.NewReader(raw), int64(len(raw)), DramaSpreadsheetImportOptions{}); err == nil {
		t.Fatal("import without preview was accepted")
	}

	// Real import creates 2 casts with uploaded images.
	imported, err := svc.ImportDramaCastSpreadsheet(ownerID, projectID, bytes.NewReader(raw), int64(len(raw)), DramaSpreadsheetImportOptions{PreviewDigest: preview.PreviewDigest})
	if err != nil {
		t.Fatalf("import failed: %v", err)
	}
	if imported.Imported != 2 || imported.Updated != 0 || imported.Skipped != 0 {
		t.Fatalf("imported = %+v", imported)
	}
	casts, err = svc.repo.DramaCasts(projectID)
	if err != nil || len(casts) != 2 {
		t.Fatalf("casts after import = %d (%v)", len(casts), err)
	}
	for _, c := range casts {
		if c.ImageResourceID == "" || c.ImageStatus != model.DramaMediaReady || !c.Locked {
			t.Fatalf("expected locked ready image on imported cast, got %+v", c)
		}
	}

	// Re-import without replace skips existing; with replace updates them.
	skipped, err := svc.ImportDramaCastSpreadsheet(ownerID, projectID, bytes.NewReader(raw), int64(len(raw)), plan(false))
	if err != nil || skipped.Skipped != 2 || skipped.Imported != 0 {
		t.Fatalf("re-import skip = %+v err=%v", skipped, err)
	}
	stale := plan(true)
	if err := svc.repo.UpdateDramaCastFields(casts[0].ID, map[string]any{"appearance": "预览后的手动修改"}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ImportDramaCastSpreadsheet(ownerID, projectID, bytes.NewReader(raw), int64(len(raw)), stale); err == nil {
		t.Fatal("outdated preview replaced a changed cast")
	}
	replaced, err := svc.ImportDramaCastSpreadsheet(ownerID, projectID, bytes.NewReader(raw), int64(len(raw)), plan(true))
	if err != nil || replaced.Updated != 2 || replaced.Imported != 0 {
		t.Fatalf("re-import replace = %+v err=%v", replaced, err)
	}
	for _, old := range casts {
		updated, err := svc.repo.DramaCast(projectID, old.ID)
		if err != nil || updated.ImageVersion != old.ImageVersion+1 || updated.ImageResourceID == old.ImageResourceID {
			t.Fatalf("expected a new version of the existing cast: %+v, %v", updated, err)
		}
		if err := validateDramaImportMedia(svc.repo, ownerID, old); err != nil {
			t.Fatalf("previous reference lost: %v", err)
		}
	}
}

func TestImportDramaCastSpreadsheetRowValidation(t *testing.T) {
	svc, _ := newDramaTestService(t)
	svc.dataDir = t.TempDir()
	projectID := newDramaMaterialProject(t, svc, "导入校验")
	existing := createDramaMaterial(t, svc, projectID, "character", "阿 宁")
	for _, tc := range []struct {
		name    string
		edit    func(map[string][]byte)
		row     int
		problem string
	}{
		{"existing name", nil, 0, ""},
		{"normalized empty", func(files map[string][]byte) {
			const sheet = "xl/worksheets/sheet1.xml"
			files[sheet] = bytes.Replace(files[sheet], []byte("阿宁"), []byte("。 ！"), 1)
		}, 0, "空白或标点"},
		{"duplicate name", func(files map[string][]byte) {
			const sheet = "xl/worksheets/sheet1.xml"
			files[sheet] = bytes.Replace(files[sheet], []byte("雨巷酒馆"), []byte("阿 · 宁"), 1)
			files[sheet] = bytes.Replace(files[sheet], []byte("场景"), []byte("角色"), 1)
		}, 1, "同名同类型"},
		{"truncated image", func(files map[string][]byte) {
			files["xl/media/alley.png"] = files["xl/media/alley.png"][:33]
		}, 1, "完整解码"},
		{"oversized image", func(files map[string][]byte) {
			header := bytes.Clone(files["xl/media/alley.png"][:33])
			binary.BigEndian.PutUint32(header[16:20], 20000)
			binary.BigEndian.PutUint32(header[20:24], 20000)
			binary.BigEndian.PutUint32(header[29:33], crc32.ChecksumIEEE(header[12:29]))
			files["xl/media/alley.png"] = header
		}, 1, "像素数"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			raw := buildDramaSpreadsheetFixture(t, tc.edit)
			result, err := svc.ImportDramaCastSpreadsheet("usr-drama", projectID, bytes.NewReader(raw), int64(len(raw)), DramaSpreadsheetImportOptions{DryRun: true})
			if err != nil || len(result.Rows) != 2 {
				t.Fatalf("preview = %+v, %v", result, err)
			}
			row := result.Rows[tc.row]
			if tc.problem == "" {
				if row.Action != "skip" || row.CastID != existing.ID {
					t.Fatalf("expected same-name skip: %+v", row)
				}
			} else if row.Action != "error" || !strings.Contains(strings.Join(row.Errors, " "), tc.problem) {
				t.Fatalf("expected %q, got %+v", tc.problem, row)
			}
		})
	}
}
