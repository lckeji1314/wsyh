import { createClientUUID } from "@/lib/client-id";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { type DigitalHumanProfile, digitalHumanPrompt, personaIssue } from "@/lib/digital-human/profile";
import { modelCapabilityConfigFor, videoDurationOptions, type VideoCapabilityConfig } from "@/lib/model-capabilities";
import { probeMediaUrlDurationMs } from "@/lib/media-metadata";
import { resolveMediaUrl } from "@/services/file-storage";
import { systemModelQuoteRequest } from "@/lib/model-pricing";
import { inferVideoOperation, modelCompatibilityError, modelPromptLengthError, modelRequestOptions, resolveModelGenerationDefaults, type ModelInputSummary } from "@/lib/model-selection";
import { type CreativeRecord, saveCreativeRecord } from "@/services/api/creative-library";
import { generationResultAudios, parseBackendGenerationResult, prepareBackendGenerationTask } from "@/services/api/generation-task";
import { quoteModel, type ModelQuoteRequest } from "@/services/api/logical-models";
import { getResource, resourceIdFromStorageKey, resourceStorageKey } from "@/services/api/resources";
import { ApiError } from "@/services/api/request";
import { canQueryFailedVideoProviderTask, createGenerationTask, isGenerationTaskTerminalError, listGenerationTasks, queryGenerationTask, waitForGenerationTask, type CreateTaskInput, type GenerationTask } from "@/services/api/task-center";
import { createVoiceConfig, ttsModels, ttsPlan } from "@/services/voice-generation";
import { type AiConfig, resolveModelChannel, selectableModelsByCapability } from "@/stores/use-config-store";
import type { Medium } from "./media";
import { checkedPersonaVoice } from "./voice";

export const formats = { act: "自由表演", speak: "台词视频", silent: "静默动作", drive: "音频参考", image: "形象设计", audio: "试听与旁白" };
export type Format = keyof typeof formats;
export function medium(format: Format): Medium {
    return format === "image" || format === "audio" ? format : "video";
}
export type Segment = { text: string; audioResourceId?: string; requestedSeconds?: string; state: "ready" | "pending" | "failed" | "done"; operationId?: string; taskId?: string; resourceId?: string };
export type PerformanceData = {
    person: DigitalHumanProfile;
    format: Format;
    model: string;
    seconds?: string;
    ratio?: string;
    resolution?: string;
    direction: string;
    audioResourceId?: string;
    audioConsent?: boolean;
    useMotion: boolean;
    segments: Segment[];
};
export type Production = CreativeRecord<PerformanceData>;
export function models(base: AiConfig, kind: Medium) {
    return kind === "audio" ? ttsModels(base) : selectableModelsByCapability(base, kind).filter((v) => resolveModelChannel(base, v).scope === "system" && (kind !== "video" || !modelCapabilityConfigFor(base, v).video?.processing));
}

// 仅支持图生视频附加音频的模型沿用图生模式，其余图音混合走明确的参考模式。
export function videoInput(base: AiConfig, model: string, picture: boolean, motion: boolean, drive: boolean): ModelInputSummary {
    const profile = model ? modelCapabilityConfigFor(base, model).video : undefined;
    const withSound = drive && (profile?.operations.includes("reference_to_video") || !profile?.operations.includes("image_to_video"));
    return { textCount: 1, characterCount: 0, imageCount: picture ? 1 : 0, referenceImageCount: picture && (motion || withSound) ? 1 : 0, videoCount: motion ? 1 : 0, audioCount: drive ? 1 : 0 };
}

export function brief(data: PerformanceData, text: string) {
    const { person, format, direction, useMotion } = data;
    if (format === "audio") return text.trim();
    return [
        digitalHumanPrompt(person),
        format === "image" && "单人定妆照，面部清晰，手部自然，服装纹理可辨，保留完整轮廓，无文字和水印。",
        useMotion && medium(format) === "video" && "参考视频只用于动作、速度和姿态，保留指定人物与造型。",
        format === "silent" && "以肢体和眼神表达，不说话，闭口，无对白和配乐。",
        format === "drive" && "使用参考音频的原始内容、停顿和节奏安排发声和表情，尽量保持声画同步，不添加台词。",
        format === "speak" && ["自然换气，逐字说出指定台词，不改词，不配乐。", person.language, person.voiceInstructions].filter(Boolean).join("，"),
        direction,
        format !== "drive" && text && (format === "speak" ? "台词：" + text : text),
        medium(format) === "video" && "不生成字幕、标题或画面文字。动作过程连贯，结束自然停稳。",
    ]
        .filter(Boolean)
        .join("\n");
}

