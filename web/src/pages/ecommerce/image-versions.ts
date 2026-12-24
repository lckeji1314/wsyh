import type { EcommerceImageVersion, EcommercePlan, EcommercePlanImage } from "@/services/api/ecommerce";
import type { GenerationTask } from "@/services/api/task-center";
import { commerceImageStatus } from "./flow";

function versionFields({ prompt, copy, negativePrompt, manualPrompt, imageModel, ratio, resolution, productReferenceIds }: EcommercePlanImage | EcommerceImageVersion) {
    return { prompt, copy, negativePrompt, manualPrompt, imageModel, ratio, resolution, productReferenceIds: productReferenceIds?.slice() };
}

function snapshot(image: EcommercePlanImage, taskId: string): EcommerceImageVersion {
    return { id: taskId, taskId, ...versionFields(image) };
}

// 作品 ID 决定轮次内的位置，版本 ID 仅指向生成任务，不能用它覆盖作品 ID。
export function commerceVersionImage(image: EcommercePlanImage, taskId: string): EcommercePlanImage {
    if (taskId && image.taskId === taskId) return image;
    const version = image.versions?.find((item) => item.taskId === taskId);
    if (!version || !taskId) throw new Error("版本已变化，请重新打开作品");
    return { ...image, taskId, ...versionFields(version), resourceId: undefined, assetId: undefined, deliveryStatus: undefined };
}

export function versionedCommerceImage(original: EcommercePlanImage, edited: EcommercePlanImage, taskId: string, editRequest?: string, replaceFailed = false): EcommercePlanImage {
    if (!taskId || !original.taskId || original.id !== edited.id) throw new Error("无法确认改稿来源，请重新打开作品");
    const versions = [...(original.versions || [])];
    if (!versions.some((item) => item.taskId === original.taskId)) versions.unshift(snapshot(original, original.taskId));
    if (!versions.some((item) => item.taskId === taskId)) {
        if (versions.length >= 50) throw new Error("此图片已保留50个版本，请新建图片继续生成");
        versions.push({ ...snapshot(edited, taskId), editRequest: editRequest?.trim() || undefined, createdAt: new Date().toISOString() });
    }
    const updated = { ...original, roundId: edited.roundId, versions };
    return replaceFailed ? commerceVersionImage(updated, taskId) : updated;
}

export function commerceVersionTasks(images: EcommercePlanImage[]) {
    const ids = new Set<string>();
    for (const image of images) {
        if (image.taskId) ids.add(image.taskId);
        for (const version of image.versions || []) if (version.taskId) ids.add(version.taskId);
    }
    return [...ids];
}

export function assertCommerceSample(plan: EcommercePlan, sample: NonNullable<EcommercePlan["sample"]>, tasks: Record<string, GenerationTask>) {
    const source = plan.images.find((image) => image.id === sample.imageId);
    if (!source || !sample.resourceId || commerceImageStatus(tasks[sample.taskId]) !== "completed") throw new Error("请先等待样稿保存完成，或重新选择可用版本");
    commerceVersionImage(source, sample.taskId);
    return source;
}
