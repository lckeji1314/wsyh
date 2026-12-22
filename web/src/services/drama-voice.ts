import localforage from "localforage";
import { audioCapabilityForConfig, audioParameterValuesForConfig, isDoubaoAudioConfig, isEvoLinkSeedAudioConfig, isMiniMaxSpeechConfig, normalizeAudioVoiceForConfig, doubaoDefaultAudioVoice } from "@/lib/audio-generation";
import { audioParameterIssue } from "@/lib/audio-parameters";
import type { VoiceDraft, VoiceLine, VoiceOrder, VoiceSettings, VoiceVersion } from "@/lib/drama/voice-room";
import { probeMediaUrlDurationMs } from "@/lib/media-metadata";
import { systemModelQuoteRequest } from "@/lib/model-pricing";
import { configuredModelMatchesCapability, type AiConfig } from "@/stores/use-config-store";
import { generationResultAudios, parseBackendGenerationResult, prepareBackendGenerationTask } from "./api/generation-task";
import { quoteModel } from "./api/logical-models";
import { resourceIdFromStorageKey, resourceStorageKey } from "./api/resources";
import { waitForGenerationTask } from "./api/task-center";
import { findDramaVoiceTask } from "./api/drama";
import { ApiError } from "./api/request";
import { cutAssetUrl, importCutFile } from "./drama-cut-media";

const drafts = localforage.createInstance({ name: "yingce", storeName: "episode_voices" });
const writes = new Map<string, Promise<VoiceDraft>>();
export async function readVoices(key: string) {
    await writes.get(key);
    return (await drafts.getItem<VoiceDraft>(key)) ?? { people: {}, lines: {} };
}
export async function saveVoices(key: string, draft: VoiceDraft) {
    const save = () => drafts.setItem(key, draft);
    const write = (writes.get(key) ?? Promise.resolve()).then(save, save);
    writes.set(key, write);
    try {
        await write;
    } finally {
        if (writes.get(key) === write) writes.delete(key);
    }
}

export function voicePlan(base: AiConfig, line: VoiceLine & { text: string }, roomModel: string, settings: VoiceSettings = {}) {
    const model = settings.audioModel || roomModel;
    const config: AiConfig = {
        ...base,
        taskWorkflowProvider: "model",
        model,
        audioModel: model,
        count: "1",
        audioFormat: "mp3",
        audioParameters: settings.audioParameters || "{}",
        audioSpeed: settings.audioSpeed || "1",
        audioInstructions: "",
        audioVoice: "",
    };
    const capability = audioCapabilityForConfig(config);
    const seed = isEvoLinkSeedAudioConfig(config);
    const doubao = isDoubaoAudioConfig(config);
    const supportsSample = capability ? !!capability.references.maxAudios : doubao || seed;
    const reference = !!(line.sample && supportsSample && (settings.useSample ?? true));
    const sample = reference ? line.sample : undefined;
    const canDirect = !capability && !isMiniMaxSpeechConfig(config);
    const instructions = canDirect ? (settings.audioInstructions ?? line.instructions ?? "").trim() : "";
    config.audioMode = reference ? "unified_edit" : "tts";
    if (!reference && !capability) config.audioVoice = normalizeAudioVoiceForConfig(config, settings.audioVoice ?? (base.audioModel === model ? base.audioVoice : "")) || (doubao ? doubaoDefaultAudioVoice : "");
    const text = line.text.trim();
    let prompt = text;
    if (!capability && (seed || doubao)) {
        const cues = [reference ? "参考 " + (seed ? "@audio1" : "@Audio1") + " 的音色" : "", instructions, reference && config.audioSpeed !== "1" ? "按 " + config.audioSpeed + " 倍语速" : ""].filter(Boolean);
        if (cues.length) prompt = cues.join("，") + "，只说：“" + text + "”";
    } else config.audioInstructions = instructions;

    let issue = "";
    if (!text) issue = "台词为空";
    else if (!model || !configuredModelMatchesCapability(config, model, "audio")) issue = "请先选择可用的音频模型";
    else if (capability && !["audio", "mixed"].includes(capability.output)) issue = "此模型无法输出角色语音";
    else if ((capability?.references.minAudios ?? 0) > (sample ? 1 : 0)) issue = "当前模型需要参考音频，请检查角色样音或换用朗读模型";
    if (!issue && capability) {
        try {
            const parameters = audioParameterValuesForConfig(config);
            for (const field of capability.parameters ?? []) {
                issue = audioParameterIssue(field, parameters[field.name]);
                if (issue) break;
            }
        } catch (reason) {
            issue = reason instanceof Error ? reason.message : "请检查音频参数";
        }
    }
    const signature = JSON.stringify([prompt, model, config.audioVoice, config.audioSpeed, config.audioInstructions, config.audioParameters, sample]);
    return { line, config, prompt, text, capability, sample, supportsSample, canDirect, signature, issue };
}
export type VoicePlan = ReturnType<typeof voicePlan>;

