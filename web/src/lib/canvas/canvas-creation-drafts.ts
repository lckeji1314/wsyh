import { nanoid } from "nanoid";

import type { ReferenceImage } from "@/types/image";
import { getNodeSpec } from "@/constant/canvas";
import { modelCompatibilityError, type ModelInputSummary } from "@/lib/model-selection";
import { resolveModelChannel, selectableModelsByCapability, type AiConfig } from "@/stores/use-config-store";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData, type Position } from "@/types/canvas";
import { findAvailableCanvasPosition, findAvailableGenerationGroupPosition, NODE_CLEARANCE } from "./canvas-generation-layout";
import { canRemakeCanvasImage } from "./canvas-image-remake";
import { createCanvasNode } from "./canvas-project-domain";
import { getGenerationCount } from "./canvas-project-generation";
import { canvasImageNodeDimensions, withReferenceImageSize } from "./canvas-reference-image-size";
import type { CanvasBounds } from "./canvas-viewport";

// 连线顺序不能证明哪张图是原图，同一张图片的重复连线只算一次。
export function textSourceImages(text: CanvasNodeData | null, connections: CanvasConnection[], byId: ReadonlyMap<string, CanvasNodeData>) {
    const images = new Map<string, CanvasNodeData>();
    if (text?.type === CanvasNodeType.Text && text.metadata?.content?.trim() && text.metadata.workflowKind !== "character") {
        for (const edge of connections) {
            if (edge.toNodeId !== text.id || edge.relation || edge.storyboardRowId) continue;
            const source = byId.get(edge.fromNodeId);
            if (canRemakeCanvasImage(source) && source.metadata?.workflowKind !== "character") images.set(source.id, source);
        }
    }
    return [...images.values()];
}

export function reversePromptSource(text: CanvasNodeData, images: CanvasNodeData[], inputs: ReferenceImage[]) {
    const image = images[0];
    const input = inputs[0];
    if (images.length !== 1 || inputs.length !== 1 || image.id !== input.id || image.id !== text.metadata?.imageReverseSourceId) return;
    if (input.storageKey ? input.storageKey === image.metadata?.storageKey : input.dataUrl && input.dataUrl === image.metadata?.content) return image;
}

export function buildTextImageDraft(text: CanvasNodeData, image: CanvasNodeData | undefined, nodes: CanvasNodeData[], config: AiConfig) {
    const prompt = image ? "参考原图 @图片1，按以下描述生成画面：@文本1" : "@文本1";
    const spec = getNodeSpec(CanvasNodeType.Image);
    const position = findAvailableGenerationGroupPosition(nodes, { x: text.position.x + text.width + 96, y: text.position.y + (text.height - spec.height) / 2 }, spec);
    const model = config.imageModel || config.model;
    const draft = createCanvasNode(
        CanvasNodeType.Image,
        { x: position.x + spec.width / 2, y: position.y + spec.height / 2 },
        {
            prompt,
            composerContent: prompt,
            model,
            ...(image ? { generationType: "edit", imageRemake: true, imageSizeSource: "reference" } : { size: config.size }),
            quality: config.quality,
            transparentBackground: config.transparentBackground,
            count: getGenerationCount(config.canvasImageCount || config.count),
        },
    );
    draft.title = "图片生成";
    const target = image && model ? withReferenceImageSize(config, draft, model, canvasImageNodeDimensions(image)) : draft;
    const links = (image ? [image, text] : [text]).map((source) => ({ id: nanoid(), fromNodeId: source.id, toNodeId: target.id }));
    return { target, links };
}

// 数字人是一次创作快照。整组先排版再一次放入画布，既不绑定角色资产，也不自动提交。
export function buildDigitalHumanVideoDraft(inputs: CanvasNodeData[], title: string, performance: string, nodes: CanvasNodeData[], config: AiConfig, center: Position, view?: CanvasBounds) {
    const portrait = inputs.find((node) => node.type === CanvasNodeType.Image);
    const action = inputs.find((node) => node.type === CanvasNodeType.Video);
    const sample = inputs.find((node) => node.type === CanvasNodeType.Audio);
    const input: ModelInputSummary = { textCount: 1, imageCount: Number(!!portrait), videoCount: Number(!!action), audioCount: Number(!!sample), characterCount: 0 };
    const operation = portrait || action ? "reference_to_video" : sample ? "audio_to_video" : "text_to_video";
    const models = selectableModelsByCapability(config, "video").filter((model) => resolveModelChannel(config, model).enabled !== false);
    const preferred = models.includes(config.videoModel) ? [config.videoModel, ...models.filter((model) => model !== config.videoModel)] : models;
    const supports = (model: string, videoOperation: typeof operation | "image_to_video") => !modelCompatibilityError(config, model, { capability: "video", input, videoOperation });
    // 需要动作或声音参考时绝不降为只消费首帧的模式。
    const canUseFrame = Boolean(portrait && !action && !sample);
    const model = preferred.find((candidate) => supports(candidate, operation) || (canUseFrame && supports(candidate, "image_to_video")));
    const frames = model && canUseFrame && !supports(model, operation);
    const prompt = [portrait && "人物造型：@图片1", action && "动作参考：@视频1", sample && "授权样音：@音频1", performance.trim()].filter(Boolean).join("\n");
    const target = createCanvasNode(CanvasNodeType.Video, center, {
        generationMode: "video",
        prompt,
        composerContent: prompt,
        model,
        count: 1,
        videoReferenceMode: frames ? "frames" : inputs.length ? "all" : undefined,
        videoEditOperation: frames ? "image_to_video" : operation,
        videoStartFrameNodeId: frames ? portrait?.id : undefined,
    });
    target.title = `数字人 · ${title}`;
    const width = Math.max(0, ...inputs.map((node) => node.width));
    const height = inputs.reduce((sum, node, index) => sum + node.height + (index ? NODE_CLEARANCE : 0), 0);
    const size = { width: width + (inputs.length ? 96 : 0) + target.width, height: Math.max(height, target.height) };
    const start = findAvailableCanvasPosition(nodes, { x: center.x - size.width / 2, y: center.y - size.height / 2 }, size, view);
    let y = start.y + (size.height - height) / 2;
    const materials = inputs.map((node) => {
        const position = { x: start.x + width - node.width, y };
        y += node.height + NODE_CLEARANCE;
        return { ...node, position, ...(node === portrait ? { metadata: { ...node.metadata, assetCategory: "character" as const } } : {}) };
    });
    target.position = { x: start.x + size.width - target.width, y: start.y + (size.height - target.height) / 2 };
    const links = materials.map((source) => ({ id: nanoid(), fromNodeId: source.id, toNodeId: target.id }));
    return { materials, target, links };
}
