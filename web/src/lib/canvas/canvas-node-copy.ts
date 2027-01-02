import { nanoid } from "nanoid";
import { resetGenerationTaskMetadata } from "@/lib/canvas/canvas-project-generation";
import { buildCanvasResourceInputResolver } from "@/lib/canvas/canvas-resource-references";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData, type CanvasNodeMetadata, type Position, type StoryboardRow } from "@/types/canvas";
import type { PrevisScene } from "@/types/previs";

const COPY_TITLE_SUFFIX = /^(.*)_copy(\d+)$/i;

const COPIED_MEDIA_RESULT_FIELDS = [
    "content",
    "previewContent",
    "videoPreview",
    "imageRotation",
    "storageKey",
    "mimeType",
    "bytes",
    "durationMs",
    "waveform",
    "waveformVersion",
    "hasAudio",
    "naturalWidth",
    "naturalHeight",
    "assetId",
    "producedModel",
    "producedModelCandidate",
    "audioProviderMetadata",
    "generationOutputIndex",
    "fileName",
    "videoDraftStage",
    "videoDraftSourceTaskId",
    "videoDraftResolution",
    "videoDraftError",
] as const satisfies ReadonlyArray<keyof CanvasNodeMetadata>;

type IsolateCopiedNodeMetadataOptions = {
    /** 创建视频参数变体时只复制生成配置，不复制当前媒体结果。 */
    clearMediaResult?: boolean;
    /** 原地创建副本时，外部引用仅保留仍存在的节点。 */
    preserveExternalReferences?: boolean | ReadonlySet<string>;
    /** 独立视频任务模板不再绑定原短剧对象。 */
    clearDramaBinding?: boolean;
};

function clearCopiedMediaResultMetadata(metadata: CanvasNodeMetadata) {
    COPIED_MEDIA_RESULT_FIELDS.forEach((field) => delete metadata[field]);
}

/** 剪贴板复制只携带媒体节点的生成配置和引用，不复制已生成的媒体结果。 */
export function prepareCanvasNodeForClipboard(node: CanvasNodeData): CanvasNodeData {
    const metadata = node.metadata ? { ...node.metadata, frame: node.metadata.frame ? { ...node.metadata.frame } : undefined } : undefined;
    if (metadata && (node.type === CanvasNodeType.Image || node.type === CanvasNodeType.Video || node.type === CanvasNodeType.Audio || node.type === CanvasNodeType.Model)) {
        const cleared = resetGenerationTaskMetadata(metadata, "idle");
        clearCopiedMediaResultMetadata(cleared);
        return { ...node, position: { ...node.position }, metadata: cleared };
    }
    return { ...node, position: { ...node.position }, metadata };
}

function createCopyTitleAllocator(existingTitles: Iterable<string>) {
    const indices = new Map<string, number>();
    for (const title of existingTitles) {
        const match = title.match(COPY_TITLE_SUFFIX);
        if (!match) continue;
        const copyIndex = Number(match[2]);
        if (Number.isSafeInteger(copyIndex)) indices.set(match[1], Math.max(indices.get(match[1]) || 0, copyIndex));
    }
    return (sourceTitle: string) => {
        const sourceMatch = sourceTitle.match(COPY_TITLE_SUFFIX);
        const baseTitle = (sourceMatch?.[1] || sourceTitle.replace(/ Copy$/i, "")).trim() || sourceTitle.trim() || "未命名节点";
        const index = (indices.get(baseTitle) || 0) + 1;
        indices.set(baseTitle, index);
        return `${baseTitle}_copy${index}`;
    };
}

export function nextCopiedNodeTitle(sourceTitle: string, existingTitles: Iterable<string>) {
    return createCopyTitleAllocator(existingTitles)(sourceTitle);
}

export function canvasCopySources(nodes: CanvasNodeData[], selection: ReadonlySet<string>) {
    const ids = new Set(selection);
    for (const node of nodes) {
        if (!selection.has(node.id) && !(node.parentId && selection.has(node.parentId))) continue;
        ids.add(node.id);
        node.metadata?.imageLayerGroup?.layers.forEach((layer) => ids.add(layer.nodeId));
    }
    return nodes.filter((node) => ids.has(node.id));
}

