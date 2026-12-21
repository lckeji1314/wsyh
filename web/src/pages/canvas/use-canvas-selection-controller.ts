import { useCallback, useEffect, useRef, useState, type Dispatch, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type RefObject, type SetStateAction } from "react";

import { applyCanvasNodeDragPreview, applyCanvasNodeSelectionPreview, applyCanvasSelectionPreview } from "@/lib/canvas/canvas-live-viewport";
import { calculateNodeAlignment, createNodeAlignmentContext, sameStringSet, type NodeAlignmentContext, type NodeAlignmentLock } from "@/lib/canvas/canvas-project-domain";
import { applyFrameDrop, buildCanvasFrameDropIndex, findFrameDropTargetFromIndex, isCopyDropFrame, isFrameNode } from "@/lib/canvas/canvas-frame";
import {
    applyCanvasSelectionStrategy,
    canvasSelectionHitsBounds,
    createCanvasSelectionBounds,
    createCanvasSelectionSpatialIndexCache,
    resolveCanvasSelectionHitMode,
    resolveCanvasSelectionPreviewDelta,
    resolveCanvasSelectionStrategy,
} from "@/lib/canvas/canvas-selection";
import { canvasNodeBounds } from "@/lib/canvas/canvas-spatial-index";
import { getCanvasNodesBounds } from "@/lib/canvas/canvas-viewport";
import type { CanvasNodeData, Position, SelectionBox, ViewportTransform } from "@/types/canvas";

type UseCanvasSelectionControllerOptions = {
    containerRef: RefObject<HTMLDivElement | null>;
    nodesRef: { current: CanvasNodeData[] };
    viewportRef: { current: ViewportTransform };
    selectedNodeIdsRef: { current: Set<string> };
    historyPausedRef: { current: boolean };
    screenToCanvas: (clientX: number, clientY: number) => Position;
    setNodes: Dispatch<SetStateAction<CanvasNodeData[]>>;
    setSelectedNodeIds: Dispatch<SetStateAction<Set<string>>>;
    setSelectedConnectionId: Dispatch<SetStateAction<string | null>>;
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
};

type DragState = {
    alignment?: NodeAlignmentLock;
    copying?: boolean;
    copyOutline?: HTMLDivElement;
    isDraggingNode: boolean;
    hasMoved: boolean;
    openPanelOnClick: boolean;
    startX: number;
    startY: number;
    startWorld: Position;
    draggedNodeIds: string[];
    draggedRenderNodeIdSet: Set<string>;
    initialSelectedNodes: Array<{ id: string; x: number; y: number }>;
};

type SelectionGestureState = { phase: "idle" } | { phase: "pending" | "selecting"; initialSelection: Set<string>; selection: SelectionBox };

const EMPTY_DRAG_STATE: DragState = {
    isDraggingNode: false,
    hasMoved: false,
    openPanelOnClick: true,
    startX: 0,
    startY: 0,
    startWorld: { x: 0, y: 0 },
    draggedNodeIds: [],
    draggedRenderNodeIdSet: new Set(),
    initialSelectedNodes: [],
};

