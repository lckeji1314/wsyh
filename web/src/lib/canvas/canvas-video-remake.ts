import { nanoid } from "nanoid";
import { NODE_DEFAULT_SIZE } from "@/constant/canvas";
import { mediaAspectRatioLabel } from "@/lib/media-spec";
import { modelCapabilityConfigFor, videoDurationAllowed } from "@/lib/model-capabilities";
import { modelCompatibilityError } from "@/lib/model-selection";
import { buildVideoRemakePrompt } from "@/lib/prompts/video-remake";
import { resolveModelChannel, selectableModelsByCapability, type AiConfig } from "@/stores/use-config-store";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData, type Position } from "@/types/canvas";
import { writeCanvasNodePrompt } from "./canvas-node-prompt";
import { findAvailableGenerationGroupPosition } from "./canvas-generation-layout";
import { declaredCanvasNodeAssetCategory } from "./canvas-node-asset";
import { createCanvasNode } from "./canvas-project-domain";
import { nodeReferenceImage } from "./canvas-project-generation";
import { buildOrderedCanvasResourceReferences, getContextResourceNodes } from "./canvas-resource-references";
import { canRemakeCanvasVideo } from "./canvas-video-regeneration";

export type AdoptedVideoAnalysis = { resourceId: string; prompt: string; inlineIdentity?: string };

// 草稿可以重新连线，分析和生成时只认当前唯一的上游视频，不从标题、历史提示词或图片猜来源。
export function videoRemakeSource(target: CanvasNodeData, nodes: ReadonlyMap<string, CanvasNodeData>, connections: CanvasConnection[]) {
    if (!target.metadata?.videoRemake || target.metadata.videoEditOperation !== "reference_to_video") return;
    const videos = connections
        .filter((edge) => edge.toNodeId === target.id)
        .map((edge) => nodes.get(edge.fromNodeId))
        .filter((node) => node?.type === CanvasNodeType.Video);
    return videos.length === 1 && canRemakeCanvasVideo(videos[0]) ? videos[0] : undefined;
}

export function applyVideoRemakeAnalysis(target: CanvasNodeData, source: CanvasNodeData, references: CanvasNodeData[], analysis: AdoptedVideoAnalysis) {
    if (!analysis?.resourceId || !analysis.prompt.trim()) throw new Error("请先分析原片并确认采用");
    const inputs = new Map(references.map((node) => [node.id, node]));
    const images = buildOrderedCanvasResourceReferences([...inputs.values()]).filter((ref) => ref.kind === "image" || ref.kind === "character");
    const prompt = buildVideoRemakePrompt(
        images.map((ref) => {
            const node = inputs.get(ref.nodeId)!;
            const category = declaredCanvasNodeAssetCategory(node);
            return { label: `@${ref.label}`, role: ref.kind === "character" ? "character" : node.metadata?.workflowKind === "styleboard" ? "style" : category === "character" || category === "environment" || category === "prop" ? category : undefined };
        }),
        analysis.prompt,
    );
    return writeCanvasNodePrompt(target, prompt, {
        metadata: {
            ...target.metadata,
            videoRemakeSource: { nodeId: source.id, resourceId: analysis.resourceId, mediaKey: source.metadata?.storageKey, versionId: source.metadata?.currentMediaVersionId, inlineIdentity: analysis.inlineIdentity },
        },
    });
}

export function buildVideoRemakeDraft(sourceId: string, nodes: CanvasNodeData[], connections: CanvasConnection[], config: AiConfig, analysis: AdoptedVideoAnalysis) {
    const source = nodes.find((node) => node.id === sourceId);
    if (!canRemakeCanvasVideo(source)) {
        throw new Error("原视频尚不可用，无法创建复刻草稿");
    }

    const nodeById = new Map(nodes.map((node) => [node.id, node]));
    const images = new Map<string, CanvasNodeData>();
    for (const edge of connections) {
        if (edge.toNodeId !== source.id) continue;
        const parent = nodeById.get(edge.fromNodeId);
        if (!parent) continue;
        const inputs = parent.type === CanvasNodeType.Config ? getContextResourceNodes(parent.id, nodes, connections) : [parent];
        for (const input of inputs) {
            const character = input.metadata?.workflowKind === "character" && (input.metadata.characterAssetId || input.metadata.officialAssetId);
            if (character || (input.type === CanvasNodeType.Image && !input.metadata?.fileUpload && nodeReferenceImage(input))) images.set(input.id, input);
        }
    }
    const additions: CanvasNodeData[] = [];
    const placeNode = (type: typeof CanvasNodeType.Image | typeof CanvasNodeType.Video, preferred: Position) => {
        const size = NODE_DEFAULT_SIZE[type];
        const position = findAvailableGenerationGroupPosition([...nodes, ...additions], preferred, size);
        const node = createCanvasNode(type, { x: position.x + size.width / 2, y: position.y + size.height / 2 });
        additions.push(node);
        return node;
    };
    if (!images.size) {
        const slot = placeNode(CanvasNodeType.Image, { x: source.position.x, y: source.position.y + source.height + 96 });
        slot.title = "复刻参考图";
        slot.metadata = { ...slot.metadata, videoRemakePlaceholder: true };
        images.set(slot.id, slot);
    }

    const target = placeNode(CanvasNodeType.Video, { x: source.position.x + source.width + 96, y: source.position.y });
    target.title = `视频复刻 · ${source.title || "视频"}`;
    const references = [...images.values()];
    const characterCount = references.filter((node) => node.metadata?.workflowKind === "character").length;
    const input = { textCount: 1, imageCount: images.size - characterCount, videoCount: 1, audioCount: 0, characterCount };
    const models = selectableModelsByCapability(config, "video").filter((model) => resolveModelChannel(config, model).enabled !== false && !modelCompatibilityError(config, model, { capability: "video", input, videoOperation: "reference_to_video" }));
    const model = models.includes(config.videoModel) ? config.videoModel : models[0];
    const profile = model ? modelCapabilityConfigFor(config, model).video : undefined;
    const seconds = source.metadata.durationMs ? Math.round(source.metadata.durationMs / 1000) : undefined;
    const ratio = mediaAspectRatioLabel(source.metadata.naturalWidth, source.metadata.naturalHeight);
    target.metadata = {
        ...target.metadata,
        generationMode: "video",
        videoReferenceMode: "all",
        videoEditOperation: "reference_to_video",
        videoRemake: true,
        model,
        seconds: seconds && profile && videoDurationAllowed(profile, seconds) ? String(seconds) : undefined,
        size: profile?.ratios.includes(ratio) ? ratio : undefined,
    };
    const links = [source.id, ...images.keys()].map((fromNodeId) => ({ id: nanoid(), fromNodeId, toNodeId: target.id }));
    const adopted = applyVideoRemakeAnalysis(target, source, references, analysis);
    return { nodes: [...nodes, ...additions.map((node) => (node === target ? adopted : node))], connections: [...connections, ...links], target: adopted };
}
