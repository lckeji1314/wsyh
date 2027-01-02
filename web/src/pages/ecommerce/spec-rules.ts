import type { CommerceSpec } from "@/services/api/ecommerce-spec";
import { commerceKnowledgeFor, commercePlatformKnowledge } from "./platform-knowledge";
import { commerceUploadLimits } from "./quality";

export const specPurposes = {
    auto: "沿用各图用途",
    main: "商品主图",
    secondary: "商品副图",
    sku: "SKU 图",
    detail: "详情页",
    white: "白底图",
    poster: "营销海报",
    apparel: "服装鞋包主图",
} as const;
export type SpecPurpose = keyof typeof specPurposes;
export type SpecDraft = {
    id: string;
    purpose: SpecPurpose;
    width: number | null;
    height: number | null;
    format: CommerceSpec["format"];
    fit: CommerceSpec["fit"];
    allowUpscale: boolean;
    maxKB: number | null;
    background: string;
};

// Editable starting canvases are deliberately separate from the upload limits in quality.ts.
type Suggestion = { width: number; height?: number; label?: string; note?: string; source?: string };
const suggestions: Record<string, Suggestion> = {
    taobao: { width: 800 },
    tmall: { width: 800, source: "https://www.tmall.com/wow/seller/act/pinkongrule", note: "请核对对应类目的发布规范。" },
    jd: { width: 800 },
    pdd: { width: 800 },
    douyin: { width: 1080, note: "服装鞋包主图有单独的最低像素要求。其他类目请核对商品发布页。", source: "https://school.jinritemai.com/doudian/web/articlev0/105091" },
    "1688": { width: 800 },
    amazon: { width: 1600, label: "Amazon 美国站", note: "建议首图使用纯白背景。请检查类目要求和图片元数据。", source: "https://sell.amazon.com/blog/product-photos" },
    tiktok: { width: 1080, label: "TikTok Shop 美国站", note: "商品刊登每款最多 9 张方图，宽高至少 600 像素，主图纯白。短视频封面另计。", source: "https://seller-us.tiktok.com/university/essay?knowledge_id=3196690250417921" },
    shopify: { width: 2048, note: "商品媒体图宽高不超过 5000 像素，文件小于 20 MB。另请核对主题和投放渠道。", source: "https://help.shopify.com/en/manual/products/product-media/product-media-types" },
    ebay: { width: 1600, note: "刊登至少包含一张长边不小于 500 像素的图片。请核对额外文字和边框。", source: "https://www.ebay.com/help/policies/listing-policies/picture-policy?id=4370" },
    shein: { width: 900, height: 1200, note: "建议按 3:4 预览，按类目和销售模式核对。", source: "https://open.sheincorp.com/zh/documents/faq-detail/4" },
    shopee: { width: 1024, note: "参照新加坡站广告素材建议，实际商品图要求请按站点核对。", source: "https://ads.shopee.sg/learn/faq/519/172" },
    custom: { width: 1200, label: "自定义" },
};
export function specPlatformName(id: string) {
    return suggestions[id]?.label ?? commerceKnowledgeFor(id)?.label ?? id;
}

export const specPlatforms = [
    {
        label: "常用平台",
        options: Object.keys(suggestions)
            .filter((id) => id !== "custom")
            .map((value) => ({ value, label: specPlatformName(value) })),
    },
    { label: "其他平台 · 自定规格", options: commercePlatformKnowledge.profiles.filter(({ id }) => !suggestions[id]).map(({ id: value, label }) => ({ value, label })) },
    { label: "自定义", options: [{ value: "custom", label: "自定义" }] },
];

export function specSuggestion(id: string) {
    const knowledge = commerceKnowledgeFor(id);
    const suggestion = suggestions[id];
    return {
        note: suggestion?.note ?? (knowledge?.reviewStatus === "partial" ? knowledge.scope : "此规格仅供参考，请按商家后台的站点和类目核对。"),
        source: suggestion?.source ?? knowledge?.sources[0],
        rules: knowledge?.officialRules ?? [],
        scope: knowledge?.scope,
        date: suggestion?.source ? "2027-01-03" : knowledge?.checkedAt,
        version: commercePlatformKnowledge.version,
    };
}

export function newSpecDraft(id: string, purpose: SpecPurpose): SpecDraft {
    const suggested = suggestions[id];
    const width = suggested?.width ?? 1200;
    const height = suggested?.height ?? width;
    return {
        id,
        purpose,
        width,
        height,
        format: id === "shopify" ? "png" : "jpg",
        fit: "pad",
        allowUpscale: false,
        background: "#ffffff",
        maxKB: null,
    };
}

export function specLimits(draft: SpecDraft) {
    const listing = ["main", "secondary", "sku", "white"].includes(draft.purpose);
    return commerceUploadLimits(draft.id, draft.id === "tiktok" ? "US" : "", draft.purpose === "apparel" ? "douyin-apparel" : listing ? "listing" : "other");
}

export function specError(draft: SpecDraft) {
    const { width, height, fit, maxKB } = draft;
    const limits = specLimits(draft);
    if (fit !== "convert") {
        if (!width || !height || !Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 8192 || height > 8192) return "请输入 1 至 8192 的整数宽高";
        if (width * height > 20 * 1024 * 1024) return "目标超过单图处理像素上限，请缩小尺寸";
        if (limits.minSide && Math.min(width, height) < limits.minSide) return "此用途宽高至少 " + limits.minSide + " 像素";
        if (limits.maxSide && Math.max(width, height) > limits.maxSide) return "此用途宽高不能超过 " + limits.maxSide + " 像素";
        if (limits.square && width !== height) return "此用途需要方图，请设置相同的宽高";
    }
    if (maxKB !== null && (!Number.isInteger(maxKB) || maxKB < 1 || maxKB > 131072)) return "上限须为 1 至 131072 KB，或留空";
    return "";
}

export function buildCommerceSpec(draft: SpecDraft): CommerceSpec {
    const { id, purpose, width, height, format, fit, maxKB, background, allowUpscale } = draft;
    const limits = specLimits(draft);
    const userBytes = (maxKB ?? 0) * 1024;
    const white = purpose === "white" || ((purpose === "main" || purpose === "auto") && !!commerceKnowledgeFor(id)?.whiteMain);
    return {
        platform: specPlatformName(id),
        kind: purpose === "auto" ? "" : specPurposes[purpose],
        width: fit === "convert" ? 0 : (width ?? 0),
        height: fit === "convert" ? 0 : (height ?? 0),
        format,
        fit,
        background,
        white,
        allowUpscale: fit !== "convert" && allowUpscale,
        maxBytes: limits.maxBytes ? Math.min(userBytes || limits.maxBytes, limits.maxBytes) : userBytes,
        minSide: limits.minSide,
        maxSide: limits.maxSide,
        square: limits.square,
    };
}
