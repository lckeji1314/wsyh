import { useLayoutEffect, useRef } from "react";

import { subscribeCanvasGraphicsViewportPreview } from "@/lib/canvas/canvas-live-viewport";
import { registerStaticCanvasScene } from "@/lib/canvas/canvas-scene-hit-test";
import type { CanvasSpatialIndex } from "@/lib/canvas/canvas-spatial-index";
import { CanvasNodeType, type ViewportTransform } from "@/types/canvas";
import type { CanvasProjectWorldLayersProps } from "./canvas-project-world-layers";

type Props = Pick<CanvasProjectWorldLayersProps, "containerRef" | "nodeById" | "zoomOutViewport" | "viewportScale" | "renderViewBounds" | "onNodeMouseDown" | "onNodeHoverStart" | "onNodeContextMenu" | "onViewImage"> & {
    ids: ReadonlySet<string>;
    index: CanvasSpatialIndex<string>;
};

/** 总览位图下的命中只保留一份，背板、活动卡片和复杂控件继续使用原来的 DOM。 */
export function CanvasStaticHitLayer({ containerRef, nodeById, zoomOutViewport, viewportScale: scale, renderViewBounds: view, ids, index, onNodeMouseDown, onNodeHoverStart, onNodeContextMenu, onViewImage }: Props) {
    const markerRef = useRef<HTMLSpanElement>(null);
    // 扩窗时新挂载的总览使用同帧预览相机。之后的逐帧事件比 React 扩窗快照更新，不能被旧快照覆盖。
    const camera = useRef<ViewportTransform>(zoomOutViewport ?? { x: -view.left * scale, y: -view.top * scale, k: scale });
    useLayoutEffect(() => {
        if (zoomOutViewport || containerRef.current?.dataset.canvasViewportInteracting === "true") return;
        camera.current = { x: -view.left * scale, y: -view.top * scale, k: scale };
    }, [containerRef, view, scale, zoomOutViewport]);
    useLayoutEffect(() => {
        // 子组件的 layout effect 可能先于父级绑定 ref 执行。
        const container = containerRef.current ?? markerRef.current?.closest<HTMLDivElement>("[data-canvas-viewport]");
        if (!container) return;
        const stopCamera = subscribeCanvasGraphicsViewportPreview(container, (next) => {
            camera.current = next;
        });
        const stopHit = registerStaticCanvasScene(container, {
            index,
            ids,
            byId: nodeById,
            get camera() {
                return camera.current;
            },
            dispatch(event, node) {
                switch (event.type) {
                    case "mouseover":
                    case "mousemove":
                        onNodeHoverStart(node.id);
                        break;
                    case "pointerdown":
                        // 触摸使用稳定视口接住原指针。桌面由紧随其后的 mousedown 启动原选择逻辑。
                        if ("pointerType" in event && event.pointerType === "touch") onNodeMouseDown(event, node.id);
                        break;
                    case "mousedown":
                        onNodeMouseDown(event, node.id);
                        break;
                    case "contextmenu":
                        if ("pointerType" in event.nativeEvent && event.nativeEvent.pointerType === "touch") event.preventDefault();
                        else onNodeContextMenu(event, node.id);
                        break;
                    case "dblclick":
                        if (node.type === CanvasNodeType.Image) onViewImage(node);
                        break;
                }
            },
        });
        return () => {
            stopHit();
            stopCamera();
        };
    }, [containerRef, ids, index, nodeById, onNodeMouseDown, onNodeHoverStart, onNodeContextMenu, onViewImage]);
    return <span hidden ref={markerRef} data-static-canvas-nodes={ids.size} />;
}
