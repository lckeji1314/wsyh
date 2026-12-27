import { calculateNodeAlignment, createNodeAlignmentContext, type NodeAlignmentLock } from "./canvas-project-domain";
import type { CanvasSpatialBounds } from "./canvas-spatial-index";
import type { CanvasNodeData, Position } from "@/types/canvas";

export const CANVAS_DRAG_THRESHOLD = 3;
export const CANVAS_BOX_SELECT_THRESHOLD = 5;
export const CANVAS_GRID_SNAP_STEP = 12;

// 点击时的轻微抖动不触发拖动，也不构建整张画布的索引。
export function canvasDragThresholdMet(dx: number, dy: number) {
    return Math.max(Math.abs(dx), Math.abs(dy)) > CANVAS_DRAG_THRESHOLD;
}

export function canvasBoxSelectThresholdMet(dx: number, dy: number) {
    return Math.max(Math.abs(dx), Math.abs(dy)) > CANVAS_BOX_SELECT_THRESHOLD;
}

export function snapCanvasDragOffset(raw: Position, enabled: boolean, step = CANVAS_GRID_SNAP_STEP): Position {
    if (!enabled) return raw;
    return { x: Math.round(raw.x / step) * step, y: Math.round(raw.y / step) * step };
}

export function constrainCanvasDragOffset(raw: Position, bounds: CanvasSpatialBounds, parentBounds: CanvasSpatialBounds | undefined): Position {
    if (!parentBounds) return raw;
    const range = (value: number, min: number, max: number) => (max < min ? (min + max) / 2 : Math.min(max, Math.max(min, value)));
    return { x: range(raw.x, parentBounds.left - bounds.left, parentBounds.right - bounds.right), y: range(raw.y, parentBounds.top - bounds.top, parentBounds.bottom - bounds.bottom) };
}

/** 移动集合已由控制器展开。每次拖动只建一个索引，预览和松手共用同一组屏幕像素门限。 */
export function createCanvasDragSnapper(nodes: CanvasNodeData[], moving: CanvasNodeData[]) {
    const context = createNodeAlignmentContext(
        nodes,
        moving.map(({ id, position }) => ({ id, ...position })),
    );
    let lock: NodeAlignmentLock | undefined;
    let suspended = false;
    return {
        snap(raw: Position, gridEnabled: boolean, scale: number) {
            const offset = snapCanvasDragOffset(raw, gridEnabled);
            // 允许移出原背板，最终归属由落框索引确定。
            const aligned = calculateNodeAlignment(suspended ? null : context, offset, scale, lock);
            lock = aligned.lock;
            return aligned;
        },
        setGuidesSuspended(value: boolean) {
            suspended = value;
            if (value) lock = undefined;
        },
    };
}
