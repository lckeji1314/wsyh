import { createClientUUID } from "@/lib/client-id";
import { ApiError } from "@/services/api/request";
import type { TranslationBatch, TranslationOrder } from "@/services/api/ecommerce-translation";
import type { AiConfig } from "@/stores/use-config-store";
import { canReflow, orderFor, parseTranslationDetection, parseTranslationTexts, protectLine, translationLanguage, translationPrompt, translationStageNames, withOrder, type TranslationStep } from "./translation-draft";
import { localLayout, localRead } from "./translation-local";
import { canRetryTranslationJob, prepareTranslationJob, submitTranslationJob, waitTranslationJob, type PreparedTranslationJob } from "./translation-model";

type Entry = { step: TranslationStep; prepared?: PreparedTranslationJob };
export type TranslationQuote = {
    batchId: string;
    revision: number;
    entries: Entry[];
    model: string;
    amount: number;
    estimated: boolean;
    deferred?: number;
};
export type RunContext = {
    signal: AbortSignal;
    check: () => void;
    progress: (label: string) => void;
    save: (draft: TranslationBatch) => Promise<TranslationBatch>;
    critical: (value: boolean) => void;
};

export const messageOf = (error: unknown) => (error instanceof Error ? error.message : "操作失败，请稍后重试");

export async function translationQuote(ctx: RunContext, batch: TranslationBatch, steps: TranslationStep[], config: AiConfig, model: string) {
    const quote: TranslationQuote = { batchId: batch.id, revision: batch.revision, entries: [], amount: 0, model, estimated: false };
    for (const [i, step] of steps.entries()) {
        ctx.check();
        ctx.progress("核价 " + (i + 1) + " / " + steps.length);
        if (canReflow(batch, step)) {
            quote.entries.push({ step });
            continue;
        }
        const image = batch.images[step.index];
        let prepared: PreparedTranslationJob;
        try {
            prepared = await prepareTranslationJob(
                config,
                {
                    stage: step.stage,
                    batchId: batch.id,
                    language: step.language,
                    sourceResourceId: image.resourceId,
                    model,
                    prompt: translationPrompt(batch, step),
                    width: image.width,
                    height: image.height,
                },
                ctx.signal,
            );
        } catch (cause) {
            ctx.check();
            if (!(cause instanceof ApiError) || cause.status !== 429 || !quote.entries.length) throw new Error(title(batch, step) + " · " + messageOf(cause));
            quote.deferred = steps.length - i;
            break;
        }
        if (!prepared.operationId || !Number.isSafeInteger(prepared.priceMicrocredits) || prepared.priceMicrocredits < 0 || !Number.isSafeInteger(quote.amount + prepared.priceMicrocredits)) throw new Error("翻译报价无效，请重新核价");
        quote.amount += prepared.priceMicrocredits;
        quote.estimated ||= prepared.estimated;
        quote.entries.push({ step, prepared });
    }
    return quote;
}

function failed(order: TranslationOrder, error: unknown): TranslationOrder {
    return { ...order, state: "failed", error: messageOf(error).slice(0, 180) };
}

function title(batch: TranslationBatch, step: TranslationStep) {
    return [translationStageNames[step.stage], batch.images[step.index].name, step.language && translationLanguage(step.language)].filter(Boolean).join(" · ");
}

