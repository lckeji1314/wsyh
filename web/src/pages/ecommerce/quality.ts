import type { Asset, ImageAsset } from "@/stores/use-asset-store";

type CommerceFileInfo = { kind: "image"; data: Pick<ImageAsset["data"], "width" | "height" | "bytes" | "mimeType"> } | { kind: Exclude<Asset["kind"], "image"> };

// The asset payload may contain the whole image. A technical check only needs these four fields.
export function commerceFileInfo(asset: Asset): CommerceFileInfo {
    if (asset.kind !== "image") return { kind: asset.kind };
    const { width, height, bytes, mimeType } = asset.data;
    return { kind: asset.kind, data: { width, height, bytes, mimeType } };
}

function ratioValue(value?: string) {
    const match = value?.trim().match(/^(\d+)\s*[:x×]\s*(\d+)$/i);
    if (!match) return undefined;
    const width = Number(match[1]);
    const height = Number(match[2]);
    return Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0 ? width / height : undefined;
}

/** Resolve an automatic plan against its submitted task, never today's model defaults. */
export function commerceInspectionRatio(planned: string, inputJson?: string, deliveryRatio?: string) {
    if (deliveryRatio !== undefined) return ratioValue(deliveryRatio) ? deliveryRatio : undefined;
    if (ratioValue(planned)) return planned;
    if (!inputJson) return undefined;
    try {
        const size = JSON.parse(inputJson)?.config?.size;
        return typeof size === "string" && ratioValue(size) ? size : undefined;
    } catch {
        // Historical tasks can lack a readable snapshot. The remaining checks still apply.
        return undefined;
    }
}

// These limits apply only to the named upload slot. Never infer a country from the image language.
type UploadLimits = { minSide?: number; maxSide?: number; square?: boolean; maxImages?: number; maxBytes?: number };
export function commerceUploadLimits(platform: string, region: string, usage: "listing" | "douyin-apparel" | "other"): UploadLimits {
    if (usage === "other") return {};
    if (platform === "tiktok" && /^(?:美国站?|us|usa|united states(?: of america)?)$/i.test(region.trim())) return { minSide: 600, square: true, maxImages: 9 };
    if (platform === "shopify") return { maxSide: 5000, maxBytes: 20_000_000 - 1 };
    if (platform === "douyin" && usage === "douyin-apparel") return { minSide: 600 };
    return {};
}

type FileTarget = { platform: string; region?: string; imageType: string };

/** Deterministic file checks only. Product fidelity and platform compliance need visual review. */
export function inspectCommerceImageAsset(asset: CommerceFileInfo, expectedRatio?: string, destination?: FileTarget): string[] {
    if (asset.kind !== "image") return ["生成资产不是图片"];
    const { width, height, bytes, mimeType } = asset.data;
    const issues: string[] = [];
    if (!/^image\/(png|jpeg|webp)$/i.test(mimeType)) issues.push("文件格式需要核对");
    if (!Number.isFinite(bytes) || bytes < 1024) issues.push("文件大小异常");
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        issues.push("图片尺寸不可读取");
        return issues;
    }
    const target = ratioValue(expectedRatio);
    if (!target) issues.push("目标比例未知，未核对画幅");
    else if (Math.abs(width / height - target) / target > 0.08) issues.push(`比例与设定 ${expectedRatio} 不符`);
    if (destination && ["main", "white", "sku", "secondary"].includes(destination.imageType)) {
        const limits = commerceUploadLimits(destination.platform, destination.region ?? "", "listing");
        if (limits.minSide && Math.min(width, height) < limits.minSide) issues.push(`商品图宽高均须至少 ${limits.minSide} 像素`);
        if (limits.square && width !== height) issues.push("TikTok Shop 美国站商品图需使用方图");
        if (limits.maxSide && Math.max(width, height) > limits.maxSide) issues.push(`商品图宽高不能超过 ${limits.maxSide} 像素`);
        if (limits.maxBytes && bytes > limits.maxBytes) issues.push("Shopify 商品图需小于 20 MB");
        if (destination.platform === "ebay" && Math.max(width, height) < 500) issues.push("eBay 刊登需至少一张长边不小于 500 像素的图片");
    }
    return issues;
}
