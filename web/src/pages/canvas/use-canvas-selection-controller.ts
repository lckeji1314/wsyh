import { useCallback, useLayoutEffect, useRef, useState, type Dispatch, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type RefObject, type SetStateAction } from "react";

import type { BatchScroll } from "@/lib/canvas/canvas-batch-references";
import { canvasConnectionPath } from "@/lib/canvas/canvas-connection-path";
import { canvasConnectionCurveIntersectsRect } from "@/lib/canvas/canvas-connection-selection";
import { canvasBoxSelectThresholdMet, canvasDragThresholdMet, createCanvasDragSnapper } from "@/lib/canvas/canvas-drag-geometry";
import { applyFrameDrop, buildCanvasFrameDropIndex, findFrameDropTargetFromIndex, isCopyDropFrame, isFrameNode } from "@/lib/canvas/canvas-frame";
import { applyCanvasEdgeSelectionPreview, applyCanvasNodeDragPreview, applyCanvasNodeSelectionPreview, applyCanvasSelectionPreview } from "@/lib/canvas/canvas-live-viewport";
import { sameStringSet } from "@/lib/canvas/canvas-project-domain";
import { applyCanvasSelectionStrategy, createCanvasSelectionBounds, createCanvasSelectionSpatialIndexCache, resolveCanvasSelectionPreviewDelta, resolveCanvasSelectionStrategy } from "@/lib/canvas/canvas-selection";
import { buildCanvasSpatialIndex, type CanvasSpatialBounds } from "@/lib/canvas/canvas-spatial-index";
import { getCanvasNodesBounds } from "@/lib/canvas/canvas-viewport";
import type { CanvasConnection, CanvasNodeData, Position, SelectionBox, ViewportTransform } from "@/types/canvas";
import { useCanvasEdgePan } from "./use-canvas-edge-pan";

type UseCanvasSelectionControllerOptions = {
    containerRef: RefObject<HTMLDivElement | null>;
    projectId?: string;
    enabled?: boolean;
    snapToGrid?: boolean;
    scriptScrollTopById?: Record<string, number>;
    batchScrollById?: Record<string, BatchScroll>;
    nodesRef: { current: CanvasNodeData[] };
    viewportRef: { current: ViewportTransform };
    selectedNodeIdsRef: { current: Set<string> };
    historyPausedRef: { current: boolean };
    screenToCanvas: (clientX: number, clientY: number) => Position;
    setNodes: Dispatch<SetStateAction<CanvasNodeData[]>>;
    setSelectedNodeIds: Dispatch<SetStateAction<Set<string>>>;
    setSelectedConnectionId: Dispatch<SetStateAction<string | null>>;
    /** 当前绘制层的可见连线，用于框选命中。 */
    connectionsRef: RefObject<readonly CanvasConnection[]>;
    selectedConnectionIdsRef: { current: Set<string> };
    setSelectedConnectionIds: Dispatch<SetStateAction<Set<string>>>;
    cancelPendingConnectionCreate: () => void;
    onCanvasSelectionStart: () => void;
    onNodeInteractionStart: (selectionModifier: boolean) => void;
    onNodeBringToFront?: (nodeId: string) => void;
    onNodeClick: (node: CanvasNodeData) => void;
    onNodeDragEnd?: (nodeId: string) => void;
    onBatchConnectionTarget?: (event: ReactMouseEvent | ReactPointerEvent, nodeId: string) => boolean;
    onLinkedFolderDrop?: (folder: CanvasNodeData, nodes: CanvasNodeData[]) => void;
    duplicateSelection?: (ids: Set<string>, offset?: Position) => void;
    onDeselect: () => void;
    onViewportChange?: (viewport: ViewportTransform) => void;
};

type PointerSession = {
    pointerId: number | null;
    pointerType: string;
    start: Position;
    startWorld: Position;
    last: Position;
    frame: number | null;
    owner: Element;
    host: HTMLDivElement;
};

