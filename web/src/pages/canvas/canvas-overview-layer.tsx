import { memo, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type RefObject } from "react";
import { CanvasImageDistanceContext, useNodeResourceUrl } from "@/components/canvas/canvas-node-media-content";
import { canvasThemes } from "@/lib/canvas-theme";
import { isFrameNode } from "@/lib/canvas/canvas-frame";
import { subscribeCanvasGraphicsViewportPreview } from "@/lib/canvas/canvas-live-viewport";
import { overviewScene, overviewCovers, overviewDamage, repaintOverview, type OverviewRaster } from "@/lib/canvas/canvas-overview-cache";
import { canvasNodeRenderPadding } from "@/lib/canvas/canvas-render-budget";
import { buildCanvasSpatialIndex, canvasNodeBounds, type CanvasSpatialBounds, type CanvasSpatialIndex } from "@/lib/canvas/canvas-spatial-index";
import { prepareCanvasImage } from "@/services/canvas-image-loader";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";
import { CanvasNodeType, type CanvasNodeData, type ViewportTransform } from "@/types/canvas";

const EMPTY = new Set<string>();
const MIN_PROJECT_SIZE = 100;

/** 仅把无重叠、无特殊状态的远景图文放到共享位图。复杂卡片与它相交时整对留在原绘制顺序内。 */
export function useCanvasOverview(nodes: CanvasNodeData[], count: number, scale: number, incomingIds?: ReadonlySet<string>) {
    // 一张失效的缩略图只让该节点回退。只有画布上下文不可用时才回退整个图层。
    const [failed, setFailed] = useState<Set<string> | null>(EMPTY);
    const disable = useCallback((id?: string) => {
        setFailed((current) => (current && id ? new Set(current).add(id) : null));
    }, []);
    const unavailable = failed === null;
    const previous = useRef(false);
    const active = useMemo(() => {
        if (unavailable || count < MIN_PROJECT_SIZE || scale > 0.5) return false;
        // 上中位数小于阈值等价于过半节点达标，无需在扩窗时排序。
        const threshold = previous.current ? 172 : 140;
        let total = 0;
        let small = 0;
        for (const node of nodes) {
            if (isFrameNode(node)) continue;
            total++;
            if (Math.max(node.width, node.height) * scale < threshold) small++;
        }
        return total >= (previous.current ? 36 : 60) && small > total / 2;
    }, [count, nodes, scale, unavailable]);
    useLayoutEffect(() => {
        previous.current = active;
    }, [active]);
    const { eligible, overviewIndex } = useMemo(() => {
        // 刚进入视野的图文无需先挂载编辑卡片。临时预览不改变总览进出阈值，
        // 重叠判断仍覆盖全部可见节点，保证与已挂载卡片的堆叠顺序。
        if (!failed || count < MIN_PROJECT_SIZE || (!active && !incomingIds)) return { eligible: EMPTY, overviewIndex: null };
        const regular = nodes.filter((node) => !isFrameNode(node));
        const index = buildCanvasSpatialIndex(regular.map((node) => ({ id: node.id, bounds: canvasNodeBounds(node), value: node.id })));
        const ids = new Set<string>();
        for (const node of regular) {
            if (!active && !incomingIds?.has(node.id)) continue;
            const meta = node.metadata;
            if (node.type !== CanvasNodeType.Text && node.type !== CanvasNodeType.Image) continue;
            if (
                failed.has(node.id) ||
                meta?.status === "loading" ||
                meta?.status === "error" ||
                meta?.fileUpload ||
                meta?.previsSceneId ||
                (meta?.workflowKind && meta.workflowKind !== "free") ||
                meta?.batchRootId ||
                meta?.isBatchRoot ||
                meta?.imageLayer ||
                meta?.imageLayerGroup ||
                meta?.locked
            )
                continue;
            if (node.type === CanvasNodeType.Image && !meta?.content && !meta?.storageKey) continue;
            if (index.query(canvasNodeBounds(node), 2).length !== 1) continue;
            ids.add(node.id);
        }
        return { eligible: ids, overviewIndex: index };
    }, [active, count, failed, incomingIds, nodes]);
    return { eligible, overviewIndex, disable };
}

type Tile = { source: CanvasNodeData; image: HTMLImageElement };
type Publish = (node: CanvasNodeData, image?: HTMLImageElement) => void;

