import { createClientUUID } from "@/lib/client-id";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import { systemModelQuoteRequest } from "@/lib/model-pricing";
import { modelCompatibilityError, modelPromptLengthError } from "@/lib/model-selection";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { workspaceTeamId } from "@/lib/workspace-routes";
import { parseBackendGenerationResult, prepareBackendGenerationTask } from "@/services/api/generation-task";
import { quoteModel, type LogicalModelQuote, type ModelQuoteRequest } from "@/services/api/logical-models";
import type { RemakeMediaAnalysis, RemakeMediaShot } from "@/services/api/remake-media";
import { refreshResource, resourceStorageKey, type RemoteResource } from "@/services/api/resources";
import { createGenerationTask, waitForGenerationTask, type CreateTaskInput } from "@/services/api/task-center";
import { resolveModelChannel, selectableModelsByCapability, type AiConfig } from "@/stores/use-config-store";
import { buildReversePrompt, parseReverseResult, type ReversePromptInput } from "./reverse-prompt";
import type { AnalysisOptions, RemakeKind, RemakePlan, RemakeSource } from "./types";

type Frame = ReversePromptInput["frames"][number];
type Batch = { input: ReversePromptInput; request: ModelQuoteRequest; quote: LogicalModelQuote; task: CreateTaskInput };

function requirements(imageCount: number, videoCount: number) {
    return {
        capability: "text" as const,
        operation: "text",
        input: { textCount: 1, imageCount, referenceImageCount: imageCount, videoCount, audioCount: 0, characterCount: 0 },
    };
}

export function analysisModels(base: AiConfig, kind: RemakeKind): string[] {
    if (workspaceTeamId) return [];
    return selectableModelsByCapability(base, "text").filter((model) => {
        if (resolveModelChannel(base, model).scope !== "system") return false;
        const supports = (images: number, videos: number) => !modelCompatibilityError(base, model, requirements(images, videos));
        if (kind === "text") return supports(0, 0);
        return supports(1, 0) || (kind === "video" && supports(0, 1));
    });
}

export function validateSource(source: RemakeSource, evidence?: RemakeMediaAnalysis) {
    if (source.kind === "text") {
        if (!source.text?.trim()) throw new Error("请填写需要分析的文案");
        return;
    }
    if (!source.resourceId) throw new Error("请先上传参考素材");
    if (source.kind !== "video") return;
    if (!evidence?.shots.length || evidence.resourceId !== source.resourceId) throw new Error("参考视频已变更或尚未拆镜，请先提取关键帧");
    // 视频流可以晚于音轨起播；首镜沿用原始 PTS，不把它拉回 0。
    let next = evidence.shots[0].startMs;
    if (!Number.isSafeInteger(next) || next < 0) throw new Error("首镜时间无效，请重新提取关键帧");
    for (const [index, shot] of evidence.shots.entries()) {
        const frames = [shot.first, shot.middle, shot.last, ...(shot.samples || [])];
        if (shot.index !== index + 1 || shot.startMs !== next || !Number.isSafeInteger(shot.endMs) || shot.endMs <= shot.startMs || frames.some((f) => !f?.resourceId || !Number.isSafeInteger(f.timeMs) || f.timeMs < shot.startMs || f.timeMs >= shot.endMs))
            throw new Error(`第 ${index + 1} 镜的时间或帧信息不完整，请重新提取关键帧`);
        next = shot.endMs;
    }
    if (next !== evidence.durationMs) throw new Error("分镜时间与原片时长不一致，请重新提取关键帧");
}

// 一镜不跨请求。单图模型取中帧，双图模型取首尾，余量按时间覆盖长镜头。
function selectFrames(shot: RemakeMediaShot, limit: number): Frame[] {
    const frame = (role: Frame["role"], value: RemakeMediaShot["first"]): Frame => ({ ...value, role, shotIndex: shot.index });
    if (limit === 1) return [frame("middle", shot.middle)];
    const wanted = [frame("first", shot.first), frame("last", shot.last)];
    if (limit >= 3) wanted.push(frame("middle", shot.middle));
    const samples = shot.samples || [];
    const count = Math.min(samples.length, limit - wanted.length);
    for (let i = 0; i < count; i++) wanted.push(frame("sample", samples[Math.floor(((i + 0.5) * samples.length) / count)]));
    // 同一时刻只发一张，补帧不能覆盖已选首尾帧的用途。不同时间的同一资源仍按实际附件保留图号。
    const sent = new Map<number, Frame>();
    for (const item of wanted) if (!sent.has(item.timeMs)) sent.set(item.timeMs, item);
    return [...sent.values()].sort((a, b) => a.timeMs - b.timeMs);
}

