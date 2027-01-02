import { useLayoutEffect, useRef, type RefObject } from "react";
import { canvasConnectionPath } from "@/lib/canvas/canvas-connection-path";
import type { BatchScroll } from "@/lib/canvas/canvas-batch-references";
import { calculateCanvasPreviewTransform, shouldRebaseCanvasRaster, sameCanvasViewport } from "@/lib/canvas/canvas-leafer-viewport";
import { readCanvasMotion, subscribeCanvasEdgeSelectionPreview, subscribeCanvasGraphicsViewportPreview, subscribeCanvasNodeDragPreview, type CanvasNodeDragPreview } from "@/lib/canvas/canvas-live-viewport";
import { canvasRasterPixelRatio, canvasRenderPolicy } from "@/lib/canvas/canvas-render-motion";
import type { CanvasDisplayConnection, CanvasNodeData, ViewportTransform } from "@/types/canvas";
import { CANVAS_CONNECTION_STROKE_WIDTH } from "@/lib/canvas-theme";
import { useCanvasNodeResizeMotion } from "./canvas-node-resize-motion";

type Props = {
    containerRef: RefObject<HTMLDivElement | null>;
    viewport: ViewportTransform;
    displayConnections: CanvasDisplayConnection[];
    scriptScrollTopById: Record<string, number>;
    batchScrollById?: Record<string, BatchScroll>;
    color: string;
    previewColor: string;
    margin: number;
    opacity: number;
    movingOpacity: number;
    fallback: () => void;
};

type DrawPath = { path: Path2D; left: number; right: number; top: number; bottom: number };
type Curve = { item: CanvasDisplayConnection; geometry: DrawPath | null };
type Renderer = { update: (props: Props) => void };