// 使用复制时的混合顺序。内部边来自快照，外部边必须仍连着原目标，新接入的参考排在已知槽位之后。
function clipboardInputEdges(snapshot: CanvasConnection[], live: CanvasConnection[], idMap: ReadonlyMap<string, string>) {
    const external = new Map(live.filter((edge) => !idMap.has(edge.fromNodeId) && idMap.has(edge.toNodeId)).map((edge) => [edge.id, edge]));
    const ordered: CanvasConnection[] = [];
    for (const edge of snapshot) {
        if (idMap.has(edge.fromNodeId)) ordered.push(edge);
        else {
            const current = external.get(edge.id);
            if (!current || current.toNodeId !== edge.toNodeId) continue;
            ordered.push(current);
            external.delete(edge.id);
        }
    }
    return [...ordered, ...external.values()];
}

/** 拖动与快捷复制使用实时入边，粘贴时保留内外参考的编号顺序。 */
export function createCanvasNodeCopies(sources: CanvasNodeData[], nodes: CanvasNodeData[], connections: CanvasConnection[], offset: Position, clipboardConnections?: CanvasConnection[]) {
    const idMap = new Map(sources.map((node) => [node.id, `${node.type}-${nanoid()}`]));
    const existing = new Set(nodes.map((node) => node.id));
    const allocateTitle = createCopyTitleAllocator(nodes.map((node) => node.title));
    const now = new Date().toISOString();
    const detachedBatchRoots = new Map<string, string>();
    const copies = sources.map((node) => {
        const id = idMap.get(node.id)!;
        const metadata = isolateCopiedNodeMetadata(node, idMap, { preserveExternalReferences: existing, clearDramaBinding: !clipboardConnections });
        if (node.metadata?.batchRootId && !metadata.batchRootId) detachedBatchRoots.set(node.id, node.metadata.batchRootId);
        if (node.type === CanvasNodeType.Drawing) {
            metadata.drawingId = `${id}-document`;
            metadata.drawingRevision = 0;
            metadata.drawingUpdatedAt = undefined;
            metadata.drawingShapeCount = 0;
            metadata.drawingPageCount = 1;
        }
        return {
            ...node,
            id,
            title: allocateTitle(node.title),
            createdAt: now,
            updatedAt: now,
            position: { x: node.position.x + offset.x, y: node.position.y + offset.y },
            parentId: node.parentId ? idMap.get(node.parentId) : undefined,
            metadata,
        };
    });
    const edges: CanvasConnection[] = [];
    const inputs = clipboardConnections ? clipboardInputEdges(clipboardConnections, connections, idMap) : connections;
    for (const connection of inputs) {
        const toNodeId = idMap.get(connection.toNodeId);
        if (!toNodeId || detachedBatchRoots.get(connection.toNodeId) === connection.fromNodeId) continue;
        const from = idMap.get(connection.fromNodeId);
        // 输出归属不能跨组继承，否则单独复制的结果仍受原分镜或表格控制。
        if (!from && (!existing.has(connection.fromNodeId) || connection.relation === "batch-output" || connection.relation === "storyboard-output")) continue;
        edges.push({ ...connection, id: nanoid(), fromNodeId: from || connection.fromNodeId, toNodeId });
    }
    if (detachedBatchRoots.size) {
        // 分组线不是参考图。候选图独立出来时，只有没有显式入边的副本才需补上原批次继承的输入。
        const explicitTargets = new Set(edges.map((edge) => edge.toNodeId));
        const resolve = buildCanvasResourceInputResolver(
            clipboardConnections ? [...nodes.filter((node) => !idMap.has(node.id)), ...sources] : nodes,
            clipboardConnections ? [...inputs, ...connections.filter((edge) => !idMap.has(edge.toNodeId))] : connections,
        );
        for (const sourceId of detachedBatchRoots.keys()) {
            const toNodeId = idMap.get(sourceId)!;
            if (explicitTargets.has(toNodeId)) continue;
            for (const input of resolve(sourceId)) {
                if (input.id !== sourceId) edges.push({ id: nanoid(), fromNodeId: idMap.get(input.id) || input.id, toNodeId });
            }
        }
    }
    return { nodes: copies, connections: edges };
}

