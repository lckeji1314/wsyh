import type { EcommerceDraft, EcommerceReference, EcommerceSku } from "@/services/api/ecommerce";

export const referenceViewOptions = [
    { value: "front", label: "正面" },
    { value: "back", label: "背面" },
    { value: "side", label: "侧面" },
    { value: "top", label: "顶部" },
    { value: "bottom", label: "底部" },
    { value: "angle", label: "斜视角" },
    { value: "package", label: "包装" },
    { value: "logo", label: "Logo 特写" },
    { value: "label", label: "参数标签" },
    { value: "detail", label: "结构细节" },
];

/** Only active SKU references are eligible. Never rebind by index, label or filename. */
export function reconcileSKUReferences(skus: EcommerceSku[], references: EcommerceReference[]) {
    const available = new Set(references.filter((ref) => ref.role === "sku").map((ref) => ref.resourceId));
    return skus.map((sku) => (sku.resourceId && !available.has(sku.resourceId) ? { ...sku, resourceId: undefined } : sku));
}

/** Draft output count must be positive even while an empty SKU list is being edited. */
export function skuDraftPatch(draft: EcommerceDraft, skus: EcommerceSku[]): Partial<EcommerceDraft> {
    if (draft.imageType !== "sku") return { skus };
    return {
        skus,
        count: Math.max(
            1,
            skus.reduce((total, sku) => total + sku.count, 0),
        ),
    };
}