async function reference(id: string | undefined, kind: Medium, name: string, signal: AbortSignal) {
    if (!id) return [];
    signal.throwIfAborted();
    const r = await getResource(id).catch((error) => {
        signal.throwIfAborted();
        if (error instanceof ApiError && (error.status === 404 || error.status === 403)) throw new Error(name + "不可用，请重新选择");
        throw error;
    });
    signal.throwIfAborted();
    if (r.id !== id || r.kind !== kind || r.status !== "ready") throw new Error(name + "不可用，请重新选择");
    return [{ id, name, type: r.mimeType, storageKey: resourceStorageKey(id), url: "", dataUrl: "", durationMs: r.durationMs, bytes: r.size, width: r.width, height: r.height }];
}

export type Submission = { index: number; requestedSeconds?: string; durationLabel?: string; operationId: string; task: CreateTaskInput; price: string; request: ModelQuoteRequest; quoteAmount: number; billingMode: string; quantity: number };

export async function checkPrice(approved: Submission, signal: AbortSignal) {
    const { quote } = await quoteModel(approved.request, signal);
    if (quote.billingMode !== approved.billingMode || quote.amountMicrocredits !== approved.quoteAmount || quote.quantity !== approved.quantity) throw new Error("第 " + (approved.index + 1) + " 段报价已变化，后续片段已暂停。请重新确认报价。");
}

function taskAnchor(id: string) {
    return "digital-human-" + id;
}

function matchesOperation(task: GenerationTask, operationId: string, index: number) {
    try {
        const meta = JSON.parse(task.inputJson || "{}")?.metadata;
        return meta?.source === "digital-human" && meta.nodeId === taskAnchor(operationId) && meta.clientOperationId === operationId && meta.segmentIndex === index;
    } catch {
        return false;
    }
}
// 先核对整批配音的实际时长，再按各段实际使用的档位报价和提交，避免长片段被统一时长截断。
async function driveReference(id: string | undefined, index: number, profile: VideoCapabilityConfig | undefined, signal: AbortSignal) {
    const label = "第 " + (index + 1) + " 段";
    const [audio] = await reference(id, "audio", label + "配音", signal);
    if (!audio) throw new Error(label + "缺少参考音频，请重新选择");
    const options =
        profile && profile.durationSupported !== false
            ? videoDurationOptions(profile)
                  .filter((s) => Number.isFinite(s) && s > 0)
                  .sort((a, b) => a - b)
            : [];
    let ms = audio.durationMs;
    if (!ms || !Number.isFinite(ms) || ms <= 0) {
        try {
            const url = await resolveMediaUrl(audio.storageKey);
            ms = await probeMediaUrlDurationMs(url, "audio", signal);
        } catch {
            signal.throwIfAborted();
        }
    }
    signal.throwIfAborted();
    if (!ms || !Number.isFinite(ms) || ms <= 0) {
        if (options.length) throw new Error(label + "无法确认配音时长，请换用可播放的音频或重新上传后再核价。");
        return { audio, requestedSeconds: undefined, durationLabel: "配音时长未知，输出由模型决定" };
    }
    audio.durationMs = ms;
    const duration = (ms / 1000).toFixed(3).replace(/\.?0+$/, "");
    const limit = profile?.references.maxTotalAudioDurationSeconds;
    if (limit && limit > 0 && ms > limit * 1000) throw new Error(label + "配音 " + duration + " 秒，超过参考音频上限 " + limit + " 秒。请先拆分音频或改用其他模型。");
    if (!options.length) return { audio, requestedSeconds: undefined, durationLabel: "配音 " + duration + " 秒，输出由模型决定" };
    const requiredMs = ms;
    const seconds = options.find((s) => s * 1000 >= requiredMs);
    if (!seconds) throw new Error(label + "配音 " + duration + " 秒，超过最长视频档位 " + options.at(-1) + " 秒。请先拆分配音或选择更长的模型。");
    return { audio, requestedSeconds: String(seconds), durationLabel: "配音 " + duration + " 秒 · 视频 " + seconds + " 秒" };
}

