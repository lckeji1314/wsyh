import { useEffect, useMemo, useRef } from "react";

import { buildGenerationInputs, type NodeGenerationInput } from "@/components/canvas/canvas-node-generation";
import { isFrameNode } from "@/lib/canvas/canvas-frame";
import { sameNodeSemanticData } from "@/lib/canvas/canvas-project-domain";
import { canvasNodeRenderBudget, canvasNodeRenderPadding } from "@/lib/canvas/canvas-render-budget";
import { buildCanvasNodeMentionReferenceMap, buildCanvasResourceInputResolver, buildCanvasResourceReferences, buildToolMentionReference, parseToolMentionTokens, type CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { reuseCanvasReferenceListMap, reuseCanvasReferenceMap } from "@/lib/canvas/canvas-reference-stability";
import { buildSkillMentionReferences } from "@/lib/canvas/canvas-skill-mentions";
import { buildCanvasConnectionIndex, canvasConnectionCandidateBounds, type CanvasIndexedConnection } from "@/lib/canvas/canvas-connection-index";
import { retainCanvasLayoutNodes } from "@/lib/canvas/canvas-layout-snapshot";
import { canvasNodeLookup, canvasNodeBounds, type CanvasSpatialBounds } from "@/lib/canvas/canvas-spatial-index";
import { canvasMediaDensity, canvasOverviewMode, compactCanvasImage, resolveCanvasNodeLOD, type CanvasMediaDensity, type CanvasNodeRenderLOD } from "@/lib/canvas/canvas-node-lod";
import { nodeGenerationPrompt } from "@/lib/canvas/generation-contract";
import { intersectsCanvasBounds, selectCanvasVisibleNodes } from "@/lib/canvas/canvas-node-visibility";
import type { Skill } from "@/services/api/skills";
import type { Asset, ImageAsset } from "@/stores/use-asset-store";
import type { PrevisScene } from "@/types/previs";
import { CanvasNodeType, type CanvasConnection, type CanvasDisplayConnection, type CanvasNodeData, type ContextMenuState, type ViewportTransform } from "@/types/canvas";

type DragPreview = { x: number; y: number; nodeIds: Set<string> } | null;

type UseCanvasRenderModelOptions = {
    activeMediaNodeId?: string | null;
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
    assets: Asset[];
    viewport: ViewportTransform;
    viewportSize: { width: number; height: number };
    selectedNodeIds: Set<string>;
    dragPreview: DragPreview;
    collapsingBatchIds: Set<string>;
    addedSkills: Skill[];
    previsScenes?: PrevisScene[];
    infoNodeId: string | null;
    cropNodeId: string | null;
    regionEditNodeId: string | null;
    imageEditNodeId: string | null;
    annotationNodeId: string | null;
    splitNodeId: string | null;
    upscaleNodeId: string | null;
    superResolveNodeId: string | null;
    angleNodeId: string | null;
    lightingNodeId: string | null;
    emotionNodeId: string | null;
    previewNodeId: string | null;
    contextMenu: ContextMenuState | null;
    previsNodeId: string | null;
    scriptEditorNodeId: string | null;
    dialogNodeId: string | null;
};

export function useCanvasRenderModel({
    activeMediaNodeId,
    nodes,
    connections,
    assets,
    viewport,
    viewportSize,
    selectedNodeIds,
    dragPreview,
    collapsingBatchIds,
    addedSkills,
    previsScenes,
    infoNodeId,
    cropNodeId,
    regionEditNodeId,
    imageEditNodeId,
    annotationNodeId,
    splitNodeId,
    upscaleNodeId,
    superResolveNodeId,
    angleNodeId,
    lightingNodeId,
    emotionNodeId,
    previewNodeId,
    contextMenu,
    previsNodeId,
    scriptEditorNodeId,
    dialogNodeId,
}: UseCanvasRenderModelOptions) {
    const layoutNodesRef = useRef<CanvasNodeData[]>(nodes);
    const layoutNodes = useMemo(() => {
        const retained = retainCanvasLayoutNodes(layoutNodesRef.current, nodes);
        layoutNodesRef.current = retained;
        return retained;
    }, [nodes]);
    const { byId: nodeById, index: nodeSpatialIndex } = canvasNodeLookup(nodes, layoutNodes);
    const nodeRank = useMemo(() => new Map(layoutNodes.map((node, index) => [node.id, index])), [layoutNodes]);
    // These maps are consumed by both virtualization and node chrome. Building
    // them together keeps a metadata update from walking a 50k-node array six
    // separate times before React can paint the next frame.
    const nodeDerivedData = useMemo(() => {
        const collapsedBatchChildIds = new Set<string>();
        const renderHiddenNodeIds = new Set<string>();
        const frameChildrenById = new Map<string, CanvasNodeData[]>();
        const canvasImageNodes: CanvasNodeData[] = [];
        const batchChildNodes: CanvasNodeData[] = [];
        const batchMotionById = new Map<string, { x: number; y: number; index: number }>();
        const batchChildIndexByRootId = new Map<string, Map<string, number>>();
        const batchChildCountById = new Map<string, number>();

        for (const node of nodes) {
            const rootId = node.metadata?.batchRootId;
            const root = rootId ? nodeById.get(rootId) : undefined;
            if (root && !root.metadata?.imageBatchExpanded) {
                collapsedBatchChildIds.add(node.id);
                if (!collapsingBatchIds.has(root.id)) renderHiddenNodeIds.add(node.id);
            }

            if (rootId && collapsingBatchIds.has(rootId)) renderHiddenNodeIds.delete(node.id);
            if (rootId) batchChildNodes.push(node);
            const childIndex = root?.metadata?.isBatchRoot ? batchChildIndexByRootId.get(root.id) || new Map((root.metadata.batchChildIds || []).map((childId, index) => [childId, index])) : undefined;
            if (root?.metadata?.isBatchRoot && childIndex && !batchChildIndexByRootId.has(root.id)) batchChildIndexByRootId.set(root.id, childIndex);
            if (root && childIndex?.has(node.id)) batchChildCountById.set(root.id, (batchChildCountById.get(root.id) || 0) + 1);
            const parent = node.parentId ? nodeById.get(node.parentId) : undefined;
            if (parent && isFrameNode(parent)) {
                const children = frameChildrenById.get(parent.id);
                if (children) children.push(node);
                else frameChildrenById.set(parent.id, [node]);
                if (parent.metadata?.frame?.collapsed) renderHiddenNodeIds.add(node.id);
            }

            if (node.metadata?.isBatchRoot) {
                if (!batchChildIndexByRootId.has(node.id)) batchChildIndexByRootId.set(node.id, new Map((node.metadata.batchChildIds || []).map((childId, index) => [childId, index])));
                if (!batchChildCountById.has(node.id)) batchChildCountById.set(node.id, 0);
            }
            if (node.type === CanvasNodeType.Image && node.metadata?.content && !collapsedBatchChildIds.has(node.id) && !(parent && isFrameNode(parent) && parent.metadata?.frame?.collapsed)) {
                canvasImageNodes.push(node);
            }
        }

        for (const node of batchChildNodes) {
            const rootId = node.metadata?.batchRootId;
            if (!rootId) continue;
            const root = nodeById.get(rootId);
            const index = batchChildIndexByRootId.get(rootId)?.get(node.id) ?? 0;
            const stackX = root ? root.position.x + 34 + index * 14 : node.position.x;
            const stackY = root ? root.position.y + 14 + index * 8 : node.position.y;
            batchMotionById.set(node.id, { x: stackX - node.position.x, y: stackY - node.position.y, index: Math.max(index, 0) });
        }

        return { batchChildCountById, batchMotionById, canvasImageNodes, collapsedBatchChildIds, frameChildrenById, renderHiddenNodeIds };
    }, [collapsingBatchIds, nodeById, nodes]);
    const { batchChildCountById, batchMotionById, canvasImageNodes, collapsedBatchChildIds, frameChildrenById, renderHiddenNodeIds } = nodeDerivedData;
    const connectionLayerBounds = useMemo(() => {
        const padding = 144 / Math.max(viewport.k, 0.05);
        const left = -viewport.x / viewport.k - padding;
        const top = -viewport.y / viewport.k - padding;
        const width = viewportSize.width / viewport.k + padding * 2;
        const height = viewportSize.height / viewport.k + padding * 2;
        return { left, top, width: Math.max(2, width), height: Math.max(2, height) };
    }, [viewport.k, viewport.x, viewport.y, viewportSize.height, viewportSize.width]);
    const renderBounds = useMemo(() => {
        const enterPadding = canvasNodeRenderPadding(false) / viewport.k;
        const retainPadding = canvasNodeRenderPadding(true) / viewport.k;
        const viewLeft = -viewport.x / viewport.k;
        const viewTop = -viewport.y / viewport.k;
        const viewWidth = viewportSize.width / viewport.k;
        const viewHeight = viewportSize.height / viewport.k;
        return {
            view: { left: viewLeft, top: viewTop, right: viewLeft + viewWidth, bottom: viewTop + viewHeight },
            enter: { left: viewLeft - enterPadding, top: viewTop - enterPadding, right: viewLeft + viewWidth + enterPadding, bottom: viewTop + viewHeight + enterPadding },
            retain: { left: viewLeft - retainPadding, top: viewTop - retainPadding, right: viewLeft + viewWidth + retainPadding, bottom: viewTop + viewHeight + retainPadding },
        };
    }, [viewport.k, viewport.x, viewport.y, viewportSize.height, viewportSize.width]);
    const renderedNodeIdsRef = useRef<Set<string>>(new Set());
    // 屏内节点本就同步挂载。只为屏外单选保留额外名额，避免点选或框选时
    // 重新生成整个可见列表及其引用映射。编辑态的清晰度仍由选区单独决定。
    const activeNodeId = selectedNodeIds.size === 1 ? [...selectedNodeIds][0] : null;
    const toolbarCandidate = activeNodeId ? nodeById.get(activeNodeId) || null : null;
    const offscreenSelection = toolbarCandidate && !intersectsCanvasBounds(canvasNodeBounds(toolbarCandidate), renderBounds.view) ? toolbarCandidate.id : null;
    // 已点播的播放器离屏后仍保持时间和暂停状态，不因越过预加载边界而重新自动播放。
    const forcedRenderNodeIds = useMemo(() => {
        const ids = new Set<string>();
        if (offscreenSelection) ids.add(offscreenSelection);
        if (activeMediaNodeId) ids.add(activeMediaNodeId);
        return ids;
    }, [offscreenSelection, activeMediaNodeId]);
    const candidateNodes = useMemo(() => {
        const frames: CanvasNodeData[] = [];
        const regular: CanvasNodeData[] = [];
        selectCanvasVisibleNodes({
            index: nodeSpatialIndex,
            nodeById,
            ...renderBounds,
            hiddenIds: renderHiddenNodeIds,
            retainedIds: renderedNodeIdsRef.current,
            forcedIds: forcedRenderNodeIds,
            budget: canvasNodeRenderBudget(viewport.k),
        }).forEach((node) => {
            (isFrameNode(node) ? frames : regular).push(node);
        });
        return [...frames, ...regular];
    }, [forcedRenderNodeIds, nodeById, nodeSpatialIndex, renderBounds, renderHiddenNodeIds, viewport.k]);
    const { immediateRenderNodeIds, viewportEmpty } = useMemo(() => {
        const ids = new Set(forcedRenderNodeIds);
        let inView = false;
        candidateNodes.forEach((node) => {
            // 拖动开始时挂载近处的缓冲节点，更远的成员由手势窗口按移动方向补入。
            if (dragPreview?.nodeIds.has(node.id)) ids.add(node.id);
            if (!intersectsCanvasBounds(canvasNodeBounds(node), renderBounds.view)) return;
            inView = true;
            ids.add(node.id);
        });
        return { immediateRenderNodeIds: ids, viewportEmpty: !inView && nodeById.size > renderHiddenNodeIds.size && viewportSize.width > 0 && viewportSize.height > 0 };
    }, [candidateNodes, dragPreview, forcedRenderNodeIds, nodeById, renderBounds.view, renderHiddenNodeIds, viewportSize.width, viewportSize.height]);
    // 屏外缓冲节点的分帧挂载放在世界层内部（useCanvasProgressiveNodeMount）。
    // 这里的派生数据按候选集一次算好，挂载进度不再逐帧重渲染整页并重建引用映射。
    const overviewRef = useRef(false);
    const overview = canvasOverviewMode(viewport.k, overviewRef.current);
    useEffect(() => {
        overviewRef.current = overview;
    }, [overview]);
    const priorityIds = useMemo(() => {
        const ids = new Set<string>();
        for (const id of [
            activeMediaNodeId,
            infoNodeId,
            cropNodeId,
            regionEditNodeId,
            imageEditNodeId,
            annotationNodeId,
            splitNodeId,
            upscaleNodeId,
            superResolveNodeId,
            angleNodeId,
            lightingNodeId,
            emotionNodeId,
            previewNodeId,
            previsNodeId,
            scriptEditorNodeId,
            dialogNodeId,
        ]) {
            if (id) ids.add(id);
        }
        if (contextMenu?.type === "node" && contextMenu.nodeId) ids.add(contextMenu.nodeId);
        if (selectedNodeIds.size === 1) selectedNodeIds.forEach((id) => ids.add(id));
        return ids;
    }, [
        activeMediaNodeId,
        infoNodeId,
        cropNodeId,
        regionEditNodeId,
        imageEditNodeId,
        annotationNodeId,
        splitNodeId,
        upscaleNodeId,
        superResolveNodeId,
        angleNodeId,
        lightingNodeId,
        emotionNodeId,
        previewNodeId,
        previsNodeId,
        scriptEditorNodeId,
        dialogNodeId,
        contextMenu,
        selectedNodeIds,
    ]);
    const previousDensity = useRef<CanvasMediaDensity>({ dense: false, small: new Set() });
    const density = useMemo(() => canvasMediaDensity(candidateNodes, renderBounds.view, viewport.k, previousDensity.current), [candidateNodes, renderBounds.view, viewport.k]);
    useEffect(() => {
        previousDensity.current = density;
    }, [density]);
    const nodeRenderLODById = useMemo(() => {
        const result = new Map<string, CanvasNodeRenderLOD>();
        for (const node of candidateNodes) {
            // Selection/drag keeps every node visible, not every editor mounted.
            const editing = priorityIds.has(node.id);
            const inView = intersectsCanvasBounds(canvasNodeBounds(node), renderBounds.view);
            const inEntry = intersectsCanvasBounds(canvasNodeBounds(node), renderBounds.enter);
            const level = resolveCanvasNodeLOD(overview || compactCanvasImage(node, viewport.k), inView, inEntry, editing);
            result.set(node.id, level === "full" && !editing && density.dense && density.small.has(node.id) ? "compact" : level);
        }
        return result;
    }, [overview, viewport.k, priorityIds, density, renderBounds.enter, renderBounds.view, candidateNodes]);
    useEffect(() => {
        renderedNodeIdsRef.current = new Set(candidateNodes.map((node) => node.id));
    }, [candidateNodes]);

    const imageAssets = useMemo(() => assets.filter((asset): asset is ImageAsset => asset.kind === "image" && asset.status !== "archived"), [assets]);
    const semanticNodesRef = useRef(nodes);
    const semanticNodes = useMemo(() => {
        const previous = semanticNodesRef.current;
        const positionOnlyChange = previous.length === nodes.length && nodes.every((node, index) => sameNodeSemanticData(node, previous[index]));
        if (!positionOnlyChange) semanticNodesRef.current = nodes;
        return semanticNodesRef.current;
    }, [nodes]);

    const toolbarNode = isFrameNode(toolbarCandidate) ? null : toolbarCandidate;
    const infoNode = infoNodeId ? nodeById.get(infoNodeId) || null : null;
    const cropNode = cropNodeId ? nodeById.get(cropNodeId) || null : null;
    const regionEditNode = regionEditNodeId ? nodeById.get(regionEditNodeId) || null : null;
    const imageEditNode = imageEditNodeId ? nodeById.get(imageEditNodeId) || null : null;
    const annotationNode = annotationNodeId ? nodeById.get(annotationNodeId) || null : null;
    const splitNode = splitNodeId ? nodeById.get(splitNodeId) || null : null;
    const upscaleNode = upscaleNodeId ? nodeById.get(upscaleNodeId) || null : null;
    const superResolveNode = superResolveNodeId ? nodeById.get(superResolveNodeId) || null : null;
    const angleNode = angleNodeId ? nodeById.get(angleNodeId) || null : null;
    const lightingNode = lightingNodeId ? nodeById.get(lightingNodeId) || null : null;
    const emotionNode = emotionNodeId ? nodeById.get(emotionNodeId) || null : null;
    const previewNode = previewNodeId ? nodeById.get(previewNodeId) || null : null;
    const contextMenuNode = contextMenu?.type === "node" ? nodeById.get(contextMenu.nodeId) || null : null;

    const selectedNodeBounds = useMemo(() => {
        if (selectedNodeIds.size < 2) return null;
        const selectedNodes = [...selectedNodeIds].map((nodeId) => nodeById.get(nodeId)).filter((node): node is CanvasNodeData => Boolean(node && !renderHiddenNodeIds.has(node.id)));
        if (selectedNodes.length < 2) return null;
        const left = Math.min(...selectedNodes.map((node) => node.position.x));
        const top = Math.min(...selectedNodes.map((node) => node.position.y));
        const right = Math.max(...selectedNodes.map((node) => node.position.x + node.width));
        const bottom = Math.max(...selectedNodes.map((node) => node.position.y + node.height));
        return { left, top, width: right - left, height: bottom - top, count: selectedNodes.length };
    }, [nodeById, renderHiddenNodeIds, selectedNodeIds]);
    const selectedVideoNodes = useMemo(
        () =>
            [...selectedNodeIds]
                .map((nodeId) => nodeById.get(nodeId))
                .filter((node): node is CanvasNodeData => Boolean(node && node.type === CanvasNodeType.Video && node.metadata?.content && !renderHiddenNodeIds.has(node.id)))
                .sort((a, b) => {
                    const shotA = a.metadata?.shotIndex ?? Number.MAX_SAFE_INTEGER;
                    const shotB = b.metadata?.shotIndex ?? Number.MAX_SAFE_INTEGER;
                    return shotA - shotB || a.position.y - b.position.y || a.position.x - b.position.x;
                }),
        [nodeById, renderHiddenNodeIds, selectedNodeIds],
    );
    const relatedHighlight = useMemo(() => {
        const nodeIds = new Set<string>();
        const connectionIds = new Set<string>();
        if (!activeNodeId) return { nodeIds, connectionIds };
        nodeIds.add(activeNodeId);
        connections.forEach((connection) => {
            if (connection.fromNodeId !== activeNodeId && connection.toNodeId !== activeNodeId) return;
            connectionIds.add(connection.id);
            nodeIds.add(connection.fromNodeId);
            nodeIds.add(connection.toNodeId);
        });
        return { nodeIds, connectionIds };
    }, [activeNodeId, connections]);
    const connectionSpatialIndex = useMemo(() => buildCanvasConnectionIndex(layoutNodes, connections), [connections, layoutNodes]);
    const displayConnections = useMemo(() => {
        // 不能在隐藏规则和表格裁剪之前按数量截断，最后一个候选也可能是唯一应显示的焦点边。
        const candidates = connectionSpatialIndex.index.query(renderBounds.retain);
        let entries: Iterable<CanvasIndexedConnection> = candidates;
        // 常规查询已按原顺序去重。仅在拖动补入相邻边或旧数据包含重复 ID 时另外合并。
        if (dragPreview || connectionSpatialIndex.entriesById.size !== connections.length) {
            const candidateById = new Map<string, CanvasIndexedConnection>();
            for (const entry of candidates) candidateById.set(entry.connection.id, entry);
            dragPreview?.nodeIds.forEach((nodeId) => {
                connectionSpatialIndex.connectionIdsByNodeId.get(nodeId)?.forEach((connectionId) => {
                    const entry = connectionSpatialIndex.entriesById.get(connectionId);
                    if (entry) candidateById.set(connectionId, entry);
                });
            });
            entries = candidateById.values();
        }
        // 实时位移由图形层处理，手势起止的零偏移沿用原节点引用。
        const offset = dragPreview && (dragPreview.x || dragPreview.y) ? dragPreview : null;
        const visible: CanvasDisplayConnection[] = [];
        for (const { connection, fromId, toId } of entries) {
            const sourceFrom = nodeById.get(fromId);
            const sourceTo = nodeById.get(toId);
            if (!sourceFrom || !sourceTo) continue;
            const from = offset?.nodeIds.has(fromId) ? { ...sourceFrom, position: { x: sourceFrom.position.x + offset.x, y: sourceFrom.position.y + offset.y } } : sourceFrom;
            const to = offset?.nodeIds.has(toId) ? { ...sourceTo, position: { x: sourceTo.position.x + offset.x, y: sourceTo.position.y + offset.y } } : sourceTo;
            if (dragPreview && !intersectsCanvasBounds(canvasConnectionCandidateBounds(connection, from, to), renderBounds.retain)) continue;
            visible.push({ connection, from, to });
        }
        return visible;
    }, [connectionSpatialIndex, connections.length, dragPreview, nodeById, renderBounds]);

    const queryGesturePreview = useMemo(() => {
        const mountedEdges = new Set(displayConnections.map(({ connection }) => connection.id));
        const coveredIds = new Set(renderHiddenNodeIds);
        // 只有立即挂载的节点一定在画面中。屏外预取可能被进行中的手势暂停。
        for (const id of immediateRenderNodeIds) coveredIds.add(id);
        // 两个集合都只含当前索引内的 ID。全览时已覆盖的层不会再有可以补入的对象。
        const allNodesCovered = coveredIds.size === nodeById.size;
        const allEdgesMounted = mountedEdges.size === connectionSpatialIndex.entriesById.size;
        return (view: CanvasSpatialBounds, bounds: CanvasSpatialBounds, scale: number, movingIds?: ReadonlySet<string>) => {
            let complete = true;
            const previewNodes = allNodesCovered
                ? []
                : selectCanvasVisibleNodes({
                      index: nodeSpatialIndex,
                      nodeById,
                      view,
                      enter: bounds,
                      retain: bounds,
                      hiddenIds: coveredIds,
                      includeIds: movingIds,
                      retainedIds: forcedRenderNodeIds,
                      forcedIds: forcedRenderNodeIds,
                      budget: Math.max(0, canvasNodeRenderBudget(scale) - immediateRenderNodeIds.size),
                      onOverscanTruncated: () => {
                          complete = false;
                      },
                  });
            const extraConnections: CanvasDisplayConnection[] = [];
            if (!allEdgesMounted) {
                for (const { connection, fromId, toId } of connectionSpatialIndex.index.query(bounds)) {
                    if (mountedEdges.has(connection.id) || (movingIds && !movingIds.has(fromId) && !movingIds.has(toId))) continue;
                    const from = nodeById.get(fromId);
                    const to = nodeById.get(toId);
                    if (from && to) extraConnections.push({ connection, from, to });
                }
            }
            return { nodes: previewNodes, connections: extraConnections, complete };
        };
    }, [displayConnections, connectionSpatialIndex, nodeSpatialIndex, nodeById, immediateRenderNodeIds, renderHiddenNodeIds, forcedRenderNodeIds]);

    // 只在资源或连线变化时建一次索引，平移、框选和移动节点复用相同的输入顺序。
    const resolveInputs = useMemo(() => buildCanvasResourceInputResolver(semanticNodes, connections), [semanticNodes, connections]);
    const configInputsById = useMemo(() => {
        const map = new Map<string, NodeGenerationInput[]>();
        const configNodeIds = new Set<string>();
        candidateNodes.forEach((node) => {
            if (node.type === CanvasNodeType.Config) configNodeIds.add(node.id);
        });
        selectedNodeIds.forEach((nodeId) => {
            if (nodeById.get(nodeId)?.type === CanvasNodeType.Config) configNodeIds.add(nodeId);
        });
        if (dialogNodeId && nodeById.get(dialogNodeId)?.type === CanvasNodeType.Config) configNodeIds.add(dialogNodeId);
        configNodeIds.forEach((nodeId) => map.set(nodeId, buildGenerationInputs(resolveInputs(nodeId), semanticNodes, connections)));
        return map;
    }, [connections, dialogNodeId, nodeById, resolveInputs, selectedNodeIds, semanticNodes, candidateNodes]);
    const activePrevisNode = useMemo(() => (previsNodeId ? semanticNodes.find((node) => node.id === previsNodeId) || null : null), [previsNodeId, semanticNodes]);
    const activeStylePresetId = useMemo(() => semanticNodes.find((node) => node.metadata?.workflowKind === "styleboard")?.metadata?.stylePresetId, [semanticNodes]);
    const activeScriptNode = useMemo(() => (scriptEditorNodeId ? semanticNodes.find((node) => node.id === scriptEditorNodeId && node.type === CanvasNodeType.Script) || null : null), [scriptEditorNodeId, semanticNodes]);
    const activePrevisScene = useMemo(() => previsScenes?.find((scene) => scene.id === activePrevisNode?.metadata?.previsSceneId) || null, [activePrevisNode?.metadata?.previsSceneId, previsScenes]);
    const resourceReferenceTargetNodes = useMemo(() => {
        const targetNodes = [...candidateNodes];
        const activeId = dialogNodeId || activeNodeId;
        if (activeId) {
            const activeNode = nodeById.get(activeId);
            if (activeNode) targetNodes.push(activeNode);
        }
        return targetNodes;
    }, [activeNodeId, dialogNodeId, nodeById, candidateNodes]);
    const canvasResourceReferences = useMemo(
        () => buildCanvasResourceReferences(semanticNodes, connections, dialogNodeId || activeNodeId, resourceReferenceTargetNodes, resolveInputs),
        [activeNodeId, connections, dialogNodeId, resolveInputs, resourceReferenceTargetNodes, semanticNodes],
    );
    const resourceReferenceByNodeIdRef = useRef<ReadonlyMap<string, CanvasResourceReference>>(new Map());
    const resourceReferenceByNodeId = useMemo(() => {
        const map = reuseCanvasReferenceMap(resourceReferenceByNodeIdRef.current, new Map(canvasResourceReferences.map((reference) => [reference.nodeId, reference])));
        resourceReferenceByNodeIdRef.current = map;
        return map;
    }, [canvasResourceReferences]);
    const skillMentionReferences = useMemo(() => buildSkillMentionReferences(addedSkills), [addedSkills]);
    const mentionReferencesByNodeIdRef = useRef<ReadonlyMap<string, CanvasResourceReference[]>>(new Map());
    const mentionReferencesByNodeId = useMemo(() => {
        const map = buildCanvasNodeMentionReferenceMap(semanticNodes, connections, candidateNodes, resolveInputs);
        for (const node of candidateNodes) {
            const text = nodeGenerationPrompt(node);
            const tools = text.includes("@[tool:") ? parseToolMentionTokens(text) : [];
            if (!skillMentionReferences.length && !tools.length) continue;
            const references = map.get(node.id)!;
            references.push(...skillMentionReferences);
            for (const { type, toolId, label, icon } of tools) references.push(buildToolMentionReference(toolId, label, type, icon));
        }
        const stable = reuseCanvasReferenceListMap(mentionReferencesByNodeIdRef.current, map);
        mentionReferencesByNodeIdRef.current = stable;
        return stable;
    }, [connections, semanticNodes, skillMentionReferences, resolveInputs, candidateNodes]);

    return {
        activePrevisNode,
        activePrevisScene,
        activeNodeId,
        activeScriptNode,
        activeStylePresetId,
        angleNode,
        lightingNode,
        emotionNode,
        annotationNode,
        batchChildCountById,
        batchMotionById,
        canvasImageNodes,
        configInputsById,
        connectionLayerBounds,
        contextMenuNode,
        cropNode,
        displayConnections,
        queryGesturePreview,
        frameChildrenById,
        imageAssets,
        infoNode,
        regionEditNode,
        imageEditNode,
        mentionReferencesByNodeId,
        nodeById,
        nodeRenderLODById,
        nodeRank,
        priorityIds,
        previewNode,
        relatedHighlight,
        resourceReferenceByNodeId,
        selectedNodeBounds,
        selectedVideoNodes,
        semanticNodes,
        skillMentionReferences,
        splitNode,
        superResolveNode,
        toolbarNode,
        upscaleNode,
        candidateNodes,
        immediateRenderNodeIds,
        viewportEmpty,
        renderViewBounds: renderBounds.view,
    };
}
