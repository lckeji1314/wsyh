import { createClientUUID } from "@/lib/client-id";
import type { EcommerceDraft, EcommerceSku } from "@/services/api/ecommerce";
import { batchGroupIssue, type BatchImportGroup, type BatchPhoto } from "./batch-import-files";
import { normalizeCommerceImageFile } from "./image-transfer";

export const productColumns = [
    ["商品货号", "productCode", 128],
    ["商品名称", "productName", 160],
    ["商品分类", "category", 256],
    ["品牌名称", "brand", 256],
    ["品牌标志原文", "brandText", 256],
    ["商品型号", "modelNumber", 128],
    ["商品描述", "description", 4000],
    ["商品卖点", "claims", 4000],
    ["商品材质", "materials", 1000],
    ["商品尺寸", "dimensions", 1000],
    ["包装信息", "packaging", 1000],
    ["适用人群", "audience", 1000],
    ["使用场景", "scene", 1000],
] as const;
export const fidelityColumns = [
    ["必须保留", "lockedDetails", 1000],
    ["禁止出现", "forbiddenContent", 1000],
    ["补充要求", "instruction", 2000],
] as const;
export const skuColumns = [
    ["SKU编码", "skuCode", 128],
    ["SKU名称", "name", 128],
    ["SKU颜色", "color", 128],
    ["SKU规格", "spec", 256],
    ["SKU型号", "modelNumber", 128],
    ["SKU价格", "price", 128],
    ["SKU卖点", "claims", 1000],
    ["SKU包装", "packaging", 256],
] as const;
const photoColumns = [
    ["商品主图", "primary"],
    ["商品细节图", "detail"],
    ["SKU专属图", "sku"],
    ["包装图片", "package"],
    ["Logo图片", "logo"],
] as const;
const quantity = "画面商品件数";
const shared = [...productColumns, ...fidelityColumns];
export const headers = [...productColumns.map(([title]) => title), ...skuColumns.map(([title]) => title), quantity, ...photoColumns.map(([title]) => title), ...fidelityColumns.map(([title]) => title)];
export const requiredHeaders = ["商品货号", "商品名称", "商品主图"];

export type LocalSheetRow = { row: number; values: string[] };
export type SheetFields = Partial<Pick<EcommerceDraft, (typeof shared)[number][1] | "expectedQuantity">>;
type SheetError = { row: number; field: string; reason: string };
type ImageRequest = { row: number; id: string; path: string; title: string; role: BatchPhoto["role"]; sku?: EcommerceSku; sharedName?: boolean };
type SheetProduct = { id: string; row: number; fields: SheetFields; skus: EcommerceSku[]; requests: ImageRequest[]; issues: SheetError[] };
export type ProductSheet = { products: SheetProduct[]; ignored: string[] };
type DataRow = { row: number; get: (key: string) => string };

function pathKey(path: string) {
    return path.replace(/\\/g, "/").normalize("NFC").toLowerCase();
}

