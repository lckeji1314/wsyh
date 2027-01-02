import type { EcommerceDraft, EcommercePlanImage } from "@/services/api/ecommerce";
import { assertCommerceConsumerCopy } from "./consumer-copy";
import { commerceAllowsText } from "./creative-controls";
import { layoutPreflight, type LayoutOptions } from "./layout-engine";
import { commerceClaimCheck } from "./planner";
import { commerceRestrictedPhrase } from "./platform-knowledge";
import { commerceGroupDraft } from "./production-groups";

export function layoutDefaults(copy: string): LayoutOptions {
    return { copy, font: "sans", position: "bottom", size: 0 };
}

export function checkLayoutCopy(draft: EcommerceDraft, image: EcommercePlanImage, copy: string) {
    if (!commerceAllowsText(commerceGroupDraft(draft, image), image.imageType)) throw new Error("当前平台或图片用途不允许新增文字");
    if (!copy.trim()) throw new Error("请填写用于精确排版的成品文案");
    assertCommerceConsumerCopy(copy);
    const restricted = commerceRestrictedPhrase(copy);
    if (restricted) throw new Error(`请将「${restricted}」改为有依据的具体描述`);
    if (image.skuId && !draft.skus.some((sku) => sku.id === image.skuId)) throw new Error("当前商品缺少本图关联的 SKU，请重新核对商品资料");
    const claim = commerceClaimCheck(draft, image.skuId)(copy, "copy")[0];
    if (claim) throw new Error(`「${claim.value}」缺少商品或当前 SKU 的资料依据，请先核实或修改文案`);
}

// 比例枚举在模型返回前没有确定像素。此处只估算排版空间，保存前始终用实际位图复测。
export function layoutTarget(image: EcommercePlanImage) {
    const exact = /^(\d+)\s*[x×]\s*(\d+)$/i.exec(image.ratio);
    if (exact) return { width: Number(exact[1]), height: Number(exact[2]), estimated: false };
    const ratio = /^(\d+)\s*:\s*(\d+)$/.exec(image.ratio);
    const aspect = ratio ? Number(ratio[1]) / Number(ratio[2]) : 1;
    const edge = /^(1|2|4)k$/i.exec(image.resolution);
    const long = (edge ? Number(edge[1]) : 1) * 1024;
    return { width: Math.round(long * Math.min(1, aspect)), height: Math.round(long / Math.max(1, aspect)), estimated: true };
}

export async function preflightCommerceLayout(draft: EcommerceDraft, image: EcommercePlanImage) {
    checkLayoutCopy(draft, image, image.copy);
    const { width, height, estimated } = layoutTarget(image);
    const metrics = await layoutPreflight(layoutDefaults(image.copy), width, height);
    return { ...metrics, estimated };
}

export async function preflightCommerceLayouts(draft: EcommerceDraft, images: EcommercePlanImage[], selected?: ReadonlySet<string>) {
    for (const [index, image] of images.entries()) {
        if (image.taskId || image.layoutMode !== "precise" || (selected && !selected.has(image.id))) continue;
        try {
            await preflightCommerceLayout(draft, image);
        } catch (error) {
            throw new Error(`第 ${index + 1} 张排版预检未通过，${error instanceof Error ? error.message : "请检查文案和画幅"}`);
        }
    }
}