// 鼠标和键盘共用同一组移动对象。先展开画框，再展开批次，每个节点只移动一次。
function movableNodes(nodes: CanvasNodeData[], selected: Set<string>) {
    const frames = new Set(nodes.filter((node) => selected.has(node.id) && isFrameNode(node) && !node.metadata?.locked).map((node) => node.id));
    const ids = new Set(selected);
    for (const node of nodes) {
        if (node.metadata?.locked) continue;
        if (node.parentId && frames.has(node.parentId)) ids.add(node.id);
        if (ids.has(node.id)) node.metadata?.batchChildIds?.forEach((id) => ids.add(id));
    }
    return nodes.filter((node) => ids.has(node.id) && !node.metadata?.locked);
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

export function useCanvasSelectionController({
    containerRef,
    nodesRef,
    viewportRef,
    selectedNodeIdsRef,
    historyPausedRef,
    screenToCanvas,
    setNodes,
    setSelectedNodeIds,
    setSelectedConnectionId,
    cancelPendingConnectionCreate,
    onCanvasSelectionStart,
    onNodeInteractionStart,
    onNodeBringToFront,
    onNodeClick,
    onNodeDragEnd,
    onBatchConnectionTarget,
    onLinkedFolderDrop,
    duplicateSelection,
    onDeselect,
}: UseCanvasSelectionControllerOptions) {
    const dragFrameRef = useRef<number | null>(null);
    const pendingNodeDragRef = useRef<Position>({ x: 0, y: 0 });
    const alignmentContextRef = useRef<NodeAlignmentContext | null>(null);
    const lastFrameDropCheckRef = useRef(0);
    const selectionFrameRef = useRef<number | null>(null);
    const selectionBoundsElementRef = useRef<HTMLDivElement>(null);
    const selectionSpatialIndexCacheRef = useRef(createCanvasSelectionSpatialIndexCache());
    const pendingSelectionPointRef = useRef<Position | null>(null);
    const selectionGestureRef = useRef<SelectionGestureState>({ phase: "idle" });
    const nodeDraggingRef = useRef(false);
    const dragRef = useRef<DragState>({ ...EMPTY_DRAG_STATE });
    const nudgeRef = useRef<(Position & { nodeIds: Set<string>; keys: Set<string> }) | null>(null);
    const dragPointerIdRef = useRef<number | null>(null);
    const frameDropIndexRef = useRef(buildCanvasFrameDropIndex([]));
    const draggedNodesRef = useRef<CanvasNodeData[]>([]);
    const [selectionBox, setSelectionBox] = useState<SelectionBox | null>(null);
    const [frameDropTargetId, setFrameDropTargetId] = useState<string | null>(null);
    const [isNodeDragging, setIsNodeDragging] = useState(false);
    const [dragPreview, setDragPreview] = useState<{ x: number; y: number; nodeIds: Set<string> } | null>(null);

    const finishNudge = useCallback(
        (commit: boolean) => {
            const nudge = nudgeRef.current;
            if (!nudge) return;
            nudgeRef.current = null;
            applyCanvasNodeDragPreview(containerRef.current, null);
            if (!commit || (!nudge.x && !nudge.y)) return;
            setNodes((nodes) =>
                nodes.map((node) => {
                    if (!nudge.nodeIds.has(node.id) || node.metadata?.locked) return node;
                    return { ...node, position: { x: node.position.x + nudge.x, y: node.position.y + nudge.y } };
                }),
            );
        },
        [containerRef, setNodes],
    );

    const nudgeSelection = useCallback(
        (event: KeyboardEvent) => {
            if (dragRef.current.isDraggingNode || selectionGestureRef.current.phase !== "idle" || historyPausedRef.current) return false;
            // 长按时仅更新实时预览，所有方向键松开后再提交一次历史。
            if (!nudgeRef.current) {
                const moving = movableNodes(nodesRef.current, selectedNodeIdsRef.current);
                if (!moving.length) return false;
                nudgeRef.current = { x: 0, y: 0, nodeIds: new Set(moving.map((node) => node.id)), keys: new Set() };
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
        [containerRef, historyPausedRef, nodesRef, selectedNodeIdsRef],
    );

    const resetSelectionBox = useCallback(() => {
        selectionGestureRef.current = { phase: "idle" };
        pendingSelectionPointRef.current = null;
        if (selectionFrameRef.current) cancelAnimationFrame(selectionFrameRef.current);
        selectionFrameRef.current = null;
        applyCanvasNodeSelectionPreview(containerRef.current, null);
        setSelectionBox(null);
    }, [containerRef]);

    const cancelSelectionBox = useCallback(() => {
        const gesture = selectionGestureRef.current;
        const initialSelection = gesture.phase === "selecting" ? gesture.initialSelection : null;
        resetSelectionBox();
        if (!initialSelection) return;
        const restoredSelection = new Set(initialSelection);
        if (sameStringSet(restoredSelection, selectedNodeIdsRef.current)) return;
        selectedNodeIdsRef.current = restoredSelection;
        setSelectedNodeIds(restoredSelection);
    }, [resetSelectionBox, selectedNodeIdsRef, setSelectedNodeIds]);

    const handleCanvasMouseDown = useCallback(
        (event: ReactPointerEvent<HTMLDivElement>) => {
            cancelPendingConnectionCreate();
            onCanvasSelectionStart();
            if (event.button !== 0) return;
            if ("isPrimary" in event && !event.isPrimary) return;
            const world = screenToCanvas(event.clientX, event.clientY);
            const strategy = resolveCanvasSelectionStrategy(event);
            const initialSelection = new Set(selectedNodeIdsRef.current);
            const nextSelectionBox: SelectionBox = {
                startWorldX: world.x,
                startWorldY: world.y,
                currentWorldX: world.x,
                currentWorldY: world.y,
                strategy,
                hitMode: "contain",
                initialSelectedNodeIds: Array.from(initialSelection),
            };
            selectionGestureRef.current = { phase: "pending", initialSelection, selection: nextSelectionBox };
            selectionSpatialIndexCacheRef.current.get(nodesRef.current);
            setSelectedConnectionId(null);
        },
        [cancelPendingConnectionCreate, nodesRef, onCanvasSelectionStart, screenToCanvas, selectedNodeIdsRef, setSelectedConnectionId],
    );

    const handleNodeMouseDown = useCallback(
        (event: ReactMouseEvent | ReactPointerEvent, nodeId: string) => {
            event.stopPropagation();
            if (event.button !== 0) return;
            if ("isPrimary" in event && !event.isPrimary) return;
            // 下拉菜单、弹层等经 React Portal 渲染，事件沿组件树冒泡到节点外壳，但 DOM 不在节点内。
            // 不能把它当成节点拖动：拖动预览会改写样式并让锚定弹层提前关闭，菜单项点击随之失效。
            if (event.target instanceof Node && event.currentTarget instanceof Node && !event.currentTarget.contains(event.target)) return;
            // 子组件的 pointerdown 停止冒泡不会阻止随后独立派发的 mousedown。
            // 编辑、控件操作和表内滚动均不能启动节点选择/拖动，也不能暂停历史记录。
            if (event.target instanceof Element && event.target.closest('input, textarea, select, button, a[href], [contenteditable]:not([contenteditable="false"]), [role="textbox"], [data-canvas-no-drag]')) return;
            if (onBatchConnectionTarget?.(event, nodeId)) return;
            // Paint order is session-local UI state. Update it once at the start
            // of a real node interaction so dragging also survives deselection.
            onNodeBringToFront?.(nodeId);
            setSelectedConnectionId(null);
            const currentNodes = nodesRef.current;
            const nextSelected = new Set(selectedNodeIdsRef.current);
            const copying = Boolean(duplicateSelection && event.altKey && (event.metaKey || event.ctrlKey));
            const isSubtractClick = !copying && event.altKey;
            const isMultiSelectClick = !copying && !isSubtractClick && (event.shiftKey || event.metaKey || event.ctrlKey);
            const isSelectionModifier = isSubtractClick || isMultiSelectClick;
            // Shift 点击第二个文本节点会触发浏览器跨节点选字，导致副本和微调快捷键失效。
            if (event.shiftKey && event.cancelable) {
                event.preventDefault();
                containerRef.current?.closest("main")?.focus({ preventScroll: true });
            }
            onNodeInteractionStart(isSelectionModifier || copying);

            if (isSubtractClick) nextSelected.delete(nodeId);
            else if (isMultiSelectClick) {
                if (nextSelected.has(nodeId)) nextSelected.delete(nodeId);
                else nextSelected.add(nodeId);
            } else if (!nextSelected.has(nodeId)) {
                nextSelected.clear();
                nextSelected.add(nodeId);
            }

            selectedNodeIdsRef.current = nextSelected;
            setSelectedNodeIds(nextSelected);
            if (isSelectionModifier && !nextSelected.has(nodeId)) {
                dragRef.current = { ...EMPTY_DRAG_STATE, openPanelOnClick: false };
                return;
            }

            const clickedNode = currentNodes.find((node) => node.id === nodeId);
            if (clickedNode?.metadata?.locked) {
                dragRef.current = { ...EMPTY_DRAG_STATE };
                onNodeClick(clickedNode);
                return;
            }

            // 副本由复制逻辑补齐背板和图层组，不能把批次里未选中的候选图一起复制。
            const moving = copying ? currentNodes.filter((node) => nextSelected.has(node.id) && !node.metadata?.locked) : movableNodes(currentNodes, nextSelected);
            const draggedNodeIds = moving.filter((node) => copying || (nextSelected.has(node.id) && !(node.parentId && nextSelected.has(node.parentId)))).map((node) => node.id);
            const initialSelectedNodes = moving.map((node) => ({ id: node.id, x: node.position.x, y: node.position.y }));
            if (!initialSelectedNodes.length) return;

            if ("pointerId" in event && event.pointerType === "touch") {
                event.preventDefault();
                event.currentTarget.setPointerCapture(event.pointerId);
                dragPointerIdRef.current = event.pointerId;
            } else dragPointerIdRef.current = null;

            frameDropIndexRef.current = buildCanvasFrameDropIndex(copying ? currentNodes.filter(isCopyDropFrame) : currentNodes);
            draggedNodesRef.current = moving;
            const draggedRenderNodeIdSet = new Set(copying ? [] : moving.map((node) => node.id));
            dragRef.current = {
                copying,
                isDraggingNode: true,
                hasMoved: false,
                openPanelOnClick: !isMultiSelectClick && !copying,
                startX: event.clientX,
                startY: event.clientY,
                startWorld: screenToCanvas(event.clientX, event.clientY),
                draggedNodeIds,
                draggedRenderNodeIdSet,
                initialSelectedNodes,
            };
            historyPausedRef.current = true;
            nodeDraggingRef.current = true;
            pendingNodeDragRef.current = { x: 0, y: 0 };
            alignmentContextRef.current = createNodeAlignmentContext(currentNodes, initialSelectedNodes);
            lastFrameDropCheckRef.current = 0;
            setIsNodeDragging(true);
            if (!copying) setDragPreview({ x: 0, y: 0, nodeIds: draggedRenderNodeIdSet });
            applyCanvasNodeDragPreview(containerRef.current, { x: 0, y: 0, nodeIds: draggedRenderNodeIdSet }, copying ? null : selectionBoundsElementRef.current);
        },
        [containerRef, duplicateSelection, historyPausedRef, nodesRef, onBatchConnectionTarget, onNodeBringToFront, onNodeClick, onNodeInteractionStart, screenToCanvas, selectedNodeIdsRef, setSelectedConnectionId, setSelectedNodeIds],
    );

    const finishNodeDrag = useCallback(
        (clientX?: number, clientY?: number) => {
            if (dragFrameRef.current) {
                cancelAnimationFrame(dragFrameRef.current);
                dragFrameRef.current = null;
            }
            if (!dragRef.current.isDraggingNode) return;
            dragPointerIdRef.current = null;
            const shouldOpenPanelOnClick = dragRef.current.openPanelOnClick;
            const wasClick = clientX != null && clientY != null && shouldOpenPanelOnClick && !dragRef.current.hasMoved && dragRef.current.draggedNodeIds.length === 1;
            const clickedNodeId = dragRef.current.draggedNodeIds[0];

            historyPausedRef.current = false;
            nodeDraggingRef.current = false;
            dragRef.current.copyOutline?.remove();
            applyCanvasNodeDragPreview(containerRef.current, null);
            setIsNodeDragging(false);
            setDragPreview(null);
            const drag = dragRef.current;
            const alignmentContext = alignmentContextRef.current;
            const draggedNodes = draggedNodesRef.current;
            setFrameDropTargetId(null);
            alignmentContextRef.current = null;
            draggedNodesRef.current = [];
            dragRef.current = { ...EMPTY_DRAG_STATE };
            if (drag.hasMoved && clientX != null && clientY != null) {
                const world = screenToCanvas(clientX, clientY);
                const rawOffset = { x: world.x - drag.startWorld.x, y: world.y - drag.startWorld.y };
                const { x: dx, y: dy } = calculateNodeAlignment(alignmentContext, rawOffset, viewportRef.current.k, drag.alignment).offset;
                const draggedNodeIds = new Set(drag.draggedNodeIds);
                if (drag.copying) {
                    if (dx || dy) duplicateSelection?.(draggedNodeIds, { x: dx, y: dy });
                    return;
                }
                const initialById = new Map(drag.initialSelectedNodes.map((item) => [item.id, item]));
                const positioned = nodesRef.current.map((node) => {
                    const initial = initialById.get(node.id);
                    return initial ? { ...node, position: { x: initial.x + dx, y: initial.y + dy } } : node;
                });
                const targetId = findFrameDropTargetFromIndex(frameDropIndexRef.current, draggedNodes, draggedNodeIds, { x: dx, y: dy });
                const target = targetId ? positioned.find((node) => node.id === targetId) : undefined;
                const linkedFolder = target?.metadata?.folder?.assetFolderId ? target : undefined;
                // 素材库文件夹只建立归档关系，不把画布节点变成其本地子节点。
                setNodes(linkedFolder ? positioned : applyFrameDrop(positioned, draggedNodeIds, targetId));
                if (linkedFolder)
                    onLinkedFolderDrop?.(
                        linkedFolder,
                        positioned.filter((node) => draggedNodeIds.has(node.id)),
                    );
                if (clickedNodeId) onNodeDragEnd?.(clickedNodeId);
            }
            if (wasClick && clickedNodeId) {
                const clickedNode = nodesRef.current.find((node) => node.id === clickedNodeId);
                if (clickedNode) onNodeClick(clickedNode);
            }
        },
        [containerRef, duplicateSelection, historyPausedRef, nodesRef, onLinkedFolderDrop, onNodeClick, onNodeDragEnd, screenToCanvas, setNodes, viewportRef],
    );

    const deselectCanvas = useCallback(() => {
        finishNudge(false);
        if (dragRef.current.isDraggingNode) finishNodeDrag();
        cancelPendingConnectionCreate();
        cancelSelectionBox();
        const emptySelection = new Set<string>();
        selectedNodeIdsRef.current = emptySelection;
        setSelectedNodeIds(emptySelection);
        setSelectedConnectionId(null);
        onDeselect();
    }, [cancelPendingConnectionCreate, cancelSelectionBox, finishNodeDrag, finishNudge, onDeselect, selectedNodeIdsRef, setSelectedConnectionId, setSelectedNodeIds]);

    const handleNodeDragMove = useCallback(
        (event: MouseEvent | PointerEvent) => {
            if (!dragRef.current.isDraggingNode) return;
            if (dragPointerIdRef.current !== null && (!("pointerId" in event) || event.pointerId !== dragPointerIdRef.current)) return;
            // 拖动中缩放不能重新缩放已走过的屏幕位移；抓取点始终以画布坐标为基准。
            const world = screenToCanvas(event.clientX, event.clientY);
            pendingNodeDragRef.current = { x: world.x - dragRef.current.startWorld.x, y: world.y - dragRef.current.startWorld.y };
            if (Math.abs(event.clientX - dragRef.current.startX) > 3 || Math.abs(event.clientY - dragRef.current.startY) > 3) dragRef.current.hasMoved = true;
            // 点击时指针常有 1~3px 抖动；未越过拖动阈值前不预览位移，否则对齐吸附会把节点
            // 临时拉偏节点，松手判定为点击后又弹回原位，表现为“点一下左右抖动”。
            if (!dragRef.current.hasMoved) return;
            if (dragFrameRef.current) return;
            dragFrameRef.current = requestAnimationFrame(() => {
                dragFrameRef.current = null;
                const aligned = calculateNodeAlignment(alignmentContextRef.current, pendingNodeDragRef.current, viewportRef.current.k, dragRef.current.alignment);
                dragRef.current.alignment = aligned.lock;
                const latest = aligned.offset;
                const now = performance.now();
                if (now - lastFrameDropCheckRef.current >= 100) {
                    lastFrameDropCheckRef.current = now;
                    const draggedNodeIds = new Set(dragRef.current.draggedNodeIds);
                    setFrameDropTargetId(findFrameDropTargetFromIndex(frameDropIndexRef.current, draggedNodesRef.current, draggedNodeIds, latest));
                }
                if (dragRef.current.copying) {
                    const drag = dragRef.current;
                    drag.copyOutline ??= createCopyOutline(containerRef.current, draggedNodesRef.current);
                    if (drag.copyOutline) drag.copyOutline.style.translate = `${latest.x}px ${latest.y}px`;
                    // Leafer 多选边界也会读取位移，副本手势只向原选区发送辅助线。
                    applyCanvasNodeDragPreview(containerRef.current, { x: 0, y: 0, nodeIds: drag.draggedRenderNodeIdSet, guides: aligned.guides });
                    return;
                }
                applyCanvasNodeDragPreview(containerRef.current, { ...latest, nodeIds: dragRef.current.draggedRenderNodeIdSet, guides: aligned.guides }, selectionBoundsElementRef.current);
            });
        },
        [containerRef, screenToCanvas, viewportRef],
    );

    const updateSelectionPreview = useCallback(
        (world: Position, commit: boolean) => {
            let gesture = selectionGestureRef.current;
            if (gesture.phase === "idle") return false;
            let selection = gesture.selection;
            if (gesture.phase === "pending") {
                const threshold = 4 / viewportRef.current.k;
                if (Math.hypot(world.x - selection.startWorldX, world.y - selection.startWorldY) < threshold) return false;
                selection = { ...selection, currentWorldX: world.x, currentWorldY: world.y, hitMode: resolveCanvasSelectionHitMode(selection.startWorldX, world.x) };
                gesture = { phase: "selecting", initialSelection: gesture.initialSelection, selection };
                selectionGestureRef.current = gesture;
                // React only learns that a gesture exists. All subsequent geometry
                // and node feedback stays outside React until pointer-up.
                setSelectionBox(selection);
            }
            const bounds = createCanvasSelectionBounds(selection.startWorldX, selection.startWorldY, world.x, world.y);
            selection = { ...selection, currentWorldX: world.x, currentWorldY: world.y, hitMode: resolveCanvasSelectionHitMode(selection.startWorldX, world.x) };
            selectionGestureRef.current = { phase: "selecting", initialSelection: gesture.initialSelection, selection };
            applyCanvasSelectionPreview(containerRef.current, selection);
            const queryBounds = { ...bounds, right: Math.max(bounds.right, bounds.left + 0.01), bottom: Math.max(bounds.bottom, bounds.top + 0.01) };
            const hitNodeIds = new Set(
                selectionSpatialIndexCacheRef.current
                    .get(nodesRef.current)
                    .query(queryBounds)
                    .filter((node) => canvasSelectionHitsBounds(queryBounds, canvasNodeBounds(node), selection.hitMode))
                    .map((node) => node.id),
            );
            applyCanvasNodeSelectionPreview(containerRef.current, resolveCanvasSelectionPreviewDelta(gesture.initialSelection, hitNodeIds, selection.strategy));
            if (!commit) return true;
            const nextSelected = applyCanvasSelectionStrategy(gesture.initialSelection, hitNodeIds, selection.strategy);
            if (!sameStringSet(nextSelected, selectedNodeIdsRef.current)) {
                selectedNodeIdsRef.current = nextSelected;
                setSelectedNodeIds(nextSelected);
            }
            return true;
        },
        [containerRef, nodesRef, selectedNodeIdsRef, setSelectedNodeIds, viewportRef],
    );

    const handlePointerMove = useCallback(
        (event: PointerEvent) => {
            if (dragRef.current.isDraggingNode) {
                handleNodeDragMove(event);
                return;
            }
            const currentGesture = selectionGestureRef.current;
            if (currentGesture.phase === "idle") return;
            pendingSelectionPointRef.current = screenToCanvas(event.clientX, event.clientY);
            if (selectionFrameRef.current) return;
            selectionFrameRef.current = requestAnimationFrame(() => {
                selectionFrameRef.current = null;
                const world = pendingSelectionPointRef.current;
                if (world) updateSelectionPreview(world, false);
            });
        },
        [handleNodeDragMove, screenToCanvas, updateSelectionPreview],
    );

    const finishSelection = useCallback(
        (clientX: number, clientY: number) => {
            const gesture = selectionGestureRef.current;
            const hadPendingSelection = gesture.phase !== "idle";
            const strategy = gesture.phase === "idle" ? null : gesture.selection.strategy;
            if (selectionFrameRef.current) cancelAnimationFrame(selectionFrameRef.current);
            selectionFrameRef.current = null;
            const wasSelection = hadPendingSelection && updateSelectionPreview(screenToCanvas(clientX, clientY), true);
            resetSelectionBox();
            if (hadPendingSelection && !wasSelection && strategy === "replace") deselectCanvas();
        },
        [deselectCanvas, resetSelectionBox, screenToCanvas, updateSelectionPreview],
    );

    // 重渲染只更新回调，不能拆掉进行中的手势监听并清除 iframe 保护层 / 待执行帧。
    const gestureHandlersRef = useRef({ finishNodeDrag, finishNudge, finishSelection, cancelSelectionBox, handleNodeDragMove, handlePointerMove });
    useEffect(() => {
        gestureHandlersRef.current = { finishNodeDrag, finishNudge, finishSelection, cancelSelectionBox, handleNodeDragMove, handlePointerMove };
    });

    useEffect(() => {
        const handleMouseUp = (event: MouseEvent) => {
            if (dragPointerIdRef.current !== null) return;
            gestureHandlersRef.current.finishNodeDrag(event.clientX, event.clientY);
        };
        const handlePointerUp = (event: PointerEvent) => {
            if (dragPointerIdRef.current !== null && event.pointerId !== dragPointerIdRef.current) return;
            gestureHandlersRef.current.finishNodeDrag(event.clientX, event.clientY);
            gestureHandlersRef.current.finishSelection(event.clientX, event.clientY);
        };
        const cancel = () => {
            gestureHandlersRef.current.finishNudge(true);
            gestureHandlersRef.current.finishNodeDrag();
            gestureHandlersRef.current.cancelSelectionBox();
        };
        const onKeyUp = (event: KeyboardEvent) => {
            const nudge = nudgeRef.current;
            if (nudge?.keys.delete(event.key) && !nudge.keys.size) gestureHandlersRef.current.finishNudge(true);
        };
        const onKeyDown = (event: KeyboardEvent) => {
            if (!nudgeRef.current || event.key === "Shift" || event.key.startsWith("Arrow")) return;
            gestureHandlersRef.current.finishNudge(event.key !== "Escape");
        };
        const onMouseMove = (event: MouseEvent) => gestureHandlersRef.current.handleNodeDragMove(event);
        const onPointerMove = (event: PointerEvent) => gestureHandlersRef.current.handlePointerMove(event);
        const cancelCopy = () => {
            if (dragRef.current.copying) gestureHandlersRef.current.finishNodeDrag();
        };
        const onPointerDown = (event: PointerEvent) => {
            cancelCopy();
            gestureHandlersRef.current.finishNudge(true);
            if (event.pointerType === "touch" && !event.isPrimary && dragPointerIdRef.current !== null) cancel();
        };
        // 跨节点仍由窗口跟踪。离开文档后可能收不到释放事件，及时移除副本轮廓。
        document.documentElement.addEventListener("mouseleave", cancelCopy);
        window.addEventListener("keydown", onKeyDown, true);
        window.addEventListener("keyup", onKeyUp, true);
        window.addEventListener("mousemove", onMouseMove);
        window.addEventListener("mouseup", handleMouseUp);
        window.addEventListener("pointermove", onPointerMove);
        window.addEventListener("pointerdown", onPointerDown, true);
        window.addEventListener("pointerup", handlePointerUp);
        window.addEventListener("pointercancel", cancel);
        window.addEventListener("blur", cancel);
        return () => {
            if (dragFrameRef.current) cancelAnimationFrame(dragFrameRef.current);
            if (selectionFrameRef.current) cancelAnimationFrame(selectionFrameRef.current);
            dragRef.current.copyOutline?.remove();
            nudgeRef.current = null;
            applyCanvasNodeDragPreview(containerRef.current, null);
            document.documentElement.removeEventListener("mouseleave", cancelCopy);
            window.removeEventListener("keydown", onKeyDown, true);
            window.removeEventListener("keyup", onKeyUp, true);
            window.removeEventListener("mousemove", onMouseMove);
            window.removeEventListener("mouseup", handleMouseUp);
            window.removeEventListener("pointermove", onPointerMove);
            window.removeEventListener("pointerdown", onPointerDown, true);
            window.removeEventListener("pointerup", handlePointerUp);
            window.removeEventListener("pointercancel", cancel);
            window.removeEventListener("blur", cancel);
        };
    }, [containerRef]);

    return {
        cancelSelectionBox,
        deselectCanvas,
        dragPreview,
        frameDropTargetId,
        handleCanvasMouseDown,
        handleNodeMouseDown,
        isNodeDragging,
        nodeDraggingRef,
        nudgeSelection,
        selectionBoundsElementRef,
        selectionBox,
    };
}