function parseProduct(rows: DataRow[]): SheetProduct {
    const fields: SheetFields = {};
    const skus: EcommerceSku[] = [];
    const requests: ImageRequest[] = [];
    const commonImages = new Map<string, ImageRequest>();
    const skuNames = new Set<string>();
    const issues: SheetError[] = [];
    const first = rows[0].row;
    const multi = rows.length > 1;
    const addIssue = (row: number, field: string, reason: string) => issues.push({ row, field, reason });
    if (!rows[0].get("商品货号")) addIssue(first, "商品货号", "请填写货号，每行都需要填写");
    if (rows.length > 30) addIssue(first, "SKU编码", "每个商品最多 30 个 SKU，请拆分后导入");
    for (const { row, get } of rows) {
        for (const [title, key, limit] of shared) {
            const value = get(title);
            if (!value) continue;
            if (value.length > limit || (key === "productName" && new TextEncoder().encode(value).length > 160)) {
                addIssue(row, title, key === "productName" ? "商品名称最多 160 字节" : "最多填写 " + limit + " 个字符");
            }
            if (fields[key] && fields[key] !== value) addIssue(row, title, "与同货号的其他行冲突");
            else fields[key] = value;
        }
        const count = get(quantity);
        if (count && !/^[1-9]\d{0,3}$/.test(count)) addIssue(row, quantity, "请填写 1 至 9999 的整数，或留空");
        let sku: EcommerceSku | undefined;
        if (multi || get("SKU专属图") || skuColumns.some(([title]) => get(title))) {
            sku = { id: createClientUUID(), name: "", color: "", spec: "", packaging: "", claims: "", price: "", count: 1 };
            for (const [title, key, limit] of skuColumns) {
                const value = get(title);
                if (value.length > limit) addIssue(row, title, "最多填写 " + limit + " 个字符");
                if (value) sku[key] = value;
            }
            if (multi && !sku.skuCode) addIssue(row, "SKU编码", "同货号有多款，请逐行填写 SKU 编码");
            if (multi && !sku.name) addIssue(row, "SKU名称", "同货号有多款，请逐行填写 SKU 名称");
            if (!sku.name) sku.name = sku.skuCode || "默认款";
            if (skuNames.has(sku.name.toLowerCase())) addIssue(row, "SKU名称", "同一商品的款式重名");
            skuNames.add(sku.name.toLowerCase());
            if (count) sku.expectedQuantity = Number(count);
            skus.push(sku);
        } else if (count) fields.expectedQuantity = Number(count);

        for (const [title, role] of photoColumns) {
            if (!get(title)) continue;
            const paths = get(title)
                .split("|")
                .map((value) => value.trim());
            if (paths.length > 24 || (paths.length > 1 && role !== "detail")) {
                addIssue(row, title, role === "detail" ? "单个商品最多 24 张参考图" : "此列只能填写一张图片");
                continue;
            }
            for (const path of paths) {
                if (
                    !path ||
                    /[:\x00-\x1f]/.test(path) ||
                    pathKey(path)
                        .split("/")
                        .some((part) => !part || part === "." || part === "..")
                ) {
                    addIssue(row, title, "请填写本地文件名或相对路径");
                    continue;
                }
                const key = role === "detail" ? "detail/" + pathKey(path) : role;
                const other = commonImages.get(key);
                if (other) {
                    if (pathKey(path) !== pathKey(other.path)) addIssue(row, title, "与第 " + other.row + " 行的图片冲突");
                    continue;
                }
                const request = { row, id: createClientUUID(), path, title, role, sku: role === "sku" ? sku : undefined };
                if (role !== "sku") commonImages.set(key, request);
                requests.push(request);
            }
        }
    }
    if (!rows[0].get("商品名称")) addIssue(first, "商品名称", "请在每个商品的首行填写名称");
    if (!requests.some((image) => image.role === "primary")) addIssue(first, "商品主图", "每个商品至少需要一张主图");
    if (requests.length > 24) addIssue(first, "图片", "每个商品合计最多 24 张参考图");
    return { id: createClientUUID(), row: first, fields, skus, requests, issues };
}

export function buildSheetProducts(rows: LocalSheetRow[]): ProductSheet {
    if (rows.length < 2) throw new Error("请在表头下方填写商品资料，示例工作表不会导入");
    const columns = new Map<string, number>();
    const ignored: string[] = [];
    rows[0].values.forEach((title, index) => {
        if (!title) return;
        const key = headers.find((name) => name.toLowerCase() === title.toLowerCase());
        if (!key) ignored.push(title);
        else if (columns.has(key)) throw new Error("表头重复，请保留一列「" + key + "」");
        else columns.set(key, index);
    });
    const missing = requiredHeaders.filter((name) => !columns.has(name));
    if (missing.length) throw new Error("缺少表头 " + missing.join("、") + "，请使用商品模板");
    const groups = new Map<string | number, DataRow[]>();
    for (const { row, values } of rows.slice(1)) {
        const get = (title: string) => values[columns.get(title) ?? -1] || "";
        if (!Array.from(columns.keys()).some(get)) continue;
        const key = get("商品货号") || row;
        const group = groups.get(key) ?? [];
        group.push({ row, get });
        groups.set(key, group);
    }
    if (!groups.size) throw new Error("没有可导入的商品，请填写商品资料");
    const products = Array.from(groups.values(), parseProduct);
    const codes = new Map<string, { product: SheetProduct; row: number }>();
    // A missing product folder must not inherit another product's only main.jpg, even after that product is saved.
    const bareNames = new Map<string, ImageRequest>();
    for (const product of products) {
        for (const request of product.requests) {
            const path = pathKey(request.path);
            if (path.includes("/") || request.role === "logo") continue;
            const other = bareNames.get(path);
            if (other) request.sharedName = other.sharedName = true;
            else bareNames.set(path, request);
        }
        const data = groups.get(product.fields.productCode || product.row)!;
        product.skus.forEach((sku, index) => {
            if (!sku.skuCode) return;
            const row = data[index].row;
            const key = sku.skuCode.toLowerCase();
            const other = codes.get(key);
            if (other) {
                const reason = "与第 " + other.row + " 行的 SKU 编码重复";
                product.issues.push({ row, field: "SKU编码", reason });
                if (other.product !== product) other.product.issues.push({ row: other.row, field: "SKU编码", reason: "与第 " + row + " 行的 SKU 编码重复" });
            } else codes.set(key, { product, row });
        });
    }
    return { products, ignored };
}

