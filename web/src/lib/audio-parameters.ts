import { i18n, translate } from "@/i18n";
import { imageParameterAccepts, type ImageParameter } from "./image-parameters";

type AudioParameterPresentation = { advanced?: boolean; multiline?: boolean; valueLabels?: Record<string, string> };
type StructuredAudioParameter = Omit<ImageParameter, "type" | "default" | "values"> & AudioParameterPresentation & { default?: unknown };
export type AudioParameter = (ImageParameter & AudioParameterPresentation) | (StructuredAudioParameter & { type: "json" }) | (StructuredAudioParameter & { type: "dialogue" });

export type AudioReferenceConfig = { minAudios?: number; maxAudios?: number; maxImages?: number; maxVideos?: number };

export type AudioCapabilityConfig = {
    output: "audio" | "text" | "mixed" | "data" | "file";
    promptRequired?: boolean;
    references: AudioReferenceConfig;
    referenceByModel?: Record<string, AudioReferenceConfig>;
    parameters?: AudioParameter[] | null;
};

export type AudioDialogueLine = { text: string; voice: string };

export const audioBillingOptions = [
    { value: "per_kchar", label: "按千字符", unit: "千字符" },
    { value: "per_kchar_han", label: "按千字符（汉字计 2 个）", unit: "千字符（汉字计 2 个）" },
    { value: "per_input_second", label: "按输入音频秒数（向上取整）", unit: "输入秒" },
    { value: "per_input_minute", label: "按输入音频分钟数（按比例）", unit: "输入分钟" },
    { value: "per_input_minute_ceil", label: "按输入音频分钟数（向上取整）", unit: "输入分钟（向上取整）" },
    { value: "per_declared_minute", label: "按填写的音频分钟数", unit: "申报分钟" },
] as const;

export type AudioBillingMode = (typeof audioBillingOptions)[number]["value"];

export function audioBillingUnit(mode: string) {
    return audioBillingOptions.find((option) => option.value === mode)?.unit;
}

export function audioUsageLabel(mode: string, quantity: number) {
    if (mode === "per_kchar" || mode === "per_kchar_han") return `${quantity} 个计费字符${mode === "per_kchar_han" ? "（汉字计 2 个）" : ""}`;
    if (mode === "per_input_second") return `输入音频 ${quantity} 秒（向上取整）`;
    if (mode === "per_input_minute_ceil") return `输入音频 ${quantity} 分钟（向上取整）`;
    if (mode === "per_input_minute" || mode === "per_declared_minute") return `${mode === "per_input_minute" ? "输入音频" : "申报时长"} ${(quantity / 60000).toLocaleString("zh-CN", { maximumFractionDigits: 6 })} 分钟`;
}

const audioFieldNames: Record<string, string> = {
    v4_engine: "engine",
    gemini_voice: "voice",
    v4_format: "response_format",
    gemini_format: "response_format",
    clone_format: "response_format",
    audio_format: "response_format",
    clone_speed: "speed",
    language_code: "language",
    language_tag: "language",
};

export function audioParameterLabel(field: AudioParameter) {
    const name = audioFieldNames[field.name] ?? field.name;
    return translate(`create.audioSettings.fields.${name}`, { defaultValue: field.label || field.name.replaceAll("_", " ") });
}

export function audioParameterHint(field: AudioParameter) {
    return translate(`create.audioSettings.hints.${field.name}`, { defaultValue: field.description || "" });
}

const voiceStyles: Record<string, string> = {
    alloy: "bright",
    aria: "bright",
    coral: "bright",
    nova: "warm",
    shimmer: "warm",
    sage: "warm",
    echo: "deep",
    helio: "deep",
    onyx: "deep",
    fable: "narrator",
};

let languageNames: Intl.DisplayNames | undefined;