export async function prepareBatch(base: AiConfig, data: PerformanceData, indices: number[], signal: AbortSignal) {
    const { person, format, model, seconds, ratio } = data;
    const mode = medium(format);
    const issue = personaIssue(person);
    if (issue) throw new Error(issue);
    if (!indices.length || new Set(indices).size !== indices.length) throw new Error("没有可生成的片段");
    if (!model || !models(base, mode).includes(model)) throw new Error("请先选择可用的系统模型");
    if (format === "drive" && (!data.audioConsent || data.segments.some((s) => !s.audioResourceId && !(data.segments.length === 1 && data.audioResourceId)))) throw new Error("请选择已授权的参考音频并确认使用权");
    if (data.useMotion && !person.motionResourceId) throw new Error("请先添加动作参考");
    const voice = mode === "audio" ? await checkedPersonaVoice(base, model, person, signal) : undefined;
    const referenceImages = await reference(mode === "audio" ? undefined : person.imageResourceId, "image", "人物造型", signal);
    const referenceVideos = await reference(mode === "video" && data.useMotion ? person.motionResourceId : undefined, "video", "动作参考", signal);
    const visual = {
        ...videoInput(base, model, !!referenceImages.length, !!referenceVideos.length, format === "drive"),
        videoDurationsMs: referenceVideos.map((v) => v.durationMs || 0),
    };
    const videoOperation = mode === "video" ? inferVideoOperation(visual) : undefined;
    const profile = mode === "video" ? modelCapabilityConfigFor(base, model).video : undefined;
    const drives = new Map<number, Awaited<ReturnType<typeof driveReference>>>();
    if (format === "drive") {
        for (const index of indices) {
            const audioId = data.segments[index]?.audioResourceId || data.audioResourceId;
            drives.set(index, await driveReference(audioId, index, profile, signal));
        }
    }
    let amount = 0;
    const items: Submission[] = [];
    const secondRates = new Set<number>();
    for (const index of indices) {
        signal.throwIfAborted();
        const segment = data.segments[index];
        if (!segment || !["ready", "failed"].includes(segment.state) || segment.resourceId) throw new Error("片段已提交，请先刷新进度");
        if (!segment.text.trim() && format !== "drive") throw new Error("请先填写第 " + (index + 1) + " 段内容");
        const drive = drives.get(index);
        const referenceAudios = drive ? [drive.audio] : [];
        const input = { ...visual, audioDurationsMs: referenceAudios.map((v) => v.durationMs || 0) };
        const prompt = brief(data, segment.text);
        let config: AiConfig;
        if (mode === "audio") {
            const settings = { audioModel: model, audioInstructions: [person.language, person.voiceInstructions].filter(Boolean).join("，"), audioSpeed: person.speed, audioVoice: voice };
            if (voice?.startsWith("profile:")) {
                // 托管档案按所属渠道路由，不能作为系统音色枚举交给 ttsPlan 匹配。
                const speed = Number(person.speed);
                if (!Number.isFinite(speed) || speed < 0.5 || speed > 2) throw new Error("当前模型语速应在 0.5 至 2 倍之间");
                config = { ...createVoiceConfig(base, model, settings), audioMode: "tts" };
            } else {
                const plan = ttsPlan(base, prompt, settings);
                if (voice && plan.config.audioVoice !== voice) throw new Error("配音模型无法使用已保存的音色，请重新选择");
                if (plan.issue) throw new Error(plan.issue);
                config = plan.config;
            }
        } else {
            const defaults = resolveModelGenerationDefaults(base, model, mode, mode === "video" ? { videoSeconds: drive ? drive.requestedSeconds : seconds, size: ratio, vquality: data.resolution } : { size: ratio, imageResolution: data.resolution });
            config = { ...base, ...defaults, model, taskWorkflowProvider: "model", count: "1", ...(mode === "image" ? { imageModel: model } : { videoModel: model }) };
            if (mode === "video" && modelCapabilityConfigFor(base, model).video?.generateAudio.supported) config.videoGenerateAudio = String(format !== "silent");
        }
        const videoProfile = profile;
        if (drive?.requestedSeconds && config.videoSeconds !== drive.requestedSeconds) throw new Error("第 " + (index + 1) + " 段无法匹配配音时长，请重新选择模型");
        if (videoProfile && visual.imageCount < videoProfile.references.minImages) throw new Error("当前模型要求提供形象图，请先添加造型");
        const requirements = { capability: mode, input, prompt, videoOperation, videoSeconds: mode === "video" && videoProfile?.durationSupported !== false ? config.videoSeconds : undefined, options: modelRequestOptions(config, mode) };
        // 仅从本地能力匹配中移除。报价仍从 config 读取档案，建单由 audioVoiceRequest 转成 voiceProfileId。
        if (voice?.startsWith("profile:")) delete requirements.options.audioVoice;
        const issue = modelCompatibilityError(config, model, requirements) || modelPromptLengthError(config, model, mode, prompt);
        if (issue) throw new Error(issue);
        const req = systemModelQuoteRequest(config, model, mode, requirements);
        if (!req) throw new Error("无法取得报价，请检查模型、画幅和参考素材");
        const { quote } = await quoteModel(req, signal);
        if (!Number.isSafeInteger(quote.amountMicrocredits) || quote.amountMicrocredits < 0) throw new Error("无有效报价");
        let itemPrice = quote.amountMicrocredits / 1000000 + " 积分";
        if (mode === "audio" && quote.billingMode === "per_second") {
            if (!Number.isFinite(quote.quantity) || quote.quantity <= 0) throw new Error("无法计算配音单价");
            const rate = quote.amountMicrocredits / quote.quantity / 1000000;
            secondRates.add(rate);
            itemPrice = rate + " 积分/秒";
        } else amount += quote.amountMicrocredits;
        const operationId = createClientUUID();
        const task = await prepareBackendGenerationTask({
            config,
            mode,
            prompt,
            referenceImages,
            referenceAudios,
            referenceVideos,
            signal,
            clientOperationId: operationId,
            metadata: { source: "digital-human", nodeId: taskAnchor(operationId), personaId: person.id, personaVersion: person.version, segmentIndex: index, ...(videoOperation ? { videoEditOperation: videoOperation } : {}) },
        });
        items.push({
            index,
            requestedSeconds: drive?.requestedSeconds,
            durationLabel: drive?.durationLabel,
            operationId,
            price: itemPrice,
            request: req,
            quoteAmount: quote.amountMicrocredits,
            quantity: quote.quantity,
            billingMode: quote.billingMode,
            task: { ...task, idempotencyKey: operationId },
        });
    }
    return { items, price: secondRates.size ? [...secondRates].join(" / ") + " 积分/秒，按实际时长结算" : "预计 " + amount / 1000000 + " 积分" };
}

