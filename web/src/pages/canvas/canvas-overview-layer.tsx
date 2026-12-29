import { memo, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type RefObject } from "react";
import { CanvasImageDistanceContext, useNodeResourceUrl } from "@/components/canvas/canvas-node-media-content";
import { canvasThemes } from "@/lib/canvas-theme";
import { isFrameNode } from "@/lib/canvas/canvas-frame";
import { subscribeCanvasGraphicsViewportPreview } from "@/lib/canvas/canvas-live-viewport";
import { canvasNodeRenderPadding } from "@/lib/canvas/canvas-render-budget";
import { buildCanvasSpatialIndex, canvasNodeBounds, type CanvasSpatialBounds } from "@/lib/canvas/canvas-spatial-index";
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
        const sizes = nodes.filter((node) => !isFrameNode(node)).map((node) => Math.max(node.width, node.height));
        if (sizes.length < (previous.current ? 36 : 60)) return false;
        sizes.sort((a, b) => a - b);
        return sizes[Math.floor(sizes.length / 2)] * scale < (previous.current ? 172 : 140);
    }, [count, nodes, scale, unavailable]);
    useLayoutEffect(() => {
        previous.current = active;
    }, [active]);
    const eligible = useMemo(() => {
        // 刚进入视野的图文无需先挂载编辑卡片。临时预览不改变总览进出阈值，
        // 重叠判断仍覆盖全部可见节点，保证与已挂载卡片的堆叠顺序。
        if (!failed || count < MIN_PROJECT_SIZE || (!active && !incomingIds)) return EMPTY;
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
        return ids;
    }, [active, count, failed, incomingIds, nodes]);
    return { eligible, disable };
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
    containerRef,
    scale,
    view,
    initialViewport,
    fallback,
}: {
    nodes: CanvasNodeData[];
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
    const requestDraw = useRef<(() => void) | null>(null);
    const publish = useCallback<Publish>((node, image) => {
        if (image) images.current.set(node.id, { source: node, image });
        else images.current.delete(node.id);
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
        if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
        if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
        const live = container.dataset.canvasViewportInteracting === "true" ? (preview.current ?? initialViewport) : null;
        let zoom = live?.k ?? scale;
        let left = live ? (-live.x - padding) / zoom : view.left - padding / zoom;
        let top = live ? (-live.y - padding) / zoom : view.top - padding / zoom;
        let frame = 0;
        const draw = () => {
            frame = 0;
            canvas.style.left = `${left}px`;
            canvas.style.top = `${top}px`;
            canvas.style.width = `${w / zoom}px`;
            canvas.style.height = `${h / zoom}px`;
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            ctx.clearRect(0, 0, w, h);
            ctx.textBaseline = "middle";
            for (const node of nodes) {
                const x = (node.position.x - left) * zoom;
                const y = (node.position.y - top) * zoom;
                const nw = node.width * zoom;
                const nh = node.height * zoom;
                if (x >= w || y >= h || x + nw <= 0 || y + nh <= 0) continue;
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
            }
        };
        requestDraw.current = () => {
            if (!frame) frame = requestAnimationFrame(draw);
        };
        draw();
        // 世界层自身负责平移缩放。只在镜头即将越出位图时重新栅格化。
        const stop = subscribeCanvasGraphicsViewportPreview(container, ({ x, y, k }) => {
            preview.current = { x, y, k };
            if (-x / k >= left && -y / k >= top && (width - x) / k <= left + w / zoom && (height - y) / k <= top + h / zoom) return;
            left = (-x - padding) / k;
            top = (-y - padding) / k;
            zoom = k;
            requestDraw.current?.();
        });
        return () => {
            stop();
            if (frame) cancelAnimationFrame(frame);
            requestDraw.current = null;
        };
    }, [containerRef, fallback, initialViewport, nodes, scale, theme, view]);
    return (
        <>
            <canvas aria-hidden data-canvas-overview ref={ref} className="pointer-events-none absolute z-[var(--z-node)]" />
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