export function prepareVoiceTask(plan: VoicePlan, projectId: string, episodeId: string, operationId: string, signal: AbortSignal) {
    const { sample, line, config, prompt } = plan;
    return prepareBackendGenerationTask({
        projectId,
        mode: "audio",
        prompt,
        config,
        signal,
        clientOperationId: operationId,
        metadata: { source: "drama-voice", episodeId, shotId: line.shotId, lineId: line.id },
        referenceAudios: sample ? [{ id: sample, name: line.name + " 样音", type: "audio/mpeg", url: "", storageKey: resourceStorageKey(sample) }] : [],
    });
}

export async function voiceQuote(plans: VoicePlan[], signal: AbortSignal) {
    const requests = new Map<string, ReturnType<typeof quoteModel>>();
    let total = 0,
        unknown = 0,
        priced = 0;
    const units = new Set<string>();
    for (const { config, prompt, sample } of plans) {
        signal.throwIfAborted();
        const request = systemModelQuoteRequest(config, config.audioModel, "audio", { prompt, input: { textCount: 1, imageCount: 0, characterCount: 0, audioCount: sample ? 1 : 0, videoCount: 0 } });
        if (!request) {
            unknown++;
            continue;
        }
        const key = JSON.stringify(request);
        try {
            if (!requests.has(key)) requests.set(key, quoteModel(request, signal));
            const { quote } = await requests.get(key)!;
            if (!Number.isSafeInteger(quote.amountMicrocredits) || quote.amountMicrocredits < 0) {
                unknown++;
                continue;
            }
            if (quote.billingMode === "per_second" && quote.quantity > 0) units.add(quote.amountMicrocredits / quote.quantity / 1e6 + " 积分/秒");
            else {
                total += quote.amountMicrocredits;
                priced++;
            }
        } catch {
            signal.throwIfAborted();
            unknown++;
        }
    }
    return [priced ? priced + " 句预估 " + total / 1e6 + " 积分" : "", ...units, unknown ? unknown + " 句未取得报价，费用按实际渠道结算" : ""].filter(Boolean).join(" · ");
}

export async function recoverVoice(projectId: string, key: string, order: VoiceOrder, name: string, signal: AbortSignal): Promise<VoiceVersion> {
    let taskId = order.taskId;
    if (!taskId) {
        try {
            taskId = (await findDramaVoiceTask(projectId, order.operationId, signal)).taskId;
        } catch (error) {
            if (error instanceof ApiError && error.status === 404) throw new Error("暂未找到本句任务，可能仍在提交。请稍后取回，或到任务中心核实。");
            throw error;
        }
    }
    if (!taskId) throw new Error("未取得配音任务编号");
    const task = await waitForGenerationTask(taskId, { signal });
    const audio = generationResultAudios(parseBackendGenerationResult(task))[0];
    if (!audio) throw new Error("任务未返回音频，请到任务中心核实");
    const id = resourceIdFromStorageKey(audio.storageKey);
    const label = name + " · " + order.text.slice(0, 15);
    if (id) {
        const source = { id, name: label, origin: "episode" as const };
        const access = await cutAssetUrl(source, key);
        try {
            const durationMs = (await probeMediaUrlDurationMs(access.url, "audio", signal)) || audio.durationMs;
            if (!durationMs) throw new Error("未能读取时长，可稍后取回结果");
            return { ...order, taskId, asset: { ...source, durationMs } };
        } finally {
            access.release();
        }
    }
    if (!audio.dataUrl?.startsWith("data:audio/")) throw new Error("任务音频尚未入库，请稍后取回结果");
    const response = await fetch(audio.dataUrl, { signal, credentials: "omit" });
    if (!response.ok) throw new Error("无法读取音频");
    const blob = await response.blob();
    signal.throwIfAborted();
    return { ...order, taskId, asset: await importCutFile(new File([blob], label + "." + (audio.format || "mp3"), { type: blob.type }), key) };
}