// 仍由原来的资源鉴权、URL 租约及有限并发解码队列提供缩略图。加载失败退回带重试功能的普通卡片。
const OverviewImage = memo(function OverviewImage({ node, publish, fallback }: { node: CanvasNodeData; publish: Publish; fallback: (id: string) => void }) {
    const distance = useContext(CanvasImageDistanceContext);
    const { url, failed } = useNodeResourceUrl(node, true, "thumbnail");
    useLayoutEffect(() => {
        if (!url) {
            if (failed) fallback(node.id);
            return;
        }
        const controller = new AbortController();
        void prepareCanvasImage(url, controller.signal, undefined, () => distance(node.id)).then(
            (image) => {
                if (!controller.signal.aborted) publish(node, image);
            },
            () => {
                if (!controller.signal.aborted) fallback(node.id);
            },
        );
        return () => {
            controller.abort();
            publish(node);
        };
    }, [distance, failed, fallback, node, publish, url]);
    return null;
});

export function CanvasOverviewLayer({
    nodes,
    overviewIndex,
    containerRef,
    scale,
    view,
    initialViewport,
    fallback,
}: {
    nodes: CanvasNodeData[];
    overviewIndex: CanvasSpatialIndex<string> | null;
    containerRef: RefObject<HTMLDivElement | null>;
    scale: number;
    view: CanvasSpatialBounds;
    initialViewport?: ViewportTransform;
    fallback: (id?: string) => void;
}) {
    const theme = canvasThemes[useActiveTheme()];
    const ref = useRef<HTMLCanvasElement>(null);
    const preview = useRef<ViewportTransform | null>(null);
    const images = useRef(new Map<string, Tile>());
    const scene = useMemo(() => overviewScene(nodes), [nodes]);
    const raster = useRef<OverviewRaster | null>(null);
    const dirty = useRef(new Set<CanvasNodeData>());
    const requestDraw = useRef<(() => void) | null>(null);
    const publish = useCallback<Publish>((node, image) => {
        if (image) images.current.set(node.id, { source: node, image });
        else images.current.delete(node.id);
        dirty.current.add(node);
        requestDraw.current?.();
    }, []);
    useLayoutEffect(() => {
        const canvas = ref.current;
        // 父视口与总览同批挂载时，子层布局钩子先执行，父 ref 尚未绑定。
        const container = containerRef.current ?? canvas?.closest<HTMLDivElement>("[data-canvas-viewport]");
        const ctx = canvas?.getContext("2d");
        if (!canvas || !container || !ctx || typeof ctx.roundRect !== "function") {
            fallback();
            return;
        }
        const padding = canvasNodeRenderPadding(false);
        const width = (view.right - view.left) * scale;
        const height = (view.bottom - view.top) * scale;
        const w = Math.ceil(width + 2 * padding);
        const h = Math.ceil(height + 2 * padding);
        const dpr = Math.min(window.devicePixelRatio || 1, 1.5, 4096 / Math.max(w, h));
        const pixelWidth = Math.ceil(w * dpr);
        const pixelHeight = Math.ceil(h * dpr);
        if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
            canvas.width = pixelWidth;
            canvas.height = pixelHeight;
            raster.current = null;
        }
        let frame = 0;
        const draw = () => {
            frame = 0;
            const live = container.dataset.canvasViewportInteracting === "true" ? (preview.current ?? initialViewport) : null;
            const current = live ?? { x: -view.left * scale, y: -view.top * scale, k: scale };
            const before = raster.current;
            const covered = before && (overviewCovers(before, scene.bounds) || overviewCovers(before, { left: -current.x / current.k, top: -current.y / current.k, right: (width - current.x) / current.k, bottom: (height - current.y) / current.k }));
            // 缩放过程中图片到达时继续补在已有位图，避免每次加载都重采整面。
            const zoom = live && covered && before ? before.zoom : current.k;
            let left = (-current.x - padding) / zoom;
            let top = (-current.y - padding) / zoom;
            if (before && before.zoom === zoom && before.dpr === dpr) {
                // 手势中让世界层负责小数位移，栅格只搬整数设备像素。提交后按精确位置恢复。
                const units = zoom * dpr;
                const dx = (before.left - left) * units;
                const dy = (before.top - top) * units;
                if (live || (Math.abs(dx - Math.round(dx)) < 1e-5 && Math.abs(dy - Math.round(dy)) < 1e-5)) {
                    left = covered ? before.left : before.left - Math.round(dx) / units;
                    top = covered ? before.top : before.top - Math.round(dy) / units;
                }
            }
            const next = { left, top, zoom, dpr, width: pixelWidth, height: pixelHeight, theme, scene };
            const damage = overviewDamage(before, next, dirty.current);
            if (!damage || damage.dx || damage.dy) {
                canvas.style.left = `${left}px`;
                canvas.style.top = `${top}px`;
                canvas.style.width = `${w / zoom}px`;
                canvas.style.height = `${h / zoom}px`;
            }
            repaintOverview(ctx, next, damage, overviewIndex, (node) => {
                const x = (node.position.x - left) * zoom;
                const y = (node.position.y - top) * zoom;
                const nw = node.width * zoom;
                const nh = node.height * zoom;
                if (x >= w || y >= h || x + nw <= 0 || y + nh <= 0) return;
                ctx.save();
                ctx.beginPath();
                ctx.roundRect(x, y, nw, nh, Math.min(6, nw / 8, nh / 8));
                ctx.fillStyle = theme.node.fill;
                ctx.fill();
                ctx.clip();
                const tile = images.current.get(node.id);
                if (tile?.source === node) {
                    const image = tile.image;
                    const factor = Math.min(nw / image.naturalWidth, nh / image.naturalHeight);
                    const iw = node.metadata?.freeResize ? nw : image.naturalWidth * factor;
                    const ih = node.metadata?.freeResize ? nh : image.naturalHeight * factor;
                    ctx.drawImage(image, x + (nw - iw) / 2, y + (nh - ih) / 2, iw, ih);
                } else {
                    const fontSize = Math.min(13, Math.max(9, nw / 10));
                    ctx.fillStyle = theme.node.text;
                    ctx.font = `500 ${fontSize}px sans-serif`;
                    ctx.fillText(node.title, x + 4, y + Math.min(nh / 2, fontSize));
                    const text = node.metadata?.content;
                    if (node.type === CanvasNodeType.Text && text && nh > 3 * fontSize) {
                        ctx.fillStyle = theme.node.muted;
                        ctx.fillText(text.slice(0, 80), x + 4, y + fontSize * 2.5);
                    }
                }
                ctx.restore();
            });
            dirty.current.clear();
            raster.current = next;
        };
        requestDraw.current = () => {
            if (!frame) frame = requestAnimationFrame(draw);
        };
        draw();
        // 镜头覆盖范围或所有可绘对象都还在旧位图中时，只更新外层变换。
        const stop = subscribeCanvasGraphicsViewportPreview(container, (next) => {
            preview.current = next;
            const previous = raster.current;
            if (!previous) return;
            if (container.dataset.canvasViewportInteracting !== "true") {
                // 取消操作时相机可能回到完全相同的值，React 不一定再次提交视口。
                if (scale === next.k && -view.left * scale === next.x && -view.top * scale === next.y) requestDraw.current?.();
                return;
            }
            const { x, y, k } = next;
            if (overviewCovers(previous, scene.bounds) || overviewCovers(previous, { left: -x / k, top: -y / k, right: (width - x) / k, bottom: (height - y) / k })) return;
            if (frame) cancelAnimationFrame(frame);
            draw();
        });
        return () => {
            stop();
            if (frame) cancelAnimationFrame(frame);
            requestDraw.current = null;
        };
    }, [containerRef, fallback, initialViewport, scene, overviewIndex, scale, theme, view]);
    return (
        <>
            <canvas aria-hidden data-canvas-overview data-static-count={nodes.length} ref={ref} className="pointer-events-none absolute z-[var(--z-node)]" />
            {nodes.map((node) => (node.type === CanvasNodeType.Image ? <OverviewImage key={node.id} node={node} publish={publish} fallback={fallback} /> : null))}
        </>
    );
}

