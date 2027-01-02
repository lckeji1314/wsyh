import { nanoid } from "nanoid";
import { modelCompatibilityError } from "@/lib/model-selection";
import { imageRemakePrompt } from "@/lib/prompts/catalog";
import { resolveModelChannel, selectableModelsByCapability, type AiConfig } from "@/stores/use-config-store";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";
import { batchOutputResultPending } from "./canvas-batch-references";
import { findAvailableGenerationGroupPosition } from "./canvas-generation-layout";
import { fitImageNodeSize } from "./canvas-node-size";
import { isCanvasNodeGenerating } from "./canvas-node-task-state";
import { canvasImageNodeDimensions, withReferenceImageSize } from "./canvas-reference-image-size";
import { canvasNodeMentionToken } from "./canvas-resource-references";

export function canRemakeCanvasImage(node?: CanvasNodeData): node is CanvasNodeData {
    const metadata = node?.metadata;
    if (node?.type !== CanvasNodeType.Image || (!metadata?.storageKey && !metadata?.content)) return false;
    if (metadata.fileUpload || isCanvasNodeGenerating(node) || batchOutputResultPending(metadata)) return false;
    return !metadata.imageLayerGroup?.compositeStatus || metadata.imageLayerGroup.compositeStatus === "ready";
}

// 只建可编辑的参考图草稿。原图不带入旧任务、生成参数或其他未选素材。
export function buildImageRemakeDraft(sourceId: string, nodes: CanvasNodeData[], connections: CanvasConnection[], config: AiConfig) {
    const source = nodes.find((node) => node.id === sourceId);
    if (!canRemakeCanvasImage(source)) throw new Error("参考图片尚不可用，无法创建复刻草稿");
    const dimensions = canvasImageNodeDimensions(source);
    const size = fitImageNodeSize(dimensions?.width ?? source.width, dimensions?.height ?? source.height);
    const preferred = { x: source.position.x + source.width + 96, y: source.position.y };
    const input = { textCount: 1, imageCount: 1, videoCount: 0, audioCount: 0, characterCount: 0 };
    const models = selectableModelsByCapability(config, "image").filter((model) => resolveModelChannel(config, model).enabled !== false && !modelCompatibilityError(config, model, { capability: "image", input }));
    const model = models.includes(config.imageModel) ? config.imageModel : models[0];
    const prompt = imageRemakePrompt(canvasNodeMentionToken(source.id));
    const draft: CanvasNodeData = {
        id: nanoid(),
        type: CanvasNodeType.Image,
        title: `图片复刻 · ${source.title || "图片"}`,
        position: findAvailableGenerationGroupPosition(nodes, preferred, size),
        ...size,
        metadata: { generationType: "edit", generationMode: "image", imageRemake: true, imageSizeSource: "reference", model, count: 1, composerContent: prompt, prompt },
    };
    const target = model ? withReferenceImageSize(config, draft, model, dimensions) : draft;
    return { nodes: [...nodes, target], connections: [...connections, { id: nanoid(), fromNodeId: source.id, toNodeId: target.id }], target };
}
