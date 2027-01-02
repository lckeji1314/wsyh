import { strToU8, zipSync } from "fflate";
import Papa from "papaparse";
import { saveAs } from "file-saver";
import { fidelityColumns, headers, productColumns, requiredHeaders, skuColumns, type SheetPreview } from "./batch-import-sheet";

const examples: Record<string, string>[] = [
    { 商品货号: "001", 商品名称: "儿童水杯", 商品主图: "001.jpg" },
    {
        商品货号: "SP001",
        商品名称: "保温杯",
        商品分类: "保温杯",
        商品材质: "304 不锈钢",
        商品卖点: "宽口设计",
        品牌名称: "示例品牌",
        品牌标志原文: "EXAMPLE",
        商品型号: "A102",
        商品主图: "SP001/main.jpg",
        商品细节图: "SP001/01.jpg|SP001/02.jpg",
        SKU编码: "A01",
        SKU名称: "黑色500ml",
        SKU颜色: "黑色",
        SKU规格: "500ml",
        SKU价格: "¥59",
        SKU专属图: "SP001/black.jpg",
        必须保留: "杯盖结构、品牌原文",
        禁止出现: "未附送的配件",
    },
    { 商品货号: "SP001", SKU编码: "A02", SKU名称: "白色500ml", SKU颜色: "白色", SKU规格: "500ml", SKU价格: "¥59", SKU专属图: "SP001/white.jpg" },
    { 商品货号: "SP001", SKU编码: "A03", SKU名称: "蓝色750ml", SKU颜色: "蓝色", SKU规格: "750ml", SKU价格: "¥79", SKU专属图: "SP001/blue.jpg" },
];

const tips = [
    ["栏目", "填写说明"],
    ["导入范围", "只读取「商品资料」工作表。先选择表格，再选择含图片的文件夹。原表格只在浏览器中解析。"],
    ["必填列", "红色表头为必填列。每个商品填写商品货号、商品名称和商品主图。可调整列顺序，请勿改名。"],
    ["商品货号", "每行填写，同货号归为一件商品。编号和型号请保留文本格式，防止前导零或长数字丢失。"],
    ["商品资料", "同一商品的名称、品牌、主图等资料仅需在首行填写，重复填写时保持一致。"],
    ["多款商品", "每行一个款式，填写 SKU 编码和 SKU 名称。SKU 编码全表唯一，名称在同一商品内唯一。"],
    ["价格和卖点", "价格含币种，如 ¥59.00。只填已核实的卖点，不确定时留空。"],
    ["画面商品件数", "单张图中商品实物的数量，可填 1 到 9999。未知时留空。"],
    ["图片路径", "填写所选文件夹内的相对路径，如 SP001/main.jpg。也可填写唯一文件名或货号目录中的文件名。"],
    ["商品细节图", "多张用半角竖线 | 分隔。其他图片列每格只能填一个文件名。"],
    ["SKU专属图", "每个款式最多一张专属图。多款共用的图片仅在商品主图或细节图中填写。"],
    ["数量", "每个商品不超过 24 张图片和 30 个 SKU。每批最多 100 个项目，超过请分批导入。"],
    ["格式", "仅填写纯文本或数值。不要使用公式、合并单元格、嵌入图片、绝对路径和网络地址。"],
];

const spreadsheet = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const office = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const relationships = "http://schemas.openxmlformats.org/package/2006/relationships";
const types = "application/vnd.openxmlformats-officedocument.spreadsheetml";

function sheetXML(rows: string[][], guide: boolean) {
    const cols = rows[0].map((title, index) => {
        const width = guide ? (index ? 100 : 22) : title.includes("图") ? 30 : 20;
        return '<col min="' + (index + 1) + '" max="' + (index + 1) + '" width="' + width + '" customWidth="1" style="1"/>';
    });
    const data = rows.map((row, r) => {
        const cells = row.map((value, i) => {
            const col = (i < 26 ? "" : "A") + String.fromCharCode(65 + (i % 26));
            const style = r ? 1 : requiredHeaders.includes(value) ? 2 : guide || i < productColumns.length ? 3 : i <= productColumns.length + skuColumns.length ? 4 : i < headers.length - fidelityColumns.length ? 5 : 6;
            const text = value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
            return '<c r="' + col + (r + 1) + '" t="inlineStr" s="' + style + '"><is><t>' + text + "</t></is></c>";
        });
        return '<row r="' + (r + 1) + '" ht="' + (guide ? 38 : 24) + '" customHeight="1">' + cells.join("") + "</row>";
    });
    return (
        '<worksheet xmlns="' +
        spreadsheet +
        '"><sheetViews><sheetView workbookViewId="0"><pane xSplit="1" ySplit="1" topLeftCell="B2" activePane="bottomRight" state="frozen"/></sheetView></sheetViews><cols>' +
        cols.join("") +
        "</cols><sheetData>" +
        data.join("") +
        "</sheetData></worksheet>"
    );
}

