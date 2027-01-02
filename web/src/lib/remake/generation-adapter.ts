import { createClientUUID } from "@/lib/client-id";
import type { RegionProtection } from "@/lib/canvas/image-region-composite";
import { imageQualityForSelection, imageResolutionTiers, imageResolutionUsesQuality, imageTierAvailable } from "@/lib/image-size-presets";
import { modelCapabilityConfigFor, referenceMediaLimitError, videoDurationOptions, videoProfileForOperation } from "@/lib/model-capabilities";
import { systemModelQuoteRequest } from "@/lib/model-pricing";
import { inferVideoOperation, modelCompatibilityError, modelPromptLengthError, modelRequestOptions, resolveModelGenerationDefaults } from "@/lib/model-selection";
import type { RemakeKind } from "@/lib/remake/types";
import type { ThinkingRequest } from "@/lib/text-thinking";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { workspaceTeamId } from "@/lib/workspace-routes";
import { parseBackendGenerationResult, prepareBackendGenerationTask } from "@/services/api/generation-task";
import { quoteModel, type LogicalModelQuote, type ModelQuoteRequest } from "@/services/api/logical-models";
import { ApiError } from "@/services/api/request";
import { getResource, resourceIdFromStorageKey, resourceStorageKey } from "@/services/api/resources";
import { canQueryFailedVideoProviderTask, createGenerationTask, isGenerationTaskTerminalError, listGenerationTasks, queryGenerationTask, waitForGenerationTask, type CreateTaskInput, type GenerationTask } from "@/services/api/task-center";
import { resolveModelChannel, selectableModelsByCapability, type AiConfig } from "@/stores/use-config-store";

export type RemakeJob = {
    kind: RemakeKind;
    model: string;
    prompt: string;
    thinkingLevel?: ThinkingRequest;
    // 仅供制作记录区分自动追加的尾部指引和上版成品图，不进入模型请求。
    renderHints?: { offset: number; mode: boolean; guard: boolean; overrides?: Partial<Record<"product" | "mode" | "guard", string>> };
    revisionImageId?: string;
    regionRepair?: { maskResourceId?: string; protection?: RegionProtection };
    ratio?: string;
    seconds?: string;
    resolution?: string;
    imageResourceIds?: string[];
    firstResourceId?: string;
    lastResourceId?: string;
    videoResourceId?: string;
    audioResourceId?: string;
};

// 只将操作号和微积分金额交给页面。待提交的协议参数和报价请求只在当前会话的内存中保存。
export type PreparedRemakeJob = { readonly operationId: string; readonly price: number };
const pending = new WeakMap<PreparedRemakeJob, { task: CreateTaskInput; billingMode: LogicalModelQuote["billingMode"]; request: ModelQuoteRequest; session: ReturnType<typeof captureUserSession> }>();

export function remakeModels(base: AiConfig, kind: RemakeKind) {
    return selectableModelsByCapability(base, kind).filter((value) => {
        if (resolveModelChannel(base, value).scope !== "system") return false;
        return kind !== "video" || !modelCapabilityConfigFor(base, value).video?.processing;
    });
}

// 提示词中的图序、模型能力判断和最终提交共用实际附件顺序。普通单张参考图不能冒充首帧。
export function remakeImageInputs(job: Partial<RemakeJob>) {
    const inputs: { resourceId: string; role: "first_frame" | "last_frame" | "reference" }[] = [];
    if (job.firstResourceId) inputs.push({ resourceId: job.firstResourceId, role: "first_frame" });
    if (job.lastResourceId) inputs.push({ resourceId: job.lastResourceId, role: "last_frame" });
    for (const resourceId of job.imageResourceIds ?? []) inputs.push({ resourceId, role: "reference" });
    return inputs;
}

function referenceCounts(job: Partial<RemakeJob>) {
    const images = remakeImageInputs(job);
    return {
        textCount: 1,
        characterCount: 0,
        imageCount: images.length,
        referenceImageCount: images.filter((item) => item.role === "reference").length,
        videoCount: Number(!!job.videoResourceId),
        audioCount: Number(!!job.audioResourceId),
    };
}

function choices(values: string[], preferred?: string) {
    const options = new Set(values.filter((v) => v && v !== "*"));
    return preferred && options.delete(preferred) ? [preferred, ...options] : [...options];
}

