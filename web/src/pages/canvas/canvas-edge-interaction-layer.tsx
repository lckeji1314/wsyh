import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent, type RefObject, type ReactNode } from "react";
import { ConnectionPath, isCanvasConnectionTouch, MAX_ANIMATED_CONNECTIONS } from "@/components/canvas/canvas-connections";
import { useCanvasNodeResizeMotion } from "@/components/canvas/canvas-node-resize-motion";
import { CANVAS_CONNECTION_HIT_WIDTH, connectionCurve, nearestPointOnCubicBezier } from "@/lib/canvas/canvas-connection-geometry";
import { canvasConnectionPath } from "@/lib/canvas/canvas-connection-path";
import { pickCanvasEdgeAt, registerCanvasEdgeBatch, type CanvasEdgeTarget } from "@/lib/canvas/canvas-connection-picking";
import { registerCanvasScreenControl, subscribeCanvasGraphicsViewportPreview } from "@/lib/canvas/canvas-live-viewport";
import type { CanvasDisplayConnection, Position } from "@/types/canvas";
import type { CanvasProjectWorldLayersProps } from "./canvas-project-world-layers";

const screenSpaceHit = typeof CSS !== "undefined" && CSS.supports?.("vector-effect", "non-scaling-stroke");

// 外层 HTML 世界变换包含完整倍率。把缩放移回 SVG 的 viewBox 内，
// non-scaling-stroke 才能保持命中宽度，不必逐帧向整棵连线树广播 CSS 变量。
function useConnectionViewport(bounds: CanvasProjectWorldLayersProps["connectionLayerBounds"], scale: number) {
    const svgRef = useRef<SVGSVGElement>(null);
    useLayoutEffect(() => {
        const svg = svgRef.current;
        const container = svg?.closest<HTMLDivElement>("[data-canvas-viewport]");
        if (!svg || !container) return;
        const { left, top, width, height } = bounds;
        if (!screenSpaceHit) {
            svg.setAttribute("viewBox", `${left} ${top} ${width} ${height}`);
            return registerCanvasScreenControl(svg);
        }
        let previous = 0;
        const update = (k: number) => {
            if (previous === k) return;
            previous = k;
            svg.style.transform = `scale(${1 / k})`;
            svg.setAttribute("viewBox", `${left} ${top} ${width / k} ${height / k}`);
        };
        update(scale);
        return subscribeCanvasGraphicsViewportPreview(container, (view) => update(view.k));
    }, [bounds, scale]);
    return svgRef;
}
// 只合并连续且非活跃的透明命中路径。可见线的逐笔叠色、表内尾线和剪刀沿用原图层。
const BATCH_SIZE = 128;
type Edge = CanvasDisplayConnection;
type Scene = CanvasProjectWorldLayersProps;
type Click = MouseEvent<SVGPathElement>;
type PendingCut = { id: string; point: Position };

function interactiveEdge(props: Scene, { connection, from, to }: Edge, pending?: PendingCut | null, hoverPreview = false) {
    const selected = !props.selectionBox && (props.selectedConnectionId === connection.id || !!props.selectedConnectionIds?.has(connection.id));
    return (
        <ConnectionPath
            key={connection.id}
            connection={connection}
            from={from}
            to={to}
            fromScrollTop={props.scriptScrollTopById[from.id] || 0}
            toScrollTop={props.scriptScrollTopById[to.id] || 0}
            fromBatchScroll={props.batchScrollById?.[from.id]}
            toBatchScroll={props.batchScrollById?.[to.id]}
            active={selected || props.relatedConnectionIds.has(connection.id)}
            selected={selected}
            visualMode={(props.selectedConnectionIds?.size ?? 0) > MAX_ANIMATED_CONNECTIONS ? "bulk" : "hover-only"}
            screenSpaceHit={screenSpaceHit}
            hoverPreview={hoverPreview}
            initialCut={selected && pending?.id === connection.id ? pending.point : undefined}
            hideVisual={props.isNodeDragging && selected}
            onSelect={props.onConnectionSelect}
            onDelete={props.onConnectionDelete}
            onContextMenu={props.onConnectionContextMenu}
        />
    );
}

