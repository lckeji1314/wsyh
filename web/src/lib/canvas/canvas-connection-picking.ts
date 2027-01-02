import { CANVAS_CONNECTION_HIT_WIDTH, connectionCurve, cubicPointAt, distanceToCanvasConnection } from "./canvas-connection-geometry";
import type { RefObject } from "react";
import type { CanvasConnectionPath } from "./canvas-connection-path";
import type { CanvasDisplayConnection, Position } from "@/types/canvas";

export type CanvasEdgeTarget = { edge: CanvasDisplayConnection; path: CanvasConnectionPath };
type CanvasEdgeHit = { target: CanvasEdgeTarget; world: Position; scale: number };
type BatchPicker = (x: number, y: number) => CanvasEdgeHit | null;

// SVG 原生描边已经筛到一个小批次，只有真实指针到达时才构造该批次的精确描边。
const pickers = new WeakMap<Element, BatchPicker>();

export function registerCanvasEdgeBatch(element: SVGPathElement, targets: CanvasEdgeTarget[], probe: RefObject<SVGPathElement | null>) {
    const pick: BatchPicker = (x, y) => {
        const matrix = element.getScreenCTM();
        const test = probe.current;
        if (!matrix || !test) return null;
        const scale = Math.hypot(matrix.a, matrix.b);
        if (!Number.isFinite(scale) || scale <= 0) return null;
        const world = new DOMPoint(x, y).matrixTransform(matrix.inverse());
        const radius = CANVAS_CONNECTION_HIT_WIDTH / scale;
        // 透明命中线沿用原 SVG 的 butt 端帽，和可见圆头线分开处理。
        // SVG 的非缩放描边和 Canvas2D 在小倍率时的边缘舍入不同，复用同一 SVG 里的原生探测路径。

        const misses: CanvasEdgeTarget[] = [];
        for (let i = targets.length - 1; i >= 0; i--) {
            const target = targets[i];
            const p = target.path;
            if (
                world.y < Math.min(p.startY, p.endY) - radius ||
                world.y > Math.max(p.startY, p.endY) + radius ||
                world.x < Math.min(p.startX, p.endX, p.control1X, p.control2X) - radius ||
                world.x > Math.max(p.startX, p.endX, p.control1X, p.control2X) + radius
            )
                continue;
            if (test.getAttribute("d") !== p.pathD) test.setAttribute("d", p.pathD);
            if (test.isPointInStroke(world)) return { target, world, scale };
            misses.push(target);
        }
        // 仅当浏览器命中批路径但无法细分到单笔时，按距离裁决。
        let closest: CanvasEdgeTarget | undefined;
        let best = Infinity;
        for (const target of misses) {
            const distance = distanceToCanvasConnection(target.path, world, scale);
            if (distance < best) {
                best = distance;
                closest = target;
            }
        }
        return closest ? { target: closest, world, scale } : null;
    };
    pickers.set(element, pick);
    return () => {
        pickers.delete(element);
    };
}

export function pickCanvasEdgeAt(element: Element, clientX: number, clientY: number) {
    return pickers.get(element)?.(clientX, clientY) ?? null;
}

// 端口热区短按要用单条曲线的实际宽度。短边的控制点可能越界，取 x(t) 的两个极值一起比较。
function edgeWidth(p: CanvasConnectionPath) {
    const offset = p.control1X - p.startX;
    const width = p.endX - p.startX;
    if (Math.abs(width) >= Math.abs(offset)) return Math.abs(width);
    const curve = connectionCurve(p);
    const t = (1 - Math.sqrt(1 - (2 * offset) / (3 * offset - width))) / 2;
    const x1 = cubicPointAt(curve, t).x;
    const x2 = cubicPointAt(curve, 1 - t).x;
    return Math.max(p.startX, p.endX, x1, x2) - Math.min(p.startX, p.endX, x1, x2);
}

export function connectionUnderRail(element: Element | undefined, clientX: number, clientY: number) {
    if (!element) return;
    const id = element.getAttribute("data-connection-id");
    if (id) return { id, width: element.getBoundingClientRect().width };
    const hit = pickCanvasEdgeAt(element, clientX, clientY);
    if (hit) return { id: hit.target.edge.connection.id, width: edgeWidth(hit.target.path) * hit.scale };
}
