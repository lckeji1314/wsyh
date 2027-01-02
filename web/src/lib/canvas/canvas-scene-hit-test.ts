import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";

import type { CanvasNodeData, ViewportTransform } from "@/types/canvas";
import type { CanvasSpatialIndex } from "./canvas-spatial-index";
import { isCanvasPopupTarget } from "./canvas-wheel-intent";

type StaticEvent = ReactMouseEvent<HTMLDivElement> | ReactPointerEvent<HTMLDivElement>;

type StaticScene = {
    camera: ViewportTransform;
    index: CanvasSpatialIndex<string>;
    ids: ReadonlySet<string>;
    byId: ReadonlyMap<string, CanvasNodeData>;
    dispatch: (event: StaticEvent, node: CanvasNodeData) => void;
};

// 一个视口只绑定当前提交的总览。跨画布切换、卸载或恢复真实节点时不沿用上一批对象。
const scenes = new WeakMap<HTMLElement, StaticScene>();

export function registerStaticCanvasScene(container: HTMLElement, scene: StaticScene) {
    scenes.set(container, scene);
    return () => {
        if (scenes.get(container) === scene) scenes.delete(container);
    };
}

function hit(container: HTMLElement, scene: StaticScene, target: Element | null, clientX: number, clientY: number) {
    if (!target || !container.contains(target) || target.closest("[data-canvas-viewport]") !== container || isCanvasPopupTarget(target)) return;
    // 普通节点、工具栏和编辑控件优先。总览图文只覆盖画布底面、较低的背板和连线。
    if (target.closest(".node-element,[data-canvas-no-zoom],[data-canvas-wheel-scroll],[data-canvas-no-drag],button,input,textarea,select,a[href],[contenteditable=true],[role=button]")) return;
    if (target !== container && !target.matches("[data-canvas-world-layer],[data-canvas-world-raster-layer]") && !target.closest(".canvas-frame-node,[data-connection-id]")) return;
    const rect = container.getBoundingClientRect();
    const { x, y, k } = scene.camera;
    const wx = (clientX - rect.left - x) / k;
    const wy = (clientY - rect.top - y) / k;
    if (!Number.isFinite(wx) || !Number.isFinite(wy)) return;
    // 现有总览索引按画面堆叠顺序建立。查询矩形只用于粗筛，矩形边界再作精确判定。
    const candidates = scene.index.query({ left: wx - 1, right: wx + 1, top: wy - 1, bottom: wy + 1 });
    for (let i = candidates.length - 1; i >= 0; i--) {
        const id = candidates[i];
        if (!scene.ids.has(id)) continue;
        const node = scene.byId.get(id);
        if (!node) continue;
        const { x: left, y: top } = node.position;
        if (wx >= left && wx < left + node.width && wy >= top && wy < top + node.height) return node;
    }
}

export function staticCanvasNodeAt(container: HTMLElement, clientX: number, clientY: number): CanvasNodeData | undefined {
    const scene = scenes.get(container);
    if (!scene || !Number.isFinite(clientX) || !Number.isFinite(clientY)) return;
    return hit(container, scene, container.ownerDocument.elementFromPoint(clientX, clientY), clientX, clientY);
}

/** 在视口的 React 捕获阶段处理原事件，避免第一次按下落入底层的框选或背板拖动。 */
export function handleStaticCanvasPointer(event: StaticEvent): boolean {
    const container = event.currentTarget;
    const scene = scenes.get(container);
    if (!scene || event.defaultPrevented || !(event.target instanceof Element)) return false;
    const hover = event.type === "mousemove" || event.type === "mouseover";
    if (hover && (event.buttons || container.dataset.canvasViewportInteracting || container.dataset.canvasNodeDragging)) return false;
    if (!hover && event.button !== 0 && event.type !== "contextmenu" && !(event.type === "pointerdown" && event.button === 2)) return false;
    const node = hit(container, scene, event.target, event.clientX, event.clientY);
    if (!node) return false;
    event.stopPropagation();
    scene.dispatch(event, node);
    return true;
}
