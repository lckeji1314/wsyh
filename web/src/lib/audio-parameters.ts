import { imageParameterAccepts, type ImageParameter } from "./image-parameters";

type AudioParameterPresentation = { advanced?: boolean; multiline?: boolean };
type StructuredAudioParameter = Omit<ImageParameter, "type" | "default" | "values"> & AudioParameterPresentation & { default?: unknown };
export type AudioParameter = (ImageParameter & AudioParameterPresentation) | (StructuredAudioParameter & { type: "json" }) | (StructuredAudioParameter & { type: "dialogue" });

export type AudioCapabilityConfig = {
    output: "audio" | "text" | "mixed" | "data" | "file";
    promptRequired?: boolean;
    references: { minAudios?: number; maxAudios?: number; maxImages?: number; maxVideos?: number };
    parameters?: AudioParameter[] | null;
};

export type AudioDialogueLine = { text: string; voice: string };

export function parseAudioParameters(value: string | undefined): Record<string, unknown> {
    if (!value?.trim()) return {};
    let parsed: unknown;
    try {
        parsed = JSON.parse(value);
    } catch {
        throw new Error("音频参数 JSON 格式不正确，请检查引号和逗号");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("音频参数必须是 JSON 对象");
    return parsed as Record<string, unknown>;
}

export function audioParameterIssue(field: AudioParameter, value: unknown, checkRequired = true): string {
    if (value === undefined || value === "") return checkRequired && field.required ? `请填写${field.label}` : "";
    if (field.type === "dialogue") {
        if (!Array.isArray(value)) return `${field.label}需要按顺序填写台词和音色`;
        if (checkRequired && field.required && !value.length) return `请添加${field.label}`;
        if (field.min !== undefined && value.length < field.min) return `${field.label}至少需要 ${field.min} 句`;
        if (field.max !== undefined && value.length > field.max) return `${field.label}最多支持 ${field.max} 句`;
        const invalid = value.findIndex((line) => !line || typeof line !== "object" || typeof line.text !== "string" || typeof line.voice !== "string" || !line.text.trim() || !line.voice.trim());
        return invalid >= 0 ? `第 ${invalid + 1} 句需要填写台词和音色 ID` : "";
    }
    if (field.type === "json") return value !== null && typeof value === "object" ? "" : `${field.label}需要有效的 JSON 对象或数组`;
    return imageParameterAccepts(field, value) ? "" : `${field.label}超出模型支持范围`;
}

export function audioParametersForModel(capability: AudioCapabilityConfig, model: string) {
    const name = model.trim().replace(/^models\//, "");
    return (capability.parameters || []).filter((field) => field.enabled !== false && (!field.models?.length || field.models.includes(name)));
}