async function assertRetryableFailure(task: GenerationTask, signal: AbortSignal) {
    if (!["failed", "cancelled"].includes(task.status) || task.canRecoverMedia || canQueryFailedVideoProviderTask(task) || task.providerCancelStatus === "uncertain" || task.providerCancelStatus === "requested") {
        throw new Error("任务仍可恢复或仍在取消中，请先在任务中心同步");
    }
    // 详情没有计费摘要。只有明确没有订单或已经退款，才允许再次付费。
    const row = (await listGenerationTasks(100, {}, undefined, signal)).find((t) => t.id === task.id);
    if (!row || row.status !== task.status || (row.billing && row.billing.status !== "refunded") || ("billingOrderId" in task && task.billingOrderId && !row.billing)) {
        throw new Error("任务或退款状态待确认，请在任务中心核对后再同步");
    }
}

// 每段提交前先用档案版本抢占，断网后只读已有任务。已提交但回执丢失时不可再次扣费。
export async function runBatch(current: Production, items: Submission[], signal: AbortSignal, onChange: (value: Production) => void) {
    let record = current;
    const session = captureUserSession();
    async function persist(index: number, next: Segment) {
        assertCurrentUserSession(session);
        const segments = record.data.segments.map((v, i) => (index === i ? next : v));
        record = await saveCreativeRecord({ ...record, data: { ...record.data, segments } });
        if (!signal.aborted) onChange(record);
    }
    async function update(index: number, next: Segment) {
        await persist(index, next);
        signal.throwIfAborted();
    }
    async function settle(index: number, submission?: Submission) {
        signal.throwIfAborted();
        let segment = record.data.segments[index];
        if (!segment || segment.state === "done") return;
        if (submission) {
            if (!["ready", "failed"].includes(segment.state)) throw new Error("已有任务，请刷新进度");
            const original = segment;
            segment = { text: segment.text, audioResourceId: segment.audioResourceId, requestedSeconds: submission.requestedSeconds, operationId: submission.operationId, state: "pending" };
            await persist(index, segment);
            if (signal.aborted) {
                // 尚未提交付费任务就离开页面，恢复到原状态。切换账号后拒绝再写。
                await persist(index, original);
                signal.throwIfAborted();
            }
            assertCurrentUserSession(session);
            try {
                const task = await createGenerationTask(submission.task);
                if (!task.id) throw new Error("未收到任务编号，请同步任务记录");
                segment = { ...segment, taskId: task.id };
            } catch (error) {
                if (error instanceof ApiError && [400, 401, 403, 422, 429].includes(error.status || 0)) await update(index, { ...segment, state: "failed" });
                throw error;
            }
            await update(index, segment);
        }
        if (segment.state !== "pending") return;
        if (!segment.operationId) throw new Error("片段缺少操作回执，请在任务中心核对");
        const operationId = segment.operationId;
        if (!segment.taskId) {
            const list = await listGenerationTasks(100, {}, undefined, signal);
            // 任务列表只公开 clientContext，按独立操作号找候选，再用详情核对来源和片段序号。
            const anchor = taskAnchor(segment.operationId);
            const matches = list.filter((t) => t.clientContext?.nodeId === anchor);
            if (matches.length !== 1) throw new Error("近期任务中未找到唯一回执，请在任务中心核对。本次不会重新提交。");
            const match = await queryGenerationTask(matches[0].id, { signal });
            if (!matchesOperation(match, segment.operationId, index)) throw new Error("任务与片段不匹配，请在任务中心核对");
            segment = { ...segment, taskId: match.id };
            await update(index, segment);
        }
        try {
            const task = await waitForGenerationTask(segment.taskId!, { signal });
            if (task.id !== segment.taskId || !matchesOperation(task, operationId, index)) throw new Error("任务与片段不匹配");
            const result = parseBackendGenerationResult(task);
            const kind = medium(record.data.format);
            const file = kind === "video" ? result.video : kind === "image" ? result.images?.[0] : generationResultAudios(result)[0];
            const resourceId = resourceIdFromStorageKey(file?.storageKey);
            if (!resourceId) throw new Error("任务尚无可用资源，请稍后同步");
            await update(index, { ...segment, resourceId, state: "done" });
        } catch (error) {
            if (isGenerationTaskTerminalError(error) && error.task.id === segment.taskId && matchesOperation(error.task, operationId, index)) {
                await assertRetryableFailure(error.task, signal);
                await update(index, { ...segment, state: "failed" });
                return;
            }
            throw error;
        }
    }
    if (!items.length) {
        for (const [index, segment] of record.data.segments.entries()) if (segment.state === "pending") await settle(index);
    } else {
        if (record.data.segments.some((v) => v.state === "pending")) throw new Error("请先同步已提交的片段");
        for (const entry of items) {
            await settle(entry.index, entry);
            if (record.data.segments[entry.index].state !== "done") break;
        }
    }
    return record;
}