export function audioOptionLabel(field: AudioParameter, value: unknown) {
    const key = String(value);
    const name = audioFieldNames[field.name] ?? field.name;
    const fallback = field.valueLabels && Object.hasOwn(field.valueLabels, key) ? field.valueLabels[key] : key;
    if (field.type === "boolean") return translate(`create.audioSettings.choices.${key === "true" ? "on" : "off"}`);
    if (name === "sfx_duration") return translate("create.audioSettings.seconds", { amount: key });
    if (name === "sample_rate" && /^\d+$/.test(key)) return key + " Hz";
    if (name === "language" && /^[a-z]{2,3}$/i.test(key)) {
        if (!languageNames || languageNames.resolvedOptions().locale !== i18n.language) languageNames = new Intl.DisplayNames(i18n.language, { type: "language" });
        return languageNames.of(key) || fallback;
    }
    if ((name === "response_format" || name === "output_format") && ["mp3", "wav", "m4a", "flac", "pcm", "aac", "opus"].includes(key)) return key.toUpperCase();
    if (name === "voice" || name === "eleven_voice") {
        if (field.name === "voice" && Object.hasOwn(voiceStyles, key)) return translate(`create.audioSettings.voices.${voiceStyles[key]}`) + " · " + key[0].toUpperCase() + key.slice(1);
        if (field.name === "gemini_voice") {
            const gender = ["Capella", "Ursa", "Vega", "Eclipse", "Lyra"].includes(key) ? "female" : ["Orbit", "Dipper", "Nova", "Pegasus"].includes(key) ? "male" : undefined;
            if (gender) return translate(`create.audioSettings.choices.${gender}`) + " · " + key;
        }
        return i18n.language === "zh-CN" ? fallback : key;
    }
    if (!["engine", "language", "apply_text_normalization", "scenario", "task_type", "model_version", "variety", "vocal_gender", "response_format", "output_format"].includes(name)) return fallback;
    return translate(`create.audioSettings.choices.${key}`, { defaultValue: fallback });
}

export function audioReferencesForModel(capability: AudioCapabilityConfig, model: string) {
    return capability.referenceByModel?.[model.trim().replace(/^models\//, "")] ?? capability.references;
}

export function parseAudioParameters(value: string | undefined): Record<string, unknown> {
    if (!value?.trim()) return {};
    let parsed: unknown;
    try {
        parsed = JSON.parse(value);
    } catch {
        throw new Error(translate("create.audioSettings.invalidJson"));
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(translate("create.audioSettings.objectExpected"));
    return parsed as Record<string, unknown>;
}

export function audioParameterIssue(field: AudioParameter, value: unknown, checkRequired = true): string {
    if (value === undefined || value === "") return checkRequired && field.required ? translate("create.audioSettings.required", { label: audioParameterLabel(field) }) : "";
    if (field.type === "dialogue") {
        if (!Array.isArray(value)) return translate("create.audioSettings.invalidLines");
        const min = Math.max(field.min ?? 0, checkRequired && field.required ? 1 : 0);
        if (value.length < min) return translate("create.audioSettings.minLines", { amount: min });
        if (field.max !== undefined && value.length > field.max) return translate("create.audioSettings.maxLines", { amount: field.max });
        const invalid = value.findIndex((line) => !line || typeof line !== "object" || typeof line.text !== "string" || typeof line.voice !== "string" || !line.text.trim() || !line.voice.trim());
        return invalid >= 0 ? translate("create.audioSettings.incomplete", { index: invalid + 1 }) : "";
    }
    if (field.type === "json") return value !== null && typeof value === "object" ? "" : translate("create.audioSettings.structured", { label: audioParameterLabel(field) });
    return imageParameterAccepts(field, value) ? "" : translate("create.audioSettings.invalid", { label: audioParameterLabel(field) });
}

export function audioParametersForModel(capability: AudioCapabilityConfig, model: string) {
    const name = model.trim().replace(/^models\//, "");
    return (capability.parameters || []).filter((field) => field.enabled !== false && (!field.models?.length || field.models.includes(name)));
}