function frameCapacity(config: AiConfig) {
    // 直连和逻辑模型统一按实际输入匹配。报价协议每种媒体至多 128 项。
    let low = 0;
    let high = 128;
    while (low < high) {
        const n = Math.ceil((low + high) / 2);
        if (modelCompatibilityError(config, config.model, requirements(n, 0))) high = n - 1;
        else low = n;
    }
    return low;
}

// 字数紧张时只精简可选规则，保留原文、任务要求、已选附件的取样时间及输出契约。
function fitPrompt(config: AiConfig, input: ReversePromptInput) {
    const full = buildReversePrompt(input);
    return modelPromptLengthError(config, config.model, "text", full) ? buildReversePrompt(input, true) : full;
}

// 完整镜头先占主帧槽位。剩余图片和提示词容量逐轮分给各镜，补采再密也不单独触发拆批。
function fillBatch(config: AiConfig, input: ReversePromptInput, capacity: number) {
    let chosen = { input, prompt: fitPrompt(config, input) };
    if (capacity <= input.frames.length || capacity < 3) return chosen;
    const extra = capacity - input.frames.length;
    const order: number[] = [];
    for (let round = 0; order.length < extra; round++) {
        const before = order.length;
        for (const [i, shot] of input.shots.entries()) {
            if ((shot.samples?.length ?? 0) > round) order.push(i);
            if (order.length === extra) break;
        }
        if (order.length === before) break;
    }
    let low = 0,
        high = order.length;
    while (low < high) {
        const n = high === order.length ? high : Math.ceil((low + high) / 2);
        const limits = input.shots.map(() => 3);
        for (let i = 0; i < n; i++) limits[order[i]]++;
        const trial = { ...input, frames: input.shots.flatMap((shot, i) => selectFrames(shot, limits[i])) };
        const prompt = fitPrompt(config, trial);
        if (modelPromptLengthError(config, config.model, "text", prompt)) high = n - 1;
        else {
            chosen = { input: trial, prompt };
            low = n;
        }
    }
    return chosen;
}

function partition(config: AiConfig, source: RemakeSource, options: AnalysisOptions, evidence: RemakeMediaAnalysis | undefined, resource?: RemoteResource) {
    const capability = modelCapabilityConfigFor(config, config.model).text;
    const videoLimit = capability?.references.maxVideoBytes || 0;
    const imageLimit = capability?.references.maxImageBytes || 0;
    if (source.kind === "image" && imageLimit && resource && resource.size > imageLimit) throw new Error("参考图片超过模型大小限制，请缩小图片或更换模型");
    const video = !!evidence && !(videoLimit && resource && resource.size > videoLimit) && !modelCompatibilityError(config, config.model, requirements(0, 1));
    const hasAudio = !!evidence?.hasAudio;
    if (options.mode === "custom" && options.modules.includes("声音分析") && options.modules.every((item) => ["声音分析", "关键帧提取"].includes(item))) {
        if (!hasAudio) throw new Error("没有可分析的音轨，请调整分析内容");
        if (!video) throw new Error("仅凭关键帧无法分析声音，请选择支持该原片大小的视频理解模型");
    }
    const capacity = evidence && !video ? frameCapacity(config) : 0;
    if (evidence && !video && !capacity) throw new Error("该模型无法读取原片或关键帧，请改用支持图片的视觉模型或缩小视频");
    // 预留全局摘要和不确定项的输出空间，分批处理全部切点，不限制原片镜头数。
    const shotBudget = Math.max(1, Math.floor(((capability?.maxOutputTokens || 16384) - 800) / 650));
    const batches: ReversePromptInput[] = [];
    const nextBatch = (): ReversePromptInput => ({
        source,
        options,
        shots: [],
        frames: [],
        video,
        hasAudio,
        silences: evidence?.silences,
        durationMs: evidence?.durationMs || 0,
        batchIndex: batches.length + 1,
        batchCount: 1,
    });
    let current = nextBatch();
    for (const shot of evidence?.shots || []) {
        const frames = video ? [] : selectFrames(shot, Math.min(capacity, 3));
        if (current.shots.length && (current.shots.length >= shotBudget || current.frames.length + frames.length > capacity)) {
            batches.push(current);
            current = nextBatch();
        }
        current.shots.push(shot);
        current.frames.push(...frames);
    }
    batches.push(current);
    // 例如模型可接 32 图但提示字数很小，按整镜拆批，不能直接截断时间表和 JSON 约束。
    for (let index = 0; index < batches.length;) {
        const batch = batches[index];
        batch.batchIndex = index + 1;
        batch.batchCount = batches.length;
        if (batch.shots.length > 1 && modelPromptLengthError(config, config.model, "text", fitPrompt(config, batch))) {
            const split = Math.ceil(batch.shots.length / 2);
            const next = batch.shots[split].index;
            batches.splice(index, 1, { ...batch, shots: batch.shots.slice(0, split), frames: batch.frames.filter((f) => f.shotIndex < next) }, { ...batch, shots: batch.shots.slice(split), frames: batch.frames.filter((f) => f.shotIndex >= next) });
            // 批次数进位也会改变前面已经检查过的提示词长度。
            if (String(batch.batchCount).length !== String(batches.length).length) index = 0;
            continue;
        }
        index++;
    }
    return batches.map((batch, index) => fillBatch(config, { ...batch, batchIndex: index + 1, batchCount: batches.length }, capacity));
}

