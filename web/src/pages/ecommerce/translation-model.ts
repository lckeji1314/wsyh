import { createClientUUID } from "@/lib/client-id";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import { modelCompatibilityError, modelPromptLengthError, modelRequestOptions, resolveModelGenerationDefaults } from "@/lib/model-selection";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { workspaceTeamId } from "@/lib/workspace-routes";
import { quoteTranslationTask, submitTranslationTask, type TranslationPrice } from "@/services/api/ecommerce-translation-admission";
import { parseBackendGenerationResult, prepareBackendGenerationTask } from "@/services/api/generation-task";
import { ApiError } from "@/services/api/request";
import { refreshResource, resourceIdFromStorageKey, resourceStorageKey } from "@/services/api/resources";
import { isGenerationTaskTerminalError, waitForGenerationTask, type CreateTaskInput, type GenerationTask } from "@/services/api/task-center";
import { resolveModelChannel, selectableModelsByCapability, type AiConfig } from "@/stores/use-config-store";
import { supportedImageSize } from "./catalog";
import type { TranslationStage } from "./translation-draft";

export type TranslationJob = {
    stage: TranslationStage;
    batchId: string;
    sourceResourceId: string;
    model: string;
    prompt: string;
    language?: string;
    operationId?: string;
    width?: number;
    height?: number;
};

export type PreparedTranslationJob = Readonly<{ operationId: string; priceMicrocredits: number; estimated: boolean }>;
export type TranslationReceipt = { taskId: string; text?: string; resourceId?: string };

const recoveryNode = (operationId: string) => "commerce-translation-" + operationId;

export function translationModels(config: AiConfig, stage: TranslationStage) {
    const mode = stage === "render" ? "image" : "text";
    return selectableModelsByCapability(config, mode).filter((model) => {
        if (resolveModelChannel(config, model).scope !== "system") return false;
        const capability = modelCapabilityConfigFor(config, model)[mode];
        return !!capability && (stage === "translate" || capability.references.maxImages > 0);
    });
}

function personalSession() {
    const session = captureUserSession();
    if (workspaceTeamId || !session.userId || session.userId === "guest") throw new Error("请先登录个人工作区再翻译商品图片");
    return session;
}

async function reference(job: TranslationJob, userId: string, maxBytes: number | undefined, signal: AbortSignal) {
    if (job.stage === "translate") return [];
    const media = await refreshResource(job.sourceResourceId);
    signal.throwIfAborted();
    if (media.userId !== userId || media.id !== job.sourceResourceId || media.kind !== "image" || media.status !== "ready") throw new Error("待翻译图片尚未保存或无权使用");
    if (maxBytes && maxBytes > 0 && media.size > maxBytes) throw new Error("图片超过模型允许的大小，请更换模型或另选小图");
    return [
        {
            id: media.id,
            storageKey: resourceStorageKey(media.id),
            name: "待翻译商品图片",
            type: media.mimeType,
            dataUrl: "",
            bytes: media.size,
            width: media.width || job.width,
            height: media.height || job.height,
            role: "reference" as const,
        },
    ];
}

export async function prepareTranslationJob(base: AiConfig, job: TranslationJob, signal: AbortSignal): Promise<PreparedTranslationJob> {
    signal.throwIfAborted();
    const session = personalSession();
    const { batchId, stage, model, sourceResourceId } = job;
    const language = job.language?.trim() || "";
    const prompt = job.prompt.trim();
    if (!batchId.trim() || !sourceResourceId.trim() || !prompt || (stage !== "detect" && (!language || language === "auto"))) throw new Error("请核对翻译批次、图片、目标语言和译稿");
    if (!translationModels(base, stage).includes(model)) throw new Error("所选模型不可用或不支持这项操作，请重新选择");
    const mode = stage === "render" ? "image" : "text";
    const profile = modelCapabilityConfigFor(base, model);
    const referenceImages = await reference(job, session.userId, profile[mode]?.references.maxImageBytes, signal);
    assertCurrentUserSession(session);
    const config: AiConfig = { ...base, model, taskWorkflowProvider: "model", count: "1" };
    if (mode === "image" && profile.image) {
        const { width, height } = referenceImages[0];
        const size = profile.image.size;
        const preferred = width && height && size.parameter !== "none" && size.values.length ? supportedImageSize(width + "x" + height, size.values, size.default) : size.default;
        Object.assign(config, resolveModelGenerationDefaults(base, model, "image", { size: preferred, count: "1" }), { imageModel: model });
    } else {
        config.textModel = model;
    }
    const input = { textCount: 1, characterCount: 0, imageCount: referenceImages.length, referenceImageCount: referenceImages.length, videoCount: 0, audioCount: 0 };
    const requirements = { capability: mode, prompt, input, options: modelRequestOptions(config, mode) } as const;
    const issue = modelPromptLengthError(config, model, mode, prompt) || modelCompatibilityError(config, model, requirements);
    if (issue) throw new Error(issue);
    const operationId = job.operationId ?? createClientUUID();
    if (!operationId.trim()) throw new Error("翻译操作号无效");
    const task = await prepareBackendGenerationTask({
        config,
        mode,
        prompt,
        referenceImages,
        signal,
        clientOperationId: operationId,
        streamText: profile.text?.streaming !== false,
        metadata: { source: "ecommerce-translation", nodeId: recoveryNode(operationId), stage, translationBatchId: batchId, sourceResourceId, language },
    });
    assertCurrentUserSession(session);
    const provider = task.input?.config;
    if (provider && typeof provider === "object") {
        for (const key of ["apiKey", "secretKey", "baseUrl", "headers", "capabilityConfig", "systemPrompt"]) Reflect.deleteProperty(provider, key);
    }
    task.idempotencyKey = operationId;
    const price = await quoteTranslationTask(batchId, task, signal);
    signal.throwIfAborted();
    assertCurrentUserSession(session);
    const prepared = Object.freeze({ operationId, priceMicrocredits: price.maxChargeMicrocredits, estimated: price.estimated });
    pending.set(prepared, { session, batchId, task, price });
    return prepared;
}