function movableNodes(nodes: CanvasNodeData[], selected: Set<string>, copying = false) {
    // 副本由复制逻辑补齐子项，不能把同批次的未选中候选一起复制。
    if (copying) return new Map(nodes.filter((node) => selected.has(node.id) && !node.metadata?.locked).map((node) => [node.id, node]));
    // 继承位移的组成员和批次子项只移动一次。只有顶层选择参与松手时的归组。
    const children = new Map<string, string[]>();
    const byId = new Map(nodes.map((node) => [node.id, node]));
    for (const node of nodes) {
        if (!node.parentId) continue;
        const group = children.get(node.parentId);
        if (group) group.push(node.id);
        else children.set(node.parentId, [node.id]);
    }
    const moving = new Map<string, CanvasNodeData>();
    const pending = [...selected];
    for (const id of pending) {
        const node = byId.get(id);
        if (!node || node.metadata?.locked || moving.has(id)) continue;
        moving.set(id, node);
        if (isFrameNode(node)) pending.push(...(children.get(id) ?? []));
        pending.push(...(node.metadata?.batchChildIds ?? []));
    }
    return moving;
}

function createDragGeometry(nodes: CanvasNodeData[], selected: Set<string>, copying: boolean) {
    const moving = movableNodes(nodes, selected, copying);
    const members = [...moving.values()];
    const roots = copying ? members : members.filter((node) => selected.has(node.id) && !(node.parentId && moving.has(node.parentId)) && !(node.metadata?.batchRootId && moving.has(node.metadata.batchRootId)));
    const rootIds = new Set(roots.map((node) => node.id));
    const draggedRenderNodeIdSet = new Set(copying ? [] : moving.keys());
    const snapper = createCanvasDragSnapper(nodes, members);
    const frames = buildCanvasFrameDropIndex(copying ? nodes.filter(isCopyDropFrame) : nodes);
    return { moving, rootIds, draggedRenderNodeIdSet, snap: snapper.snap, dropTarget: (offset: Position) => findFrameDropTargetFromIndex(frames, roots, rootIds, offset) };
}

// 只创建一个世界坐标轮廓，避免复制媒体节点、播放器和表单。
function createCopyOutline(container: HTMLDivElement | null, nodes: CanvasNodeData[]) {
    const layer = container?.querySelector<HTMLElement>("[data-canvas-world-raster-layer]");
    const bounds = getCanvasNodesBounds(nodes);
    if (!layer || !bounds) return;
    const outline = layer.ownerDocument.createElement("div");
    outline.setAttribute("aria-hidden", "true");
    Object.assign(outline.style, {
        pointerEvents: "none",
        position: "absolute",
        left: `${bounds.left}px`,
        top: `${bounds.top}px`,
        width: `${bounds.right - bounds.left}px`,
        height: `${bounds.bottom - bounds.top}px`,
        outline: "calc(2px * var(--canvas-live-inverse-scale)) dashed var(--workspace-accent)",
        borderRadius: "var(--node-radius)",
        background: "color-mix(in srgb, var(--workspace-accent) 12%, transparent)",
        zIndex: "var(--z-node-toolbar)",
    });
    layer.appendChild(outline);
    return outline;
}

type DragSession = PointerSession & {
    kind: "node";
    sourceNodeId: string;
    copying: boolean;
    copyOutline?: HTMLDivElement;
    gridSuspended: boolean;
    selected: Set<string>;
    openPanelOnClick: boolean;
    source: CanvasNodeData[];
    geometry: ReturnType<typeof createDragGeometry> | null;
    lastFrameCheck: number;
    historyWasPaused: boolean;
};

// 索引只接收正面积，水平连线与零高度选框也要参与候选查询。最终采样仍使用原始选框。
function edgeIndexBounds({ left, top, right, bottom }: CanvasSpatialBounds) {
    const padding = 0.001;
    return { left: left - padding, top: top - padding, right: right + padding, bottom: bottom + padding };
}