/** 只处理尚未提交的新节点。场景内的对象和机位 ID 由场景隔离，跨画布节点的引用则需重映射。 */
export function cloneCopiedPrevisScenes(copies: CanvasNodeData[], scenes: PrevisScene[], existing: CanvasNodeData[]) {
    const byId = new Map(scenes.map((scene) => [scene.id, scene]));
    const nodeIds = new Map<string, string>();
    for (const node of copies) if (node.metadata?.copiedFromNodeId) nodeIds.set(node.metadata.copiedFromNodeId, node.id);
    const existingIds = new Set(existing.map((node) => node.id));
    const reference = (id: string) => nodeIds.get(id) ?? (existingIds.has(id) ? id : undefined);
    const created: PrevisScene[] = [];
    for (const copy of copies) {
        const metadata = copy.metadata;
        if (!metadata?.previsSceneId) continue;
        const source = byId.get(metadata.previsSceneId);
        if (!source?.shots.length) return null;
        const scene = structuredClone(source);
        const shots = new Map(scene.shots.map((shot) => [shot.id, nanoid()]));
        scene.id = nanoid();
        scene.createdAt = scene.updatedAt = new Date().toISOString();
        for (const shot of scene.shots) {
            shot.id = shots.get(shot.id)!;
            shot.previewNodeId = remapOwnedNodeId(shot.previewNodeId, nodeIds);
            if (shot.composition) {
                const imageNodeId = nodeIds.get(shot.composition.imageNodeId);
                const videoNodeId = nodeIds.get(shot.composition.videoNodeId);
                shot.composition = imageNodeId && videoNodeId ? { imageNodeId, videoNodeId } : undefined;
            }
            shot.depthNodeId = remapOwnedNodeId(shot.depthNodeId, nodeIds);
            shot.normalNodeId = remapOwnedNodeId(shot.normalNodeId, nodeIds);
        }
        scene.activeShotId = shots.get(source.activeShotId) ?? scene.shots[0].id;
        if (scene.dramaSource) {
            // 制作台按预演镜头 ID 区分原镜和追加机位，剧集自身的 sourceDramaShotId 保持不变。
            scene.dramaSource.shots = scene.dramaSource.shots.flatMap((shot) => {
                const id = shots.get(shot.id);
                return id ? [{ ...shot, id }] : [];
            });
            scene.dramaSource.referenceNodeIds = scene.dramaSource.referenceNodeIds?.flatMap((id) => reference(id) ?? []);
        }
        if (scene.environment?.sourceNodeId) scene.environment.sourceNodeId = reference(scene.environment.sourceNodeId);
        for (const object of scene.objects) {
            if (object.sourceNodeId) object.sourceNodeId = reference(object.sourceNodeId);
            if (object.characterBinding) {
                const id = reference(object.characterBinding.referenceNodeId);
                object.characterBinding = id ? { ...object.characterBinding, referenceNodeId: id } : undefined;
            }
        }
        metadata.previsSceneId = scene.id;
        metadata.previsShotId = shots.get(metadata.previsShotId ?? "") ?? scene.activeShotId;
        created.push(scene);
    }
    return created;
}

function remapReferenceId(nodeId: string | undefined, idMap: ReadonlyMap<string, string>) {
    return nodeId ? idMap.get(nodeId) || nodeId : undefined;
}

function remapOwnedNodeId(nodeId: string | undefined, idMap: ReadonlyMap<string, string>) {
    return nodeId ? idMap.get(nodeId) : undefined;
}

function remapNodeMentions(prompt: string, idMap: ReadonlyMap<string, string>) {
    return prompt.replace(/@\[node:([^\]]+)\]/g, (token, id: string) => (idMap.has(id) ? `@[node:${idMap.get(id)}]` : token));
}

function remapReferenceIds(nodeIds: string[] | undefined, idMap: ReadonlyMap<string, string>) {
    return nodeIds ? Array.from(new Set(nodeIds.map((nodeId) => idMap.get(nodeId) || nodeId))) : undefined;
}

function copyStoryboardRow(row: StoryboardRow, idMap: ReadonlyMap<string, string>): StoryboardRow {
    const imageNodeId = remapOwnedNodeId(row.imageNodeId, idMap);
    const videoNodeId = remapOwnedNodeId(row.videoNodeId, idMap);
    const hasCopiedOutput = Boolean(imageNodeId || videoNodeId);
    return {
        ...row,
        characters: (row.characters || []).map((character) => ({
            ...character,
            characterImageNodeId: remapReferenceId(character.characterImageNodeId, idMap),
        })),
        assetBindings: (row.assetBindings || []).map((binding) => ({ ...binding, nodeId: remapReferenceId(binding.nodeId, idMap)! })),
        imageNodeId,
        videoNodeId,
        status: hasCopiedOutput && row.status === "success" ? "success" : "idle",
        errorDetails: undefined,
    };
}

