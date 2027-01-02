import { sha256Hex } from "@/lib/sha256";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { saveCreativeRecord, type CreativeRecord } from "@/services/api/creative-library";
import { parseBackendGenerationResult } from "@/services/api/generation-task";
import { queryGenerationTask, queryRemakeAnalysisOperation, waitForGenerationTask, type GenerationTask } from "@/services/api/task-center";
import { parseReverseResult, type ReversePromptInput } from "./reverse-prompt";
import type { AnalysisOptions, RemakeDraft, RemakePlan } from "./types";

type Receipt = { operationId: string; taskId?: string; issue?: "cancelled" | "failed" | "invalid" };
export type AnalysisRecovery = {
    signature: string;
    total: number;
    completed: { operationId: string; taskId: string; plan: RemakePlan }[];
    current?: Receipt;
};
export type AnalysisData = {
    type: "analysis";
    draft: RemakeDraft & { options: AnalysisOptions };
    recovery: AnalysisRecovery;
};
export type AnalysisRecord = CreativeRecord<AnalysisData>;
type InputBatch = { input: ReversePromptInput; prompt: string };

// 顺序由调用方指定，避免归档后 JSON 对象的键顺序改变。只存摘要和校验过的分镜，不存渠道配置与模型原文。
export async function analysisSignature(inputs: InputBatch[]) {
    const { options, source } = inputs[0].input;
    return sha256Hex(
        JSON.stringify([
            source.kind,
            source.resourceId,
            options.model,
            options.thinkingLevel,
            options.mode,
            options.modules,
            options.goal,
            inputs.map(({ input, prompt }) => [
                prompt,
                input.video,
                input.hasAudio,
                input.durationMs,
                input.shots.map((s) => [s.index, s.startMs, s.endMs, s.first.resourceId, s.middle.resourceId, s.last.resourceId]),
                input.frames.map((f) => [f.shotIndex, f.role, f.resourceId, f.timeMs]),
            ]),
        ]),
    );
}

function validReceiptId(id: unknown) {
    return typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id);
}

export function validRecovery(value?: AnalysisRecovery): value is AnalysisRecovery {
    return (
        !!value &&
        typeof value.signature === "string" &&
        Number.isSafeInteger(value.total) &&
        value.total > 0 &&
        Array.isArray(value.completed) &&
        value.completed.length <= value.total &&
        value.completed.every(
            (c) => validReceiptId(c?.taskId) && validReceiptId(c.operationId) && Array.isArray(c.plan?.shots) && c.plan.shots.every((shot) => typeof shot?.id === "string" && typeof shot.title === "string" && typeof shot.prompt === "string"),
        ) &&
        (!value.current || (value.completed.length < value.total && validReceiptId(value.current.operationId) && (value.current.taskId === undefined || validReceiptId(value.current.taskId))))
    );
}

export function analysisArchive(draft: AnalysisData["draft"], initial: AnalysisRecord | undefined, onSaved: (record: AnalysisRecord) => void) {
    const session = captureUserSession();
    let record = initial;
    return async (recovery: AnalysisRecovery) => {
        assertCurrentUserSession(session);
        const saved = await saveCreativeRecord<AnalysisData>({
            kind: "remake",
            id: record?.id,
            version: record?.version,
            name: record?.name || (draft.source.name.trim() || "视频复刻").slice(0, 100),
            data: { type: "analysis", draft, recovery },
        });
        assertCurrentUserSession(session);
        record = saved;
        onSaved(saved);
    };
}

function checkReceipt(task: GenerationTask, current: Receipt, input: ReversePromptInput) {
    const meta = JSON.parse(task.inputJson || "{}")?.metadata;
    if (
        !task.id ||
        (current.taskId && task.id !== current.taskId) ||
        task.type !== "canvas_text" ||
        meta?.source !== "remake" ||
        meta.stage !== "analysis" ||
        meta.clientOperationId !== current.operationId ||
        meta.batchIndex !== input.batchIndex - 1 ||
        meta.batchCount !== input.batchCount
    )
        throw new Error("任务回执与这批分析不匹配，请到任务中心核对");
}

export function decodeAnalysis(task: GenerationTask, input: ReversePromptInput) {
    const { text, skillReview } = parseBackendGenerationResult(task);
    if (!text?.trim()) throw new Error("模型未返回分析内容");
    const plan = parseReverseResult(text, input);
    if (skillReview?.status === "needs_review") {
        const message = skillReview.message || "请核对分析稿后再采用";
        plan.uncertainty = [plan.uncertainty, `第 ${input.batchIndex}/${input.batchCount} 批待复核：${message}`].filter(Boolean).join(" · ");
    }
    return { plan, length: text.length };
}

export function completeBatch(state: AnalysisRecovery, operationId: string, taskId: string, plan: RemakePlan): AnalysisRecovery {
    return { signature: state.signature, total: state.total, completed: [...state.completed, { operationId, taskId, plan }] };
}

// 每次只允许一个在途批次。回执未知时先查询；服务端未找到也只能用同一个操作号，不得换号重发。
export async function restoreAnalysis(state: AnalysisRecovery, input: ReversePromptInput, signal: AbortSignal) {
    const current = state.current!;
    const session = captureUserSession();
    const task = current.taskId ? await queryGenerationTask(current.taskId, { signal }) : await queryRemakeAnalysisOperation(current.operationId, signal);
    assertCurrentUserSession(session);
    signal.throwIfAborted();
    if (!task) return { operationId: current.operationId, notice: `第 ${input.batchIndex} 批未查到回执，确认后将沿用原操作号提交。` };
    checkReceipt(task, current, input);
    if (task.status === "failed" || task.status === "cancelled") {
        if (task.billing && !["refunded", "settled"].includes(task.billing.status)) throw new Error("原任务账单尚未确认，请先到任务中心核对");
        return { notice: `第 ${input.batchIndex} 批原任务已${task.status === "failed" ? "失败" : "取消"}，确认后将重新提交该批。` };
    }
    const completed = task.status === "succeeded" ? task : await waitForGenerationTask(task.id, { initialTask: task, signal });
    assertCurrentUserSession(session);
    checkReceipt(completed, current, input);
    try {
        const { plan } = decodeAnalysis(completed, input);
        return { restored: completeBatch(state, current.operationId, completed.id, plan) };
    } catch {
        return { notice: `第 ${input.batchIndex} 批已完成，但重新读取后仍无法校验结果。原任务可能已收费，确认后将重新付费分析该批。` };
    }
}