function mediaReferences(input: ReversePromptInput, resource?: RemoteResource) {
    const images = input.frames.map((frame) => ({
        id: frame.resourceId,
        name: `镜头 ${frame.shotIndex} · ${frame.timeMs}ms`,
        type: "image/jpeg",
        dataUrl: "",
        storageKey: resourceStorageKey(frame.resourceId),
    }));
    if (!resource) return { referenceImages: images, referenceVideos: [] };
    const media = { id: resource.id, name: input.source.name, type: resource.mimeType, storageKey: resourceStorageKey(resource.id), bytes: resource.size, width: resource.width, height: resource.height };
    return {
        referenceImages: resource.kind === "image" ? [{ ...media, dataUrl: "" }] : images,
        referenceVideos: input.video ? [{ ...media, url: "", durationMs: input.durationMs }] : [],
    };
}

function mergeResults(parts: RemakePlan[], input: ReversePromptInput): RemakePlan {
    if (parts.length === 1) return parts[0];
    const join = (key: keyof Omit<RemakePlan, "kind" | "shots">) => {
        const values = parts.map((part) => part[key]?.trim()).filter(Boolean);
        // 复现的台词和动作不可被去重。
        return (key === "copy" || key === "prompt" ? values : [...new Set(values)]).join("\n");
    };
    return {
        kind: input.source.kind,
        shots: parts.flatMap((part) => part.shots),
        summary: join("summary"),
        prompt: join("prompt"),
        style: join("style"),
        continuity: join("continuity"),
        copy: join("copy"),
        hook: join("hook"),
        uncertainty: join("uncertainty"),
    };
}

function analysisPrice(batches: Batch[]) {
    const total = batches.reduce((sum, batch) => sum + batch.quote.amountMicrocredits, 0);
    if (!Number.isSafeInteger(total)) throw new Error("分析报价超出有效范围，请减少分析内容");
    const tokens = batches.some(({ quote }) => quote.billingMode === "token");
    const estimated = batches.some(({ quote }) => quote.estimated || quote.timeBased) || tokens;
    const input = batches[0].input;
    return [
        `${estimated ? "预估" : "合计"} ${(total / 1_000_000).toLocaleString("zh-CN", { maximumFractionDigits: 6 })} 积分`,
        input.source.kind === "video" && (input.video ? `每批读取原片${input.hasAudio ? "，声音识别取决于模型" : "，无音轨"}` : "仅分析关键帧，不识别原声"),
        tokens && "按实际用量结算，可能补扣或退回差额",
    ]
        .filter(Boolean)
        .join(" · ");
}