function stylesXML() {
    const colors = ["A72C36", "285577", "006455", "64487A", "745117"];
    const fills = colors.map((color) => '<fill><patternFill patternType="solid"><fgColor rgb="FF' + color + '"/><bgColor indexed="64"/></patternFill></fill>');
    const xfs = colors.map((_, i) => '<xf numFmtId="49" fontId="1" fillId="' + (i + 2) + '" borderId="0" xfId="0" applyAlignment="1" applyFill="1" applyFont="1"><alignment horizontal="center" vertical="center"/></xf>');
    return (
        '<styleSheet xmlns="' +
        spreadsheet +
        '">' +
        '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="11"/><name val="Calibri"/></font></fonts>' +
        '<fills count="7"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>' +
        fills.join("") +
        "</fills>" +
        '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
        '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
        '<cellXfs count="7"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>' +
        xfs.join("") +
        "</cellXfs>" +
        '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>'
    );
}

export function productWorkbook() {
    const names = ["商品资料", "填写示例", "填写说明"];
    const sheets = names.map((name, i) => '<sheet name="' + name + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>');
    const links = names.map((_, i) => '<Relationship Id="rId' + (i + 1) + '" Type="' + office + '/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>');
    const entries = names.map((_, i) => '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="' + types + '.worksheet+xml"/>');
    const xml = (value: string) => strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' + value);
    return zipSync({
        "[Content_Types].xml": xml(
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="' +
                types +
                '.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="' +
                types +
                '.styles+xml"/>' +
                entries.join("") +
                "</Types>",
        ),
        "_rels/.rels": xml('<Relationships xmlns="' + relationships + '"><Relationship Id="rId1" Type="' + office + '/officeDocument" Target="xl/workbook.xml"/></Relationships>'),
        "xl/workbook.xml": xml('<workbook xmlns="' + spreadsheet + '" xmlns:r="' + office + '"><bookViews><workbookView activeTab="0"/></bookViews><sheets>' + sheets.join("") + "</sheets></workbook>"),
        "xl/_rels/workbook.xml.rels": xml('<Relationships xmlns="' + relationships + '">' + links.join("") + '<Relationship Id="rId4" Type="' + office + '/styles" Target="styles.xml"/></Relationships>'),
        "xl/styles.xml": xml(stylesXML()),
        "xl/worksheets/sheet1.xml": xml(sheetXML([headers], false)),
        "xl/worksheets/sheet2.xml": xml(sheetXML([headers, ...examples.map((example) => headers.map((title) => example[title] || ""))], false)),
        "xl/worksheets/sheet3.xml": xml(sheetXML(tips, true)),
    });
}

function saveCsv(rows: (string | number)[][], name: string) {
    const content = Papa.unparse(rows, { escapeFormulae: /^[\t\r\n]|^\s*[=+\-@＝＋－＠]/ });
    saveAs(new Blob(["\ufeff", content, "\r\n"], { type: "text/csv;charset=utf-8" }), name);
}

export function downloadProductTemplate(kind: string) {
    if (kind === "csv") saveCsv([headers], "商品批量导入模板.csv");
    else saveAs(new Blob([productWorkbook()], { type: types + ".sheet" }), "商品批量导入模板.xlsx");
}

export function downloadSheetErrors(preview: SheetPreview, failures: Record<string, string>) {
    const rows = preview.flatMap(({ group, product, issues }) => {
        const all = failures[group.id] ? [...issues, { row: product.row, field: "保存项目", reason: failures[group.id] }] : issues;
        return all.map(({ row, field, reason }) => [row, product.fields.productCode || "", group.name, field, reason]);
    });
    saveCsv([["表格行号", "商品货号", "商品名称", "字段", "问题"], ...rows], "商品导入异常清单.csv");
}
