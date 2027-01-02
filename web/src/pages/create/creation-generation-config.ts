import { translate } from "@/i18n";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import { preserveVideoSettings as normalizeVideoValue } from "@/lib/media-settings";
import { resolveModelVideoBooleanOptions } from "@/lib/model-selection";
import { resolveModelRequestConfig, type AiConfig } from "@/stores/use-config-store";
import type { CreationAudioSettings, CreationMode, CreationSettings } from "./creation-types";
import { splitCreationAttachments, type CreationAttachment } from "./creation-assets";
import { audioCapabilityForConfig, audioConfigWithSourceParameters, audioParameterValuesForConfig } from "@/lib/audio-generation";
import { audioParameterIssue } from "@/lib/audio-parameters";
import { modelGenerationReferences, modelParameterValues } from "@/lib/model-generation";

export function creationModelField(mode: CreationMode) {
    return mode === "text" ? "textModel" : mode === "image" ? "imageModel" : mode === "video" ? "videoModel" : mode === "audio" ? "audioModel" : "model";
}

export function creationAudioSettings(config: AiConfig): CreationAudioSettings {
    const keys = [
        "audioMode",
        "audioParameters",
        "audioVoice",
        "audioFormat",
        "audioSpeed",
        "audioLanguage",
        "audioDialect",
        "audioInstructions",
        "audioEmotionControlMethod",
        "audioEmotionRandom",
        "audioEmotionHappy",
        "audioEmotionAngry",
        "audioEmotionSad",
        "audioEmotionAfraid",
        "audioEmotionDisgusted",
        "audioEmotionMelancholic",
        "audioEmotionSurprised",
        "audioEmotionCalm",
    ] as const;
    // 空模式保留按引用推断的既有语义；声明式参数连同当前模型默认值一起冻结。
    const audioParameters = audioCapabilityForConfig(config) ? JSON.stringify(audioParameterValuesForConfig(config)) : (config.audioParameters ?? "{}");
    return { ...Object.fromEntries(keys.filter((key) => config[key] !== undefined).map((key) => [key, config[key]])), audioMode: config.audioMode ?? "", audioParameters };
}

// 按钮、快捷键与重试共用同一输入合同；结构化音频台词和图生模型允许空提示词。
export function creationInputIssue(mode: CreationMode, config: AiConfig, prompt: string, attachments: CreationAttachment[]): string {
    try {
        const { referenceImages, referenceAudios } = splitCreationAttachments(attachments);
        if (mode === "audio") {
            const capability = audioCapabilityForConfig(config);
            if (!prompt.trim() && capability?.promptRequired !== false) return translate("create.flow.enterPrompt");
            if (referenceAudios.length < (capability?.references.minAudios || 0)) return translate("create.flow.minAudio", { min: capability!.references.minAudios });
            const values = audioParameterValuesForConfig(audioConfigWithSourceParameters(config, referenceAudios));
            for (const field of capability?.parameters || []) {
                const issue = audioParameterIssue(field, values[field.name]);
                if (issue) return issue;
            }
            return "";
        }
        if (mode === "model") {
            modelGenerationReferences(config, referenceImages);
            modelParameterValues(config);
            return (config.modelOperation || "text_to_model") === "text_to_model" && !prompt.trim() ? translate("create.flow.describeModel") : "";
        }
        return prompt.trim() ? "" : translate("create.flow.enterPrompt");
    } catch (error) {
        return error instanceof Error ? error.message : translate("create.flow.checkParams");
    }
}

type VideoSettings = Pick<CreationSettings, "ratio" | "seconds" | "videoQuality" | "videoPromptOptimization">;

// 偏好/旧消息恢复与最终提交共用目标协议，auto 的省略语义不能在恢复时丢失。
export function creationVideoSettings(config: AiConfig, model: string, settings: Partial<VideoSettings> = {}): VideoSettings {
    const profile = modelCapabilityConfigFor(config, model).video!;
    const normalized = normalizeVideoValue(profile, { ratio: settings.ratio, seconds: settings.seconds, resolution: settings.videoQuality }, resolveModelRequestConfig(config, model).interfaceType);
    return { ratio: normalized.ratio, seconds: normalized.seconds, videoQuality: normalized.resolution.replace(/p$/i, ""), videoPromptOptimization: profile.promptOptimization?.supported ? settings.videoPromptOptimization : undefined };
}

// 报价与提交共用目标模型适配结果，兼容的已有音轨设置继续保留。
export function creationVideoConfig(config: AiConfig, model: string, settings: VideoSettings): AiConfig {
    const normalized = creationVideoSettings(config, model, settings);
    return {
        ...config,
        model,
        videoModel: model,
        size: normalized.ratio,
        videoSeconds: normalized.seconds,
        vquality: normalized.videoQuality,
        ...resolveModelVideoBooleanOptions(config, model, {
            videoGenerateAudio: config.videoGenerateAudio,
            videoWatermark: config.videoWatermark,
            videoPromptOptimization: settings.videoPromptOptimization,
        }),
    };
}