export async function prepareAnalysis(base: AiConfig, source: RemakeSource, evidence: RemakeMediaAnalysis | undefined, options: AnalysisOptions, signal: AbortSignal) {
    signal.throwIfAborted();
    const session = captureUserSession();
    // 保持已展示的报价、送入模型的证据和回填镜号来自同一次选择。
    source = { ...source };
    options = { ...options, modules: [...options.modules] };
    evidence = source.kind === "video" && evidence ? structuredClone(evidence) : undefined;
    validateSource(source, evidence);
    if (options.mode === "custom" && !options.modules.length) throw new Error("请至少选择一项分析内容");
    if (!analysisModels(base, source.kind).includes(options.model)) throw new Error("请先选择能够读取当前素材的分析模型");
    const config: AiConfig = { ...base, model: options.model, textModel: options.model, taskWorkflowProvider: "model", count: "1", systemPrompt: "" };
    const resource = source.kind !== "text" ? await refreshResource(source.resourceId!) : undefined;
    signal.throwIfAborted();
    assertCurrentUserSession(session);
    if (resource && (resource.id !== source.resourceId || resource.kind !== source.kind || resource.status !== "ready")) throw new Error("参考素材已不可用，请重新选择");
    const inputs = partition(config, source, options, evidence, resource);
    const batches: Batch[] = [];
    const quotes = new Map<string, LogicalModelQuote>();
    for (const { input, prompt } of inputs) {
        signal.throwIfAborted();
        assertCurrentUserSession(session);
        const refs = mediaReferences(input, resource);
        const spec = requirements(refs.referenceImages.length, refs.referenceVideos.length);
        const issue = modelPromptLengthError(config, options.model, "text", prompt) || modelCompatibilityError(config, options.model, spec);
        if (issue) throw new Error(issue);
        const request = systemModelQuoteRequest(config, options.model, "text", { ...spec, prompt });
        if (!request) throw new Error("分析报价不可用，请重新选择系统模型");
        const key = JSON.stringify(request);
        const quote = quotes.get(key) || (await quoteModel(request, signal)).quote;
        if (!Number.isSafeInteger(quote.amountMicrocredits) || quote.amountMicrocredits < 0) throw new Error("未取得有效的分析报价");
        quotes.set(key, quote);
        const operationId = createClientUUID();
        const task = await prepareBackendGenerationTask({
            ...refs,
            config,
            mode: "text",
            prompt,
            signal,
            streamText: false,
            clientOperationId: operationId,
            metadata: { source: "remake", stage: "analysis", batchIndex: input.batchIndex - 1, batchCount: input.batchCount },
        });
        batches.push({ input, request, quote, task: { ...task, idempotencyKey: operationId } });
    }
    signal.throwIfAborted();
    assertCurrentUserSession(session);
    let submitted = false;
    return {
        price: analysisPrice(batches),
        count: batches.length,
        async run(signal: AbortSignal, progress: (message: string) => void, onPartial?: (plan: RemakePlan, completed: number, total: number, taskIds: string[]) => void): Promise<RemakePlan> {
            if (submitted) throw new Error("本次分析已启动，请勿重复提交");
            submitted = true;
            const parts: RemakePlan[] = [];
            const taskIds: string[] = [];
            for (const { input, request, quote, task } of batches) {
                signal.throwIfAborted();
                assertCurrentUserSession(session);
                const label = `第 ${input.batchIndex}/${input.batchCount} 批`;
                progress(`核对${label}分析报价`);
                const actual = (await quoteModel(request, signal)).quote;
                if (actual.amountMicrocredits !== quote.amountMicrocredits || actual.billingMode !== quote.billingMode) throw new Error(`${label}分析报价有变，已停止后续提交，请核对任务记录后重新确认`);
                signal.throwIfAborted();
                assertCurrentUserSession(session);
                progress(`正在分析${label}`);
                signal.throwIfAborted();
                const created = await createGenerationTask(task);
                if (!created.id) throw new Error(`${label}未收到任务编号，请先在任务中心核对记录`);
                try {
                    const completed = await waitForGenerationTask(created.id, { initialTask: created, signal });
                    signal.throwIfAborted();
                    assertCurrentUserSession(session);
                    const text = parseBackendGenerationResult(completed).text;
                    if (!text?.trim()) throw new Error("模型未返回分析内容");
                    parts.push(parseReverseResult(text, input));
                } catch (error) {
                    signal.throwIfAborted();
                    assertCurrentUserSession(session);
                    throw new Error(`${label}分析未完成，请核对任务 ${created.id}。${error instanceof Error ? error.message : "未取得有效结果"}`);
                }
                // 仅交付解析通过的批次。之后即使核价、提交或解析失败，页面仍持有上一批的独立快照。
                taskIds.push(created.id);
                await onPartial?.(structuredClone(mergeResults(parts, inputs[0].input)), parts.length, batches.length, [...taskIds]);
            }
            return mergeResults(parts, inputs[0].input);
        },
    };
}
