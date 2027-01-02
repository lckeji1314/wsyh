import { projectDraft, type EcommerceDraft, type EcommerceProject } from "@/services/api/ecommerce";
import { imageTypes, labelOf, languages } from "./catalog";
import { commerceAllowsText, normalizeCreativeOptions } from "./creative-controls";
import { directCommercePlan } from "./direct-plan";
import { assertCommerceClaimsGrounded } from "./planner";
import { typeValidation } from "./type-config";

export type BatchPlanSettings = {
    imageType: string;
    count: number | null;
    languages: string[];
    platform: string;
    imageModel: string;
    ratio: string;
    resolution: string;
    instruction: string;
    noText: boolean;
    style: string;
    skuIds?: string[];
    copies?: Record<string, string>;
};

export type BatchPlanInput = {
    key: string;
    sourceId: string;
    sourceRevision: number;
    name: string;
    draft: EcommerceDraft;
    copy?: string;
};

export const batchPlanTypes = imageTypes.filter(([type]) => ["main", "set", "white", "sku", "scene", "selling", "detail"].includes(type));

/** 每个语言和 SKU 都有独立的项目、样稿和计划。保留商品事实，不复制原项目的任务与确认。 */
export function batchProductVersions(project: EcommerceProject, settings: BatchPlanSettings, ai: boolean): BatchPlanInput[] {
    const source = projectDraft(project);
    if (!project.id || !Number.isInteger(project.revision) || project.revision < 1) throw new Error("请重新选择已保存的商品项目");
    if (!source.productName.trim() || !source.references.some((item) => item.role === "primary" && item.resourceId)) throw new Error("请补齐商品名称和商品主图");
    const { imageType, imageModel, ratio, resolution, count } = settings;
    if (!batchPlanTypes.some(([type]) => type === imageType)) throw new Error("请重新选择商品图用途");
    if (!ai && imageType === "detail") throw new Error("详情页需要先选择 AI 策划");
    if (count === null || !Number.isInteger(count) || count < 1 || count > 30) throw new Error("每版数量须为 1 到 30 的整数");
    if (!imageModel || !ratio || !resolution) throw new Error("请选择可用图片模型、比例和分辨率");
    if (!settings.languages.length || settings.languages.some((lang) => lang === "auto" || !languages.some(([id]) => id === lang))) throw new Error("请指定实际交付语言");
    const skuVariants = (source.skus || []).filter((sku) => settings.skuIds === undefined || settings.skuIds.includes(sku.id));
    if (imageType === "sku") {
        const ids = new Set(skuVariants.map((sku) => sku.id));
        if (!skuVariants.length || ids.size !== skuVariants.length || (settings.skuIds && ids.size !== settings.skuIds.length)) throw new Error("请核对本商品的 SKU 选择");
        for (const sku of skuVariants) {
            if (!sku.id || !sku.name.trim()) throw new Error("请补全 SKU 编号和名称");
            if (sku.resourceId && !source.references.some((ref) => ref.role === "sku" && ref.resourceId === sku.resourceId)) throw new Error(sku.name + " 的参考图绑定已失效");
        }
    }
    const variants = imageType === "sku" ? skuVariants : [undefined];
    return [...new Set(settings.languages)].flatMap((language) =>
        variants.map((sku) => {
            const noText = imageType === "white" || settings.noText;
            const draft: EcommerceDraft = {
                ...source,
                imageType,
                count,
                language,
                imageModel,
                ratio,
                resolution,
                noText,
                platform: settings.platform || source.platform,
                style: settings.style || source.style,
                stylePrompt: settings.style && settings.style !== source.style ? "" : source.stylePrompt,
                instruction: settings.instruction.trim(),
                creativeOptions: { ...normalizeCreativeOptions(source), textMode: noText ? "none" : "auto" },
                modelEnabled: imageType !== "white" && source.modelEnabled,
                typeOptions: {},
                agentModel: "",
                directionsTaskId: undefined,
                planningTaskId: undefined,
                creativeDirectionId: undefined,
                creativeRecommendationId: undefined,
                productionGroups: undefined,
                cloneOptions: undefined,
                referenceMode: "product",
                layoutReferences: [],
                layoutReferenceId: undefined,
                skus: sku ? [{ ...sku, count }] : [],
                references: source.references.filter((ref) => ref.role !== "sku" || Boolean(sku && sku.resourceId && ref.resourceId === sku.resourceId)),
            };
            const issue = typeValidation(draft);
            if (issue) throw new Error(issue);
            const copy = !ai && commerceAllowsText(draft) ? settings.copies?.[language]?.trim() : undefined;
            // 精准出图直接绘制输入原文。跨语种时不能只改语言代码再使用原文。
            if (!ai && commerceAllowsText(draft) && language !== source.language && !copy) {
                throw new Error("请在单独设置中填写" + labelOf(languages, language) + "成品文案，或切换 AI 策划、无新增文字");
            }
            return {
                key: JSON.stringify([project.id, project.revision, language, sku?.id || ""]),
                sourceId: project.id,
                sourceRevision: project.revision,
                name: [source.productName, sku?.name, labelOf(languages, language)].filter(Boolean).join(" · "),
                draft,
                copy,
            };
        }),
    );
}

export function directBatchPlan(item: BatchPlanInput) {
    const plan = directCommercePlan(item.draft);
    const copy = item.copy;
    if (copy) plan.images = plan.images.map((image) => ({ ...image, copy }));
    assertCommerceClaimsGrounded(plan, item.draft);
    return plan;
}