/** 索引覆盖贝塞尔凸包，精确命中再采样。脚本滚动和批量单元格与绘制层共用端点。 */
function createEdgeQuery({ nodesRef, connectionsRef, scriptScrollTopById, batchScrollById }: UseCanvasSelectionControllerOptions) {
    const nodes = nodesRef.current;
    const edges = connectionsRef.current;
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const visible = (node: CanvasNodeData) => !(node.parentId && byId.get(node.parentId)?.metadata?.frame?.collapsed) && !(node.metadata?.batchRootId && !byId.get(node.metadata.batchRootId)?.metadata?.imageBatchExpanded);
    const index = buildCanvasSpatialIndex(
        edges.flatMap((edge) => {
            const from = byId.get(edge.fromNodeId);
            const to = byId.get(edge.toNodeId);
            if (!from || !to || !visible(from) || !visible(to)) return [];
            const path = canvasConnectionPath(edge, from, to, scriptScrollTopById?.[from.id], scriptScrollTopById?.[to.id], batchScrollById?.[from.id], batchScrollById?.[to.id]);
            if (!path.pathD) return [];
            const x = [path.startX, path.control1X, path.control2X, path.endX];
            const bounds = { left: Math.min(...x), right: Math.max(...x), top: Math.min(path.startY, path.endY), bottom: Math.max(path.startY, path.endY) };
            return [{ id: edge.id, bounds: edgeIndexBounds(bounds), value: { id: edge.id, path } }];
        }),
    );
    return {
        nodes,
        edges,
        scriptScrollTopById,
        batchScrollById,
        hits(bounds: CanvasSpatialBounds) {
            const result = new Set<string>();
            for (const { id, path: p } of index.query(edgeIndexBounds(bounds))) {
                if (canvasConnectionCurveIntersectsRect({ x: p.startX, y: p.startY }, { x: p.control1X, y: p.control1Y }, { x: p.control2X, y: p.control2Y }, { x: p.endX, y: p.endY }, bounds)) result.add(id);
            }
            return result;
        },
    };
}

type BoxSession = PointerSession & {
    kind: "box";
    selecting: boolean;
    initialSelection: Set<string>;
    initialConnectionSelection: Set<string>;
    previewConnections?: Set<string>;
    strategy: SelectionBox["strategy"];
    query?: ReturnType<typeof createEdgeQuery>;
};
type Session = DragSession | BoxSession;

function ownsPointer(session: Session, event: MouseEvent | PointerEvent) {
    if (!("pointerId" in event)) return session.pointerId === null;
    return session.pointerId === null ? !event.pointerType || event.pointerType === "mouse" : session.pointerId === event.pointerId;
}

function dragStillValid(drag: DragSession, nodes: CanvasNodeData[]) {
    if (drag.source === nodes) return true;
    // 任务进度等无关更新不能打断拖动，位置、归属、尺寸及写权限变化必须撤回预览。
    const current = new Map(nodes.map((node) => [node.id, node]));
    for (const item of drag.source) {
        const node = current.get(item.id);
        if (node === item) continue;
        if (
            !node ||
            node.metadata?.locked !== item.metadata?.locked ||
            node.parentId !== item.parentId ||
            node.metadata?.batchRootId !== item.metadata?.batchRootId ||
            node.metadata?.frame?.collapsed !== item.metadata?.frame?.collapsed ||
            node.position.x !== item.position.x ||
            node.position.y !== item.position.y ||
            node.width !== item.width ||
            node.height !== item.height
        )
            return false;
    }
    if (current.size !== drag.source.length) return false;
    drag.source = nodes;
    return true;
}

