import { useLayoutEffect, useRef, type PointerEvent } from "react";
import type { CanvasNodeData, Position } from "@/types/canvas";
import { FRAME_HEADER_HEIGHT, FRAME_PADDING, isFrameNode } from "@/lib/canvas/canvas-frame";
import { setCanvasGestureActive } from "@/lib/canvas/canvas-live-viewport";
import type { CanvasSpatialBounds } from "@/lib/canvas/canvas-spatial-index";
import { getNodeResizeMinSize, shouldKeepAspectRatio } from "@/lib/canvas/node-registry";
import { solveNodeResize, type NodeResizeCorner } from "@/lib/canvas/node-resize-geometry";
import { useCanvasNodeResizeMotion } from "./canvas-node-resize-motion";

type ResizeCallback = (id: string, width: number, height: number, position?: Position) => void;

function frameMinimum(node: CanvasNodeData, corner: NodeResizeCorner, children?: CanvasSpatialBounds | null) {
    if (!children) return { width: 360, height: 240 };
    // 对角保持固定，最小尺寸还需包含子节点、标题栏和内边距。
    const width = corner.endsWith("left") ? node.position.x + node.width - children.left : children.right - node.position.x;
    const height = corner.startsWith("top") ? node.position.y + node.height - children.top + FRAME_HEADER_HEIGHT : children.bottom - node.position.y;
    return { width: Math.max(360, width + FRAME_PADDING), height: Math.max(240, height + FRAME_PADDING) };
}

export function useCanvasNodeResize(node: CanvasNodeData, scale: number, minimumHeight: number | null, onResize: ResizeCallback, readOnly = false, childBounds?: CanvasSpatialBounds | null) {
    const motion = useCanvasNodeResizeMotion();
    const dispose = useRef<(() => void) | null>(null);
    const latest = useRef(onResize);
    latest.current = onResize;
    const disabled = readOnly || Boolean(node.metadata?.locked);
    // 外部重排、锁定或卸载后，旧指针不能再覆盖最新几何。
    useLayoutEffect(() => () => dispose.current?.(), [node.id, node.position.x, node.position.y, node.width, node.height, disabled, scale, motion]);

    return (event: PointerEvent<HTMLElement>, corner: NodeResizeCorner) => {
        event.stopPropagation();
        if (disabled || dispose.current || event.isPrimary === false || event.button !== 0 || !(scale > 0) || !Number.isFinite(scale)) return;
        event.preventDefault();
        const target: HTMLElement = event.currentTarget;
        const container = target.closest<HTMLDivElement>("[data-canvas-viewport]");
        if (container?.dataset.canvasNodeResizing || container?.dataset.canvasNodeDragging) return;
        const pointer = event.pointerId;
        const origin = { x: event.clientX, y: event.clientY };
        let point = origin;
        let frame: number | null = null;
        const minimum = isFrameNode(node) ? frameMinimum(node, corner, childBounds) : getNodeResizeMinSize(node);
        const snapshot = {
            position: { ...node.position },
            width: node.width,
            height: node.height,
            corner,
            minimumWidth: minimum.width,
            minimumHeight: minimumHeight ?? minimum.height,
            ratio: shouldKeepAspectRatio(node) ? (node.metadata?.naturalWidth || node.width) / (node.metadata?.naturalHeight || node.height || 1) : undefined,
        };
        const listeners = new AbortController();
        const stop = () => {
            listeners.abort();
            if (frame !== null) cancelAnimationFrame(frame);
            motion?.preview(node.id, null);
            setCanvasGestureActive(container, "canvasNodeResizing", false);
            if (target.hasPointerCapture(pointer)) target.releasePointerCapture(pointer);
            dispose.current = null;
        };
        const sizeAt = (x: number, y: number) => (x === origin.x && y === origin.y ? { position: node.position, width: node.width, height: node.height } : solveNodeResize(snapshot, { x: (x - origin.x) / scale, y: (y - origin.y) / scale }));
        const move = (next: globalThis.PointerEvent) => {
            if (next.pointerId !== pointer || (point.x === next.clientX && point.y === next.clientY)) return;
            point = { x: next.clientX, y: next.clientY };
            if (frame !== null) return;
            frame = requestAnimationFrame(() => {
                frame = null;
                motion?.preview(node.id, sizeAt(point.x, point.y));
            });
        };
        target.setPointerCapture(pointer);
        setCanvasGestureActive(container, "canvasNodeResizing", true);
        target.addEventListener("pointermove", move, { signal: listeners.signal });
        target.addEventListener(
            "pointerup",
            (next) => {
                if (next.pointerId !== pointer) return;
                try {
                    const size = sizeAt(next.clientX, next.clientY);
                    if (size.width !== node.width || size.height !== node.height || size.position.x !== node.position.x || size.position.y !== node.position.y) {
                        latest.current(node.id, size.width, size.height, size.position);
                    }
                } finally {
                    stop();
                }
            },
            { signal: listeners.signal },
        );
        target.addEventListener(
            "pointercancel",
            (next) => {
                if (next.pointerId === pointer) stop();
            },
            { signal: listeners.signal },
        );
        target.addEventListener(
            "lostpointercapture",
            (next) => {
                if (next.pointerId === pointer) stop();
            },
            { signal: listeners.signal },
        );
        window.addEventListener("blur", stop, { signal: listeners.signal });
        window.addEventListener(
            "pointerdown",
            (next) => {
                if (next.pointerType === "touch" && next.pointerId !== pointer) stop();
            },
            { capture: true, signal: listeners.signal },
        );
        window.addEventListener(
            "keydown",
            (next) => {
                if (next.key !== "Escape" || next.isComposing) return;
                next.preventDefault();
                stop();
            },
            { capture: true, signal: listeners.signal },
        );
        document.addEventListener(
            "visibilitychange",
            () => {
                if (document.hidden) stop();
            },
            { signal: listeners.signal },
        );
        dispose.current = stop;
    };
}