/** 单一透明底图。每条曲线单独描边，交叉处沿用原有的逐笔透明度。 */
export function CanvasStaticEdgeLayer(props: Props) {
    const ref = useRef<HTMLCanvasElement>(null);
    const engine = useRef<Renderer | null>(null);
    const resize = useCanvasNodeResizeMotion();
    const { containerRef, margin, fallback } = props;

    useLayoutEffect(() => {
        const canvas = ref.current;
        const container = containerRef.current ?? canvas?.parentElement;
        const ctx = canvas?.getContext("2d");
        if (!container || !canvas || !ctx) {
            fallback();
            return;
        }

        let current: Props | undefined;
        const initial = readCanvasMotion(container as HTMLDivElement);
        let live: ViewportTransform | undefined = initial.viewport;
        let raster: ViewportTransform | undefined;
        let drag: CanvasNodeDragPreview | null = initial.drag ?? null;
        let backing: HTMLCanvasElement | undefined;
        let movingIds: ReadonlySet<string> | undefined;
        const discard = () => {
            if (backing) backing.width = backing.height = 0;
            backing = undefined;
            movingIds = undefined;
        };
        let selection: ReadonlySet<string> | null = null;
        let paths: Curve[] = [];
        let adjacency = new Map<string, Curve[]>();
        let width = 0,
            height = 0,
            dpr = 1,
            complete = false;
        const resolve = (node: CanvasNodeData) => {
            const visual = resize?.resolveNode(node) ?? node;
            if (!drag || !drag.nodeIds.has(node.id)) return visual;
            return { ...visual, position: { x: visual.position.x + drag.x, y: visual.position.y + drag.y } };
        };
        const geometry = (item: CanvasDisplayConnection, scene: Props): DrawPath | null => {
            const { from, to, connection } = item;
            const p = canvasConnectionPath(connection, resolve(from), resolve(to), scene.scriptScrollTopById[from.id] || 0, scene.scriptScrollTopById[to.id] || 0, scene.batchScrollById?.[from.id], scene.batchScrollById?.[to.id]);
            if (!p.pathD) return null;
            const path = new Path2D();
            path.moveTo(p.startX, p.startY);
            path.bezierCurveTo(p.control1X, p.control1Y, p.control2X, p.control2Y, p.endX, p.endY);
            return { path, left: Math.min(p.startX, p.control1X, p.control2X, p.endX), right: Math.max(p.startX, p.control1X, p.control2X, p.endX), top: Math.min(p.startY, p.endY), bottom: Math.max(p.startY, p.endY) };
        };
        const draw = () => {
            if (!live || !current || !width || !height) return;
            discard();
            raster = live;
            const { x, y, k } = raster;
            canvas.style.transform = "";
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            ctx.setTransform(dpr * k, 0, 0, dpr * k, dpr * (x + margin), dpr * (y + margin));
            ctx.globalAlpha = drag?.moved ? current.movingOpacity : current.opacity;
            ctx.strokeStyle = current.color;
            ctx.lineCap = "round";
            ctx.lineWidth = CANVAS_CONNECTION_STROKE_WIDTH / k;
            const left = (-x - margin + 2) / k,
                right = (width - x - margin - 2) / k,
                top = (-y - margin + 2) / k,
                bottom = (height - y - margin - 2) / k;
            complete = true;
            for (const { geometry: g } of paths) {
                if (!g) continue;
                if (g.left < left || g.right > right || g.top < top || g.bottom > bottom) complete = false;
                ctx.stroke(g.path);
            }
            if (selection?.size) {
                ctx.strokeStyle = current.previewColor;
                ctx.lineWidth = 1.5 / k;
                for (const { item, geometry } of paths) {
                    if (geometry && selection.has(item.connection.id)) ctx.stroke(geometry.path);
                }
            }
        };
        const measure = () => {
            const w = container.clientWidth + 2 * margin,
                h = container.clientHeight + 2 * margin;
            const ratio = canvasRasterPixelRatio(w, h, window.devicePixelRatio, canvasRenderPolicy(container).textureMiB);
            if (width === w && height === h && ratio === dpr) return;
            width = w;
            height = h;
            dpr = ratio;
            canvas.width = Math.ceil(w * ratio);
            canvas.height = Math.ceil(h * ratio);
            draw();
        };
        const position = (next: ViewportTransform) => {
            live = next;
            if (!raster || !current) return;
            const { x, y, ratio } = calculateCanvasPreviewTransform(next, raster);
            const exposed = Math.max(x, y, (width - 2 * margin) * (1 - ratio) - x, (height - 2 * margin) * (1 - ratio) - y) > margin * ratio;
            // 全部几何都在缓存中时，平移不会露出尚未绘制的边。
            const aligned = Math.abs(x * dpr - Math.round(x * dpr)) < 1e-5 && Math.abs(y * dpr - Math.round(y * dpr)) < 1e-5;
            if ((!complete && exposed) || shouldRebaseCanvasRaster(next, raster) || ((ratio !== 1 || !aligned) && !container.dataset.canvasViewportInteracting)) {
                draw();
                return;
            }
            canvas.style.transform = sameCanvasViewport(next, raster) ? "" : `translate3d(${x}px,${y}px,0) scale(${ratio})`;
        };
        const update = (next: Props) => {
            const prev = current;
            current = next;
            if (!live || (!container.dataset.canvasViewportInteracting && !container.dataset.canvasNodeDragging)) live = next.viewport;
            const scrollChanged = !prev || prev.scriptScrollTopById !== next.scriptScrollTopById || prev.batchScrollById !== next.batchScrollById;
            const changed =
                scrollChanged ||
                !prev ||
                (prev.displayConnections !== next.displayConnections &&
                    (paths.length !== next.displayConnections.length ||
                        paths.some(({ item }, i) => {
                            const n = next.displayConnections[i];
                            return item.connection !== n.connection || item.from !== n.from || item.to !== n.to;
                        })));
            if (changed) {
                const previous = new Map(paths.map((entry) => [entry.item.connection.id, entry]));
                adjacency = new Map();
                paths = next.displayConnections.map((item) => {
                    const before = previous.get(item.connection.id);
                    const curve = before && !scrollChanged && before.item.connection === item.connection && before.item.from === item.from && before.item.to === item.to ? before : { item, geometry: geometry(item, next) };
                    for (const id of [item.from.id, item.to.id]) {
                        const list = adjacency.get(id);
                        if (list) list.push(curve);
                        else adjacency.set(id, [curve]);
                    }
                    return curve;
                });
            }
            if (changed || prev?.color !== next.color || prev?.previewColor !== next.previewColor) draw();
            else position(live);
        };
        const refresh = (ids: Iterable<string>, previous?: CanvasNodeDragPreview | null) => {
            if (!current) return;
            const affected = new Set<Curve>();
            for (const id of ids) for (const curve of adjacency.get(id) ?? []) affected.add(curve);
            if (!affected.size && Boolean(previous?.moved) === Boolean(drag?.moved)) return;
            for (const curve of affected) curve.geometry = geometry(curve.item, current);
            // 仅在同一拖动的连续帧借用无关边快照。限制瞬态 RGBA 缓冲为 32 MiB。
            if (!drag?.moved || !live || previous === undefined || canvas.width * canvas.height > 8388608 || affected.size > paths.length / 2 || (previous && previous.nodeIds !== drag.nodeIds)) {
                draw();
                return;
            }
            if (!backing || movingIds !== drag.nodeIds || !raster || !sameCanvasViewport(live, raster)) {
                discard();
                const buffer = document.createElement("canvas");
                buffer.width = canvas.width;
                buffer.height = canvas.height;
                const still = buffer.getContext("2d");
                if (!still) {
                    draw();
                    return;
                }
                raster = live;
                complete = false;
                canvas.style.transform = "";
                still.setTransform(dpr * live.k, 0, 0, dpr * live.k, dpr * (live.x + margin), dpr * (live.y + margin));
                still.lineWidth = CANVAS_CONNECTION_STROKE_WIDTH / live.k;
                still.lineCap = "round";
                still.strokeStyle = current.color;
                still.globalAlpha = current.movingOpacity;
                for (const curve of paths) if (!affected.has(curve) && curve.geometry) still.stroke(curve.geometry.path);
                backing = buffer;
                movingIds = drag.nodeIds;
            }
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.globalAlpha = 1;
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(backing, 0, 0);
            ctx.setTransform(dpr * live.k, 0, 0, dpr * live.k, dpr * (live.x + margin), dpr * (live.y + margin));
            ctx.lineWidth = CANVAS_CONNECTION_STROKE_WIDTH / live.k;
            ctx.strokeStyle = current.color;
            ctx.globalAlpha = current.movingOpacity;
            for (const curve of affected) if (curve.geometry) ctx.stroke(curve.geometry.path);
        };
        engine.current = { update };
        const stopPreview = subscribeCanvasGraphicsViewportPreview(container as HTMLDivElement, position);
        const stopSelection = subscribeCanvasEdgeSelectionPreview(container as HTMLDivElement, (ids) => {
            const redraw = selection?.size || ids?.size;
            selection = ids;
            if (redraw) draw();
        });
        const stopDrag = subscribeCanvasNodeDragPreview(container as HTMLDivElement, (next) => {
            const previous = drag;
            drag = next;
            refresh(previous && previous.nodeIds !== next?.nodeIds ? new Set([...previous.nodeIds, ...(next?.nodeIds ?? [])]) : (next?.nodeIds ?? []), previous);
        });
        const stopResize = resize?.subscribe((id) => {
            if (adjacency.has(id)) refresh([id]);
        });
        const observer = new ResizeObserver(measure);
        observer.observe(container);
        window.addEventListener("resize", measure);
        canvas.addEventListener("contextlost", fallback);
        measure();
        return () => {
            discard();
            engine.current = null;
            stopPreview();
            stopSelection();
            stopDrag();
            stopResize?.();
            observer.disconnect();
            window.removeEventListener("resize", measure);
            canvas.removeEventListener("contextlost", fallback);
            canvas.width = canvas.height = 0;
        };
    }, [containerRef, resize, margin, fallback]);
    useLayoutEffect(() => engine.current?.update(props), [props]);
    return (
        <canvas
            aria-hidden
            ref={ref}
            data-canvas-edge-raster={props.displayConnections.length}
            className="pointer-events-none absolute z-0"
            style={{ left: -margin, top: -margin, width: `calc(100% + ${2 * margin}px)`, height: `calc(100% + ${2 * margin}px)`, transformOrigin: `${margin}px ${margin}px` }}
        />
    );
}
