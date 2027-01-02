import { useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";

import { observeCanvasGestureActive, subscribeCanvasGraphicsViewportPreview, subscribeCanvasNodeDragPreview, type CanvasNodeDragPreview } from "@/lib/canvas/canvas-live-viewport";
import { canvasNodeRenderPadding } from "@/lib/canvas/canvas-render-budget";
import { inCanvasPaintOrder } from "@/lib/canvas/canvas-node-stack-order";
import type { CanvasSpatialBounds } from "@/lib/canvas/canvas-spatial-index";
import type { CanvasViewportSize } from "@/lib/canvas/canvas-viewport";
import type { CanvasConnection, CanvasDisplayConnection, CanvasNodeData, ViewportTransform } from "@/types/canvas";

type Preview = { complete?: boolean; nodes: CanvasNodeData[]; connections: CanvasDisplayConnection[] };
type Query = (view: CanvasSpatialBounds, bounds: CanvasSpatialBounds, scale: number, movingIds?: ReadonlySet<string>) => Preview;
const EMPTY: Preview = { nodes: [], connections: [] };

function screenBounds(view: ViewportTransform, size: CanvasViewportSize, padding: number): CanvasSpatialBounds {
    return { left: (-view.x - padding) / view.k, top: (-view.y - padding) / view.k, right: (size.width - view.x + padding) / view.k, bottom: (size.height - view.y + padding) / view.k };
}

function contains(outer: CanvasSpatialBounds, inner: CanvasSpatialBounds) {
    return inner.left >= outer.left && inner.top >= outer.top && inner.right <= outer.right && inner.bottom <= outer.bottom;
}

export function CanvasGestureRenderWindow({
    containerRef,
    viewport,
    size,
    query,
    connections,
    sourceConnections,
    filterConnections,
    selectableConnectionsRef,
    children,
}: {
    containerRef: RefObject<HTMLDivElement | null>;
    viewport: ViewportTransform;
    size: CanvasViewportSize;
    query: Query;
    connections: CanvasDisplayConnection[];
    sourceConnections: CanvasConnection[];
    filterConnections: (entries: CanvasDisplayConnection[]) => CanvasDisplayConnection[];
    selectableConnectionsRef?: RefObject<CanvasConnection[]>;
    children: (nodes: CanvasNodeData[], connections: CanvasDisplayConnection[], zoomOutViewport?: ViewportTransform) => ReactNode;
}) {
    const [snapshot, setSnapshot] = useState<{ query: Query; viewport: ViewportTransform; preview: Preview; zoomOutViewport?: ViewportTransform } | null>(null);
    const latest = useRef<ViewportTransform | null>(null);
    const drag = useRef<CanvasNodeDragPreview | null>(null);
    const current = snapshot?.query === query && snapshot.viewport === viewport ? snapshot : null;
    const preview = current?.preview ?? EMPTY;
    useLayoutEffect(() => {
        const container = containerRef.current;
        if (!container) return;
        const padding = canvasNodeRenderPadding(false);
        // 预取区可能尚未挂载，先用真实视口作为安全范围。后续只复用没有截断的补入窗口。
        let covered = screenBounds(viewport, size, 0);
        let movedArea = covered;
        let previous = EMPTY;
        const update = () => {
            const next = latest.current ?? viewport;
            const movement = drag.current;
            const view = screenBounds(next, size, 0);
            // 反向平移查询窗口，只把拖进视野的选中节点补入原有预览层。
            const shifted = movement && { x: next.x + movement.x * next.k, y: next.y + movement.y * next.k, k: next.k };
            const movedView = shifted && screenBounds(shifted, size, 0);
            if (contains(covered, view) && (!movedView || contains(movedArea, movedView))) return;
            covered = screenBounds(next, size, padding);
            let result = latest.current ? query(view, covered, next.k) : EMPTY;
            if (!latest.current || result.complete === false) covered = view;
            if (movement && shifted && movedView) {
                movedArea = screenBounds(shifted, size, padding);
                const incoming = query(movedView, movedArea, next.k, movement.nodeIds);
                if (incoming.complete === false) movedArea = movedView;
                result =
                    result === EMPTY
                        ? incoming
                        : {
                              nodes: Array.from(new Set([...result.nodes, ...incoming.nodes])),
                              connections: Array.from(new Map([...result.connections, ...incoming.connections].map((edge) => [edge.connection.id, edge])).values()),
                          };
            }
            if (
                result.nodes.length === previous.nodes.length &&
                result.connections.length === previous.connections.length &&
                result.nodes.every((node, index) => node === previous.nodes[index]) &&
                result.connections.every((entry, index) => entry.connection === previous.connections[index].connection)
            )
                return;
            previous = result;
            // 只在扩窗时把同一帧的镜头交给新增预览，避免按旧倍率绘制首帧。
            setSnapshot({ query, viewport, preview: result, zoomOutViewport: !movement && next.k < viewport.k ? next : undefined });
        };
        const stopPreview = subscribeCanvasGraphicsViewportPreview(container, (next) => {
            // 拖动到边缘时视口也会平移，此时没有单独的平移手势。
            if (container.dataset.canvasViewportInteracting !== "true" && container.dataset.canvasNodeDragging !== "true") return;
            latest.current = next;
            update();
        });
        const stopDrag = subscribeCanvasNodeDragPreview(container, (preview) => {
            drag.current = preview && preview.nodeIds.size > 1 ? preview : null;
            if (drag.current) update();
        });
        const stopGesture = observeCanvasGestureActive(container.ownerDocument, () => {
            if (container.dataset.canvasViewportInteracting || container.dataset.canvasNodeDragging) return;
            latest.current = null;
            drag.current = null;
            movedArea = covered = screenBounds(viewport, size, 0);
            previous = EMPTY;
            setSnapshot(null);
        });
        if (latest.current || drag.current) update();
        return () => {
            stopPreview();
            stopDrag();
            stopGesture();
        };
    }, [containerRef, query, size, viewport]);
    const connectionRank = useMemo(() => new Map(sourceConnections.map(({ id }, i) => [id, i])), [sourceConnections]);
    const visibleConnections = useMemo(() => {
        if (!preview.connections.length) return filterConnections(connections);
        return filterConnections(inCanvasPaintOrder([...connections, ...preview.connections], connectionRank, (entry) => entry.connection.id));
    }, [connectionRank, connections, filterConnections, preview.connections]);
    useLayoutEffect(() => {
        // 框选只命中已绘制的连线，包括边缘平移补入的部分，排除隐藏连线和滚出批量表的单元格。
        if (selectableConnectionsRef) selectableConnectionsRef.current = visibleConnections.map(({ connection }) => connection);
    }, [selectableConnectionsRef, visibleConnections]);
    return children(preview.nodes, visibleConnections, current?.zoomOutViewport);
}
