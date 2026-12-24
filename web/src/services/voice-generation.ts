import { audioCapabilityForConfig, audioVoiceOptionsForConfig, normalizeAudioFormatForConfig, normalizeAudioSpeedValue, normalizeAudioVoiceForConfig } from "@/lib/audio-generation";
import { systemModelQuoteRequest } from "@/lib/model-pricing";
import { modelCompatibilityError } from "@/lib/model-selection";
import { modelOptionName, resolveModelChannel, resolveModelRequestConfig, selectableModelsByCapability, type AiConfig } from "@/stores/use-config-store";
import { prepareBackendGenerationTask } from "./api/generation-task";
import { quoteModel } from "./api/logical-models";

export const TTS_PROTOCOLS = ["openai-audio", "doubao-streaming-tts", "minimax-speech", "evolink-qwen-audio-tts"] as const;
export type TtsProtocol = (typeof TTS_PROTOCOLS)[number];
export type TtsPlanSettings = {
    audioModel?: string;
    audioVoice?: string;
    audioSpeed?: string;
    audioFormat?: string;
    audioInstructions?: string;
    audioParameters?: string;
};
export type TtsPlan = {
    config: AiConfig;
    model: string;
    protocol?: TtsProtocol;
    prompt: string;
    text: string;
    capability: ReturnType<typeof audioCapabilityForConfig>;
    signature: string;
    issue: string;
};

function isTtsProtocol(value: string | undefined): value is TtsProtocol {
    return !!value && (TTS_PROTOCOLS as readonly string[]).includes(value);
}

/**
 * 返回当前账号可选的系统或逻辑 TTS 模型。
 * 自定义渠道仍可由通用音频工作台使用，不进入电商 Agent 的固定模型选择。
 */
export function ttsModels(config: AiConfig) {
    return selectableModelsByCapability(config, "audio").filter((model) => {
        const channel = resolveModelChannel(config, model);
        if (channel.scope !== "system") return false;
        const protocol = resolveModelRequestConfig(config, model).interfaceType;
        const capability = audioCapabilityForConfig(config, model);
        const cost = channel.modelCosts?.find((item) => item.model === modelOptionName(model));
        // 声明式字段的含义和路由可能不同，不能让统一音色控件假装控制了它们。
        if (capability?.parameters?.length || (capability?.references.minAudios || 0) > 0) return false;
        if (capability && !["audio", "mixed"].includes(capability.output)) return false;
        if (cost?.logicalModelId && (capability || !cost.logicalCapabilitySpec?.options?.audioVoice || !cost.logicalCapabilitySpec.options.audioSpeed)) return false;
        return isTtsProtocol(protocol);
    });
}

export function ttsVoiceOptions(config: AiConfig, model: string) {
    const selected = { ...config, model, audioModel: model };
    return audioVoiceOptionsForConfig(selected);
}

export function createVoiceConfig(base: AiConfig, model: string, settings: TtsPlanSettings = {}) {
    const selected = { ...base, model, audioModel: model };
    return {
        ...selected,
        taskWorkflowProvider: "model" as const,
        count: "1",
        audioFormat: settings.audioFormat || "mp3",
        audioParameters: settings.audioParameters || "{}",
        audioSpeed: settings.audioSpeed || "1",
        audioInstructions: settings.audioInstructions || "",
        audioVoice: settings.audioVoice || "",
    };
}

