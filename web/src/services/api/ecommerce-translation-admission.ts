import { http } from "./request";
import type { CreateTaskInput, GenerationTask } from "./task-center";

export type TranslationPrice = { quoteKey: string; maxChargeMicrocredits: number; estimated: boolean };

function batchPath(batchId: string) {
    if (!batchId.trim()) throw new Error("请选择已保存的翻译批次");
    return "/ecommerce/translations/" + encodeURIComponent(batchId);
}

export async function quoteTranslationTask(batchId: string, request: CreateTaskInput, signal: AbortSignal) {
    const quote = await http.post<TranslationPrice>(batchPath(batchId) + "/quote", { request }, { signal });
    if (!quote?.quoteKey?.trim() || !Number.isSafeInteger(quote.maxChargeMicrocredits) || quote.maxChargeMicrocredits < 0) throw new Error("未取得有效的翻译报价，请重新核价");
    return quote;
}

export async function submitTranslationTask(batchId: string, request: CreateTaskInput, price: TranslationPrice) {
    const { task } = await http.post<{ task: GenerationTask }>(batchPath(batchId) + "/submit", { request, quoteKey: price.quoteKey, maxChargeMicrocredits: price.maxChargeMicrocredits });
    if (!task?.id) throw new Error("暂未收到翻译任务回执，请稍后同步");
    window.dispatchEvent(new CustomEvent("wallet:updated"));
    return task;
}