export type LocalPicture = { id: string; path: string; file: File; issue?: string };

export function localPicture(file: File): LocalPicture {
    const path = file.webkitRelativePath || file.name;
    const id = createClientUUID();
    try {
        if (/\.(csv|xls[xmb]?)$/i.test(path)) throw new Error("表格文件不能作为图片");
        return { id, path, file: normalizeCommerceImageFile(file) };
    } catch (error) {
        return { id, path, file, issue: error instanceof Error ? error.message : "图片不可用" };
    }
}

export function matchSheetImages(products: SheetProduct[], images: LocalPicture[], choices: ReadonlyMap<string, string>) {
    const byID = new Map(images.map((image) => [image.id, image]));
    const paths = new Map<string, Set<LocalPicture>>();
    const names = new Map<string, Set<LocalPicture>>();
    function register(index: Map<string, Set<LocalPicture>>, key: string, image: LocalPicture) {
        const set = index.get(key) ?? new Set();
        set.add(image);
        index.set(key, set);
    }
    for (const image of images) {
        const path = pathKey(image.path);
        register(paths, path, image);
        if (path.includes("/")) register(paths, path.slice(path.indexOf("/") + 1), image);
        register(names, pathKey(image.file.name), image);
    }

    return products.map((product) => {
        const { fields, skus } = product;
        const photos: BatchPhoto[] = [];
        const group: BatchImportGroup = { id: product.id, name: fields.productName || "", photos, sheet: { fields, skus } };
        const issues = [...product.issues];
        const matches = product.requests.map((request) => {
            const path = pathKey(request.path);
            const code = pathKey(fields.productCode || "");
            const specified = path.includes("/") ? paths.get(path) : paths.get(code + "/" + path);
            const candidates = specified ?? (!path.includes("/") ? names.get(path) : undefined);
            const chosen = choices.get(request.id);
            const image = chosen ? byID.get(chosen) : candidates?.size === 1 ? candidates.values().next().value : undefined;
            let problem = image?.issue;
            if (!image) problem = candidates && candidates.size > 1 ? "同名图片不止一张，请指定文件" : "未找到对应图片";
            else if (!problem && !chosen && !specified && request.sharedName) problem = "多处填写了相同文件名，请指定图片或使用货号目录";
            else if (photos.some((photo) => photo.id === image.id)) problem = "同一图片不能重复绑定，请选择另一张";
            if (problem) issues.push({ row: request.row, field: request.title, reason: request.path + " · " + problem });
            else if (image) {
                const { sku, role } = request;
                photos.push({ id: image.id, role, file: image.file, view: "", skuId: sku?.id, skuName: sku?.name || "", color: sku?.color || "", spec: sku?.spec || "" });
            }
            return { request, image, problem };
        });
        if (!issues.length) {
            const issue = batchGroupIssue(group);
            if (issue) issues.push({ row: product.row, field: "商品资料", reason: issue });
        }
        return { group, product, matches, issues };
    });
}
export type SheetPreview = ReturnType<typeof matchSheetImages>;
