import { createClientUUID } from "@/lib/client-id";
import { emptyEcommerceDraft, type EcommerceDraft, type EcommerceReference, type EcommerceSku } from "@/services/api/ecommerce";
import type { SheetFields } from "./batch-import-sheet";
import { normalizeCommerceImageFile } from "./image-transfer";

export type BatchPhoto = {
    id: string;
    file: File;
    role: EcommerceReference["role"];
    view: string;
    skuId?: string;
    skuName: string;
    color: string;
    spec: string;
};

export type BatchImportGroup = { id: string; name: string; photos: BatchPhoto[]; sheet?: { fields: SheetFields; skus: EcommerceSku[] } };
export type ImportGrouping = "directory" | "product" | "separate";

const viewHints: [RegExp, string][] = [
    [/标志|商标|logo/i, "logo"],
    [/包装|礼盒|外盒|package|box/i, "package"],
    [/参数|标签|铭牌|label/i, "label"],
    [/背面|反面|后视|back/i, "back"],
    [/侧面|侧视|side/i, "side"],
    [/顶面|俯视|top/i, "top"],
    [/底部|底面|bottom/i, "bottom"],
    [/斜|45°|angle/i, "angle"],
    [/特写|细节|局部|detail/i, "detail"],
    [/正面|正视|主图|front|cover/i, "front"],
];

function guessPhoto(file: File, folders: string[]): BatchPhoto {
    const stem = file.name.replace(/\.[^.]+$/, "");
    const view = viewHints.find(([pattern]) => pattern.test(stem))?.[1] ?? "";
    const skuName = [...folders, stem].find((s) => /^(?:sku[\s_-]?[\w\u4e00-\u9fff]|(?:白|黑|灰|紫|橙|红|黄|蓝|绿|粉|银|金)色|\d+(?:\.\d+)?(?:ml|kg|g|l|毫升|升|克|件装|枚装|支装))/i.test(s)) ?? "";
    const color = skuName.match(/(?:白|黑|灰|紫|橙|红|黄|蓝|绿|粉|银|金)色/)?.[0] ?? "";
    const spec = skuName.match(/\d+(?:\.\d+)?(?:ml|kg|g|l|毫升|升|克|件装|枚装|支装)/i)?.[0] ?? "";
    const role = skuName ? "sku" : view === "package" || view === "logo" ? view : view === "front" ? "primary" : "detail";
    return { id: createClientUUID(), file, view, role, skuName, color, spec };
}

// Paths are used only for local grouping. Never send the user's directory tree to storage.
export function groupBatchImages(files: File[], grouping: ImportGrouping) {
    const groups = new Map<string, BatchImportGroup>();
    const skipped: string[] = [];
    const path = (file: File) => file.webkitRelativePath || file.name;
    for (const file of [...files].sort((a, b) => path(a).localeCompare(path(b), "zh-CN", { numeric: true }))) {
        const parts = path(file).replace(/\\/g, "/").split("/").filter(Boolean);
        const subfolder = grouping === "directory" && parts.length >= 3;
        const name = subfolder ? parts[1] : file.name.replace(/\.[^.]+$/, "");
        const key = subfolder ? "folder/" + parts[1] : grouping === "product" ? "one" : createClientUUID();
        if (parts.some((part) => part.startsWith(".") || /^(?:__MACOSX|风格参考|竞品|模特参考|style[\s_-]?ref|competitor)/i.test(part))) {
            skipped.push(file.name + "（隐藏文件或非商品参考）");
            continue;
        }
        let photo: BatchPhoto;
        try {
            photo = guessPhoto(normalizeCommerceImageFile(file), subfolder ? parts.slice(2, -1) : []);
        } catch (error) {
            skipped.push(error instanceof Error ? error.message : file.name);
            continue;
        }
        const group: BatchImportGroup = groups.get(key) ?? { id: createClientUUID(), name, photos: [] };
        group.photos.push(photo);
        groups.set(key, group);
    }
    for (const { photos } of groups.values()) {
        if (photos.some((p) => p.role === "primary")) continue;
        const candidate = photos.find((p) => p.role === "detail" && p.view !== "label");
        if (candidate) candidate.role = "primary";
    }
    return { groups: Array.from(groups.values()), skipped };
}

export function batchGroupIssue(group: BatchImportGroup): string {
    if (!group.name.trim() || new TextEncoder().encode(group.name.trim()).length > 160) return "请填写商品名，最多 160 字节";
    if (!group.photos.length || group.photos.length > 24) return "每个商品需 1 至 24 张图，请移出多余图片";
    if (!group.photos.some((p) => p.role === "primary")) return "请指定一张商品主图，SKU 专属图需单独绑定";
    const skus = group.photos.filter((p) => p.role === "sku").map((p) => p.skuName.trim().toLowerCase());
    if (skus.some((name) => !name)) return "请填写每张 SKU 图对应的名称";
    if (new Set(skus).size !== skus.length) return "一个 SKU 仅绑定一张专属图，请核对重名项";
    return "";
}

export function batchGroupWarning({ photos }: BatchImportGroup): string {
    const products = photos.filter((p) => p.role !== "sku");
    const prefixes = new Set(products.map(({ file }) => file.name.match(/^(.+?)[\-_\s]+(?:主图|正面|背面|细节|front|back|detail)/i)?.[1]?.toLowerCase()).filter(Boolean));
    if (prefixes.size > 1 || products.filter((p) => p.role === "primary").length > 1) return "文件名前缀不同或有多张主图，可能混入其他商品";
    return "";
}

export function importedProductDraft(group: BatchImportGroup, base: EcommerceDraft, uploaded: Map<string, EcommerceReference>): EcommerceDraft {
    const issue = batchGroupIssue(group);
    if (issue) throw new Error(issue);
    const references = group.photos.map(({ id, role, view }) => {
        const reference = uploaded.get(id);
        if (!reference?.resourceId) throw new Error("商品图片上传不完整");
        return { ...reference, role, ...(view ? { view } : {}) };
    });
    if (new Set(references.map((ref) => ref.resourceId)).size !== references.length) throw new Error("同一商品中有重复素材，请移除后重试");
    const skus = group.sheet
        ? group.sheet.skus.map((sku) => {
              const i = group.photos.findIndex((photo) => photo.role === "sku" && photo.skuId === sku.id);
              return i < 0 ? sku : { ...sku, resourceId: references[i].resourceId };
          })
        : group.photos.flatMap((photo, index) =>
              photo.role === "sku"
                  ? [
                        {
                            id: photo.id,
                            name: photo.skuName.trim(),
                            color: photo.color.trim(),
                            spec: photo.spec.trim(),
                            claims: "",
                            price: "",
                            packaging: "",
                            count: 1,
                            resourceId: references[index].resourceId,
                        },
                    ]
                  : [],
          );
    // Only copy production settings. The current product's facts, task IDs and reference assets must stay isolated.
    return {
        ...emptyEcommerceDraft("single"),
        platform: base.platform,
        region: base.region,
        language: base.language,
        noText: base.noText,
        agentModel: base.agentModel,
        imageModel: base.imageModel,
        ratio: base.ratio,
        resolution: base.resolution,
        fidelity: base.fidelity,
        creativeOptions: base.creativeOptions,
        ...group.sheet?.fields,
        productName: group.name.trim(),
        imageType: skus.length ? "sku" : "single",
        count: skus.length || 1,
        skus,
        references,
    };
}
