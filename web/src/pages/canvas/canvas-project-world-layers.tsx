import { useTranslation } from "react-i18next";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from "react";
import { Link2 } from "lucide-react";
import { CANVAS_CONNECTION_STROKE_WIDTH, canvasThemes } from "@/lib/canvas-theme";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";

import { canvasConnectionPath, CanvasConnectionBeam, MAX_ANIMATED_CONNECTIONS } from "@/components/canvas/canvas-connections";
import { CanvasFrameNode } from "@/components/canvas/canvas-frame-node";
import { CanvasNode } from "@/components/canvas/canvas-node";
import { useCanvasNodeEvent } from "@/components/canvas/canvas-node-action-context";
import type { CanvasReferencePickState } from "@/components/canvas/canvas-reference-picker";
import { useCanvasResizeSelection, useCanvasVisualNode } from "@/components/canvas/canvas-node-resize-motion";
import type { CanvasConnectionApproach } from "@/lib/canvas/canvas-connection-tilt";
import {
    CANVAS_SCREEN_CONTROL_SCALE,
    canvasScreenStrokeWidth,
    registerCanvasScreenControl,
    refreshCanvasNodeDragPreview,
    refreshCanvasSelectionElements,
    observeCanvasGestureActive,
    subscribeCanvasGraphicsViewportPreview,
    subscribeCanvasEdgeSelectionPreview,
} from "@/lib/canvas/canvas-live-viewport";
import { CanvasImageDistanceContext } from "@/components/canvas/canvas-node-media-content";
import { canvasNodeRenderPadding } from "@/lib/canvas/canvas-render-budget";
import { refreshCanvasImageQueue } from "@/services/canvas-image-loader";
import type { CanvasBatchConnectionPreview } from "@/lib/canvas/canvas-batch-connection";
import { batchCellAnchor, BATCH_COLUMN_HEADER_HEIGHT, BATCH_TABLE_HEADER_HEIGHT, parseBatchCellHandle, type BatchScroll } from "@/lib/canvas/canvas-batch-references";
import { inCanvasPaintOrder, sortCanvasNodesByStackOrder, type CanvasNodeStackOrder } from "@/lib/canvas/canvas-node-stack-order";
import type { CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { FRAME_HEADER_HEIGHT, isFrameNode } from "@/lib/canvas/canvas-frame";
import { canvasDragDimKeepNodeIds } from "@/lib/canvas/canvas-drag-dim";
import { canvasNodeHasCommittedContent } from "@/lib/canvas/canvas-node-prompt";
import { getNodeDefinition } from "@/lib/canvas/node-registry/node-registry";
import { CANVAS_BATCH_PREVIEW_LIMIT, type CanvasNodeRenderLOD } from "@/lib/canvas/canvas-node-lod";
import type { CanvasSpatialBounds } from "@/lib/canvas/canvas-spatial-index";
import { CanvasEdgeInteractionLayer } from "./canvas-edge-interaction-layer";
import { CanvasStaticHitLayer } from "./canvas-static-hit-layer";
import { useCanvasProgressiveDetail, useCanvasProgressiveNodeMount } from "./use-canvas-progressive-node-mount";
import { CanvasOverviewHit, CanvasOverviewLayer, useCanvasOverview } from "./canvas-overview-layer";
import { CanvasNodeType, type CanvasDisplayConnection, type CanvasFolderStyle, type CanvasFolderTheme, type CanvasNodeData, type Position, type SelectionBox, type ViewportTransform } from "@/types/canvas";

type DragPreview = { x: number; y: number; nodeIds: Set<string> } | null;
type NodeBounds = { left: number; top: number; width: number; height: number; count: number } | null;

export type CanvasProjectWorldLayersProps = {
    onboardingOpen?: boolean;
    agentFocusIds?: ReadonlySet<string>;
    activeMediaNodeId: string | null;
    setActiveMediaNodeId: (id: string | null) => void;
    containerRef: RefObject<HTMLDivElement | null>;
    projectId: string;
    hoveredNodeId: string | null;
    viewportScale: number;
    connectionLayerBounds: { left: number; top: number; width: number; height: number };
    displayConnections: CanvasDisplayConnection[];
    selectedConnectionId: string | null;
    selectedConnectionIds?: Set<string>;
    relatedConnectionIds: Set<string>;
    scriptScrollTopById: Record<string, number>;
    batchScrollById?: Record<string, BatchScroll>;
    connectionTargetNodeId: string | null;
    isConnecting: boolean;
    connectionApproach: CanvasConnectionApproach;
    nodeById: Map<string, CanvasNodeData>;
    /** 视口内与缓冲区候选节点；屏外部分由本层分帧挂载。 */
    candidateNodes: CanvasNodeData[];
    gestureNodes: CanvasNodeData[];
    zoomOutViewport?: ViewportTransform;
    immediateRenderNodeIds: Set<string>;
    renderViewBounds: CanvasSpatialBounds;
    nodeRenderLODById: Map<string, CanvasNodeRenderLOD>;
    nodeRank: ReadonlyMap<string, number>;
    priorityIds: ReadonlySet<string>;
    nodeStackOrder: CanvasNodeStackOrder;
    frameChildrenById: Map<string, CanvasNodeData[]>;
    linkedFolderPreviewNodesById: Map<string, CanvasNodeData[]>;
    dragPreview: DragPreview;
    selectedNodeIds: Set<string>;
    frameDropTargetId: string | null;
    relatedNodeIds: Set<string>;
    activeNodeId: string | null;
    selectionBox: SelectionBox | null;
    batchChildCountById: Map<string, number>;
    collapsingBatchIds: Set<string>;
    openingBatchIds: Set<string>;
    batchMotionById: Map<string, { x: number; y: number; index: number }>;
    showImageInfo: boolean;
    resourceReferenceByNodeId: Map<string, CanvasResourceReference>;
    referencePickStates?: ReadonlyMap<string, CanvasReferencePickState>;
    onPickReference?: (nodeId: string) => void;
    mentionReferencesByNodeId: Map<string, CanvasResourceReference[]>;
    mediaEffectsDisabledNodeId?: string | null;
    selectedNodeBounds: NodeBounds;
    batchSourceNodeIds: string[];
    batchConnectionPreview: CanvasBatchConnectionPreview | null;
    isNodeDragging: boolean;
    /** 拖连线的源节点。 */
    connectingNodeId: string | null;
    selectionBoundsElementRef: RefObject<HTMLDivElement | null>;
    renderCanvasNodeContent: (node: CanvasNodeData) => ReactNode;
    onConnectionSelect: (connectionId: string, event: ReactMouseEvent<SVGPathElement>) => void;
    onConnectionDelete: (connectionId: string) => void;
    onConnectionContextMenu: (event: ReactMouseEvent<SVGPathElement>, connectionId: string) => void;
    onNodeMouseDown: (event: ReactMouseEvent, nodeId: string) => void;
    onNodeHoverStart: (nodeId: string) => void;
    onNodeHoverEnd: (nodeId: string) => void;
    onConnectStart: (event: ReactPointerEvent, nodeId: string, handleType: "source" | "target", handleId?: string, anchorRatio?: number) => void;
    onNodeResize: (nodeId: string, width: number, height: number, position?: Position) => void;
    onToggleFrame: (nodeId: string) => void;
    onFolderStyleChange: (nodeId: string, style: CanvasFolderStyle) => void;
    onFolderThemeChange: (nodeId: string, theme: CanvasFolderTheme) => void;
    onNodeTitleChange: (nodeId: string, title: string) => void;
    onNodeContextMenu: (event: ReactMouseEvent, nodeId: string) => void;
    onNodeContentChange: (nodeId: string, content: string) => void;
    onToggleBatch: (nodeId: string) => void;
    onSetBatchPrimary: (node: CanvasNodeData) => void;
    onRetry: (node: CanvasNodeData) => void;
    onReloadResource: (node: CanvasNodeData) => void;
    onOpenTaskDetails: (node: CanvasNodeData) => void;
    onViewImage: (node: CanvasNodeData) => void;
    onReplaceMedia: (node: CanvasNodeData) => void;
    onOpenTextEditor: (node: CanvasNodeData) => void;
    onOpenPrevis: (node: CanvasNodeData) => void;
    onOpenDrawing: (node: CanvasNodeData) => void;
    onStartBatchConnection: (event: ReactPointerEvent, sourceNodeIds: string[]) => void;
};

const EMPTY_RESOURCE_REFERENCES: CanvasResourceReference[] = [];
const EMPTY_CANVAS_NODES: CanvasNodeData[] = [];

function sameNodes(left: CanvasNodeData[], right: CanvasNodeData[]) {
    return left === right || (left.length === right.length && left.every((node, index) => node === right[index]));
}

function useCanvasImageDistance({ containerRef, renderViewBounds, viewportScale, nodeById }: CanvasProjectWorldLayersProps) {
    const camera = useRef({ view: renderViewBounds, scale: viewportScale, interacting: false, nodeById });
    useLayoutEffect(() => {
        camera.current.nodeById = nodeById;
        // 只移动节点也可能让被暂缓的图片入屏，此时不会有视口事件唤醒队列。
        refreshCanvasImageQueue();
    }, [nodeById]);
    useLayoutEffect(() => {
        camera.current.view = renderViewBounds;
        camera.current.scale = viewportScale;
        refreshCanvasImageQueue();
    }, [renderViewBounds, viewportScale]);
    // 订阅放在父视口完成 ref 绑定后，手势过程只更新引用。
    useEffect(() => {
        const container = containerRef.current;
        if (!container) return;
        const state = camera.current;
        const stopViewport = subscribeCanvasGraphicsViewportPreview(container, ({ x, y, k }) => {
            const width = (state.view.right - state.view.left) * state.scale;
            const height = (state.view.bottom - state.view.top) * state.scale;
            state.view = { left: -x / k, top: -y / k, right: (width - x) / k, bottom: (height - y) / k };
            state.scale = k;
            refreshCanvasImageQueue();
        });
        const stopGesture = observeCanvasGestureActive(container.ownerDocument, (active) => {
            state.interacting = active;
            refreshCanvasImageQueue();
        });
        return () => {
            stopViewport();
            stopGesture();
        };
    }, [containerRef]);
    return useCallback((id: string) => {
        const { view, scale, interacting, nodeById } = camera.current;
        const node = nodeById.get(id);
        if (!node) return Infinity;
        const { x, y } = node.position;
        const gap = Math.max(view.left - x - node.width, x - view.right, view.top - y - node.height, y - view.bottom);
        if (gap < 0) return 0;
        return interacting ? Infinity : Math.max(1, gap * scale) / canvasNodeRenderPadding(false);
    }, []);
}

export const CanvasProjectWorldLayers = memo(function CanvasProjectWorldLayers(props: CanvasProjectWorldLayersProps) {
    const { viewportScale } = props;
    const imageDistance = useCanvasImageDistance(props);
    const { activeMediaNodeId, setActiveMediaNodeId } = props;
    const onRetry = useCanvasNodeEvent(props.onRetry);
    const onReloadResource = useCanvasNodeEvent(props.onReloadResource);
    const onOpenPrevis = useCanvasNodeEvent(props.onOpenPrevis);
    useEffect(() => {
        if (activeMediaNodeId && !props.nodeById.has(activeMediaNodeId)) setActiveMediaNodeId(null);
    }, [activeMediaNodeId, props.nodeById, setActiveMediaNodeId]);
    const mountedNodes = useCanvasProgressiveNodeMount(props.candidateNodes, props.immediateRenderNodeIds, props.renderViewBounds, props.containerRef);
    const detail = useCanvasProgressiveDetail(props.candidateNodes, props.nodeRenderLODById, props.priorityIds, props.renderViewBounds, props.containerRef, Boolean(props.selectionBox));
    const gestureIds = useMemo(() => new Set(props.gestureNodes.map((node) => node.id)), [props.gestureNodes]);
    const { visibleNodes, incomingIds } = useMemo(() => {
        if (!props.gestureNodes.length) return { visibleNodes: mountedNodes, incomingIds: undefined };
        const mountedIds = new Set(mountedNodes.map((node) => node.id));
        const incoming = props.gestureNodes.filter((node) => !mountedIds.has(node.id));
        // 手势查询也会返回已有的屏外占位节点，只将真正新增的节点交给位图。
        const incomingIds = props.zoomOutViewport && incoming.length ? new Set(incoming.map((node) => node.id)) : undefined;
        return { visibleNodes: [...mountedNodes, ...incoming], incomingIds };
    }, [mountedNodes, props.gestureNodes, props.zoomOutViewport]);
    useLayoutEffect(() => {
        refreshCanvasNodeDragPreview(props.containerRef.current);
        if (props.selectionBox) refreshCanvasSelectionElements(props.containerRef.current);
    }, [props.containerRef, props.selectionBox, visibleNodes]);
    // 提交相机时挂载列表可能仅更换数组。复用上次已提交的顺序，避免重新排序、构建概览网格及检查每对重叠。
    const previousOrder = useRef<{ source: CanvasNodeData[]; rank: ReadonlyMap<string, number>; stack: CanvasNodeStackOrder; ordered: CanvasNodeData[] } | null>(null);
    const orderedVisibleNodes = useMemo(() => {
        const previous = previousOrder.current;
        if (previous && previous.rank === props.nodeRank && previous.stack === props.nodeStackOrder && sameNodes(previous.source, visibleNodes)) return previous.ordered;
        const ranked = inCanvasPaintOrder(visibleNodes, props.nodeRank, (node) => node.id);
        const ordered = [
            ...ranked.filter(isFrameNode),
            ...sortCanvasNodesByStackOrder(
                ranked.filter((node) => !isFrameNode(node)),
                props.nodeStackOrder,
            ),
        ];
        return previous && sameNodes(previous.ordered, ordered) ? previous.ordered : ordered;
    }, [props.nodeRank, props.nodeStackOrder, visibleNodes]);
    useLayoutEffect(() => {
        previousOrder.current = { source: visibleNodes, rank: props.nodeRank, stack: props.nodeStackOrder, ordered: orderedVisibleNodes };
    }, [orderedVisibleNodes, props.nodeRank, props.nodeStackOrder, visibleNodes]);
    const { eligible, disable, overviewIndex } = useCanvasOverview(orderedVisibleNodes, props.nodeById.size, viewportScale, incomingIds);
    const [editingId, setEditingId] = useState<string | null>(null);
    const onInlineEditingChange = useCallback((id: string, editing: boolean) => {
        setEditingId((current) => (editing ? id : current === id ? null : current));
    }, []);
    const overview = useMemo(() => {
        if (!eligible.size) return null;
        const nodes = orderedVisibleNodes.filter(
            (node) =>
                eligible.has(node.id) &&
                !props.referencePickStates?.has(node.id) &&
                !props.selectedNodeIds.has(node.id) &&
                !props.relatedNodeIds.has(node.id) &&
                node.id !== props.activeNodeId &&
                node.id !== editingId &&
                node.id !== props.hoveredNodeId &&
                node.id !== props.connectionTargetNodeId &&
                node.id !== props.batchConnectionPreview?.targetNodeId &&
                !props.dragPreview?.nodeIds.has(node.id),
        );
        return { nodes, ids: new Set(nodes.map((node) => node.id)) };
    }, [editingId, eligible, orderedVisibleNodes, props.activeNodeId, props.batchConnectionPreview, props.connectionTargetNodeId, props.dragPreview, props.hoveredNodeId, props.referencePickStates, props.relatedNodeIds, props.selectedNodeIds]);
    const batchPreviewsRef = useRef(new Map<string, CanvasNodeData[]>());
    const batchPreviews = useMemo(() => {
        const previous = batchPreviewsRef.current;
        const next = new Map(
            visibleNodes
                .filter((node) => node.metadata?.isBatchRoot)
                .map((node): [string, CanvasNodeData[]] => {
                    const children: CanvasNodeData[] = [];
                    for (const id of node.metadata?.batchChildIds || []) {
                        if (id === node.metadata?.primaryImageId) continue;
                        const child = props.nodeById.get(id);
                        if (child?.metadata?.batchRootId === node.id) children.push(child);
                        if (children.length === CANVAS_BATCH_PREVIEW_LIMIT) break;
                    }
                    // 子图对象未变时沿用旧数组，避免挂载/视口变化让所有批次封面重渲染。
                    const current = previous.get(node.id);
                    return [node.id, current && current.length === children.length && children.every((child, index) => child === current[index]) ? current : children];
                }),
        );
        batchPreviewsRef.current = next;
        return next;
    }, [visibleNodes, props.nodeById]);
    // 拖拽灰罩：有操作对象时其余节点变灰（有引用的也灰），只保持操作对象本身
    // 与落点目标正常。框选时先按已选中集合算，框选预览标记由 CSS 实时覆盖。
    const dragDimKeepNodeIds = useMemo<Set<string> | null>(() => {
        if (props.referencePickStates) return null;
        if (props.isNodeDragging && props.dragPreview?.nodeIds.size) {
            return canvasDragDimKeepNodeIds({ activeNodeIds: props.dragPreview.nodeIds, extraKeepNodeIds: [props.frameDropTargetId] });
        }
        if (props.isConnecting) {
            const activeNodeIds = props.connectingNodeId ? [props.connectingNodeId] : props.batchSourceNodeIds;
            if (activeNodeIds.length) {
                return canvasDragDimKeepNodeIds({ activeNodeIds, extraKeepNodeIds: [props.connectionTargetNodeId, props.batchConnectionPreview?.targetNodeId] });
            }
        }
        if (props.selectionBox) return props.selectedNodeIds;
        return null;
    }, [
        props.referencePickStates,
        props.isNodeDragging,
        props.dragPreview,
        props.frameDropTargetId,
        props.isConnecting,
        props.connectingNodeId,
        props.batchSourceNodeIds,
        props.connectionTargetNodeId,
        props.batchConnectionPreview,
        props.selectionBox,
        props.selectedNodeIds,
    ]);
    // 空白节点（空图片/视频/文本等）：类型定义了素材口径但尚无已提交内容。
    // 拖拽时与其他节点一致变暗，常驻细描边。批量表 resourceKind 恒为 null 是「不是素材」
    // 而非「没内容」，排除；配置/背板/脚本等无素材口径的类型也不算空白。
    const blankNodeIds = useMemo(() => {
        const ids = new Set<string>();
        for (const node of orderedVisibleNodes) {
            if (node.type === CanvasNodeType.BatchTable) continue;
            if (getNodeDefinition(node.type)?.resourceKind && !canvasNodeHasCommittedContent(node)) ids.add(node.id);
        }
        return ids;
    }, [orderedVisibleNodes]);
    // 原命中壳仍负责框选预览、拖动暗化、引用、连线和教学定位。单选、编辑与悬停节点已从 overview 分离。
    // 背板的标题按钮处于图文下层。这里保留原有遮挡壳，防止首击穿透到下方控件。
    const overFrameControls = useMemo(() => {
        const ids = new Set<string>();
        if (overviewIndex)
            for (const frame of orderedVisibleNodes) {
                if (!isFrameNode(frame)) break;
                const { x, y } = frame.position;
                for (const id of overviewIndex.query({ left: x, top: y, right: x + frame.width, bottom: y + (frame.metadata?.frame?.collapsed ? frame.height : FRAME_HEADER_HEIGHT) })) {
                    if (eligible.has(id)) ids.add(id);
                }
            }
        return ids;
    }, [overviewIndex, orderedVisibleNodes, eligible]);
    // 排序后背板始终在前。给整组背板一个稳定的父层，缩放时只让合成器移动一次。
    const [frames, cards] = useMemo(() => {
        const first = orderedVisibleNodes.findIndex((node) => !isFrameNode(node));
        if (first < 0) return [orderedVisibleNodes, EMPTY_CANVAS_NODES];
        if (!first) return [EMPTY_CANVAS_NODES, orderedVisibleNodes];
        return [orderedVisibleNodes.slice(0, first), orderedVisibleNodes.slice(first)];
    }, [orderedVisibleNodes]);
    const staticHits = overview && overview.ids.size > 0 && overviewIndex && !props.onboardingOpen && !props.referencePickStates && !props.isConnecting && !props.batchConnectionPreview && !props.isNodeDragging && !props.dragPreview && !props.selectionBox;
    const framePreviewNodes = (node: CanvasNodeData) => {
        const assetFolderId = node.metadata?.folder?.assetFolderId;
        if (assetFolderId) return props.linkedFolderPreviewNodesById.get(assetFolderId) || EMPTY_CANVAS_NODES;
        const localChildren = props.frameChildrenById.get(node.id) || EMPTY_CANVAS_NODES;
        if (localChildren.length) return localChildren;
        return EMPTY_CANVAS_NODES;
    };
    return (
        <>
            <CanvasEdgeInteractionLayer {...props} />

            <CanvasImageDistanceContext.Provider value={imageDistance}>
                {overview && <CanvasOverviewLayer overviewIndex={overviewIndex} nodes={overview.nodes} containerRef={props.containerRef} scale={viewportScale} view={props.renderViewBounds} initialViewport={props.zoomOutViewport} fallback={disable} />}
                {staticHits && <CanvasStaticHitLayer {...props} ids={overview.ids} index={overviewIndex} />}
                {frames.length > 0 && (
                    <div className={frames.length >= 15 && overview ? "absolute left-0 top-0 z-0 [[data-canvas-viewport-interacting=true]_&]:will-change-transform" : "contents"}>
                        {frames.map((node) => (
                            <CanvasFrameNode
                                key={node.id}
                                data={node}
                                renderLOD={gestureIds.has(node.id) ? "preview" : detail.get(node.id) || "full"}
                                dragOffset={props.dragPreview?.nodeIds.has(node.id) ? props.dragPreview : undefined}
                                childNodes={framePreviewNodes(node)}
                                scale={viewportScale}
                                isSelected={props.selectedNodeIds.has(node.id)}
                                isDimmed={Boolean(dragDimKeepNodeIds && !dragDimKeepNodeIds.has(node.id))}
                                isDropTarget={props.frameDropTargetId === node.id}
                                onMouseDown={props.onNodeMouseDown}
                                onResize={props.onNodeResize}
                                onToggleCollapsed={props.onToggleFrame}
                                onFolderStyleChange={props.onFolderStyleChange}
                                onFolderThemeChange={props.onFolderThemeChange}
                                onTitleChange={props.onNodeTitleChange}
                                onContextMenu={props.onNodeContextMenu}
                            />
                        ))}
                    </div>
                )}
                {cards.map((node) =>
                    overview?.ids.has(node.id) ? (
                        staticHits && !overFrameControls.has(node.id) && !blankNodeIds.has(node.id) && !props.agentFocusIds?.has(node.id) ? null : (
                            <CanvasOverviewHit
                                key={node.id}
                                node={node}
                                isBlank={blankNodeIds.has(node.id)}
                                isDimmed={Boolean(dragDimKeepNodeIds && !dragDimKeepNodeIds.has(node.id))}
                                onHover={props.onNodeHoverStart}
                                onMouseDown={props.onNodeMouseDown}
                                onContextMenu={props.onNodeContextMenu}
                                onViewImage={props.onViewImage}
                            />
                        )
                    ) : (
                        <CanvasNode
                            key={node.id}
                            data={node}
                            renderLOD={gestureIds.has(node.id) ? "preview" : detail.get(node.id) || "full"}
                            overviewHovered={eligible.has(node.id) && props.hoveredNodeId === node.id}
                            onInlineEditingChange={onInlineEditingChange}
                            dragOffset={props.dragPreview?.nodeIds.has(node.id) ? props.dragPreview : undefined}
                            scale={viewportScale}
                            isSelected={props.selectedNodeIds.has(node.id)}
                            isBlank={blankNodeIds.has(node.id)}
                            isDimmed={Boolean(dragDimKeepNodeIds && !dragDimKeepNodeIds.has(node.id))}
                            mediaActive={activeMediaNodeId === node.id}
                            onMediaPlayRequest={setActiveMediaNodeId}
                            isRelated={props.relatedNodeIds.has(node.id)}
                            isFocusRelated={props.activeNodeId === node.id}
                            isConnectionTarget={props.connectionTargetNodeId === node.id || props.batchConnectionPreview?.targetNodeId === node.id}
                            isConnecting={props.isConnecting}
                            hideConnectionRails={props.selectedNodeIds.size > 1}
                            connectionApproach={props.connectionApproach?.nodeId === node.id ? props.connectionApproach.point : undefined}
                            forceInputMounted={Boolean(props.batchConnectionPreview)}
                            batchCount={props.batchChildCountById.get(node.id) || 0}
                            batchExpanded={Boolean(node.metadata?.imageBatchExpanded)}
                            batchPreviewNodes={batchPreviews.get(node.id)}
                            batchClosing={Boolean(node.metadata?.batchRootId && props.collapsingBatchIds.has(node.metadata.batchRootId))}
                            batchOpening={props.openingBatchIds.has(node.metadata?.batchRootId || node.id)}
                            batchRecovering={props.collapsingBatchIds.has(node.id)}
                            batchPrimary={Boolean(node.metadata?.batchRootId && props.nodeById.get(node.metadata.batchRootId)?.metadata?.primaryImageId === node.id)}
                            batchMotion={props.batchMotionById.get(node.id)}
                            showImageInfo={props.showImageInfo}
                            disableMediaEffects={props.mediaEffectsDisabledNodeId === node.id}
                            resourceLabel={props.resourceReferenceByNodeId.get(node.id)}
                            referencePickState={props.referencePickStates?.get(node.id)}
                            onPickReference={props.onPickReference}
                            mentionReferences={props.mentionReferencesByNodeId.get(node.id) || EMPTY_RESOURCE_REFERENCES}
                            renderNodeContent={props.renderCanvasNodeContent}
                            drawingProjectId={props.projectId}
                            onMouseDown={props.onNodeMouseDown}
                            onHoverStart={props.onNodeHoverStart}
                            onHoverEnd={props.onNodeHoverEnd}
                            onConnectStart={props.onConnectStart}
                            onResize={props.onNodeResize}
                            onTitleChange={props.onNodeTitleChange}
                            onContentChange={props.onNodeContentChange}
                            onToggleBatch={props.onToggleBatch}
                            onSetBatchPrimary={props.onSetBatchPrimary}
                            onRetry={onRetry}
                            onReloadResource={onReloadResource}
                            onOpenTaskDetails={props.onOpenTaskDetails}
                            onViewImage={props.onViewImage}
                            onReplaceMedia={props.onReplaceMedia}
                            onOpenTextEditor={props.onOpenTextEditor}
                            onOpenPrevis={onOpenPrevis}
                            onOpenDrawing={props.onOpenDrawing}
                            onContextMenu={props.onNodeContextMenu}
                        />
                    ),
                )}
            </CanvasImageDistanceContext.Provider>
            {!props.referencePickStates && !props.isNodeDragging ? <BatchConnectionTails {...props} /> : null}

            {!props.referencePickStates && props.selectedNodeBounds && !props.selectionBox ? (
                <ResizeSelectionAnchor
                    anchor={props.selectionBoundsElementRef}
                    restingBounds={props.selectedNodeBounds}
                    viewportScale={viewportScale}
                    sourceIds={props.batchSourceNodeIds}
                    connecting={Boolean(props.batchConnectionPreview)}
                    onStart={props.onStartBatchConnection}
                />
            ) : null}
        </>
    );
});

function ResizeSelectionAnchor({
    anchor,
    restingBounds,
    viewportScale,
    sourceIds,
    connecting,
    onStart,
}: {
    anchor: RefObject<HTMLDivElement | null>;
    restingBounds: NonNullable<NodeBounds>;
    viewportScale: number;
    sourceIds: string[];
    connecting: boolean;
    onStart: CanvasProjectWorldLayersProps["onStartBatchConnection"];
}) {
    const bounds = useCanvasResizeSelection() ?? restingBounds;
    return (
        <div
            ref={anchor}
            data-canvas-selection-bounds
            className="pointer-events-none absolute z-[var(--z-panel-floating)] rounded-xl"
            style={{
                left: bounds.left - 12 / viewportScale,
                top: bounds.top - 12 / viewportScale,
                width: bounds.width + 24 / viewportScale,
                height: bounds.height + 24 / viewportScale,
            }}
        >
            {sourceIds.length > 0 ? <BatchConnectionHandle count={sourceIds.length} active={connecting} onPointerDown={(event) => onStart(event, sourceIds)} /> : null}
        </div>
    );
}

/** 表内终段覆盖节点底色，但不接收鼠标，避免细线阻挡格子与提示词。 */
const BatchConnectionTails = memo(function BatchConnectionTails(props: CanvasProjectWorldLayersProps) {
    const [preview, setPreview] = useState<ReadonlySet<string> | null>(null);
    const groups = useMemo(() => {
        const result = new Map<string, CanvasDisplayConnection[]>();
        for (const item of props.displayConnections) {
            if (!parseBatchCellHandle(item.connection.toHandleId)) continue;
            const items = result.get(item.to.id) || [];
            items.push(item);
            result.set(item.to.id, items);
        }
        return result;
    }, [props.displayConnections]);
    // 批量表格的终段在节点上方，不能被底层描边覆盖。只刷新这些终段。
    useLayoutEffect(() => {
        const container = props.containerRef.current;
        if (!container || !groups.size) return;
        return subscribeCanvasEdgeSelectionPreview(container, (ids) => {
            setPreview((previous) => {
                if (!ids) return null;
                for (const items of groups.values()) {
                    if (items.some(({ connection }) => ids.has(connection.id) !== Boolean(previous?.has(connection.id)))) return ids;
                }
                return previous;
            });
        });
    }, [props.containerRef, groups]);
    return (
        <>
            {Array.from(groups, ([tableId, items]) => {
                const node = props.nodeById.get(tableId);
                if (!node) return null;
                return <BatchTableTails key={tableId} table={node} items={items} props={props} preview={preview} />;
            })}
        </>
    );
});

function BatchTableTails({ table, items, props, preview }: { preview: ReadonlySet<string> | null; table: CanvasNodeData; items: CanvasDisplayConnection[]; props: CanvasProjectWorldLayersProps }) {
    const node = useCanvasVisualNode(table);
    const top = node.position.y + BATCH_TABLE_HEADER_HEIGHT + BATCH_COLUMN_HEADER_HEIGHT;
    const height = Math.max(0, node.height - BATCH_TABLE_HEADER_HEIGHT - BATCH_COLUMN_HEADER_HEIGHT);
    const scroll = props.batchScrollById?.[node.id];
    return (
        <svg
            ref={registerCanvasScreenControl}
            data-batch-cell-connections={node.id}
            className="pointer-events-none absolute overflow-hidden"
            viewBox={`${node.position.x} ${top} ${node.width} ${height}`}
            style={{ left: node.position.x, top, width: node.width, height, zIndex: "var(--z-node-active)" }}
        >
            {items.map((item) => (
                <BatchConnectionTail
                    key={item.connection.id}
                    item={item}
                    top={top}
                    scroll={scroll}
                    fromScrollTop={props.scriptScrollTopById[item.from.id] || 0}
                    fromBatchScroll={props.batchScrollById?.[item.from.id]}
                    active={
                        props.relatedConnectionIds.has(item.connection.id) ||
                        (props.selectionBox ? Boolean(preview?.has(item.connection.id)) : props.selectedConnectionId === item.connection.id || Boolean(props.selectedConnectionIds?.has(item.connection.id)))
                    }
                    staticHighlight={Boolean(props.selectionBox) || (props.selectedConnectionIds?.size ?? 0) > MAX_ANIMATED_CONNECTIONS}
                />
            ))}
        </svg>
    );
}

function BatchConnectionTail({
    item,
    top,
    scroll,
    fromScrollTop,
    fromBatchScroll,
    active,
    staticHighlight,
}: {
    item: CanvasDisplayConnection;
    top: number;
    scroll?: BatchScroll;
    fromScrollTop: number;
    fromBatchScroll?: BatchScroll;
    active: boolean;
    staticHighlight: boolean;
}) {
    const { t } = useTranslation();
    const theme = canvasThemes[useActiveTheme()];
    const from = useCanvasVisualNode(item.from);
    const to = useCanvasVisualNode(item.to);
    const cell = batchCellAnchor(to, item.connection.toHandleId, scroll);
    if (!cell) return null;
    const path = canvasConnectionPath(item.connection, from, to, fromScrollTop, 0, fromBatchScroll, scroll);
    return (
        <g>
            <path d={path.pathD} fill="none" stroke={active && staticHighlight ? theme.connection.beam : theme.connection.stroke} strokeWidth={canvasScreenStrokeWidth(CANVAS_CONNECTION_STROKE_WIDTH)} strokeOpacity={0.8} />
            {active && !staticHighlight ? <CanvasConnectionBeam pathD={path.pathD} color={theme.connection.beam} /> : null}
            <circle cx={cell.x} cy={cell.y} r={3} fill={theme.connection.beam} fillOpacity={active ? 1 : 0.65} />
            {active && cell.clipped ? (
                <text x={cell.x + 8} y={cell.y <= top + 8 ? cell.y + 15 : cell.y - 8} fill="var(--foreground)" fontSize={12}>
                    {t("canvasPage.worldLayers.scrollToView", { label: cell.label })}
                </text>
            ) : null}
        </g>
    );
}

function BatchConnectionHandle({ count, active, onPointerDown }: { count: number; active: boolean; onPointerDown: (event: ReactPointerEvent) => void }) {
    const { t } = useTranslation();
    const buttonStyle: CSSProperties = {
        right: 0,
        top: "50%",
        width: 30,
        height: 30,
        transform: `${CANVAS_SCREEN_CONTROL_SCALE} translateX(18px)`,
        background: active ? "var(--workspace-accent)" : "var(--workspace-surface-strong)",
        borderColor: active ? "var(--workspace-accent)" : "var(--workspace-border)",
        color: active ? "var(--workspace-accent-foreground)" : "var(--foreground)",
    };
    return (
        <button
            ref={registerCanvasScreenControl}
            type="button"
            data-canvas-no-zoom
            data-icon-only
            className="pointer-events-auto absolute grid -translate-y-1/2 translate-x-1/2 place-items-center rounded-full border shadow-md transition-opacity duration-150 hover:opacity-85 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
            style={buttonStyle}
            title={t("canvasPage.worldLayers.batchConnect", { count })}
            aria-label={t("canvasPage.worldLayers.batchConnect", { count })}
            onPointerDown={onPointerDown}
        >
            <Link2 size={14} strokeWidth={2} />
            <span className="sr-only">{t("canvasPage.worldLayers.connectNodes", { count })}</span>
        </button>
    );
}
