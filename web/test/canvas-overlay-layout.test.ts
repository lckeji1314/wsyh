import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import {
    avoidCanvasNodePanels,
    canvasNodePanelBounds,
    canvasOverlayBounds,
    canvasToolbarLayoutLevel,
    observeCanvasOverlayBounds,
    placeCanvasNodePanel,
    subscribeCanvasNodePanelBounds,
    updateCanvasNodePanelBounds,
} from "@/lib/canvas/canvas-overlay-layout";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

const image: CanvasNodeData = { id: "image", title: "Image", type: CanvasNodeType.Image, position: { x: 20, y: 500 }, width: 180, height: 160 };

describe("canvas floating overlay layout", () => {
    test("late composer layout moves the toolbar above its measured 1366px viewport bounds", () => {
        const bounds = canvasOverlayBounds({ width: 1366, height: 768 }, { left: 76, top: 64, bottom: 704 });
        const panel = { left: 247.514, top: 349.538, right: 927.514, bottom: 587.538 };
        const position = avoidCanvasNodePanels({ left: 587.514, top: 567.538 }, { width: 918, height: 44 }, bounds, [panel]);
        expect(position.top).toBeCloseTo(341.538);
        expect(position.top).toBeLessThan(panel.top);
        expect(position.top - 44).toBeGreaterThanOrEqual(bounds.top);
    });

    test("panel resize and removal notify subscribers without repeated identical layouts", () => {
        const container = new EventTarget() as HTMLElement;
        const panel = {} as HTMLElement;
        const anchor = { left: 587.514, top: 567.538 };
        const safeArea = canvasOverlayBounds({ width: 1366, height: 768 }, { left: 76, top: 64, bottom: 704 });
        let calls = 0;
        let toolbar = anchor;
        const unsubscribe = subscribeCanvasNodePanelBounds(container, () => {
            calls++;
            toolbar = avoidCanvasNodePanels(anchor, { width: 918, height: 44 }, safeArea, canvasNodePanelBounds(container));
        });
        const first = { left: 247.514, top: 397.538, right: 927.514, bottom: 587.538 };
        updateCanvasNodePanelBounds(container, panel, first);
        updateCanvasNodePanelBounds(container, panel, { ...first });
        expect(calls).toBe(1);
        expect(toolbar.top).toBeCloseTo(389.538);
        updateCanvasNodePanelBounds(container, panel, { ...first, top: 349.538 });
        expect(calls).toBe(2);
        expect(toolbar.top).toBeCloseTo(341.538);
        updateCanvasNodePanelBounds(container, panel, null);
        expect(calls).toBe(3);
        expect(toolbar).toEqual(anchor);
        expect(canvasNodePanelBounds(container)).toEqual([]);
        unsubscribe();
        updateCanvasNodePanelBounds(container, panel, first);
        expect(calls).toBe(3);
        updateCanvasNodePanelBounds(container, panel, null);
    });

    test("bottom-edge image editor stays fixed below the node and may overflow the viewport", () => {
        const bounds = canvasOverlayBounds({ width: 1024, height: 720 }, { left: 76, top: 64, bottom: 626 });
        const position = placeCanvasNodePanel(image, { x: 0, y: 0, k: 1 }, bounds, { width: 680, height: 238 });
        expect(position).toEqual({ left: -230, top: 670, placement: "below" });
    });

    test("oversized editor stays anchored below the node in a narrow short viewport", () => {
        const bounds = canvasOverlayBounds({ width: 320, height: 320 }, { left: 76, top: 64, bottom: 244 });
        const position = placeCanvasNodePanel(image, { x: -200, y: 100, k: 2 }, bounds, { width: 680, height: 540 });
        expect(position.left).toBe(-320);
        expect(position.top).toBe(1430);
        expect(bounds.right - bounds.left).toBe(232);
        expect(bounds.bottom - bounds.top).toBe(180);
    });

    test("roomy viewport keeps the below-node anchor and follows live drag and zoom", () => {
        const bounds = canvasOverlayBounds({ width: 1920, height: 1080 });
        const source = { ...image, position: { x: 400, y: 100 } };
        const position = placeCanvasNodePanel(source, { x: 40, y: 20, k: 1.5 }, bounds, { width: 680, height: 238 }, { x: 20, y: 10 });
        expect(position).toEqual({ left: 465, top: 435, placement: "below" });
    });

    test("toolbar folds against actual available width and unfolds only when measured content fits", () => {
        expect(canvasToolbarLayoutLevel(936, [918, 0, 0], 0)).toBe(0);
        expect(canvasToolbarLayoutLevel(840, [918, 0, 0], 0)).toBe(1);
        expect(canvasToolbarLayoutLevel(450, [918, 520, 0], 1)).toBe(2);
        expect(canvasToolbarLayoutLevel(232, [918, 520, 180], 2)).toBe(2);
        expect(canvasToolbarLayoutLevel(600, [918, 520, 180], 2)).toBe(1);
        expect(canvasToolbarLayoutLevel(936, [918, 520, 180], 1)).toBe(0);
    });

    test("observeCanvasOverlayBounds ignores full-screen transparent wrappers and measures real floating islands", () => {
        const dom = new Window({ url: "http://localhost/" });
        const prevWindow = globalThis.window;
        const prevResizeObserver = globalThis.ResizeObserver;
        const prevMutationObserver = globalThis.MutationObserver;
        Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: dom });
        Object.defineProperty(globalThis, "ResizeObserver", {
            configurable: true,
            writable: true,
            value: class {
                observe() {}
                disconnect() {}
            },
        });
        Object.defineProperty(globalThis, "MutationObserver", { configurable: true, writable: true, value: dom.MutationObserver });
        try {
            dom.document.body.innerHTML = `
                <main>
                    <div class="canvas-workspace-shell">
                        <nav class="canvas-workspace-rail"></nav>
                    </div>
                    <header class="canvas-topbar">
                        <div class="canvas-project-title-slot"></div>
                        <div class="canvas-topbar-view-switch"></div>
                    </header>
                    <div data-container></div>
                    <div class="canvas-floating-dock"></div>
                </main>
            `;
            const rect = (left: number, top: number, width: number, height: number) => new dom.DOMRect(left, top, width, height);
            const container = dom.document.querySelector<HTMLElement>("[data-container]")!;
            container.getBoundingClientRect = () => rect(0, 0, 1440, 900);
            dom.document.querySelector<HTMLElement>(".canvas-workspace-shell")!.getBoundingClientRect = () => rect(0, 0, 1440, 900);
            dom.document.querySelector<HTMLElement>(".canvas-workspace-rail")!.getBoundingClientRect = () => rect(12, 220, 56, 460);
            dom.document.querySelector<HTMLElement>(".canvas-topbar")!.getBoundingClientRect = () => rect(0, 10, 1440, 38);
            dom.document.querySelector<HTMLElement>(".canvas-project-title-slot")!.getBoundingClientRect = () => rect(12, 10, 280, 38);
            dom.document.querySelector<HTMLElement>(".canvas-topbar-view-switch")!.getBoundingClientRect = () => rect(660, 10, 120, 38);
            dom.document.querySelector<HTMLElement>(".canvas-floating-dock")!.getBoundingClientRect = () => rect(540, 848, 360, 40);
            let measured = canvasOverlayBounds({ width: 1440, height: 900 });
            const stop = observeCanvasOverlayBounds(container, (bounds) => {
                measured = bounds;
            });
            stop();
            expect(measured).toEqual({ left: 80, top: 60, right: 1428, bottom: 836 });
        } finally {
            Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: prevWindow });
            Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, writable: true, value: prevResizeObserver });
            Object.defineProperty(globalThis, "MutationObserver", { configurable: true, writable: true, value: prevMutationObserver });
            dom.happyDOM.abort();
        }
    });
});