// 只有当前页面保有完整的已报价请求。持久化只记录操作号和任务回执。
const pending = new WeakMap<PreparedTranslationJob, { session: ReturnType<typeof captureUserSession>; batchId: string; task: CreateTaskInput; price: TranslationPrice }>();

class RetryableTranslationError extends Error {}

export function canRetryTranslationJob(error: unknown) {
    return error instanceof RetryableTranslationError;
}

export async function submitTranslationJob(prepared: PreparedTranslationJob, signal: AbortSignal) {
    const entry = pending.get(prepared);
    if (!entry) throw new Error("该报价已失效或已提交，请同步原任务");
    pending.delete(prepared);
    const { session, task: request, price, batchId } = entry;
    signal.throwIfAborted();
    assertCurrentUserSession(session);
    try {
        // 服务器在创建前核对同一份请求、单项上限与当前价格，网络异常只查原操作号。
        const task = await submitTranslationTask(batchId, request, price);
        assertCurrentUserSession(session);
        verifyReceipt(task, prepared.operationId);
        return task.id;
    } catch (error) {
        if (error instanceof ApiError && ([400, 401, 403, 413, 422, 429].includes(error.status ?? 0) || error.reason === "translation_quote_changed")) throw new RetryableTranslationError(error.message);
        throw error;
    }
}

type TranslationStep = Pick<TranslationJob, "batchId" | "sourceResourceId" | "stage" | "language">;

function verifyReceipt(task: GenerationTask, operationId: string, step?: TranslationStep) {
    const metadata = JSON.parse(task.inputJson || "{}")?.metadata;
    if (metadata?.source !== "ecommerce-translation" || metadata.clientOperationId !== operationId || metadata.nodeId !== recoveryNode(operationId)) {
        throw new Error("原任务与本次翻译不一致，请在任务中心核对");
    }
    if (metadata.stage === "render" ? task.type !== "canvas_image" : task.type !== "canvas_text") throw new Error("翻译任务类型已变化，请重新同步");
    if (step && (step.stage !== metadata.stage || step.sourceResourceId !== metadata.sourceResourceId || step.batchId !== metadata.translationBatchId || (step.language || "") !== (metadata.language || ""))) {
        throw new Error("原任务与当前图片或目标语言不一致，请核对翻译批次");
    }
    return metadata.sourceResourceId as string;
}

export async function waitTranslationJob(operationId: string, taskId: string | undefined, signal: AbortSignal, step?: TranslationStep): Promise<TranslationReceipt> {
    signal.throwIfAborted();
    if (!operationId?.trim()) throw new Error("缺少翻译操作号，暂不能同步");
    const session = personalSession();
    const active = AbortSignal.any([signal, session.signal]);
    // 重新打开批次会按用户和操作号找回原任务。不能凭最近任务的客户端标签猜测归属。
    if (!taskId) throw new Error("尚未找到原操作的任务回执，请稍后同步。不会重复提交。");
    assertCurrentUserSession(session);
    let task: GenerationTask;
    try {
        task = await waitForGenerationTask(taskId, { signal: active });
    } catch (error) {
        if (!isGenerationTaskTerminalError(error)) throw error;
        assertCurrentUserSession(session);
        const failed = error.task;
        verifyReceipt(failed, operationId, step);
        if (failed.canRecoverMedia || failed.providerCancelStatus === "uncertain" || failed.providerCancelStatus === "requested") throw new Error("原任务仍可恢复或取消未确认，请先同步任务");
        // 详情可能只有订单号。服务端保存失败状态时按原订单核实退款，未确认前不给出可重试项。
        if (failed.billing && failed.billing.status !== "refunded") throw new Error("原任务或退费状态待确认，请先核对任务中心");
        throw new RetryableTranslationError(error.message);
    }
    active.throwIfAborted();
    assertCurrentUserSession(session);
    const sourceId = verifyReceipt(task, operationId, step);
    const result = parseBackendGenerationResult(task);
    if (task.type === "canvas_text") {
        const text = result.text?.trim();
        if (!text) throw new Error("原任务没有返回可用文字，请在任务中心核对");
        return { taskId, text };
    }
    const resourceId = resourceIdFromStorageKey(result.images?.[0]?.storageKey);
    if (!resourceId || resourceId === sourceId) throw new Error("原任务尚未返回独立译图，请稍后同步");
    const output = await refreshResource(resourceId);
    active.throwIfAborted();
    assertCurrentUserSession(session);
    if (output.id !== resourceId || output.kind !== "image" || output.status !== "ready" || output.userId !== session.userId) throw new Error("译图未就绪或无权访问");
    return { taskId, resourceId };
}