export function ttsPlan(base: AiConfig, text: string, settings: TtsPlanSettings = {}): TtsPlan {
    const model = settings.audioModel || "";
    const selected = createVoiceConfig(base, model, settings);
    selected.audioMode = "tts";
    selected.audioVoice = normalizeAudioVoiceForConfig(selected, selected.audioVoice) || ttsVoiceOptions(base, model)[0]?.value || "";
    selected.audioSpeed = normalizeAudioSpeedValue(selected.audioSpeed);
    selected.audioFormat = normalizeAudioFormatForConfig(selected, selected.audioFormat);
    const protocol = resolveModelRequestConfig(selected, model).interfaceType;
    const knownProtocol = isTtsProtocol(protocol) ? protocol : undefined;
    const capability = audioCapabilityForConfig(selected, model);
    const prompt = text.trim();
    let issue = "";
    if (!prompt) issue = "配音文案为空";
    else if (!model || !ttsModels(base).includes(model)) issue = "请选择可用的系统 TTS 模型";
    else if (!selected.audioVoice) issue = "请选择音色";
    else if (knownProtocol !== "openai-audio" && (Number(selected.audioSpeed) < 0.5 || Number(selected.audioSpeed) > 2)) issue = "当前模型语速应在 0.5 至 2 倍之间";
    else
        issue = modelCompatibilityError(selected, model, {
            capability: "audio",
            input: { textCount: 1, imageCount: 0, characterCount: 0, audioCount: 0, videoCount: 0 },
            options: { audioVoice: selected.audioVoice, audioSpeed: Number(selected.audioSpeed) },
        });
    const signature = JSON.stringify([prompt, model, knownProtocol, selected.audioVoice, selected.audioSpeed, selected.audioFormat, selected.audioInstructions, selected.audioParameters]);
    return { config: selected, model, protocol: knownProtocol, prompt, text: prompt, capability, signature, issue };
}

export async function prepareEcommerceVoiceTask(plan: TtsPlan, projectId: string, shotId: string | undefined, operationId: string, signal: AbortSignal) {
    const task = await prepareBackendGenerationTask({
        projectId,
        mode: "audio",
        prompt: plan.prompt,
        config: plan.config,
        signal,
        clientOperationId: operationId,
        metadata: { source: "ecommerce-agent", ecommerceProjectId: projectId, stage: "video-voice", ...(shotId ? { shotId } : {}) },
    });
    // 服务端按完整请求校验幂等，图片、视频等全局设置不应改变同一次配音的请求。
    const config = task.input?.config as Record<string, unknown>;
    const keys = ["channelId", "model", "interfaceType", "apiFormat", "count", "audioMode", "audioVoice", "audioSpeed", "audioFormat", "audioInstructions", "audioParameters"];
    const voiceConfig = Object.fromEntries(keys.filter((key) => config[key] !== undefined).map((key) => [key, config[key]]));
    return { ...task, input: { ...task.input, config: voiceConfig }, idempotencyKey: operationId };
}

export async function voiceQuoteSummary(plans: readonly { config: AiConfig; prompt: string; sample?: string }[], signal: AbortSignal, strict = false) {
    const requests = new Map<string, ReturnType<typeof quoteModel>>();
    let total = 0;
    let unknown = 0;
    let priced = 0;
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
            if (quote.billingMode === "per_second" && strict && (!Number.isFinite(quote.quantity) || quote.quantity <= 0)) unknown++;
            else if (quote.billingMode === "per_second" && quote.quantity > 0) units.add(quote.amountMicrocredits / quote.quantity / 1_000_000 + " 积分/秒");
            else {
                total += quote.amountMicrocredits;
                priced++;
            }
        } catch {
            signal.throwIfAborted();
            unknown++;
        }
    }
    return { priced, total, units: [...units], unknown };
}

export async function quoteTts(plans: readonly Pick<TtsPlan, "config" | "prompt">[], signal: AbortSignal) {
    if (!plans.length) throw new Error("没有可报价的配音");
    const { priced, total, units, unknown } = await voiceQuoteSummary(plans, signal, true);
    if (unknown) throw new Error(unknown + " 条未取得配音报价，请稍后重试");
    const label = [priced ? priced + " 条预估 " + total / 1_000_000 + " 积分" : "", ...units].filter(Boolean).join(" · ");
    if (!label) throw new Error("未取得配音报价，请稍后重试");
    return label;
}
