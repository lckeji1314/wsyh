import type { EcommerceDraft, EcommercePlan, EcommercePlanImage } from "@/services/api/ecommerce";
import { createClientUUID } from "@/lib/client-id";
import { commerceInputSignature } from "./planner";
import { emptyEcommerceDraft } from "@/services/api/ecommerce";

export function nextCommerceProductRound(draft: EcommerceDraft, plan: EcommercePlan | null): EcommerceDraft {
    const preferences = draft.productProfile;
    const base = emptyEcommerceDraft("single");
    const keepModel = preferences?.keepModel && draft.modelEnabled;
    return {
        ...draft,
        style: preferences?.keepStyle ? draft.style : base.style,
        stylePrompt: preferences?.keepStyle ? draft.stylePrompt || plan?.visualStrategy || "" : "",
        modelEnabled: Boolean(keepModel),
        primaryModelResourceId: keepModel ? draft.primaryModelResourceId : undefined,
        instruction: preferences?.keepInstruction ? draft.instruction : "",
        productionGroups: draft.productionGroups?.map(({ id, count, ratio }) => ({ id, count, ratio })),
        creativeRecommendationId: undefined,
        creativeDirectionId: undefined,
        planningTaskId: undefined,
        directionsTaskId: undefined,
        pricePosition: "",
        typeOptions: draft.imageType === "marketing" ? draft.typeOptions : {},
    };
}

export function draftWithImageCounts(draft: EcommerceDraft, images: EcommercePlanImage[]): EcommerceDraft {
    const groups = draft.productionGroups?.map((group) => ({ ...group, count: images.filter((image) => image.groupId === group.id).length })).filter((group) => group.count);
    if (groups?.length && groups.reduce((sum, group) => sum + group.count, 0) !== images.length) throw new Error("有图片缺少制作分组，请检查清单");
    return { ...draft, count: Math.max(1, images.length), productionGroups: groups?.length ? groups : undefined };
}

export function resizedCommercePlan(plan: EcommercePlan, draft: EcommerceDraft, images: EcommercePlanImage[]): EcommercePlan {
    const sample = plan.sample;
    return {
        ...plan,
        images,
        inputSignature: commerceInputSignature(draft),
        sample: sample && images.some((image) => image.id === sample.imageId) ? sample : undefined,
        trialImageId: images.some((image) => image.id === plan.trialImageId) ? plan.trialImageId : undefined,
    };
}

export function commerceCanvasImages(plan: EcommercePlan | null): EcommercePlanImage[] {
    return plan ? [...(plan.previousImages || []), ...plan.images] : [];
}

/** 各轮分开编号。按对象索引，避免不同轮次复用的图片 ID 覆盖彼此。 */
export function commerceImagePositions(plan: EcommercePlan | null) {
    const positions = new Map<EcommercePlanImage, number>();
    const counts = new Map<string | undefined, number>();
    for (const image of plan?.previousImages || []) {
        const index = counts.get(image.roundId) ?? 0;
        positions.set(image, index);
        counts.set(image.roundId, index + 1);
    }
    plan?.images.forEach((image, index) => positions.set(image, index));
    return positions;
}

/** 计划内的图片编号可能跨轮复用。交付只认选中的任务版本，未选择时仅处理本轮。 */
export function commerceDeliveryImages(plan: EcommercePlan | null, selectedTaskIds: ReadonlySet<string>): EcommercePlanImage[] {
    if (!selectedTaskIds.size) return plan?.images || [];
    const seen = new Set<string>();
    const active = new Set(plan?.images.map((image) => image.taskId));
    return [...(plan?.previousImages ?? []).filter((image) => !active.has(image.taskId)), ...(plan?.images ?? [])].filter((image) => {
        if (!image.taskId || !selectedTaskIds.has(image.taskId) || seen.has(image.taskId)) return false;
        seen.add(image.taskId);
        return true;
    });
}

/** Archive admitted tasks only. Pending sketches never become historical results. */
export function archiveCommercePlan(plan: EcommercePlan | null, source?: EcommerceDraft): EcommercePlan | null {
    if (!plan) return null;
    const previousImages = [
        ...new Map(
            commerceCanvasImages(plan)
                .filter((image) => image.taskId)
                .map((image) => [JSON.stringify([image.roundId, image.id, image.taskId]), image.sourceDraft || !source ? image : { ...image, sourceDraft: source }]),
        ).values(),
    ];
    return previousImages.length ? { ...plan, images: [], previousImages, sample: undefined, trialImageId: undefined } : null;
}

export function continueCommercePlan(next: EcommercePlan, previous: EcommercePlan | null, source?: EcommerceDraft): EcommercePlan {
    const previousImages = commerceCanvasImages(archiveCommercePlan(previous, source));
    const ids = new Set(previousImages.map((image) => image.id));
    const images = next.images.map((image) => {
        const id = ids.has(image.id) ? createClientUUID() : image.id;
        ids.add(id);
        return id === image.id ? image : { ...image, id };
    });
    return { ...next, images, previousImages };
}

export function updateCommerceCanvasImage(plan: EcommercePlan, id: string, update: (image: EcommercePlanImage) => EcommercePlanImage): EcommercePlan {
    const apply = (image: EcommercePlanImage) => (image.id === id ? update(image) : image);
    return { ...plan, images: plan.images.map(apply), previousImages: plan.previousImages?.map(apply) };
}