async function finish(ctx: RunContext, batch: TranslationBatch, step: TranslationStep, order: TranslationOrder) {
    const image = batch.images[step.index];
    const success: TranslationOrder = { ...order, state: "succeeded" };
    if (order.local && step.stage === "detect") {
        const rows = await localRead(image, ctx.signal);
        if (rows.length > 100) throw new Error("原图超过 100 行，请分开处理");
        return withOrder(batch, step, success, { lines: rows.map(protectLine) });
    }
    if (order.local && step.stage === "render") {
        const target = image.targets?.find((row) => row.language === step.language);
        if (!step.language || !target?.texts?.length || !canReflow(batch, step)) throw new Error("精排资料已变化，请重新核对");
        const { resourceId } = await localLayout(image, target.texts, step.language, order.operationId, ctx.signal);
        if (!resourceId || resourceId === image.resourceId) throw new Error("未收到新的排版成品");
        return withOrder(batch, step, success, { resultResourceId: resourceId });
    }
    const received = await waitTranslationJob(order.operationId, order.taskId, ctx.signal, { batchId: batch.id, sourceResourceId: image.resourceId, stage: step.stage, language: step.language });
    ctx.check();
    success.taskId = received.taskId;
    try {
        if (step.stage === "render") {
            if (!received.resourceId || received.resourceId === image.resourceId) throw new Error("译图尚未另存，请在任务中心核对");
            return withOrder(batch, step, success, { resultResourceId: received.resourceId });
        }
        if (step.stage === "translate") return withOrder(batch, step, success, { texts: parseTranslationTexts(image, received.text) });
        return withOrder(batch, step, success, { lines: parseTranslationDetection(received.text) });
    } catch (error) {
        return withOrder(batch, step, failed(success, error));
    }
}

export async function syncTranslations(ctx: RunContext, initial: TranslationBatch, steps: TranslationStep[]) {
    let batch = initial;
    const issues: string[] = [];
    for (const [i, step] of steps.entries()) {
        ctx.check();
        const order = orderFor(batch, step);
        if (order?.state !== "submitted") continue;
        ctx.progress("同步 " + (i + 1) + " / " + steps.length + " · " + title(batch, step));
        // The server resolves missing task IDs on GET and locks this operation on PUT.
        // A late receipt rejects the transition, leaving the original charge untouched.
        if (!order.local && !order.taskId) {
            batch = await ctx.save(withOrder(batch, step, failed(order, new Error("此项尚未受理，请重新核价"))));
            continue;
        }
        let next: TranslationBatch;
        try {
            next = await finish(ctx, batch, step, order);
        } catch (error) {
            ctx.check();
            if (!order.local && !canRetryTranslationJob(error)) {
                issues.push(title(batch, step) + " · " + messageOf(error));
                continue;
            }
            next = withOrder(batch, step, failed(order, error));
        }
        batch = await ctx.save(next);
    }
    if (issues.length) throw new Error(issues[0] + "。还有 " + issues.length + " 项回执待核对，请稍后同步，不会再次下单。");
}

export async function runTranslations(ctx: RunContext, initial: TranslationBatch, quote: TranslationQuote) {
    if (quote.batchId !== initial.id || quote.revision !== initial.revision) throw new Error("翻译批次已变化，请重新核价");
    let batch = initial;
    const sync: TranslationStep[] = [];
    for (const [i, { step, prepared }] of quote.entries.entries()) {
        ctx.check();
        if (orderFor(batch, step)?.state === "submitted") throw new Error("任务已提交，请同步原回执");
        ctx.progress(i + 1 + " / " + quote.entries.length + " · " + title(batch, step));
        const order: TranslationOrder = { operationId: prepared?.operationId ?? createClientUUID(), state: "submitted", local: !prepared };
        if (!prepared && step.stage !== "detect" && !canReflow(batch, step)) throw new Error("未取得模型报价，请重新核价");
        if (!prepared) {
            let next: TranslationBatch;
            try {
                next = await finish(ctx, batch, step, order);
            } catch (error) {
                ctx.check();
                next = withOrder(batch, step, failed(order, error));
            }
            batch = await ctx.save(next);
            continue;
        }
        // Save the operation identity before a charged call. A lost receipt is reconciled, never resubmitted.
        ctx.critical(true);
        try {
            batch = await ctx.save(withOrder(batch, step, order));
            ctx.check();
            let taskId: string;
            try {
                taskId = await submitTranslationJob(prepared, ctx.signal);
                if (!taskId) throw new Error("提交回执缺少任务号");
            } catch (error) {
                ctx.check();
                if (!canRetryTranslationJob(error)) throw new Error(messageOf(error) + "。提交结果待核对，请同步回执。");
                await ctx.save(withOrder(batch, step, failed(order, error)));
                throw error;
            }
            batch = await ctx.save(withOrder(batch, step, { ...order, taskId }));
            sync.push(step);
        } finally {
            ctx.critical(false);
        }
    }
    await syncTranslations(ctx, batch, sync);
}