/**
 * 副本继承内容和用户引用，但不能继承原节点的任务、批次与结果持久化身份。
 * @param node 原节点，复制过程不会修改它的元数据。
 * @param idMap 本次复制的节点 ID 映射，用于更新副本内部引用。
 * @param options 可选的媒体结果清理与外部引用保留策略。
 * @returns 可独立生成与保存的副本元数据。
 */
export function isolateCopiedNodeMetadata(node: CanvasNodeData, idMap: ReadonlyMap<string, string>, options: IsolateCopiedNodeMetadataOptions = {}): CanvasNodeMetadata {
    const clearMediaResult = options.clearMediaResult === true;
    const external = options.preserveExternalReferences;
    const remapReference = (id?: string) => (id ? idMap.get(id) || (external && (external === true || external.has(id)) ? id : undefined) : undefined);
    const metadata = resetGenerationTaskMetadata(node.metadata, clearMediaResult ? "idle" : node.metadata?.content ? "success" : "idle");
    if (options.clearDramaBinding) {
        delete metadata.dramaRef;
        delete metadata.dramaSegmentImage;
    }
    // 副本不拥有原导入组的场景和时间线，撤销副本时不能清理原件的附属文档。
    delete metadata.transferGroup;
    // 后台任务恢复还会读取助手、样片和工具各自的任务标记。
    delete metadata.agentGenerationContinuation;
    delete metadata.lastGenerationRequestFingerprint;
    delete metadata.producedModelCandidate;
    delete metadata.generationOutputIndex;
    delete metadata.videoDraftSourceTaskId;
    delete metadata.videoDraftStage;
    delete metadata.videoDraftError;
    delete metadata.fileUpload;
    delete metadata.fileUploadProgress;
    if (metadata.artCritique) {
        metadata.artCritique = {
            ...metadata.artCritique,
            sourceNodeId: remapReferenceId(metadata.artCritique.sourceNodeId, idMap),
            stageTaskIds: undefined,
            billingRunId: undefined,
            lastRunId: undefined,
            analysisStage: undefined,
            status: metadata.artCritique.status === "running" ? "idle" : metadata.artCritique.status,
        };
    }
    if (metadata.mediaConversion) {
        metadata.mediaConversion = {
            ...metadata.mediaConversion,
            sourceNodeId: remapReferenceId(metadata.mediaConversion.sourceNodeId, idMap),
            status: metadata.mediaConversion.status === "processing" ? "idle" : metadata.mediaConversion.status,
        };
    }
    if (clearMediaResult && (node.type === CanvasNodeType.Image || node.type === CanvasNodeType.Video || node.type === CanvasNodeType.Audio || node.type === CanvasNodeType.Model)) {
        clearCopiedMediaResultMetadata(metadata);
        if (node.type === CanvasNodeType.Video) {
            // 字幕时间轴绑定旧视频时长，参数变体生成新视频后不能继续沿用旧快照。
            delete metadata.subtitleEntries;
            delete metadata.subtitleHighlights;
            delete metadata.subtitleUpdatedAt;
        }
    }
    // 原节点的提交标记不能证明副本已保存；继承后，普通保存会把新副本误判为未确认结果并排除。
    delete metadata.generationEffectKeys;
    delete metadata.generationBatches;
    delete metadata.batchInputSignature;
    delete metadata.batchResultInputSignature;
    delete metadata.batchRootId;
    delete metadata.batchChildIds;
    delete metadata.batchFailedCount;
    delete metadata.isBatchRoot;
    delete metadata.primaryImageId;
    delete metadata.imageBatchExpanded;
    delete metadata.batchUsesReferenceImages;
    delete metadata.layerDecomposition;
    delete metadata.imageLayerWorkflow;
    delete metadata.experimentalLayerPlan;
    delete metadata.layerExtraction;
    delete metadata.imageLayerMaterials;
    delete metadata.imageLayer;
    delete metadata.imageLayerGroup;
    if (node.metadata?.imageLayerGroup) {
        const layers = node.metadata.imageLayerGroup.layers.flatMap((layer) => {
            const nodeId = idMap.get(layer.nodeId);
            return nodeId ? [{ ...layer, nodeId }] : [];
        });
        if (layers.length === node.metadata.imageLayerGroup.layers.length) {
            metadata.imageLayerGroup = { ...node.metadata.imageLayerGroup, layers, compositeSignature: undefined };
            metadata.isBatchRoot = true;
            metadata.batchChildIds = layers.map((layer) => layer.nodeId);
            metadata.imageBatchExpanded = node.metadata.imageBatchExpanded;
        }
    }
    if (node.metadata?.imageLayer && idMap.has(node.metadata.imageLayer.groupId)) {
        const groupId = idMap.get(node.metadata.imageLayer.groupId)!;
        metadata.imageLayer = { ...node.metadata.imageLayer, groupId };
        metadata.batchRootId = groupId;
    }
    delete metadata.versionOfNodeId;
    delete metadata.versionLabel;
    delete metadata.versionPrimary;

    // 副本从当前媒体重新开始自己的版本历史。
    delete metadata.mediaVersions;
    delete metadata.currentMediaVersionId;
    metadata.copiedFromNodeId = node.id;
    if (node.type === CanvasNodeType.Image || node.type === CanvasNodeType.Video || node.type === CanvasNodeType.Audio || node.type === CanvasNodeType.Model) {
        metadata.generationResultPlacement = "replace-node";
    }
    metadata.frame = node.metadata?.frame ? { ...node.metadata.frame } : undefined;
    if (metadata.prompt) metadata.prompt = remapNodeMentions(metadata.prompt, idMap);
    if (metadata.composerContent) metadata.composerContent = remapNodeMentions(metadata.composerContent, idMap);
    if (metadata.audioVoiceBindings)
        metadata.audioVoiceBindings = metadata.audioVoiceBindings.map(({ characterNodeId, audioNodeId }) => ({
            characterNodeId: idMap.get(characterNodeId) || characterNodeId,
            audioNodeId: idMap.get(audioNodeId) || audioNodeId,
        }));
    if (metadata.assetBindings) metadata.assetBindings = metadata.assetBindings.map((binding) => ({ ...binding, nodeId: idMap.get(binding.nodeId) || binding.nodeId }));
    if (metadata.videoEnhance) metadata.videoEnhance = { ...metadata.videoEnhance, sourceNodeId: idMap.get(metadata.videoEnhance.sourceNodeId) || metadata.videoEnhance.sourceNodeId };
    if (metadata.videoDepth) metadata.videoDepth = { ...metadata.videoDepth, sourceNodeId: idMap.get(metadata.videoDepth.sourceNodeId) || metadata.videoDepth.sourceNodeId };
    metadata.imageEditSourceNodeId = remapReferenceId(node.metadata?.imageEditSourceNodeId, idMap);
    metadata.videoFrameSourceNodeId = remapReferenceId(node.metadata?.videoFrameSourceNodeId, idMap);
    metadata.modelReferenceViews = node.metadata?.modelReferenceViews
        ? Object.fromEntries(
              Object.entries(node.metadata.modelReferenceViews).flatMap(([id, view]) => {
                  const mapped = remapReference(id);
                  return mapped ? [[mapped, view]] : [];
              }),
          )
        : undefined;
    if (metadata.generationSpec)
        metadata.generationSpec = {
            ...metadata.generationSpec,
            prompt: remapNodeMentions(metadata.generationSpec.prompt, idMap),
            options: { ...metadata.generationSpec.options },
            referenceBindings: metadata.generationSpec.referenceBindings
                .flatMap((binding) => {
                    if (!binding.nodeId) return [{ ...binding }];
                    const nodeId = remapReference(binding.nodeId);
                    return nodeId ? [{ ...binding, id: `node:${nodeId}`, nodeId }] : [];
                })
                .map((binding, order) => ({ ...binding, order })),
        };
    metadata.referenceSetId = remapReference(node.metadata?.referenceSetId);
    metadata.referenceAssetNodeIds = node.metadata?.referenceAssetNodeIds?.map(remapReference).filter((nodeId): nodeId is string => Boolean(nodeId));
    metadata.videoStartFrameNodeId = external ? remapReference(node.metadata?.videoStartFrameNodeId) : remapReferenceId(node.metadata?.videoStartFrameNodeId, idMap);
    metadata.videoEndFrameNodeId = external ? remapReference(node.metadata?.videoEndFrameNodeId) : remapReferenceId(node.metadata?.videoEndFrameNodeId, idMap);
    // 预演输出会原位重写，只能绑定同组副本。
    metadata.previsPreviewNodeId = remapOwnedNodeId(node.metadata?.previsPreviewNodeId, idMap);
    metadata.previsDepthNodeId = remapOwnedNodeId(node.metadata?.previsDepthNodeId, idMap);
    metadata.previsDepthVideoNodeId = remapOwnedNodeId(node.metadata?.previsDepthVideoNodeId, idMap);
    metadata.previsNormalNodeId = remapOwnedNodeId(node.metadata?.previsNormalNodeId, idMap);
    metadata.previsClayVideoNodeId = remapOwnedNodeId(node.metadata?.previsClayVideoNodeId, idMap);

    const characterViewNodeIds = node.metadata?.characterViewNodeIds;
    const copiedCharacterViewNodeIds = characterViewNodeIds
        ? {
              front: remapReference(characterViewNodeIds.front),
              side: remapReference(characterViewNodeIds.side),
              back: remapReference(characterViewNodeIds.back),
          }
        : undefined;
    metadata.characterViewNodeIds = copiedCharacterViewNodeIds && Object.values(copiedCharacterViewNodeIds).some(Boolean) ? copiedCharacterViewNodeIds : undefined;
    metadata.emotionEdit = node.metadata?.emotionEdit
        ? {
              ...node.metadata.emotionEdit,
              sourceNodeId: remapReferenceId(node.metadata.emotionEdit.sourceNodeId, idMap)!,
              faceBox: { ...node.metadata.emotionEdit.faceBox },
              editRegion: node.metadata.emotionEdit.editRegion ? { ...node.metadata.emotionEdit.editRegion } : undefined,
          }
        : undefined;
    metadata.storyboard = node.metadata?.storyboard
        ? {
              rows: node.metadata.storyboard.rows.map((row) => copyStoryboardRow(row, idMap)),
              visibleColumns: [...node.metadata.storyboard.visibleColumns],
              referenceNodeIds: remapReferenceIds(node.metadata.storyboard.referenceNodeIds, idMap) || [],
          }
        : undefined;
    metadata.batchTable = node.metadata?.batchTable
        ? {
              ...node.metadata.batchTable,
              referenceColumns: node.metadata.batchTable.referenceColumns?.map((column) => ({ ...column })),
              textColumns: node.metadata.batchTable.textColumns?.map((column) => ({ ...column })),
              referenceColumnInputs: node.metadata.batchTable.referenceColumnInputs
                  ? Object.fromEntries(Object.entries(node.metadata.batchTable.referenceColumnInputs).map(([columnId, ids]) => [columnId, ids.map((nodeId) => idMap.get(nodeId) || nodeId)]))
                  : undefined,
              rows: node.metadata.batchTable.rows.map((row) => ({
                  ...row,
                  // 图片按列定位；空槽与重复引用都不能在复制时去重或移位。
                  inputNodeIds: row.inputNodeIds.map((nodeId) => idMap.get(nodeId) || nodeId),
                  textNodeIds: row.textNodeIds?.map((nodeId) => idMap.get(nodeId) || nodeId),
                  outputNodeId: remapOwnedNodeId(row.outputNodeId, idMap),
                  generatedInputSignature: undefined,
                  cells: row.cells ? { ...row.cells } : undefined,
              })),
              storyboardRows: node.metadata.batchTable.storyboardRows?.map((row) => copyStoryboardRow(row, idMap)),
              storyboardSourceNodeIds: remapReferenceIds(node.metadata.batchTable.storyboardSourceNodeIds, idMap),
          }
        : undefined;
    metadata.batchSourceNodeId = remapOwnedNodeId(node.metadata?.batchSourceNodeId, idMap);
    metadata.batchRowId = metadata.batchSourceNodeId ? node.metadata?.batchRowId : undefined;
    metadata.batchOperation = metadata.batchSourceNodeId ? node.metadata?.batchOperation : undefined;
    metadata.batchInputNodeIds = node.metadata?.batchInputNodeIds?.map((nodeId) => idMap.get(nodeId) || nodeId);
    return metadata;
}