export function remakeModelOptions(base: AiConfig, kind: RemakeKind, model: string, job?: Partial<RemakeJob>): { ratios: string[]; seconds: string[]; resolutions: string[] } {
    const empty = { ratios: [], seconds: [], resolutions: [] };
    if (!model || kind === "text") return empty;
    const profile = modelCapabilityConfigFor(base, model);
    if (kind === "video" && profile.video) {
        const video = job ? videoProfileForOperation(profile.video, inferVideoOperation(referenceCounts(job))) : profile.video;
        return {
            ratios: choices(video.ratios, video.defaultRatio),
            seconds: video.durationSupported === false ? [] : choices(videoDurationOptions(video).map(String), String(video.duration.default)),
            resolutions: choices(video.resolutions, video.defaultResolution),
        };
    }
    if (kind === "image" && profile.image) {
        const image = profile.image;
        const resolutions = image.resolution.supported ? image.resolution.values : imageResolutionUsesQuality(image) ? imageResolutionTiers(image).filter((tier) => imageTierAvailable(image, tier)) : [];
        return {
            ratios: image.size.parameter === "none" ? [] : choices(image.size.values, image.size.default),
            seconds: [],
            resolutions: choices(resolutions, image.resolution.supported ? image.resolution.default : image.size.defaultTier),
        };
    }
    return empty;
}

function remakeConfig(base: AiConfig, job: RemakeJob): AiConfig {
    const { kind, model, ratio, seconds, resolution } = job;
    if (!model || !remakeModels(base, kind).includes(model)) throw new Error("请重新选择可用的系统模型");
    const common: AiConfig = { ...base, model, taskWorkflowProvider: "model", count: "1" };
    if (kind === "text") return { ...common, textModel: model };
    const options = remakeModelOptions(base, kind, model, job);
    if (ratio && !options.ratios.includes(ratio)) throw new Error("当前生成方式不支持所选画幅，请重新选择");
    if (seconds && !options.seconds.includes(seconds)) throw new Error("当前模型不支持所选时长，请重新选择");
    if (resolution && !options.resolutions.includes(resolution)) throw new Error("当前模型不支持所选分辨率，请重新选择");
    if (kind === "video") {
        const defaults = resolveModelGenerationDefaults(base, model, kind, { size: ratio || options.ratios[0], videoSeconds: seconds || undefined, vquality: resolution || undefined });
        return { ...common, ...defaults, videoModel: model };
    }
    const image = modelCapabilityConfigFor(base, model).image!;
    const tier = imageResolutionTiers(image).find((value) => value === resolution);
    const quality = tier && imageResolutionUsesQuality(image) ? imageQualityForSelection(image, tier) : undefined;
    const defaults = resolveModelGenerationDefaults(base, model, kind, { size: ratio || undefined, imageResolution: image.resolution.supported ? resolution || undefined : undefined, quality, count: "1" });
    return { ...common, ...defaults, imageModel: model };
}

async function readReference(raw: string, kind: "image" | "video" | "audio", name: string, maxBytes: number | undefined, signal: AbortSignal) {
    signal.throwIfAborted();
    const id = raw.trim().replace(/^resource:(?:\/\/)?/, "");
    if (!id) throw new Error(name + "尚未保存");
    const resource = await getResource(id);
    signal.throwIfAborted();
    if (resource.id !== id || resource.kind !== kind || resource.status !== "ready") throw new Error(name + "不可用，请重新选择");
    if (maxBytes && maxBytes > 0 && resource.size > maxBytes) throw new Error(name + "超过当前模型的大小限制");
    return { id, name, type: resource.mimeType, dataUrl: "", url: "", storageKey: resourceStorageKey(id), bytes: resource.size, width: resource.width, height: resource.height, durationMs: resource.durationMs };
}

async function priceFor(request: ModelQuoteRequest, signal: AbortSignal) {
    const { quote } = await quoteModel(request, signal);
    signal.throwIfAborted();
    if (!Number.isSafeInteger(quote.amountMicrocredits) || quote.amountMicrocredits < 0) throw new Error("未取得有效报价");
    return quote;
}

function recoveryKey(operationId: string) {
    return "remake-" + operationId;
}