function HitBatch({ targets, scene, context, onPick }: { targets: CanvasEdgeTarget[]; scene: Scene; context: RefObject<SVGPathElement | null>; onPick: (event: Click, target: CanvasEdgeTarget, world: Position) => void }) {
    const [hover, setHover] = useState<string | null>(null);
    const motion = useCanvasNodeResizeMotion();
    const endpoints = useMemo(() => new Set(targets.flatMap(({ edge }) => [edge.from.id, edge.to.id])), [targets]);
    const subscribe = useCallback(
        (notify: () => void) =>
            motion?.subscribe((id) => {
                if (endpoints.has(id)) notify();
            }) ?? (() => {}),
        [motion, endpoints],
    );
    const resizing = useSyncExternalStore(
        subscribe,
        () => {
            if (motion) for (const id of endpoints) if (motion.getGeometry(id)) return true;
            return false;
        },
        () => false,
    );
    const d = useMemo(() => targets.map(({ path }) => path.pathD).join(" "), [targets]);
    const register = useCallback((element: SVGPathElement | null) => (element ? registerCanvasEdgeBatch(element, targets, context) : undefined), [targets, context]);
    // 几何过渡期间只有受影响批次恢复独立路径，随端点动画更新，并保持原始层序。
    if (resizing) return targets.map(({ edge }) => interactiveEdge(scene, edge));
    const hoverEdge = hover ? targets.find((t) => t.edge.connection.id === hover)?.edge : null;
    const hit = (event: Click) => pickCanvasEdgeAt(event.currentTarget, event.clientX, event.clientY);
    const move = (event: Click) => {
        if (event.buttons || scene.containerRef.current?.dataset.canvasViewportInteracting) return;
        setHover(hit(event)?.target.edge.connection.id ?? null);
    };
    return (
        <>
            <path
                ref={register}
                data-connection-id=""
                data-edge-count={targets.length}
                d={d}
                stroke="transparent"
                strokeWidth={2 * CANVAS_CONNECTION_HIT_WIDTH}
                vectorEffect="non-scaling-stroke"
                fill="none"
                style={{ cursor: "pointer", pointerEvents: "stroke" }}
                onMouseEnter={move}
                onMouseMove={move}
                onMouseLeave={() => setHover(null)}
                onClick={(event) => {
                    event.stopPropagation();
                    const picked = hit(event);
                    if (picked) onPick(event, picked.target, picked.world);
                }}
                onContextMenu={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    const picked = hit(event);
                    if (picked) scene.onConnectionContextMenu(event, picked.target.edge.connection.id);
                }}
            />
            {hoverEdge && !scene.isNodeDragging ? interactiveEdge(scene, hoverEdge, null, true) : null}
        </>
    );
}

export function CanvasEdgeInteractionLayer(props: Scene) {
    // 命中层还有一层逆缩放。直接以世界宽高设置 CSS 尺寸会在低倍率放大合成范围。
    // 等比调整 CSS 尺寸和 viewBox，保留世界坐标、屏幕描边与溢出区域的命中。
    const { connectionLayerBounds, viewportScale } = props;
    const bounds = useMemo(() => {
        if (!screenSpaceHit || viewportScale >= 1) return connectionLayerBounds;
        const { left, top, width, height } = connectionLayerBounds;
        return { left, top, width: Math.ceil(width * viewportScale), height: Math.ceil(height * viewportScale) };
    }, [connectionLayerBounds, viewportScale]);
    const svg = useConnectionViewport(bounds, viewportScale);
    const [pending, setPending] = useState<PendingCut | null>(null);
    const { displayConnections, selectedConnectionId, selectedConnectionIds, relatedConnectionIds, referencePickStates, scriptScrollTopById, batchScrollById } = props;
    const large = !referencePickStates && displayConnections.length >= BATCH_SIZE && screenSpaceHit;
    const probe = useRef<SVGPathElement>(null);
    const context = large && typeof DOMPoint !== "undefined" && typeof SVGGeometryElement !== "undefined" && typeof SVGGeometryElement.prototype.isPointInStroke === "function" ? probe : null;
    useLayoutEffect(() => {
        if (pending && pending.id !== selectedConnectionId && !selectedConnectionIds?.has(pending.id)) setPending(null);
    }, [pending, selectedConnectionId, selectedConnectionIds]);
    const onPick = (event: Click, { edge, path }: CanvasEdgeTarget, world: Position) => {
        const id = edge.connection.id;
        setPending(isCanvasConnectionTouch(event.nativeEvent) ? null : { id, point: nearestPointOnCubicBezier(connectionCurve(path), world) });
        props.onConnectionSelect(id, event);
    };

    const groups = useMemo(() => {
        if (!context) return null;
        const entries: (CanvasEdgeTarget[] | Edge)[] = [];
        let batch: CanvasEdgeTarget[] = [];
        let count = 0;
        for (const edge of displayConnections) {
            const { connection, from, to } = edge;
            if (selectedConnectionId === connection.id || selectedConnectionIds?.has(connection.id) || relatedConnectionIds.has(connection.id) || connection.fromHandleId || connection.toHandleId) {
                batch = [];
                entries.push(edge);
                continue;
            }
            const path = canvasConnectionPath(connection, from, to, scriptScrollTopById[from.id], scriptScrollTopById[to.id], batchScrollById?.[from.id], batchScrollById?.[to.id]);
            if (!path.pathD) continue;
            if (batch.length === BATCH_SIZE) batch = [];
            if (!batch.length) entries.push(batch);
            batch.push({ edge, path });
            count++;
        }
        return { entries, count };
    }, [context, displayConnections, selectedConnectionId, selectedConnectionIds, relatedConnectionIds, scriptScrollTopById, batchScrollById]);

    let children: ReactNode = null;
    if (!referencePickStates) {
        children =
            groups && context
                ? groups.entries.map((item) => (Array.isArray(item) ? <HitBatch key={"batch:" + item[0].edge.connection.id} targets={item} scene={props} context={context} onPick={onPick} /> : interactiveEdge(props, item, pending)))
                : displayConnections.map((edge) => interactiveEdge(props, edge, pending));
    }
    return (
        <svg
            ref={svg}
            data-static-edges={groups?.count}
            className="absolute overflow-visible origin-top-left"
            preserveAspectRatio="none"
            style={{
                left: bounds.left,
                top: bounds.top,
                width: bounds.width,
                height: bounds.height,
                pointerEvents: "none",
                zIndex: 0,
                visibility: props.isNodeDragging ? "hidden" : undefined,
            }}
        >
            {context && <path ref={probe} stroke="transparent" strokeWidth={2 * CANVAS_CONNECTION_HIT_WIDTH} fill="none" vectorEffect="non-scaling-stroke" pointerEvents="none" />}
            {children}
        </svg>
    );
}
