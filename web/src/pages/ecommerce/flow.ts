import type { EcommercePlanImage } from "@/services/api/ecommerce";
import type { GenerationTask } from "@/services/api/task-center";

export function imageResultAsset(task?: GenerationTask) {
    return task?.outputs?.find((output) => output.materializedAssetId)?.materializedAssetId;
}

/** 同一张图的进度、可交付状态和恢复方式必须一致。只有已保存的资产才能交付。 */
export function commerceImageStatus(task?: GenerationTask) {
    if (!task) return "active";
    if (task.status === "cancelled") return "cancelled";
    if (task.status === "failed") return task.canRecoverMedia ? "recoverable" : "failed";
    if (task.status !== "succeeded") return "active";
    if (imageResultAsset(task)) return "completed";
    return task.resultState === "FAILED_RETRYABLE" || task.resultState === "FAILED_PERMANENT" ? "recoverable" : "saving";
}

export function commerceBatchCounts(images: EcommercePlanImage[], tasks: Record<string, GenerationTask>) {
    const counts = { submitted: 0, completed: 0, active: 0, failed: 0, cancelled: 0, saving: 0, recoverable: 0 };
    for (const image of images) {
        if (!image.taskId) continue;
        counts.submitted++;
        counts[commerceImageStatus(tasks[image.taskId])]++;
    }
    return counts;
}

/**
 * 电商创作的一条完整流程：准备素材 → 选视觉方向 → 确认方案 → 生成图片 → 交付。
 * 页面状态很多，这里只把它们折算成「现在在哪一步、这一步在做什么」，供进度条和下一步提示共用。
 */
export type CommerceFlowStepKey = "material" | "direction" | "plan" | "generate" | "deliver";
export type CommerceFlowStepStatus = "done" | "current" | "todo";
export type CommerceFlowStep = { key: CommerceFlowStepKey; label: string; status: CommerceFlowStepStatus; detail: string; running: boolean };

export type CommerceFlowInput = ReturnType<typeof commerceBatchCounts> & {
    /** 直接生成的轮次没有方向和方案两步。 */
    direct: boolean;
    hasProduct: boolean;
    hasInstruction: boolean;
    directionsLoading: boolean;
    /** 四套方向已经出来，等用户选。 */
    directionsReady: boolean;
    directionChosen: boolean;
    planningPending: boolean;
    /** 本轮方案已经写好（还没提交出图也算）。 */
    planReady: boolean;
    planCount: number;
    submitting?: boolean;
    deliveryHold?: string;
};

const labels: Record<CommerceFlowStepKey, string> = {
    material: "准备素材",
    direction: "选视觉方向",
    plan: "确认方案",
    generate: "生成图片",
    deliver: "导出交付",
};

function currentStep(input: CommerceFlowInput): CommerceFlowStepKey {
    // 正在进行的分析优先：上一轮已交付后继续下一组时，进度回到选方向 / 策划。
    if (!input.direct && input.planningPending) return "plan";
    if (!input.direct && (input.directionsLoading || input.directionsReady)) return "direction";
    if (input.submitted > 0 || input.submitting) return input.planCount > 0 && input.completed >= input.planCount ? "deliver" : "generate";
    if (input.direct) return input.hasProduct && input.hasInstruction ? "generate" : "material";
    if (input.planReady || input.directionChosen) return "plan";
    return input.hasProduct && input.hasInstruction ? "direction" : "material";
}

function stepDetail(key: CommerceFlowStepKey, input: CommerceFlowInput): string {
    switch (key) {
        case "material":
            return !input.hasProduct ? "添加商品图或填写商品资料" : input.direct ? "描述想要的画面，或点选描述短语" : "可直接分析商品并策划，也可补充本轮需求";
        case "direction":
            return input.directionsLoading ? "正在识别商品并推荐 4 套视觉方向" : input.directionsReady ? "选一套视觉方向，再决定先看方案或按报价生成" : "点击「开始策划」查看方案，也可以先推荐视觉方向";
        case "plan":
            if (input.planningPending) return `正在策划每张图的画面和文案，${input.directionChosen ? "张数或报价有变化时会请你确认" : "完成后请审阅方案再出图"}`;
            return input.planReady ? `方案共 ${input.planCount} 张，${input.planCount > 1 ? "可先试一张或勾选出图" : "审阅后确认出图"}` : "按选定方向生成图片方案";
        case "generate": {
            if (!input.submitted && !input.submitting) return input.direct ? "填写画面描述后可直接按设置出图" : "确认方案后逐张出图";
            const pending = input.planCount - input.submitted;
            const status = [`已完成 ${input.completed} / ${input.planCount} 张`];
            if (input.active) status.push(`${input.active} 张进行中`);
            if (input.saving) status.push(`${input.saving} 张保存中`);
            if (input.failed) status.push(`${input.failed} 张失败可重试`);
            if (input.recoverable) status.push(`${input.recoverable} 张保存失败，可重新保存`);
            if (input.cancelled) status.push(`${input.cancelled} 张已取消`);
            if (pending > 0) status.push(`剩余 ${pending} 张${input.submitting ? "待提交" : "待确认生成"}`);
            return status.join("，");
        }
        case "deliver":
            return input.deliveryHold || "全部完成，已保存到素材库，可导出、做成视频或继续下一组";
    }
}

export function resolveCommerceFlow(input: CommerceFlowInput): CommerceFlowStep[] {
    const skippingDirection = !input.directionChosen && !input.directionsReady && !input.directionsLoading && (input.planningPending || input.planReady || input.submitted > 0);
    const keys: CommerceFlowStepKey[] = input.direct ? ["material", "generate", "deliver"] : skippingDirection ? ["material", "plan", "generate", "deliver"] : ["material", "direction", "plan", "generate", "deliver"];
    const current = keys.indexOf(currentStep(input));
    return keys.map((key, index) => {
        // 交付是终点：到了这一步就算完成，同时保持高亮提示下一步可做的事。
        const status: CommerceFlowStepStatus = index < current ? "done" : index === current ? "current" : "todo";
        const running = status === "current" && ((key === "direction" && input.directionsLoading) || (key === "plan" && input.planningPending) || (key === "generate" && (input.active > 0 || input.saving > 0 || Boolean(input.submitting))));
        return { key, label: labels[key], status, detail: status === "todo" ? "" : stepDetail(key, input), running };
    });
}

/** 当前这一步的说明，作品区空态和进度条共用同一句话。 */
export function commerceFlowNextStep(steps: CommerceFlowStep[]) {
    return steps.find((step) => step.status === "current")?.detail || "";
}
