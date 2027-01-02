import { createClientUUID } from "@/lib/client-id";
import { personaRules } from "@/lib/digital-human/prompt-rules";
import { MAX_VIDEO_SERIES_SECONDS } from "@/lib/video-series";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { type DigitalHumanProfile, type PersonaData, confirmedPersonaImages, digitalHumanPrompt, personaFromRecord, personaIssue } from "@/lib/digital-human/profile";
import { modelCapabilityConfigFor, videoDurationOptions, videoProfileForOperation, type VideoCapabilityConfig } from "@/lib/model-capabilities";
import { appQueryClient } from "@/lib/query-client";
import { systemModelQuoteRequest } from "@/lib/model-pricing";
import { inferVideoOperation, modelCompatibilityError, modelPromptLengthError, modelRequestOptions, resolveModelGenerationDefaults, type ModelInputSummary } from "@/lib/model-selection";
import { type CreativeRecord, listCreativeVersions, saveCreativeRecord } from "@/services/api/creative-library";
import { analyzeNarrationAudio } from "@/services/api/digital-human-narration";
import type { VideoSeriesReference, VideoSeriesSeed } from "@/services/api/video-series";
import { generationResultAudios, parseBackendGenerationResult, prepareBackendGenerationTask } from "@/services/api/generation-task";
import { quoteModel } from "@/services/api/logical-models";
import { getResource, resourceIdFromStorageKey, resourceStorageKey } from "@/services/api/resources";
import { ApiError } from "@/services/api/request";
import { canQueryFailedVideoProviderTask, createGenerationTask, isGenerationTaskTerminalError, listGenerationTasks, queryGenerationTask, waitForGenerationTask, type CreateTaskInput, type GenerationTask } from "@/services/api/task-center";
import { createVoiceConfig, ttsModels, ttsPlan } from "@/services/voice-generation";
import { type AiConfig, resolveModelChannel, selectableModelsByCapability } from "@/stores/use-config-store";
import type { Medium } from "./media";
import type { Revision, ShotReview } from "./revision";
import { checkedPersonaVoice } from "./voice";
import { checkSegmentPrice, fittingAudioTier, measuredAudioClock, pricingLimit, requireDisplayedPrice, segmentPrice, summarizePrice, type BatchPriceEstimate, type SegmentPrice } from "./pricing";

export const formats = { act: "自由表演", speak: "台词视频", silent: "静默动作", drive: "音频参考", image: "形象设计", audio: "试听与旁白" };
export type Format = keyof typeof formats;
export function medium(format: Format): Medium {
    return format === "image" || format === "audio" ? format : "video";
}
export type Segment = {
    text: string;
    review?: ShotReview;
    person?: DigitalHumanProfile;
    direction?: string;
    pauseMs?: number;
    productResourceId?: string;
    productConsent?: boolean;
    preparedPrompt?: string;
    audioResourceId?: string;
    requestedSeconds?: string;
    state: "ready" | "pending" | "failed" | "done";
    operationId?: string;
    taskId?: string;
    resourceId?: string;
};
export type PerformanceData = {
    person: DigitalHumanProfile;
    revision?: Revision;
    format: Format;
    model: string;
    seconds?: string;
    ratio?: string;
    resolution?: string;
    direction: string;
    audioResourceId?: string;
    audioConsent?: boolean;
    useMotion: boolean;
    videoSetup?: { model: string; ratio?: string; resolution?: string; direction: string; useMotion: boolean };
    segments: Segment[];
};
export type Production = CreativeRecord<PerformanceData>;
export function models(base: AiConfig, kind: Medium) {
    return kind === "audio" ? ttsModels(base) : selectableModelsByCapability(base, kind).filter((v) => resolveModelChannel(base, v).scope === "system" && (kind !== "video" || !modelCapabilityConfigFor(base, v).video?.processing));
}

// 同一张图片在不同模型上可能是起始帧或普通形象参考。报价与建单必须使用同一用途。
export function videoInput(base: AiConfig, model: string, picture: boolean | number, motion: boolean, drive: boolean): ModelInputSummary {
    const ops = model ? modelCapabilityConfigFor(base, model).video?.operations : undefined;
    const imageCount = Number(picture);
    // 同造型多角度和商品图都是普通参考，不可误当作首尾帧。
    const asReference = imageCount > 1 || motion || (ops?.includes("reference_to_video") && (drive || !ops.includes("image_to_video")));
    return { textCount: 1, characterCount: 0, imageCount, referenceImageCount: asReference ? imageCount : 0, videoCount: motion ? 1 : 0, audioCount: drive ? 1 : 0 };
}

