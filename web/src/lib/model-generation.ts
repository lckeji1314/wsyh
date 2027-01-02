import { translate } from "@/i18n";
import type { AiConfig } from "@/stores/use-config-store";
import type { ReferenceImage } from "@/types/image";
import type { ModelGenerationOperation } from "@/services/api/generation-task";

export const MODEL_GENERATION_OPERATIONS = (["text_to_model", "image_to_model", "multiview_to_model"] as const satisfies readonly ModelGenerationOperation[]).map((value) => ({
    value,
    get label() {
        return translate(`create.modelSettings.operations.${value}`);
    },
}));
export const MODEL_REFERENCE_VIEWS = (["front", "left", "back", "right"] as const).map((value) => ({
    value,
    get label() {
        return translate(`create.modelSettings.views.${value}`);
    },
}));
export type ModelReferenceView = (typeof MODEL_REFERENCE_VIEWS)[number]["value"];

export function modelParameterLabel(name: string): string {
    return translate(`create.modelSettings.fields.${name}`, { defaultValue: name.replaceAll("_", " ") });
}

export function modelParameterValueLabel(name: string, value: string): string {
    if (name === "texture_size" && /^\d+$/.test(value)) return `${value} × ${value}`;
    if (name === "export_orientation") return value.toUpperCase();
    return translate(`create.modelSettings.choices.${value}`, { defaultValue: value });
}

export function modelParameterValues(config: Pick<AiConfig, "modelParameters">): Record<string, unknown> {
    let value: unknown;
    try {
        value = JSON.parse(config.modelParameters || "{}");
    } catch {
        throw new Error(translate("create.videoOptions.modelMustBeObject"));
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(translate("create.videoOptions.modelMustBeObject"));
    return value as Record<string, unknown>;
}

export function modelGenerationReferences(config: Pick<AiConfig, "modelOperation">, images: ReferenceImage[]): ReferenceImage[] {
    const operation = config.modelOperation || "text_to_model";
    if (operation === "text_to_model") {
        if (images.length) throw new Error(translate("create.videoOptions.modelTextOnly"));
        return [];
    }
    if (operation === "image_to_model") {
        if (images.length !== 1) throw new Error(translate("create.videoOptions.modelSingleImage"));
        return [{ ...images[0], role: "front" }];
    }
    if (images.length < 2 || images.length > 4) throw new Error(translate("create.videoOptions.modelMultipleImages"));
    const used = new Set<string>();
    const references = images.map((image, index) => {
        const role = image.role || MODEL_REFERENCE_VIEWS[index].value;
        if (!MODEL_REFERENCE_VIEWS.some((view) => view.value === role) || used.has(role)) throw new Error(translate("create.videoOptions.modelDistinctViews"));
        used.add(role);
        return { ...image, role };
    });
    if (!used.has("front")) throw new Error(translate("create.videoOptions.modelNeedsFront"));
    return references;
}
