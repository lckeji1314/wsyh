import type { AiConfig } from "@/stores/use-config-store";
import type { ReferenceImage } from "@/types/image";
import type { ModelGenerationOperation } from "@/services/api/generation-task";

export const MODEL_GENERATION_OPERATIONS: Array<{ value: ModelGenerationOperation; label: string }> = [
    { value: "text_to_model", label: "文本生成" },
    { value: "image_to_model", label: "单图生成" },
    { value: "multiview_to_model", label: "多视图生成" },
];
export const MODEL_REFERENCE_VIEWS = [
    { value: "front", label: "正面" },
    { value: "left", label: "左面" },
    { value: "back", label: "背面" },
    { value: "right", label: "右面" },
] as const;
export type ModelReferenceView = (typeof MODEL_REFERENCE_VIEWS)[number]["value"];

export function modelParameterValues(config: Pick<AiConfig, "modelParameters">): Record<string, unknown> {
    const value: unknown = JSON.parse(config.modelParameters || "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("3D 模型参数必须是 JSON 对象");
    return value as Record<string, unknown>;
}

export function modelGenerationReferences(config: Pick<AiConfig, "modelOperation">, images: ReferenceImage[]): ReferenceImage[] {
    const operation = config.modelOperation || "text_to_model";
    if (operation === "text_to_model") {
        if (images.length) throw new Error("文本生成不使用参考图片，请切换生成方式");
        return [];
    }
    if (operation === "image_to_model") {
        if (images.length !== 1) throw new Error("单图生成需要一张参考图片");
        return [{ ...images[0], role: "front" }];
    }
    if (images.length < 2 || images.length > 4) throw new Error("多视图生成需要 2–4 张同一主体的参考图片");
    const used = new Set<string>();
    const references = images.map((image, index) => {
        const role = image.role || MODEL_REFERENCE_VIEWS[index].value;
        if (!MODEL_REFERENCE_VIEWS.some((view) => view.value === role) || used.has(role)) throw new Error("每张参考图需要不同的视角");
        used.add(role);
        return { ...image, role };
    });
    if (!used.has("front")) throw new Error("多视图生成需要正面参考图");
    return references;
}
