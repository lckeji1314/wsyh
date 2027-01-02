import Papa from "papaparse";
import { strFromU8, unzipSync } from "fflate";
import { buildSheetProducts, type LocalSheetRow } from "./batch-import-sheet";

const maxRows = 3000;
const maxColumns = 64;
const maxXmlBytes = 16 * 1024 * 1024;

function record(rows: LocalSheetRow[], row: number, values: string[]) {
    if (values.length > maxColumns) throw new Error("第 " + row + " 行超过 " + maxColumns + " 列，请使用商品模板");
    if (!values.some((cell) => cell?.trim())) return;
    if (rows.length > maxRows) throw new Error("表格超过 " + maxRows + " 条商品资料，请拆分后导入");
    rows.push({ row, values: values.map((value) => value.trim()) });
}

function readCSV(text: string) {
    const rows: LocalSheetRow[] = [];
    let line = 1;
    Papa.parse<string[]>(text, {
        delimiter: ",",
        dynamicTyping: false,
        step({ data, errors }) {
            if (errors.length) throw new Error("第 " + line + " 行格式有误，请检查 CSV 引号和逗号");
            record(rows, line, data);
            line += 1 + data.reduce((n, field) => n + (field.match(/\r\n|\r|\n/g)?.length || 0), 0);
        },
    });
    return rows;
}

function elements(node: Element | Document, tag: string) {
    return Array.from(node.getElementsByTagNameNS("*", tag));
}

function cellText(node: Element) {
    return elements(node, "t")
        .map((t) => t.textContent ?? "")
        .join("");
}

function columnIndex(address: string) {
    const column = address.match(/^([A-Z]+)\d+$/)?.[1];
    if (!column || column.length > 2) throw new Error("商品资料的列地址无效，请使用商品模板");
    return [...column].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0) - 1;
}

function readXlsx(bytes: Uint8Array) {
    // Read only workbook metadata and its selected sheet. Embedded media and unused sheets stay compressed.
    let remaining = maxXmlBytes;
    function readEntries(wanted: Set<string>) {
        const files = unzipSync(bytes, {
            filter({ name, originalSize, size }) {
                if (!wanted.has(name)) return false;
                if ((remaining -= Math.max(originalSize, size)) < 0) throw new Error("表格解压后过大，请拆分商品资料");
                wanted.delete(name);
                return true;
            },
        });
        return (name: string) => {
            const content = files[name];
            if (!content) throw new Error("无法读取 Excel 工作表，请使用商品模板");
            const source = strFromU8(content);
            if (/<!DOCTYPE|<!ENTITY/i.test(source)) throw new Error("请使用标准 Excel 工作簿");
            const doc = new DOMParser().parseFromString(source, "application/xml");
            if (elements(doc, "parsererror").length) throw new Error("Excel 工作簿格式错误");
            return doc;
        };
    }
    const metadata = new Set(["xl/workbook.xml", "xl/_rels/workbook.xml.rels", "xl/sharedStrings.xml", "xl/styles.xml"]);
    const xml = readEntries(metadata);
    const sheet = elements(xml("xl/workbook.xml"), "sheet").find((node) => node.getAttribute("name") === "商品资料");
    if (!sheet) throw new Error("缺少「商品资料」工作表，请按模板填写");
    const link = sheet.getAttribute("r:id") || Array.from(sheet.attributes).find((attr) => attr.localName === "id")?.value;
    const relation = elements(xml("xl/_rels/workbook.xml.rels"), "Relationship").find((node) => link && node.getAttribute("Id") === link);
    const target = relation?.getAttribute("Target")?.replace(/^\/?xl\//, "");
    if (!target || !/^worksheets\/[^/\\]+\.xml$/.test(target) || relation?.getAttribute("TargetMode") === "External") throw new Error("无法定位「商品资料」工作表");
    const path = "xl/" + target;
    const doc = readEntries(new Set([path]))(path);
    if (elements(doc, "mergeCell").length) throw new Error("请取消「商品资料」中的合并单元格");
    const strings = metadata.has("xl/sharedStrings.xml") ? [] : elements(xml("xl/sharedStrings.xml"), "si").map(cellText);
    const styles = metadata.has("xl/styles.xml") ? null : xml("xl/styles.xml");
    const formats = new Map(styles && elements(styles, "numFmt").map((node) => [node.getAttribute("numFmtId"), node.getAttribute("formatCode")]));
    const styleTable = styles && elements(styles, "cellXfs")[0];
    const masks = styleTable ? elements(styleTable, "xf").map((node) => formats.get(node.getAttribute("numFmtId"))) : [];
    const rows: LocalSheetRow[] = [];
    const body = elements(doc, "sheetData")[0];
    if (!body) throw new Error("找不到商品资料");
    for (const [index, row] of elements(body, "row").entries()) {
        const line = Number(row.getAttribute("r") || index + 1);
        const values: string[] = [];
        for (const cell of elements(row, "c")) {
            const address = cell.getAttribute("r") || "";
            const type = cell.getAttribute("t");
            if (elements(cell, "f").length || type === "e") throw new Error("商品资料 " + (address || "第 " + line + " 行") + " 存在公式或错误，请粘贴为纯文本值");
            let value = type === "inlineStr" ? cellText(cell) : elements(cell, "v")[0]?.textContent || "";
            if (!value) continue;
            if (type === "s") {
                const item = strings[Number(value)];
                if (item === undefined) throw new Error("单元格 " + address + " 文本无效");
                value = item;
            } else if (!type || type === "n") {
                const mask = masks[Number(cell.getAttribute("s"))];
                if (mask && /^0{2,128}$/.test(mask) && /^\d+$/.test(value)) value = value.padStart(mask.length, "0");
                if (/e[+-]?\d+$/i.test(value) || /^\d{16,}$/.test(value)) throw new Error("单元格 " + address + " 可能丢失精度，请按文本填写");
            }
            const column = columnIndex(address);
            if (column >= maxColumns || values[column] !== undefined) throw new Error("单元格 " + address + " 重复或超出模板列数");
            values[column] = value;
        }
        record(rows, line, values);
    }
    return rows;
}

export async function readProductSheet(file: File) {
    if (!/\.(csv|xlsx)$/i.test(file.name)) throw new Error("仅支持 .xlsx 或 UTF-8 编码的 .csv 文件");
    if (!file.size || file.size > 4 * 1024 * 1024) throw new Error("商品表格须为不超过 4 MB 的非空文件");
    const bytes = new Uint8Array(await file.arrayBuffer());
    let rows: LocalSheetRow[];
    if (/\.csv$/i.test(file.name)) {
        let text: string;
        try {
            text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
            throw new Error("请将 CSV 另存为 UTF-8 编码后导入");
        }
        rows = readCSV(text);
    } else {
        try {
            rows = readXlsx(bytes);
        } catch (error) {
            if (error instanceof Error && /[\u4e00-\u9fff]/.test(error.message)) throw error;
            throw new Error("无法打开 Excel，请使用未加密的 .xlsx 模板");
        }
    }
    return buildSheetProducts(rows);
}