// 原拖放、框选、快捷菜单和连线命中都依赖 data-node-id；总览只保留一个透明命中壳。
export const CanvasOverviewHit = memo(function CanvasOverviewHit({
    node,
    isBlank,
    isDimmed,
    onHover,
    onMouseDown,
    onContextMenu,
    onViewImage,
}: {
    node: CanvasNodeData;
    isBlank: boolean;
    isDimmed: boolean;
    onHover: (id: string) => void;
    onMouseDown: (event: ReactMouseEvent, id: string) => void;
    onContextMenu: (event: ReactMouseEvent, id: string) => void;
    onViewImage: (node: CanvasNodeData) => void;
}) {
    return (
        <div
            data-node-id={node.id}
            data-node-kind={node.type}
            data-node-lod="preview"
            data-canvas-blank={isBlank || undefined}
            data-canvas-dimmed={isDimmed || undefined}
            aria-label={node.title}
            className="node-element absolute z-[var(--z-node)] select-none"
            style={{ left: node.position.x, top: node.position.y, width: node.width, height: node.height }}
            onMouseEnter={(event) => {
                if (!event.buttons) onHover(node.id);
            }}
            onPointerDown={(event) => {
                if (event.pointerType !== "touch") return;
                onMouseDown(event, node.id);
                // 选中后透明命中壳会卸载，把它捕获的触点转给稳定的视口。
                if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.closest("[data-canvas-viewport]")?.setPointerCapture(event.pointerId);
            }}
            onMouseDown={(event) => onMouseDown(event, node.id)}
            onContextMenu={(event) => onContextMenu(event, node.id)}
            onDoubleClick={(event) => {
                if (node.type !== CanvasNodeType.Image) return;
                event.stopPropagation();
                onViewImage(node);
            }}
        />
    );
});
