import { expect, test } from "bun:test";
import type { GenerationTask } from "../src/services/api/task-center";
import type { EcommercePlanImage } from "../src/services/api/ecommerce";
import { commerceBatchCounts, commerceFlowNextStep, resolveCommerceFlow, type CommerceFlowInput } from "../src/pages/ecommerce/flow";

const base: CommerceFlowInput = {
    direct: false,
    hasProduct: false,
    hasInstruction: false,
    directionsLoading: false,
    directionsReady: false,
    directionChosen: false,
    planningPending: false,
    planReady: false,
    planCount: 0,
    submitted: 0,
    completed: 0,
    failed: 0,
    saving: 0,
    recoverable: 0,
    cancelled: 0,
    active: 0,
};
const current = (input: Partial<CommerceFlowInput>) => resolveCommerceFlow({ ...base, ...input }).find((step) => step.status === "current");

test("walks the five steps from material to delivery", () => {
    expect(current({})?.key).toBe("material");
    expect(current({ hasProduct: true, hasInstruction: true })?.key).toBe("direction");
    expect(current({ hasProduct: true, hasInstruction: true, directionsLoading: true })).toMatchObject({ key: "direction", running: true });
    expect(current({ hasProduct: true, hasInstruction: true, directionsReady: true })?.detail).toContain("选一套视觉方向");
    expect(current({ hasProduct: true, directionChosen: true, planningPending: true })).toMatchObject({ key: "plan", running: true });
    expect(current({ hasProduct: true, planReady: true, planCount: 8 })?.detail).toContain("方案共 8 张，可先试一张");
    expect(current({ hasProduct: true, planReady: true, planCount: 1 })?.detail).not.toContain("试一张");
    expect(current({ hasProduct: true, planReady: true, planCount: 8, submitted: 8, completed: 3, active: 5, failed: 0 })).toMatchObject({ key: "generate", running: true, detail: "已完成 3 / 8 张，5 张进行中" });
    const delivered = resolveCommerceFlow({ ...base, hasProduct: true, directionChosen: true, planReady: true, planCount: 8, submitted: 8, completed: 8 });
    expect(delivered.map((step) => step.status)).toEqual(["done", "done", "done", "done", "current"]);
});

test("partial delivery waits for confirmation and skipped directions are not marked complete", () => {
    const input = { ...base, planReady: true, planCount: 9, submitted: 1, completed: 1 };
    expect(current(input)).toMatchObject({ running: false, detail: "已完成 1 / 9 张，剩余 8 张待确认生成" });
    expect(current({ ...input, submitting: true })).toMatchObject({ running: true, detail: "已完成 1 / 9 张，剩余 8 张待提交" });
    expect(resolveCommerceFlow(input).map((step) => step.key)).toEqual(["material", "plan", "generate", "deliver"]);
});

test("counts only this round and separates saving, recovery, cancellation and running tasks", () => {
    const tasks = {
        done: { status: "succeeded", outputs: [{ materializedAssetId: "asset" }] },
        previous: { status: "failed" },
        queued: { status: "queued" },
        saving: { status: "succeeded" },
        retry: { status: "succeeded", resultState: "FAILED_RETRYABLE" },
        lost: { status: "failed", canRecoverMedia: true },
        cancelled: { status: "cancelled" },
    } as Record<string, GenerationTask>;
    const images = ["done", "queued", "saving", "retry", "lost", "cancelled", "loading", undefined].map((taskId) => ({ taskId })) as EcommercePlanImage[];
    const counts = commerceBatchCounts(images, tasks);
    expect(counts).toEqual({ completed: 1, active: 2, saving: 1, recoverable: 2, cancelled: 1, failed: 0, submitted: 7 });
    expect(current({ ...counts, planCount: 8 })?.detail).toContain("1 张已取消");
});

test("a follow-up round goes back to directions while the delivered round stays visible", () => {
    const steps = resolveCommerceFlow({ ...base, hasProduct: true, planCount: 8, submitted: 8, completed: 8, directionsLoading: true });
    expect(steps.find((step) => step.status === "current")?.key).toBe("direction");
});

test("failed images are counted and direct projects skip directions and plans", () => {
    expect(current({ hasProduct: true, planCount: 4, submitted: 4, completed: 2, failed: 2 })?.detail).toBe("已完成 2 / 4 张，2 张失败可重试");
    const direct = resolveCommerceFlow({ ...base, direct: true, hasProduct: true, hasInstruction: true });
    expect(direct.map((step) => step.key)).toEqual(["material", "generate", "deliver"]);
    expect(commerceFlowNextStep(direct)).toContain("直接按设置出图");
});

test("完成图片生成后仍须等待排版和采用版本确认", () => {
    const ready = { planCount: 2, submitted: 2, completed: 2, planReady: true };
    for (const deliveryHold of ["还有 1 张需确认排版后交付", "成品版本待核对"]) {
        expect(current({ ...ready, deliveryHold })).toMatchObject({ key: "deliver", detail: deliveryHold });
    }
    expect(current(ready)?.detail).toContain("可导出");
});