export function brief(data: PerformanceData, text: string, series = false, detailed = true) {
    const { person, format, direction, useMotion } = data;
    if (format === "audio") return text.trim();
    const voice = [person.language, person.voiceInstructions].filter(Boolean).join("，");
    const video = format !== "image";
    return [
        digitalHumanPrompt(person),
        useMotion && video && personaRules("motion"),
        personaRules(format),
        voice && (format === "act" || format === "speak") && personaRules("voice") + "：" + voice,
        detailed && personaRules(`${format}Detail`),
        detailed && video && (format === "act" || format === "silent" || useMotion) && personaRules("contact"),
        detailed && video && personaRules("camera"),
        video && personaRules(series ? "series" : "take"),
        direction,
        format !== "drive" && text && (format === "speak" ? "台词：" + text : text),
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

export type Submission = SegmentPrice & { durationLabel?: string; operationId: string; task: CreateTaskInput; presetVoice?: string };

export async function checkPrice(approved: Submission, signal: AbortSignal) {
    const { quote } = await quoteModel(approved.request, signal);
    if (quote.billingMode !== approved.billingMode || quote.amountMicrocredits !== approved.quoteAmount || quote.quantity !== approved.quantity) throw new Error("第 " + (approved.index + 1) + " 段报价已变化，后续片段已暂停，请重新提交。");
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
// 同一账号下的波形和试算可以共用短时解码。提交前总是重新解码，且不复用浏览器标注的时长。
export async function previewNarrationAudio(id: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const session = captureUserSession();
    const analysis = await appQueryClient.fetchQuery({
        queryKey: ["digital-human-analysis", session.scope, session.version, id],
        queryFn: ({ signal: request }) => analyzeNarrationAudio(id, AbortSignal.any([request, session.signal])),
        staleTime: 10000,
        gcTime: 15000,
        retry: false,
    });
    assertCurrentUserSession(session);
    signal.throwIfAborted();
    return analysis;
}

type MeasuredDrive = { ms: number; fingerprint: string };
async function measuredDriveDurations(data: PerformanceData, indices: number[], signal: AbortSignal, preview = false) {
    const measured = new Map<string, MeasuredDrive>();
    for (const index of indices) {
        signal.throwIfAborted();
        const id = data.segments[index]?.audioResourceId || (data.segments.length === 1 ? data.audioResourceId : undefined);
        const label = "第 " + (index + 1) + " 段配音";
        if (!id) throw new Error(label + "缺少参考音频，请重新选择");
        if (measured.has(id)) continue;
        const analysis = preview ? await previewNarrationAudio(id, signal) : await analyzeNarrationAudio(id, signal);
        signal.throwIfAborted();
        measured.set(id, measuredAudioClock(analysis, label));
        if (!preview) {
            const session = captureUserSession();
            appQueryClient.setQueryData(["digital-human-analysis", session.scope, session.version, id], analysis);
        }
    }
    return measured;
}

async function driveReference(id: string | undefined, index: number, profile: VideoCapabilityConfig | undefined, signal: AbortSignal, measured?: ReadonlyMap<string, MeasuredDrive>) {
    const label = "第 " + (index + 1) + " 段";
    const [audio] = await reference(id, "audio", label + "配音", signal);
    if (!audio) throw new Error(label + "缺少参考音频，请重新选择");
    const options =
        profile && profile.durationSupported !== false
            ? videoDurationOptions(profile)
                  .filter((s) => Number.isFinite(s) && s > 0)
                  .sort((a, b) => a - b)
            : [];
    const measurement = measured?.get(audio.id);
    const ms = measurement?.ms;
    signal.throwIfAborted();
    if (!measurement?.fingerprint || !ms || !Number.isFinite(ms) || ms <= 0) {
        throw new Error(label + "无法确认配音时长，请在音频参考中重新分析或换用可播放的音频。");
    }
    audio.durationMs = ms;
    const duration = (ms / 1000).toFixed(3).replace(/\.?0+$/, "");
    const limit = profile?.references.maxTotalAudioDurationSeconds;
    if (limit && limit > 0 && ms > limit * 1000) throw new Error(label + "配音 " + duration + " 秒，超过参考音频上限 " + limit + " 秒。请在「音频参考」中自动拆分，或改用其他模型。");
    if (!options.length) return { audio, fingerprint: measurement.fingerprint, requestedSeconds: undefined, durationLabel: "配音 " + duration + " 秒，输出由模型决定" };
    const seconds = fittingAudioTier(ms, options);
    if (!seconds) throw new Error(label + "配音 " + duration + " 秒，超过最长视频档位 " + options.at(-1) + " 秒。请在「音频参考」中自动拆分，或选择更长的模型。");
    return { audio, fingerprint: measurement.fingerprint, requestedSeconds: String(seconds), durationLabel: "配音 " + duration + " 秒 · 视频 " + seconds + " 秒" };
}

// 长视频只装配创作上下文。整片的分段、续接能力和价格由长视频面板统一核对。
export async function digitalHumanSeriesSeed(config: AiConfig, data: PerformanceData, signal: AbortSignal, getBase?: () => Promise<string>): Promise<VideoSeriesSeed> {
    const { person, model, format } = data;
    signal.throwIfAborted();
    const issue = personaIssue(person);
    if (issue) throw new Error(issue);
    if (format === "audio" || format === "image" || !model || !models(config, "video").includes(model)) throw new Error("请先选择可用的视频模型");
    const spec = modelCapabilityConfigFor(config, model).video;
    if (!spec) throw new Error("请重新选择支持视频生成的模型");
    if (person.id && (!Number.isSafeInteger(person.version) || person.version < 1)) throw new Error("数字人档案版本异常，请重新选择档案");
    if (!data.ratio && !spec.defaultRatio) throw new Error("请先选择支持画幅设置的模型");
    if (data.useMotion && !person.motionResourceId) throw new Error("请先添加动作参考");
    const driven = format === "drive";
    if (driven && !data.audioConsent) throw new Error("请先选择并确认本次配音的使用授权");
    if (data.segments.some((row) => row.person || row.productResourceId || row.direction || row.pauseMs)) {
        throw new Error("当前长视频入口只支持同一角色和统一设定。请使用导演台的逐段制作，保留各镜头的人物与商品参考。");
    }
    const common: VideoSeriesReference[] = [];
    for (const id of confirmedPersonaImages(person)) {
        await reference(id, "image", "人物造型", signal);
        common.push({ kind: "image", resourceId: id, role: "reference_image" });
    }
    if (data.useMotion && person.motionResourceId) {
        await reference(person.motionResourceId, "video", "动作参考", signal);
        common.push({ kind: "video", resourceId: person.motionResourceId, role: "reference_video" });
    }
    const blocks: VideoSeriesSeed["blocks"] = [];
    let voiceSeconds = 0;
    if (driven) {
        if (!data.segments.length) throw new Error("请先选择本次配音");
        if (data.segments.length > 60) throw new Error("本次最多使用 60 段配音，请先拆分后分批制作。");
        const measured = await measuredDriveDurations(
            data,
            data.segments.map((_, index) => index),
            signal,
        );
        for (const [index, row] of data.segments.entries()) {
            const id = row.audioResourceId || (data.segments.length === 1 ? data.audioResourceId : undefined);
            const { audio } = await driveReference(id, index, spec, signal, measured);
            const ms = audio.durationMs;
            if (!ms || !Number.isFinite(ms) || ms <= 0) throw new Error("无法读取第 " + (index + 1) + " 段配音时长，请重新选择音频，避免长视频剪掉尾音。");
            const seconds = Math.ceil(ms / 1000);
            voiceSeconds += seconds;
            if (voiceSeconds > MAX_VIDEO_SERIES_SECONDS) throw new Error(`配音总时长超过 ${MAX_VIDEO_SERIES_SECONDS} 秒，请缩短配音。`);
            blocks.push({ text: "按本段配音的节奏与情绪演绎，完整保留语音。", seconds, references: [...common, { kind: "audio", resourceId: audio.id, role: "reference_audio" }] });
        }
    } else {
        for (const row of data.segments) blocks.push({ text: row.text.trim(), references: [...common] });
        if (!blocks.length) blocks.push({ text: "", references: [...common] });
    }
    signal.throwIfAborted();
    const baseResourceId = await getBase?.();
    signal.throwIfAborted();
    if (getBase && !baseResourceId) throw new Error("续拍原片还未就绪，请重新选择");
    if (baseResourceId) for (const block of blocks) block.references = block.references?.filter((ref) => ref.resourceId !== baseResourceId);
    return {
        source: "digital-human",
        config,
        model,
        ratio: data.ratio || spec.defaultRatio,
        resolution: data.resolution || spec.defaultResolution?.replace(/p$/i, ""),
        generateAudio: spec.generateAudio.supported ? format !== "silent" : undefined,
        title: person.name.trim() + (getBase ? " · 续拍" : " · " + formats[format]),
        ...(person.id && person.version > 0 ? { personaId: person.id, personaVersion: person.version } : {}),
        baseResourceId,
        prefix: brief(data, "", true, false),
        // 历史续拍恢复当次人物与演绎要求。动作示范和已播配音都不跨作品复用。
        performance: {
            format,
            prompt: brief({ ...data, format: driven ? "act" : format, useMotion: false }, "", true, false),
        },
        blocks,
        spoken: format === "speak",
        totalSeconds: driven ? voiceSeconds : undefined,
    };
}

// 专业编排的角色可独立于导演台当前角色。保留当次角色版本，不能以同名或新版档案替代。
async function checkCastVersion(person: DigitalHumanProfile, signal: AbortSignal) {
    if (!person.id) return;
    if (!Number.isSafeInteger(person.version) || person.version < 1) throw new Error("数字人档案版本无效，请重新选择角色");
    const versions = await listCreativeVersions<PersonaData>(person.id, signal);
    signal.throwIfAborted();
    const matched = versions.find((v) => v.id === person.id && v.kind === "persona" && v.version === person.version);
    if (!matched) throw new Error("原角色版本不可用，请重新选择角色");
    const issue = personaIssue(personaFromRecord(matched));
    if (issue) throw new Error(issue);
}

// 试算和正式提交使用同一份按段解析逻辑。缓存仅在本批内有效，换用户或重试都重新读取。
function segmentResolver(base: AiConfig, data: PerformanceData, signal: AbortSignal, measured?: ReadonlyMap<string, MeasuredDrive>) {
    const { format, seconds, ratio } = data;
    const mode = medium(format);
    const available = new Set(models(base, mode));
    const assets = new Map<string, ReturnType<typeof reference>>();
    const voices = new Map<string, ReturnType<typeof checkedPersonaVoice>>();
    const cast = new Map<string, Promise<void>>();
    const media = (id: string, kind: Medium, label: string) => {
        const key = kind + ":" + id;
        const pending = assets.get(key) ?? reference(id, kind, label, signal);
        assets.set(key, pending);
        return pending;
    };
    return async (segment: Segment, index: number, previewOnly = false) => {
        signal.throwIfAborted();
        const person = segment.person ?? data.person;
        const model = mode === "audio" && segment.person ? person.voiceModel : data.model;
        const label = "第 " + (index + 1) + " 段 · ";
        if (!model || !available.has(model)) throw new Error(label + (mode === "audio" ? "请为该角色选择可用的配音模型" : "请选择可用的系统模型"));
        if (!previewOnly) {
            const reason = personaIssue(person);
            if (reason) throw new Error(label + reason);
            if (segment.person && person.id) {
                const key = JSON.stringify([person.id, person.version]);
                const pending = cast.get(key) ?? checkCastVersion(person, signal);
                cast.set(key, pending);
                await pending;
            }
        }
        if (segment.pauseMs !== undefined && (!Number.isSafeInteger(segment.pauseMs) || segment.pauseMs < 0 || segment.pauseMs > 10000)) throw new Error(label + "请设置 0–10000 毫秒的停顿");
        const profile = mode === "video" ? modelCapabilityConfigFor(base, model).video : undefined;
        let voice: string | undefined;
        if (mode === "audio") {
            const key = JSON.stringify([model, person.voiceModel, person.voiceId, person.presetVoice, person.voiceLocked]);
            const pending = voices.get(key) ?? checkedPersonaVoice(base, model, person, signal);
            voices.set(key, pending);
            voice = await pending;
            if (!voice) throw new Error(label + "请为角色选择有效音色");
        }
        // 纯配音只保留回填视频所需的镜头设置，不向语音渠道发送图片或动作素材。
        const images = mode === "audio" ? [] : confirmedPersonaImages(person);
        const product = mode === "video" ? segment.productResourceId : undefined;
        if (product) {
            if (segment.productConsent !== true) throw new Error(label + "请确认商品图使用授权");
            if (!images.length || images.includes(product)) throw new Error(label + "请分别选择人物形象和商品图");
        }
        const motion = mode === "video" && data.useMotion;
        if (motion && !person.motionResourceId) throw new Error(label + "该角色缺少动作参考，请补充或关闭动作参考");
        const referenceImages = (await Promise.all(images.map((id) => media(id, "image", "人物造型")))).flat();
        if (product) referenceImages.push(...(await media(product, "image", "商品参考图")));
        const referenceVideos = motion && person.motionResourceId ? await media(person.motionResourceId, "video", "动作参考") : [];
        const drive = format === "drive" && !previewOnly ? await driveReference(segment.audioResourceId || data.audioResourceId, index, profile, signal, measured) : undefined;
        const referenceAudios = drive ? [drive.audio] : [];
        const input = {
            ...videoInput(base, model, referenceImages.length, !!referenceVideos.length, !!drive),
            videoDurationsMs: referenceVideos.map((v) => v.durationMs || 0),
            audioDurationsMs: referenceAudios.map((v) => v.durationMs || 0),
        };
        const videoOperation = mode === "video" ? inferVideoOperation(input) : undefined;
        const direction = [data.direction, segment.direction, product && "最后一张参考图为本镜商品，保持商品外观和包装标识，其他参考图用于人物造型。", segment.pauseMs && "本段结束时自然停顿约 " + segment.pauseMs + " 毫秒。"].filter(Boolean).join("\n");
        const shot = { ...data, person, direction };
        const frozen = mode !== "audio" && segment.state === "failed" && segment.preparedPrompt;
        let prompt = frozen || brief(shot, segment.text);
        if (!frozen && mode !== "audio" && modelPromptLengthError(base, model, mode, prompt)) prompt = brief(shot, segment.text, false, false);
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
            const fallbackSeconds = format === "drive" && previewOnly && profile && profile.durationSupported !== false ? String(videoDurationOptions(profile)[0] || "") || undefined : seconds;
            const defaults = resolveModelGenerationDefaults(
                base,
                model,
                mode,
                mode === "video" ? { videoSeconds: drive ? drive.requestedSeconds : fallbackSeconds, size: ratio, vquality: data.resolution } : { size: ratio, imageResolution: data.resolution },
            );
            config = { ...base, ...defaults, model, taskWorkflowProvider: "model", count: "1", ...(mode === "image" ? { imageModel: model } : { videoModel: model }) };
            if (mode === "video" && modelCapabilityConfigFor(base, model).video?.generateAudio.supported) config.videoGenerateAudio = String(format !== "silent");
        }
        const videoProfile = profile && videoProfileForOperation(profile, videoOperation);
        if (drive?.requestedSeconds && config.videoSeconds !== drive.requestedSeconds) throw new Error("第 " + (index + 1) + " 段无法匹配配音时长，请重新选择模型");
        if (videoProfile && input.imageCount < videoProfile.references.minImages) throw new Error("当前模型要求提供形象图，请先添加造型");
        if (videoProfile && input.imageCount > videoProfile.references.maxImages) throw new Error("当前模型无法接收全部造型和商品图，请减少参考图或更换模型");
        const requirements = { capability: mode, input, prompt, videoOperation, videoSeconds: mode === "video" && videoProfile?.durationSupported !== false ? config.videoSeconds : undefined, options: modelRequestOptions(config, mode) };
        // 仅从本地能力匹配中移除。报价仍从 config 读取档案，建单由 audioVoiceRequest 转成 voiceProfileId。
        if (voice?.startsWith("profile:")) delete requirements.options.audioVoice;
        const issue = modelCompatibilityError(config, model, requirements) || modelPromptLengthError(config, model, mode, prompt);
        if (issue) throw new Error(issue);
        const req = systemModelQuoteRequest(config, model, mode, requirements);
        if (!req) throw new Error("无法取得报价，请检查模型、画幅和参考素材");
        return { person, config, prompt, referenceImages, referenceVideos, referenceAudios, drive, videoOperation, req };
    };
}

export async function prepareBatch(base: AiConfig, data: PerformanceData, indices: number[], signal: AbortSignal, visible: BatchPriceEstimate) {
    const { format } = data;
    const mode = medium(format);
    if (!indices.length || new Set(indices).size !== indices.length) throw new Error("没有可生成的片段");
    if (format === "drive" && !data.audioConsent) throw new Error("请选择已授权的参考音频并确认使用权");
    const approved = requireDisplayedPrice(visible, indices);
    const measured = format === "drive" ? await measuredDriveDurations(data, indices, signal) : undefined;
    const resolve = segmentResolver(base, data, signal, measured);
    const items: Submission[] = [];
    for (const [position, index] of indices.entries()) {
        signal.throwIfAborted();
        const segment = data.segments[index];
        if (!segment || !["ready", "failed"].includes(segment.state) || segment.resourceId) throw new Error("片段已提交，请先刷新进度");
        if (!segment.text.trim() && format !== "drive") throw new Error("请先填写第 " + (index + 1) + " 段内容");
        const { person, config, prompt, referenceImages, referenceVideos, referenceAudios, drive, videoOperation, req } = await resolve(segment, index);
        const { quote } = await quoteModel(req, signal);
        const price = segmentPrice(index, req, quote, drive);
        checkSegmentPrice(approved[position], price);
        const limit = pricingLimit(price, mode === "audio");
        const operationId = createClientUUID();
        const task = await prepareBackendGenerationTask({
            config,
            mode,
            prompt,
            referenceImages: mode === "video" ? referenceImages.map((image) => ({ ...image, role: videoOperation === "image_to_video" ? ("first_frame" as const) : ("reference" as const) })) : referenceImages,
            referenceAudios,
            referenceVideos,
            signal,
            clientOperationId: operationId,
            metadata: {
                source: "digital-human",
                nodeId: taskAnchor(operationId),
                personaId: person.id,
                personaVersion: person.version,
                segmentIndex: index,
                ...limit.metadata,
                ...(videoOperation === "image_to_video" && referenceImages[0] ? { videoStartFrameNodeId: referenceImages[0].id } : {}),
                ...(videoOperation ? { videoEditOperation: videoOperation } : {}),
            },
        });
        const presetVoice = mode === "audio" && segment.person && !person.voiceId ? config.audioVoice : undefined;
        items.push({ ...price, durationLabel: drive?.durationLabel, operationId, presetVoice, task: { ...task, idempotencyKey: operationId, maxChargeMicrocredits: limit.maxChargeMicrocredits } });
    }
    return { items };
}

export async function estimateBatchPrice(base: AiConfig, data: PerformanceData, indices: number[], signal: AbortSignal): Promise<BatchPriceEstimate> {
    const previewOnly = !indices.length;
    const measured = data.format === "drive" && !previewOnly ? await measuredDriveDurations(data, indices, signal, true) : undefined;
    const resolve = segmentResolver(base, data, signal, measured);
    const quoteCache = new Map<string, Awaited<ReturnType<typeof quoteModel>>["quote"]>();
    const lines: SegmentPrice[] = [];
    for (const index of previewOnly ? [0] : indices) {
        signal.throwIfAborted();
        const segment: Segment = previewOnly ? { text: "预览", state: "ready" } : data.segments[index];
        if (!segment || (!previewOnly && (segment.resourceId || !["ready", "failed"].includes(segment.state)))) throw new Error("片段已提交，请先刷新进度");
        const { req, drive } = await resolve(segment, index, previewOnly);
        const cacheKey = JSON.stringify(req);
        let quote = quoteCache.get(cacheKey);
        if (!quote) {
            quote = (await quoteModel(req, signal)).quote;
            quoteCache.set(cacheKey, quote);
        }
        lines.push(segmentPrice(index, req, quote, drive));
    }
    signal.throwIfAborted();
    const previewUnit = data.format === "drive" ? "积分/段起" : "积分/段";
    return summarizePrice(lines, data.format === "audio", previewOnly ? previewUnit : undefined);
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
            if (segment.person) await checkCastVersion(segment.person, signal);
            const original = segment;
            segment = {
                text: segment.text,
                person: segment.person && submission.presetVoice ? { ...segment.person, presetVoice: submission.presetVoice } : segment.person,
                productResourceId: segment.productResourceId,
                productConsent: segment.productConsent,
                direction: segment.direction,
                pauseMs: segment.pauseMs,
                preparedPrompt: record.data.format === "audio" ? undefined : submission.task.prompt,
                audioResourceId: segment.audioResourceId,
                requestedSeconds: submission.requestedSeconds,
                operationId: submission.operationId,
                state: "pending",
            };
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
                if (error instanceof ApiError && error.reason === "digital_human_quote_changed") {
                    // 本次明确未建单，恢复原片段，保留旧失败回执并重新试算。
                    await update(index, original);
                    throw new Error("渠道报价已变化，本段未提交，请按更新的报价重新确认。");
                }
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
            await update(index, { ...segment, preparedPrompt: undefined, resourceId, state: "done" });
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