export function useCanvasSelectionController(options: UseCanvasSelectionControllerOptions) {
    const { containerRef, viewportRef, enabled = true, projectId, snapToGrid = false } = options;
    const optionsRef = useRef(options);
    optionsRef.current = options;
    const sessionRef = useRef<Session | null>(null);
    const mousePointer = useRef<number | null>(null);
    const nodeDraggingRef = useRef(false);
    const nudgeRef = useRef<(Position & { nodeIds: Set<string>; keys: Set<string> }) | null>(null);
    const selectionBoundsElementRef = useRef<HTMLDivElement>(null);
    const [selectionIndex] = useState(createCanvasSelectionSpatialIndexCache);
    const [selectionBox, setSelectionBox] = useState<(SelectionBox & { initialConnectionSelection: ReadonlySet<string> }) | null>(null);
    // Keep only the committed rectangle. Additive and subtractive selections
    // have no single bounding rectangle that represents the user's intent.
    const [committedBox, setCommittedBox] = useState<{ ids: Set<string>; rect: { x: number; y: number; width: number; height: number } } | null>(null);
    const [frameDropTargetId, setFrameDropTargetId] = useState<string | null>(null);
    const [dragPreview, setDragPreview] = useState<{ x: number; y: number; nodeIds: Set<string> } | null>(null);

    const finishNudge = useCallback(
        (commit: boolean) => {
            const nudge = nudgeRef.current;
            if (!nudge) return;
            nudgeRef.current = null;
            applyCanvasNodeDragPreview(containerRef.current, null);
            if (!commit || (!nudge.x && !nudge.y)) return;
            optionsRef.current.setNodes((nodes) =>
                nodes.map((node) => {
                    if (!nudge.nodeIds.has(node.id) || node.metadata?.locked) return node;
                    return { ...node, position: { x: node.position.x + nudge.x, y: node.position.y + nudge.y } };
                }),
            );
        },
        [containerRef],
    );

    const nudgeSelection = useCallback(
        (event: KeyboardEvent) => {
            const { nodesRef, selectedNodeIdsRef, historyPausedRef } = optionsRef.current;
            if (!enabled || sessionRef.current || historyPausedRef.current) return false;
            // 长按时仅更新实时预览，所有方向键松开后再提交一次历史。
            if (!nudgeRef.current) {
                const moving = movableNodes(nodesRef.current, selectedNodeIdsRef.current);
                if (!moving.size) return false;
                nudgeRef.current = { x: 0, y: 0, nodeIds: new Set(moving.keys()), keys: new Set() };
            }
            const nudge = nudgeRef.current;
            const step = event.shiftKey ? 10 : 1;
            nudge.keys.add(event.key);
            if (event.key === "ArrowRight") nudge.x += step;
            if (event.key === "ArrowLeft") nudge.x -= step;
            if (event.key === "ArrowUp") nudge.y -= step;
            if (event.key === "ArrowDown") nudge.y += step;
            applyCanvasNodeDragPreview(containerRef.current, { x: nudge.x, y: nudge.y, nodeIds: nudge.nodeIds }, selectionBoundsElementRef.current);
            return true;
        },
        [containerRef, enabled],
    );

    const setEdges = useCallback((ids: Set<string>) => {
        const { selectedConnectionIdsRef, setSelectedConnectionIds } = optionsRef.current;
        if (sameStringSet(ids, selectedConnectionIdsRef.current)) return;
        selectedConnectionIdsRef.current = ids;
        setSelectedConnectionIds(ids);
    }, []);
    const selectNodes = useCallback((ids: Set<string>) => {
        const { selectedNodeIdsRef, setSelectedNodeIds } = optionsRef.current;
        if (sameStringSet(ids, selectedNodeIdsRef.current)) return;
        selectedNodeIdsRef.current = ids;
        setSelectedNodeIds(ids);
    }, []);

    const updateSelectionPreview = useCallback(
        (session: BoxSession, point: Position, commit: boolean) => {
            const current = optionsRef.current;
            const world = current.screenToCanvas(point.x, point.y);
            const { x, y } = session.startWorld;
            const selection: SelectionBox = { startWorldX: x, startWorldY: y, currentWorldX: world.x, currentWorldY: world.y, strategy: session.strategy, hitMode: "intersect", initialSelectedNodeIds: [...session.initialSelection] };
            if (!session.selecting) {
                session.selecting = true;
                setSelectionBox({ ...selection, initialConnectionSelection: session.initialConnectionSelection });
            }
            const bounds = createCanvasSelectionBounds(x, y, world.x, world.y);
            const hits = selectionIndex.hits(current.nodesRef.current, bounds, selection.hitMode);
            applyCanvasSelectionPreview(session.host, selection);
            applyCanvasNodeSelectionPreview(session.host, resolveCanvasSelectionPreviewDelta(session.initialSelection, hits, session.strategy));
            let edgeHits = new Set<string>();
            if (!hits.size && current.connectionsRef.current.length) {
                const q = session.query;
                if (!q || q.edges !== current.connectionsRef.current || q.nodes !== current.nodesRef.current || q.scriptScrollTopById !== current.scriptScrollTopById || q.batchScrollById !== current.batchScrollById)
                    session.query = createEdgeQuery(current);
                edgeHits = session.query!.hits(bounds);
            }
            const edges = applyCanvasSelectionStrategy(session.initialConnectionSelection, edgeHits, session.strategy);
            if (commit) {
                // 页面切换单选时也会清空多选连线，最终命中结果必须在之后写入。
                current.setSelectedConnectionId(null);
                selectNodes(applyCanvasSelectionStrategy(session.initialSelection, hits, session.strategy));
                setCommittedBox(
                    session.strategy === "replace" && hits.size
                        ? {
                              ids: current.selectedNodeIdsRef.current,
                              rect: { x: bounds.left, y: bounds.top, width: bounds.right - bounds.left, height: bounds.bottom - bounds.top },
                          }
                        : null,
                );
                setEdges(edges);
            } else if (!session.previewConnections || !sameStringSet(session.previewConnections, edges)) {
                session.previewConnections = edges;
                applyCanvasEdgeSelectionPreview(session.host, edges);
            }
        },
        [selectNodes, selectionIndex, setEdges],
    );

    const dragOffset = useCallback((session: DragSession, point: Position) => {
        const current = optionsRef.current;
        const world = current.screenToCanvas(point.x, point.y);
        return session.geometry!.snap({ x: world.x - session.startWorld.x, y: world.y - session.startWorld.y }, Boolean(current.snapToGrid) && !session.gridSuspended, current.viewportRef.current.k);
    }, []);

    const paint = useCallback(
        (session: Session) => {
            if (session.kind === "box") return updateSelectionPreview(session, session.last, false);
            if (!session.geometry) return;
            const { offset, guides } = dragOffset(session, session.last);
            const now = performance.now();
            if (now - session.lastFrameCheck >= 100) {
                session.lastFrameCheck = now;
                setFrameDropTargetId(session.geometry.dropTarget(offset));
            }
            if (session.copying) {
                if (session.copyOutline) session.copyOutline.style.translate = `${offset.x}px ${offset.y}px`;
                // 仅绘制辅助线，原选区、节点及内部连线均保持原位。
                applyCanvasNodeDragPreview(session.host, { x: 0, y: 0, nodeIds: session.geometry.draggedRenderNodeIdSet, guides });
                return;
            }
            applyCanvasNodeDragPreview(session.host, { ...offset, nodeIds: session.geometry.draggedRenderNodeIdSet, moved: true, guides }, selectionBoundsElementRef.current);
        },
        [dragOffset, updateSelectionPreview],
    );

    const { startEdgePan, stopEdgePan, takeEdgePanned } = useCanvasEdgePan({
        containerRef,
        viewportRef,
        isActive: () => Boolean(sessionRef.current),
        getPointer: () => sessionRef.current?.last ?? null,
        onPan: () => {
            if (sessionRef.current) paint(sessionRef.current);
        },
    });

    const release = useCallback(
        (session: Session) => {
            // 先交还所有权，随后到达的兼容 mouseup 和 lostpointercapture 不得再次提交。
            sessionRef.current = null;
            if (session.frame !== null) cancelAnimationFrame(session.frame);
            stopEdgePan();
            if (takeEdgePanned()) optionsRef.current.onViewportChange?.({ ...viewportRef.current });
            if (session.kind === "node" && session.geometry) {
                session.copyOutline?.remove();
                nodeDraggingRef.current = false;
                optionsRef.current.historyPausedRef.current = session.historyWasPaused;
                session.host.removeAttribute("data-canvas-dim-dragging");
                session.host.removeAttribute("data-canvas-dim-drag-moved");
                applyCanvasNodeDragPreview(session.host, null);
                setDragPreview(null);
                setFrameDropTargetId(null);
            } else if (session.kind === "box") {
                applyCanvasNodeSelectionPreview(session.host, null);
                applyCanvasEdgeSelectionPreview(session.host, null);
                setSelectionBox(null);
            }
            if (session.pointerId !== null && session.owner.hasPointerCapture?.(session.pointerId)) session.owner.releasePointerCapture(session.pointerId);
        },
        [stopEdgePan, takeEdgePanned, viewportRef],
    );

    const cancelSelectionBox = useCallback(() => {
        const session = sessionRef.current;
        if (!session) return;
        release(session);
    }, [release]);

    const deselectCanvas = useCallback(() => {
        finishNudge(false);
        cancelSelectionBox();
        optionsRef.current.cancelPendingConnectionCreate();
        selectNodes(new Set());
        setEdges(new Set());
        optionsRef.current.setSelectedConnectionId(null);
        optionsRef.current.onDeselect();
    }, [cancelSelectionBox, finishNudge, selectNodes, setEdges]);

    const begin = useCallback(
        (event: ReactMouseEvent | ReactPointerEvent): PointerSession | null => {
            const host = containerRef.current;
            if (!host || !enabled || event.button !== 0 || ("isPrimary" in event && event.isPrimary === false) || sessionRef.current) return null;
            const start = { x: event.clientX, y: event.clientY };
            const startWorld = optionsRef.current.screenToCanvas(start.x, start.y);
            if (![start.x, start.y, startWorld.x, startWorld.y].every(Number.isFinite)) return null;
            const pointerId = "pointerId" in event ? event.pointerId : mousePointer.current;
            const pointerType = "pointerType" in event ? event.pointerType : "mouse";
            return { host, owner: event.currentTarget, pointerId, pointerType, start, startWorld, last: start, frame: null };
        },
        [containerRef, enabled],
    );

    const handleCanvasMouseDown = useCallback(
        (event: ReactPointerEvent<HTMLDivElement>) => {
            const pointer = begin(event);
            if (!pointer) return;
            const current = optionsRef.current;
            current.cancelPendingConnectionCreate();
            current.onCanvasSelectionStart();
            sessionRef.current = {
                ...pointer,
                kind: "box",
                selecting: false,
                strategy: resolveCanvasSelectionStrategy(event),
                initialSelection: new Set(current.selectedNodeIdsRef.current),
                initialConnectionSelection: new Set(current.selectedConnectionIdsRef.current),
            };
        },
        [begin],
    );

    const handleNodeMouseDown = useCallback(
        (event: ReactMouseEvent | ReactPointerEvent, nodeId: string) => {
            event.stopPropagation();
            // Portal 事件沿 React 树冒泡；菜单、可编辑表格、按钮和滚动面不属于节点拖动。
            if (event.target instanceof Node && !event.currentTarget.contains(event.target)) return;
            if (event.target instanceof Element && event.target.closest('input,textarea,select,button,a[href],[contenteditable]:not([contenteditable="false"]),[role="textbox"],[data-canvas-no-drag],[data-canvas-wheel-scroll]')) return;
            const pointer = begin(event);
            if (!pointer) return;
            const current = optionsRef.current;
            if (current.onBatchConnectionTarget?.(event, nodeId)) return;
            const nodes = current.nodesRef.current;
            const clickedNode = nodes.find((node) => node.id === nodeId);
            if (!clickedNode) return;
            current.onNodeBringToFront?.(nodeId);
            current.setSelectedConnectionId(null);
            setEdges(new Set());
            const copying = Boolean(current.duplicateSelection && event.altKey && (event.ctrlKey || event.metaKey));
            const strategy = copying ? "replace" : resolveCanvasSelectionStrategy(event);
            // 避免 Shift 多选文本节点时触发浏览器跨节点文本选区。
            if (event.shiftKey && event.cancelable) {
                event.preventDefault();
                pointer.host.closest("main")?.focus({ preventScroll: true });
            }
            const selected = current.selectedNodeIdsRef.current;
            const next = strategy === "replace" && selected.has(nodeId) ? new Set(selected) : applyCanvasSelectionStrategy(selected, new Set([nodeId]), strategy);
            current.onNodeInteractionStart(copying || strategy !== "replace");
            selectNodes(next);
            setCommittedBox(null);
            if (!next.has(nodeId)) return;
            if (clickedNode?.metadata?.locked) {
                if (!copying && strategy === "replace") current.onNodeClick(clickedNode);
                return;
            }
            if (pointer.pointerType === "touch" && pointer.pointerId !== null) {
                event.preventDefault();
                pointer.owner.setPointerCapture?.(pointer.pointerId);
            }
            sessionRef.current = {
                ...pointer,
                kind: "node",
                sourceNodeId: nodeId,
                source: nodes,
                selected: next,
                copying,
                gridSuspended: false,
                openPanelOnClick: !copying && strategy === "replace",
                geometry: null,
                lastFrameCheck: -Infinity,
                historyWasPaused: current.historyPausedRef.current,
            };
        },
        [begin, selectNodes, setEdges],
    );

    const advance = useCallback(
        (session: Session, point: Position) => {
            session.last = point;
            const dx = point.x - session.start.x,
                dy = point.y - session.start.y;
            if (session.kind === "box") return session.selecting || canvasBoxSelectThresholdMet(dx, dy);
            const current = optionsRef.current;
            if (!dragStillValid(session, current.nodesRef.current)) {
                cancelSelectionBox();
                return false;
            }
            if (session.geometry) return true;
            if (!canvasDragThresholdMet(dx, dy)) return false;
            const geometry = createDragGeometry(session.source, session.selected, session.copying);
            session.geometry = geometry;
            if (session.pointerId !== null && session.pointerType === "mouse" && session.host.setPointerCapture) {
                try {
                    session.host.setPointerCapture(session.pointerId);
                    session.owner = session.host;
                } catch {
                    // 首次跨阈值可能恰在松手时，指针已释放，仍按最终坐标结算。
                }
            }
            current.historyPausedRef.current = true;
            nodeDraggingRef.current = true;
            if (session.copying) session.copyOutline = createCopyOutline(session.host, [...geometry.moving.values()]);
            else {
                session.host.setAttribute("data-canvas-dim-dragging", "true");
                session.host.setAttribute("data-canvas-dim-drag-moved", "true");
            }
            setDragPreview({ x: 0, y: 0, nodeIds: geometry.draggedRenderNodeIdSet });
            return true;
        },
        [cancelSelectionBox],
    );

    const handlePointerMove = useCallback(
        (event: PointerEvent | MouseEvent) => {
            const session = sessionRef.current;
            if (!session || !ownsPointer(session, event) || !Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return;
            const startingDrag = session.kind === "node" && !session.geometry;
            if (session.kind === "node") session.gridSuspended = event.altKey && !session.copying;
            if (!advance(session, { x: event.clientX, y: event.clientY })) return;
            // 越过阈值时直接画第一笔真实位移，后续移动仍按帧合并。
            if (startingDrag) paint(session);
            startEdgePan();
            if (startingDrag || session.frame !== null) return;
            session.frame = requestAnimationFrame(() => {
                session.frame = null;
                if (sessionRef.current === session) paint(session);
            });
        },
        [advance, paint, startEdgePan],
    );

    const finishSelection = useCallback(
        (session: Session, point: Position) => {
            const moved = advance(session, point);
            if (session !== sessionRef.current) return;
            if (session.kind === "box") {
                if (moved) updateSelectionPreview(session, point, true);
                release(session);
                if (!moved && session.strategy === "replace") deselectCanvas();
                return;
            }
            const { source, geometry, sourceNodeId } = session;
            const current = optionsRef.current;
            if (!geometry) {
                release(session);
                if (session.openPanelOnClick && session.selected.size === 1) {
                    const clickedNode = source.find((node) => node.id === sourceNodeId);
                    if (clickedNode) current.onNodeClick(clickedNode);
                }
                return;
            }
            const { offset } = dragOffset(session, point);
            const targetId = geometry.dropTarget(offset);
            release(session);
            if (!Number.isFinite(offset.x) || !Number.isFinite(offset.y)) return;
            if (offset.x !== 0 || offset.y !== 0) {
                if (session.copying) {
                    current.duplicateSelection?.(geometry.rootIds, offset);
                    return;
                }
                const positioned = source.map((node) => (geometry.moving.has(node.id) ? { ...node, position: { x: node.position.x + offset.x, y: node.position.y + offset.y } } : node));
                const target = targetId ? positioned.find((node) => node.id === targetId) : undefined;
                if (target?.metadata?.folder?.assetFolderId) {
                    current.setNodes(positioned);
                    current.onLinkedFolderDrop?.(
                        target,
                        positioned.filter((node) => geometry.rootIds.has(node.id)),
                    );
                } else current.setNodes(applyFrameDrop(positioned, geometry.rootIds, targetId));
            }
            current.onNodeDragEnd?.(sourceNodeId);
        },
        [advance, deselectCanvas, dragOffset, release, updateSelectionPreview],
    );

    useLayoutEffect(() => {
        const session = sessionRef.current;
        if (session?.kind === "node" && session.geometry) paint(session);
    }, [snapToGrid, paint]);

    useLayoutEffect(() => {
        if (!enabled) return;
        const cancelCopy = () => {
            const session = sessionRef.current;
            if (session?.kind === "node" && session.copying) cancelSelectionBox();
        };
        const toggleGridPreview = (suspended: boolean) => {
            const session = sessionRef.current;
            if (session?.kind !== "node" || session.copying || session.gridSuspended === suspended) return;
            session.gridSuspended = suspended;
            if (session.geometry && optionsRef.current.snapToGrid) paint(session);
        };
        const onKeyUp = (event: KeyboardEvent) => {
            if (event.key === "Alt") toggleGridPreview(false);
            const nudge = nudgeRef.current;
            if (nudge?.keys.delete(event.key) && !nudge.keys.size) finishNudge(true);
        };
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Alt") toggleGridPreview(true);
            if (!nudgeRef.current || event.key === "Shift" || event.key.startsWith("Arrow")) return;
            finishNudge(event.key !== "Escape");
        };
        const down = (event: PointerEvent) => {
            cancelCopy();
            finishNudge(true);
            if (event.pointerType === "mouse") mousePointer.current = event.pointerId;
            if (event.pointerType === "touch" && !event.isPrimary && sessionRef.current?.pointerType === "touch") cancelSelectionBox();
        };
        const up = (event: PointerEvent | MouseEvent) => {
            if ("pointerId" in event && event.pointerId === mousePointer.current) mousePointer.current = null;
            const session = sessionRef.current;
            if (event.button !== 0 || !session || !ownsPointer(session, event)) return;
            finishSelection(session, Number.isFinite(event.clientX) && Number.isFinite(event.clientY) ? { x: event.clientX, y: event.clientY } : session.last);
        };
        const lost = (event: PointerEvent) => {
            const session = sessionRef.current;
            if (!session || !ownsPointer(session, event) || event.target !== session.owner) return;
            const active = session.kind === "box" ? session.selecting : Boolean(session.geometry);
            if (active && event.target === session.host && event.pointerType === "mouse" && event.buttons === 0) finishSelection(session, session.last);
            else cancelSelectionBox();
        };
        const cancel = () => {
            mousePointer.current = null;
            finishNudge(true);
            cancelSelectionBox();
        };
        const cancelPointer = (event: PointerEvent) => {
            if (sessionRef.current && ownsPointer(sessionRef.current, event)) cancel();
        };
        const interrupt = (event: Event) => {
            if (event.target === sessionRef.current?.host) cancel();
        };
        const visibility = () => {
            if (document.hidden) cancel();
        };
        document.documentElement.addEventListener("mouseleave", cancelCopy);
        window.addEventListener("keydown", onKeyDown, true);
        window.addEventListener("keyup", onKeyUp, true);
        window.addEventListener("pointerdown", down, true);
        window.addEventListener("pointermove", handlePointerMove, true);
        window.addEventListener("mousemove", handlePointerMove, true);
        window.addEventListener("pointerup", up, true);
        window.addEventListener("mouseup", up, true);
        window.addEventListener("pointercancel", cancelPointer, true);
        window.addEventListener("lostpointercapture", lost, true);
        window.addEventListener("canvas:pinch-start", interrupt, true);
        window.addEventListener("canvas:pointer-cancel", interrupt, true);
        window.addEventListener("blur", cancel);
        window.addEventListener("pagehide", cancel);
        document.addEventListener("visibilitychange", visibility);
        return () => {
            document.documentElement.removeEventListener("mouseleave", cancelCopy);
            window.removeEventListener("keydown", onKeyDown, true);
            window.removeEventListener("keyup", onKeyUp, true);
            window.removeEventListener("pointerdown", down, true);
            window.removeEventListener("pointermove", handlePointerMove, true);
            window.removeEventListener("mousemove", handlePointerMove, true);
            window.removeEventListener("pointerup", up, true);
            window.removeEventListener("mouseup", up, true);
            window.removeEventListener("pointercancel", cancelPointer, true);
            window.removeEventListener("lostpointercapture", lost, true);
            window.removeEventListener("canvas:pinch-start", interrupt, true);
            window.removeEventListener("canvas:pointer-cancel", interrupt, true);
            window.removeEventListener("blur", cancel);
            window.removeEventListener("pagehide", cancel);
            document.removeEventListener("visibilitychange", visibility);
            finishNudge(false);
            mousePointer.current = null;
            cancelSelectionBox();
        };
    }, [enabled, projectId, handlePointerMove, finishSelection, cancelSelectionBox, finishNudge, paint]);

    return { cancelSelectionBox, committedBox, deselectCanvas, dragPreview, frameDropTargetId, handleCanvasMouseDown, handleNodeMouseDown, isNodeDragging: Boolean(dragPreview), nodeDraggingRef, nudgeSelection, selectionBoundsElementRef, selectionBox };
}