export async function prepareRemakeJob(base: AiConfig, job: RemakeJob, signal: AbortSignal, maskDataUrl?: string): Promise<PreparedRemakeJob> {
    signal.throwIfAborted();
    if (workspaceTeamId) throw new Error("请在个人工作区复刻作品");
    const session = captureUserSession();
    // 报价和提交都使用制作清单中已展示的最终文本。用户改稿或恢复历史时不再次加工。
    const { kind, model, prompt } = job;
    if (!prompt.trim()) throw new Error("请先填写创作提示词");
    if (job.lastResourceId && !job.firstResourceId) throw new Error("使用尾帧时请先指定首帧");
    if (kind !== "video" && (job.firstResourceId || job.lastResourceId || job.audioResourceId)) throw new Error("只有视频生成支持首尾帧和音频参考");
    if (kind === "image" && job.videoResourceId) throw new Error("图片生成不能直接使用参考视频，请选择关键帧");
    const config = remakeConfig(base, job);
    const input = referenceCounts(job);
    const videoOperation = kind === "video" ? inferVideoOperation(input) : undefined;
    const profile = modelCapabilityConfigFor(config, model);
    const requirements = {
        capability: kind,
        input,
        prompt,
        videoOperation,
        videoSeconds: kind === "video" && profile.video?.durationSupported !== false ? config.videoSeconds : undefined,
        options: modelRequestOptions(config, kind),
    };
    const issue = modelPromptLengthError(config, model, kind, prompt) || modelCompatibilityError(config, model, requirements);
    if (issue) throw new Error(issue);
    const refs = profile[kind]?.references;
    const videoRefs = kind === "video" ? profile.video?.references : undefined;
    if (videoRefs && input.imageCount < videoRefs.minImages) throw new Error("当前模型至少需要 " + videoRefs.minImages + " 张参考图");

    const referenceImages = [];
    for (const [index, { resourceId, role }] of remakeImageInputs(job).entries()) {
        const name = role === "first_frame" ? "首帧" : role === "last_frame" ? "尾帧" : "参考图 " + (index + 1);
        referenceImages.push({ ...(await readReference(resourceId, "image", name, refs?.maxImageBytes, signal)), role });
    }
    const referenceVideos = job.videoResourceId ? [await readReference(job.videoResourceId, "video", "参考视频", refs && "maxVideoBytes" in refs ? refs.maxVideoBytes : undefined, signal)] : [];
    const referenceAudios = job.audioResourceId ? [await readReference(job.audioResourceId, "audio", "参考音频", videoRefs?.maxAudioBytes, signal)] : [];
    const videoDurationsMs = referenceVideos.map((r) => r.durationMs || 0);
    const audioDurationsMs = referenceAudios.map((r) => r.durationMs || 0);
    if (videoRefs) {
        const limit = referenceMediaLimitError("video", videoRefs, videoDurationsMs) || referenceMediaLimitError("audio", videoRefs, audioDurationsMs);
        if (limit) throw new Error(limit);
    }
    const operationId = createClientUUID();
    assertCurrentUserSession(session);
    // 重试从当前账号的素材重新读取，档案不保存蒙版字节。
    if (job.regionRepair?.maskResourceId) {
        if (kind !== "image" || !profile.image?.references.maskSupported || !referenceImages.length) throw new Error("当前模型已不支持本次局部返修，请重新选择模型");
        const { loadRegionMask } = await import("@/lib/canvas/image-region-composite");
        maskDataUrl = await loadRegionMask(job.regionRepair.maskResourceId, signal);
        assertCurrentUserSession(session);
    }
    if (maskDataUrl && (kind !== "image" || !profile.image?.references.maskSupported || !referenceImages.length || !maskDataUrl.startsWith("data:image/png;base64,"))) throw new Error("当前素材或模型不支持蒙版编辑");
    const task = await prepareBackendGenerationTask({
        mask: maskDataUrl ? { id: operationId + "-mask", name: "mask.png", type: "image/png", dataUrl: maskDataUrl } : undefined,
        config,
        mode: kind,
        prompt,
        ...(kind === "text" ? { thinkingLevel: job.thinkingLevel, streamText: profile.text?.streaming !== false } : {}),
        referenceImages,
        referenceVideos,
        referenceAudios,
        signal,
        clientOperationId: operationId,
        metadata: { source: "remake", nodeId: recoveryKey(operationId), ...(videoOperation ? { videoEditOperation: videoOperation } : {}) },
    });
    const request = systemModelQuoteRequest(config, model, kind, { ...requirements, input: { ...input, videoDurationsMs, audioDurationsMs } });
    if (!request) throw new Error("当前模型无法报价，请检查模型和生成参数");
    const { amountMicrocredits: price, billingMode } = await priceFor(request, signal);
    assertCurrentUserSession(session);
    const prepared = Object.freeze({ operationId, price });
    pending.set(prepared, { task: { ...task, idempotencyKey: operationId }, billingMode, request, session });
    return prepared;
}

// 仅明确未建单或已确认失败并退费才允许重新报价。网络错误和未知回执只能查询。
class RetryableRemakeError extends Error {}

export function canRetryRemakeJob(error: unknown) {
    return error instanceof RetryableRemakeError;
}

