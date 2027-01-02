import { http } from "./request";
import type { CreateTaskInput } from "./task-center";

export type BatchPlanningRequest = { request: CreateTaskInput; projectRevision: number };
export type BatchPlanningPrice = { maxChargeMicrocredits: number; quoteKey: string };
export type ApprovedBatchPlanningRequest = BatchPlanningRequest & BatchPlanningPrice & { idempotencyKey: string };

export async function quoteBatchPlanning(input: BatchPlanningRequest, signal?: AbortSignal) {
    const price = await http.post<BatchPlanningPrice>("/ecommerce/planning/quote", input, { signal });
    if (!price?.quoteKey?.trim() || !Number.isSafeInteger(price.maxChargeMicrocredits) || price.maxChargeMicrocredits < 0) throw new Error("未取得有效的策划费用上限，请重新询价");
    return { maxChargeMicrocredits: price.maxChargeMicrocredits, quoteKey: price.quoteKey };
}
