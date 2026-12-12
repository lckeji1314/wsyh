import { audioCapabilityForConfig, audioParameterValuesForConfig, normalizeAudioVoiceForConfig, normalizeAudioFormatForConfig, normalizeAudioSpeedValue } from "@/lib/audio-generation";
import type { ModelProtocolDefinition } from "@/lib/model-protocols";
import { modelParameterValues } from "@/lib/model-generation";
import { modelCompatibilityError, type ModelRequirements } from "@/lib/model-selection";
import { creationAudioSettings } from "@/pages/create/creation-generation-config";
import type { WorkbenchKind, WorkbenchReferenceRole, WorkbenchReferenceSlot, WorkbenchTool } from "@/services/api/workbench";
import { modelOptionName, resolveModelChannel, resolveModelRequestConfig, type AiConfig } from "@/stores/use-config-store";

export function workbenchMediaParameters(kind: "audio" | "model", config: AiConfig): Record<string, unknown> {
    if (kind === "model") return { modelOperation: config.modelOperation || "text_to_model", modelParameters: modelParameterValues(config) };
    const normalized = { ...config, audioVoice: normalizeAudioVoiceForConfig(config, config.audioVoice), audioFormat: normalizeAudioFormatForConfig(config, config.audioFormat), audioSpeed: String(normalizeAudioSpeedValue(config.audioSpeed)) };
    return { ...creationAudioSettings(normalized), audioParameters: audioParameterValuesForConfig(normalized) };
}

export function workbenchMediaConfig(parameters: Record<string, unknown>): Partial<AiConfig> {
    const patch: Record<string, string> = {};
    for (const [key, value] of Object.entries(parameters)) {
        if (key === "modelParameters" || key === "audioParameters") {
            if (value && typeof value === "object" && !Array.isArray(value)) patch[key] = JSON.stringify(value);
        } else if ((key.startsWith("audio") || key === "modelOperation") && (typeof value === "string" || typeof value === "number" || typeof value === "boolean")) {
            patch[key] = String(value);
        }
    }
    return patch as Partial<AiConfig>;
}

export function workbenchToolModelIssue(config: AiConfig, model: string, tool: Pick<WorkbenchTool, "kind" | "capabilityRequirements" | "inputContract"> | null, protocols?: ModelProtocolDefinition[]) {
    if (!tool) return "";
    const protocolIds = tool.capabilityRequirements?.protocolIds;
    if (Array.isArray(protocolIds) && protocolIds.length) {
        const channel = resolveModelChannel(config, model);
        const protocol = channel.modelCosts?.find((item) => item.model === modelOptionName(model))?.protocol || resolveModelRequestConfig(config, model).interfaceType;
        if (!protocolIds.includes(protocol)) return "当前模型协议未满足此工具的能力要求";
    }
    const input = { textCount: tool.inputContract?.promptRequired ? 1 : 0, imageCount: 0, videoCount: 0, audioCount: 0, characterCount: 0 };
    for (const slot of tool.inputContract?.slots || []) {
        const count = Math.max(slot.minCount, slot.required ? 1 : 0);
        if (slot.mediaTypes.length === 1) {
            if (slot.mediaTypes[0] === "image") input.imageCount += count;
            if (slot.mediaTypes[0] === "video") input.videoCount += count;
            if (slot.mediaTypes[0] === "audio") input.audioCount += count;
        }
    }
    const operation = typeof tool.capabilityRequirements?.operation === "string" ? tool.capabilityRequirements.operation : undefined;
    if (tool.kind === "model") {
        if (operation === "image_to_model") input.imageCount = Math.max(1, input.imageCount);
        if (operation === "multiview_to_model") input.imageCount = Math.max(2, input.imageCount);
    }
    if (tool.kind === "model" && operation && protocols) {
        const channel = resolveModelChannel(config, model);
        const protocol = channel.modelCosts?.find((item) => item.model === modelOptionName(model))?.protocol || resolveModelRequestConfig(config, model).interfaceType;
        const operations = protocols.find((item) => item.value === protocol)?.parameters?.find((item) => item.name === "operation")?.values;
        if (operations?.length && !operations.includes(operation)) return "当前模型不支持此工具的建模方式";
    }
    const requirements: ModelRequirements = { capability: tool.kind, operation: tool.kind === "audio" ? "audio" : operation, ...(tool.kind === "video" ? { videoOperation: operation } : {}), input };
    const issue = modelCompatibilityError(config, model, requirements);
    if (issue) return issue;
    if (tool.kind === "audio") {
        const output = audioCapabilityForConfig(config, model)?.output || "audio";
        if (tool.capabilityRequirements?.output && output !== tool.capabilityRequirements.output) return "当前模型的输出类型不符合此工具要求";
    }
    return "";
}

const ROLES: WorkbenchReferenceRole[] = ["reference", "first_frame", "last_frame", "front", "left", "back", "right"];

export function workbenchHandoffPath(kind: WorkbenchKind, resourceId: string, mediaKind: "image" | "video" | "audio", role: WorkbenchReferenceRole = "reference") {
    return `/toolbox/${kind}?${new URLSearchParams({ ref: resourceId, refKind: mediaKind, refRole: role })}`;
}

export function readWorkbenchHandoff(params: URLSearchParams) {
    const resourceId = params.get("ref")?.trim();
    const kind = params.get("refKind") || "image";
    const role = params.get("refRole") || (kind === "image" ? "first_frame" : "reference");
    if (!resourceId || !/^[A-Za-z0-9_-]{1,80}$/.test(resourceId) || !["image", "video", "audio"].includes(kind) || !ROLES.includes(role as WorkbenchReferenceRole) || (kind !== "image" && role !== "reference")) return null;
    return { resourceId, kind: kind as "image" | "video" | "audio", role: role as WorkbenchReferenceRole };
}

export function matchingWorkbenchSlot(slots: WorkbenchReferenceSlot[], references: ReadonlyArray<{ slotKey?: string; role?: string }>, mediaKind: string, role?: WorkbenchReferenceRole, preferredKey?: string) {
    return slots.find(
        (slot) =>
            (!preferredKey || slot.key === preferredKey) &&
            slot.mediaTypes.some((type) => type === mediaKind) &&
            (!role || role === "reference" || !slot.role || slot.role === role) &&
            references.filter((reference) => reference.slotKey === slot.key).length < slot.maxCount &&
            (!(slot.role || role) || (slot.role || role) === "reference" || !references.some((reference) => reference.role === (slot.role || role))),
    );
}