export async function submitRemakeJob(prepared: PreparedRemakeJob, signal: AbortSignal): Promise<string> {
    const entry = pending.get(prepared);
    if (!entry) throw new Error("该报价已提交或失效，请先同步任务");
    pending.delete(prepared);
    const { session, request, task } = entry;
    try {
        signal.throwIfAborted();
        assertCurrentUserSession(session);
        const latest = await priceFor(request, signal);
        if (latest.amountMicrocredits !== prepared.price || latest.billingMode !== entry.billingMode) throw new Error("报价发生变化，请重新确认费用");
        assertCurrentUserSession(session);
        signal.throwIfAborted();
    } catch (error) {
        throw new RetryableRemakeError(error instanceof Error ? error.message : "提交前复核报价失败");
    }
    try {
        const created = await createGenerationTask(task);
        if (!created.id) throw new Error("未收到生成回执，请同步任务进度");
        return created.id;
    } catch (error) {
        if (error instanceof ApiError && [400, 401, 403, 413, 422, 429].includes(error.status ?? 0)) throw new RetryableRemakeError(error.message);
        throw error;
    }
}

function assertOperation(task: GenerationTask, operationId: string) {
    const input = JSON.parse(task.inputJson || "{}");
    const meta = input?.metadata;
    if (meta?.source !== "remake" || meta.clientOperationId !== operationId || meta.nodeId !== recoveryKey(operationId)) {
        throw new Error("任务与当前复刻记录不一致，请到任务中心核对");
    }
}

export async function waitRemakeJob(operationId: string, taskId: string | undefined, signal: AbortSignal, onTextDelta?: (text: string) => void): Promise<{ taskId: string; resourceId?: string; text?: string }> {
    signal.throwIfAborted();
    if (!operationId || workspaceTeamId) throw new Error("请在原个人工作区核对生成记录");
    const session = captureUserSession();
    if (!taskId) {
        // 摘要只返回 clientContext，完整 metadata 在任务详情中再次核验。
        const list = await listGenerationTasks(100, {}, undefined, signal);
        const matches = list.filter((t) => t.clientContext?.nodeId === recoveryKey(operationId));
        if (matches.length !== 1) throw new Error("最近 100 个任务中未找到唯一回执，请到任务中心核对，系统不会自动重提");
        taskId = matches[0].id;
    }
    assertCurrentUserSession(session);
    let task: GenerationTask;
    try {
        const waitSignal = AbortSignal.any([signal, session.signal]);
        let initialTask: GenerationTask | undefined;
        if (onTextDelta) {
            const current = await queryGenerationTask(taskId, { signal: waitSignal });
            assertOperation(current, operationId);
            if (current.type !== "canvas_text") throw new Error("任务与当前文案不一致，请到任务中心核对");
            // 同步历史任务也从首个事件回放，不重复拼接详情中已有的草稿。
            initialTask = { ...current, textDraft: "" };
        }
        task = await waitForGenerationTask(taskId, { signal: waitSignal, initialTask, onTextDelta });
    } catch (error) {
        if (!isGenerationTaskTerminalError(error)) throw error;
        assertCurrentUserSession(session);
        const failed = error.task;
        assertOperation(failed, operationId);
        if (failed.canRecoverMedia || canQueryFailedVideoProviderTask(failed) || failed.providerCancelStatus === "uncertain" || failed.providerCancelStatus === "requested") {
            throw new Error("上游任务或素材仍可找回，请先在任务中心同步");
        }
        // 详情可能只包含 billingOrderId。不能将缺失的计费摘要视为退款完成。
        const record = (await listGenerationTasks(100, {}, undefined, signal)).find((item) => item.id === taskId);
        if (!record || record.status !== failed.status || (record.billing && record.billing.status !== "refunded") || ("billingOrderId" in failed && failed.billingOrderId && !record.billing)) {
            throw new Error("尚未确认任务和退款状态，请在任务中心核对");
        }
        throw new RetryableRemakeError(error.message);
    }
    assertCurrentUserSession(session);
    assertOperation(task, operationId);
    const result = parseBackendGenerationResult(task);
    if (task.type === "canvas_text") {
        const text = result.text?.trim();
        if (!text) throw new Error("任务尚未返回可用文字，请稍后同步");
        return { taskId, text };
    }
    const resourceId = resourceIdFromStorageKey(task.type === "canvas_image" ? result.images?.[0]?.storageKey : result.video?.storageKey);
    if (!resourceId) throw new Error("作品尚未保存到素材库，请稍后同步");
    return { taskId, resourceId };
}
