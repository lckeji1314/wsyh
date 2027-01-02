import { expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import type { CanvasConnection, CanvasNodeData, ViewportTransform } from "@/types/canvas";
import type { CanvasProject } from "@/stores/canvas/use-canvas-store";

const dom = new Window({ url: "http://localhost/canvas/test" });
let frameId = 0;
const frames = new Map<number, FrameRequestCallback>();
Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    navigator: dom.navigator,
    localStorage: dom.localStorage,
    CSS: dom.CSS,
    Element: dom.Element,
    HTMLElement: dom.HTMLElement,
    HTMLBodyElement: dom.HTMLBodyElement,
    HTMLHtmlElement: dom.HTMLHtmlElement,
    HTMLAnchorElement: dom.HTMLAnchorElement,
    HTMLInputElement: dom.HTMLInputElement,
    HTMLTextAreaElement: dom.HTMLTextAreaElement,
    SVGElement: dom.SVGElement,
    ShadowRoot: dom.ShadowRoot,
    Node: dom.Node,
    Event: dom.Event,
    CustomEvent: dom.CustomEvent,
    MouseEvent: dom.MouseEvent,
    ResizeObserver: dom.ResizeObserver,
    MutationObserver: dom.MutationObserver,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    requestAnimationFrame: (callback: FrameRequestCallback) => {
        frames.set(++frameId, callback);
        return frameId;
    },
    cancelAnimationFrame: (id: number) => frames.delete(id),
    IS_REACT_ACT_ENVIRONMENT: true,
});
const { act, useLayoutEffect, useRef, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
// Keep the stage, node and playback activation real; media decoding needs a browser.
mock.module("@/components/video-player", () => ({
    VideoPlayer: ({ src, title }: { src: string; title?: string }) => <video data-shared-video src={src} title={title} />,
}));
const { CanvasViewport } = await import("@/components/canvas/canvas-viewport");
const { useCanvasSelectionController } = await import("@/pages/canvas/use-canvas-selection-controller");
const { useCanvasNodeEvent } = await import("@/components/canvas/canvas-node-action-context");
const { useCanvasEdgePan } = await import("@/pages/canvas/use-canvas-edge-pan");
const { subscribeCanvasEdgeSelectionPreview, subscribeCanvasNodeDragPreview, observeCanvasGestureActive, setCanvasGestureActive, applyCanvasLiveViewport, applyCanvasNodeDragPreview, refreshCanvasNodeDragPreview } =
    await import("@/lib/canvas/canvas-live-viewport");
const { CanvasGestureRenderWindow } = await import("@/pages/canvas/canvas-gesture-render-window");
const { filterCanvasDisplayConnections } = await import("@/lib/canvas/canvas-connection-visibility");
const { buildCanvasSpatialIndex, canvasNodeBounds } = await import("@/lib/canvas/canvas-spatial-index");
const { CanvasNodeType } = await import("@/types/canvas");
const { ReadOnlyCanvasStage } = await import("@/components/canvas/read-only-canvas-stage");
const { App, ConfigProvider } = await import("antd");
const { MemoryRouter } = await import("react-router");
const noop = () => {};

test("节点事件保留入口，只调用最新提交的处理函数且卸载后失效", async () => {
    const root = createRoot(document.createElement("div"));
    const calls: string[] = [];
    const node: CanvasNodeData = { id: "n", type: CanvasNodeType.Text, title: "镜头", position: { x: 0, y: 0 }, width: 100, height: 80 };
    const handlers: Array<(node: CanvasNodeData) => void> = [];
    function Harness({ label }: { label: string }) {
        const invoke = useCanvasNodeEvent((item) => calls.push(label + item.id));
        useLayoutEffect(() => {
            handlers.push(invoke);
            invoke(node);
        });
        return null;
    }
    await act(async () => root.render(<Harness label="a" />));
    await act(async () => root.render(<Harness label="b" />));
    expect(handlers[1]).toBe(handlers[0]);
    handlers[0](node);
    await act(async () => root.unmount());
    handlers[0](node);
    expect(calls).toEqual(["an", "bn", "bn"]);
});

test("只读画布触摸拖动仅修改当前预览，取消和第二指不会留下拖动或打开信息", async () => {
    const source: CanvasNodeData = { id: "shared-touch", type: CanvasNodeType.Config, title: "只读配置", position: { x: 100, y: 100 }, width: 200, height: 160, metadata: {} };
    const project: CanvasProject = {
        id: "shared",
        title: "共享画布",
        createdAt: "2026-12-07T00:00:00Z",
        updatedAt: "2026-12-07T00:00:00Z",
        nodes: [source],
        connections: [],
        chatSessions: [],
        activeChatId: null,
        backgroundMode: "blank",
        showImageInfo: false,
        viewport: { x: 0, y: 0, k: 1 },
        previsScenes: [],
    };
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
        await act(async () =>
            root.render(
                <MemoryRouter>
                    <ConfigProvider theme={{ token: { motion: false } }}>
                        <App>
                            <ReadOnlyCanvasStage project={project} />
                        </App>
                    </ConfigProvider>
                </MemoryRouter>,
            ),
        );
        const node = host.querySelector<HTMLElement>('[data-node-id="shared-touch"]')!;
        const shell = node.querySelector<HTMLElement>(".canvas-node-shell")!;
        const captures = new Set<number>();
        shell.setPointerCapture = (id) => {
            captures.add(id);
        };
        shell.hasPointerCapture = (id) => captures.has(id);
        shell.releasePointerCapture = (id) => {
            captures.delete(id);
        };
        const pointer = (target: EventTarget, type: string, id: number, x = 110, y = 110) =>
            act(async () => {
                target.dispatchEvent(new dom.PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerType: "touch", pointerId: id, isPrimary: id === 1, clientX: x, clientY: y }) as unknown as Event);
            });
        await pointer(shell, "pointerdown", 1);
        await pointer(window, "pointermove", 2, 900, 900);
        await pointer(window, "pointerup", 2, 900, 900);
        expect(node.style.transform).toBe("translate(100px, 100px)");
        expect(captures.has(1)).toBe(true);
        await pointer(window, "pointermove", 1, 150, 170);
        await pointer(window, "pointerup", 1, 150, 170);
        expect(node.style.transform).toBe("translate(140px, 160px)");
        expect(captures.size).toBe(0);
        expect(source.position).toEqual({ x: 100, y: 100 });
        for (const cancel of ["pointercancel", "lostpointercapture", "second-touch", "blur"] as const) {
            await pointer(shell, "pointerdown", 1);
            await pointer(window, "pointermove", 1, 160, 180);
            if (cancel === "second-touch") await pointer(window, "pointerdown", 2, 200, 200);
            else if (cancel === "blur") await act(async () => window.dispatchEvent(new dom.Event("blur")));
            else await pointer(shell, cancel, 1);
            await pointer(window, "pointerup", 1, 160, 180);
            expect(node.style.transform).toBe("translate(140px, 160px)");
            expect(captures.size).toBe(0);
            expect(document.body.style.cursor).toBe("default");
            expect(document.querySelector(".canvas-node-info-modal")).toBeNull();
        }
        await pointer(shell, "pointerdown", 1);
        await pointer(window, "pointerup", 1);
        expect(document.querySelector(".canvas-node-info-modal")).not.toBeNull();
    } finally {
        await act(async () => root.unmount());
        host.remove();
        frames.clear();
    }
}, 15000);

test("只读画布点击播放真实节点并切换单个播放器，重新打开时不保留播放状态", async () => {
    const nodes: CanvasNodeData[] = ["first", "second"].map((id, index) => ({
        id,
        type: CanvasNodeType.Video,
        title: id,
        position: { x: index * 400, y: 100 },
        width: 320,
        height: 180,
        metadata: { content: `https://media.example.com/${id}.mp4`, status: "success" },
    }));
    const project: CanvasProject = {
        id: "shared-video",
        title: "共享视频",
        createdAt: "2026-12-11T00:00:00Z",
        updatedAt: "2026-12-11T00:00:00Z",
        nodes,
        connections: [],
        chatSessions: [],
        activeChatId: null,
        backgroundMode: "blank",
        showImageInfo: false,
        viewport: { x: 0, y: 0, k: 1 },
        previsScenes: [],
    };
    const original = JSON.stringify(project);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const render = (value: CanvasProject) =>
        act(async () =>
            root.render(
                <MemoryRouter>
                    <ConfigProvider theme={{ token: { motion: false } }}>
                        <App>
                            <ReadOnlyCanvasStage project={value} />
                        </App>
                    </ConfigProvider>
                </MemoryRouter>,
            ),
        );
    try {
        await render(project);
        expect(host.querySelector("[data-shared-video]")).toBeNull();
        expect(host.textContent).not.toContain("空视频节点");
        for (const node of nodes) {
            const button = host.querySelector<HTMLButtonElement>(`[aria-label="播放 ${node.title}"]`)!;
            expect(button.type).toBe("button");
            await act(async () => button.click());
            for (let attempt = 0; attempt < 30 && host.querySelector<HTMLVideoElement>("[data-shared-video]")?.getAttribute("src") !== node.metadata?.content; attempt++) {
                await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
            }
            const players = host.querySelectorAll<HTMLVideoElement>("[data-shared-video]");
            expect(players).toHaveLength(1);
            expect(players[0].getAttribute("src")).toBe(node.metadata?.content);
            expect(document.querySelector(".canvas-node-info-modal")).toBeNull();
        }
        expect(JSON.stringify(project)).toBe(original);
        await render({ ...project, id: "reopened-video" });
        expect(host.querySelector("[data-shared-video]")).toBeNull();
        expect(host.querySelectorAll('[title="播放视频"]')).toHaveLength(2);
    } finally {
        await act(async () => root.unmount());
        host.remove();
        frames.clear();
    }
}, 15000);

test.each(["普通", "隐藏", "隐藏模式下已选"])("框选只命中可见连线，松手清除旧单选不抹掉预览结果（%s）", async (mode) => {
    const nodes: CanvasNodeData[] = [100, 400].map((x) => ({ id: String(x), type: CanvasNodeType.Text, title: "镜头", position: { x, y: 100 }, width: 100, height: 80 }));
    const connection = { id: "edge", fromNodeId: "100", toNodeId: "400" };
    const initial = new Set(mode === "隐藏模式下已选" ? [connection.id] : []);
    const edges = { current: initial };
    const expected = mode === "隐藏" ? [] : ["edge"];
    const selectedNodes = { current: new Set<string>() };
    const previews: (string[] | null)[] = [];
    let writes = 0;
    function Harness() {
        const containerRef = useRef<HTMLDivElement>(null);
        const selectableConnectionsRef = useRef<CanvasConnection[]>([]);
        const controller = useCanvasSelectionController({
            containerRef,
            nodesRef: useRef(nodes),
            viewportRef: useRef({ x: 0, y: 0, k: 1 }),
            selectedNodeIdsRef: selectedNodes,
            historyPausedRef: useRef(false),
            screenToCanvas: (x, y) => ({ x, y }),
            setNodes: noop,
            setSelectedNodeIds: noop,
            setSelectedConnectionId: () => {
                edges.current = new Set();
            },
            connectionsRef: selectableConnectionsRef,
            selectedConnectionIdsRef: edges,
            setSelectedConnectionIds: () => writes++,
            cancelPendingConnectionCreate: noop,
            onCanvasSelectionStart: noop,
            onNodeInteractionStart: noop,
            onNodeClick: noop,
            onDeselect: noop,
        });
        return (
            <CanvasGestureRenderWindow
                containerRef={containerRef}
                viewport={{ x: 0, y: 0, k: 1 }}
                size={{ width: 600, height: 300 }}
                query={() => ({ nodes: [], connections: [] })}
                connections={[{ connection, from: nodes[0], to: nodes[1] }]}
                sourceConnections={[connection]}
                filterConnections={(entries) => filterCanvasDisplayConnections(entries, { enabled: mode !== "普通", selectedConnectionIds: initial })}
                selectableConnectionsRef={selectableConnectionsRef}
            >
                {() => <div ref={containerRef} data-canvas-viewport onPointerDown={controller.handleCanvasMouseDown} />}
            </CanvasGestureRenderWindow>
        );
    }
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
        await act(async () => root.render(<Harness />));
        const viewport = host.firstElementChild as HTMLDivElement;
        const stop = subscribeCanvasEdgeSelectionPreview(viewport, (ids) => previews.push(ids ? [...ids] : null));
        for (const type of ["pointerdown", "pointermove", "pointermove", "pointercancel", "pointerdown", "pointermove", "pointerup"]) {
            await act(async () => {
                const start = type === "pointerdown";
                viewport.dispatchEvent(
                    new dom.PointerEvent(type, { pointerId: 1, isPrimary: true, pointerType: "mouse", button: 0, buttons: type === "pointerup" ? 0 : 1, bubbles: true, clientX: start ? 260 : 340, clientY: start ? 110 : 170 }) as unknown as Event,
                );
                const pending = [...frames.values()];
                frames.clear();
                pending.forEach((callback) => callback(performance.now()));
            });
            if (type === "pointermove") expect(previews.at(-1)).toEqual(expected);
            if (type === "pointercancel") expect(previews.at(-1)).toBeNull();
            expect(writes).toBe(type === "pointerup" ? expected.length : 0);
            expect([...edges.current]).toEqual(type === "pointerup" ? expected : [...initial]);
        }
        expect(previews).toEqual([expected, null, expected, null]);
        if (mode !== "普通") {
            stop();
            return;
        }
        const point = (type: string, x: number, y: number, modifiers: PointerEventInit = {}) =>
            act(async () => {
                viewport.dispatchEvent(new dom.PointerEvent(type, { pointerId: 1, isPrimary: true, pointerType: "mouse", button: 0, buttons: type === "pointerup" ? 0 : 1, bubbles: true, clientX: x, clientY: y, ...modifiers }) as unknown as Event);
                const pending = [...frames.values()];
                frames.clear();
                pending.forEach((callback) => callback(performance.now()));
            });
        await point("pointerdown", 260, 110, { ctrlKey: true });
        await point("pointermove", 340, 170);
        expect(previews.at(-1)).toEqual([]);
        expect([...edges.current]).toEqual(["edge"]);
        await point("pointercancel", 340, 170);
        expect([...edges.current]).toEqual(["edge"]);
        expect(writes).toBe(1);
        await point("pointerdown", 260, 110, { altKey: true });
        await point("pointermove", 340, 170);
        await point("pointerup", 340, 170);
        expect(edges.current.size).toBe(0);
        // 松手的坐标可以先于下一帧到达。最终框到节点时，不能把上一帧的连线一同选中。
        await point("pointerdown", 260, 80);
        await point("pointermove", 340, 170);
        expect(previews.at(-1)).toEqual(["edge"]);
        await point("pointerup", 520, 220);
        expect([...selectedNodes.current]).toEqual(["400"]);
        expect(edges.current.size).toBe(0);
        stop();
    } finally {
        await act(async () => root.unmount());
        host.remove();
    }
});

test("触摸拖动只接收所属指针，第二指取消拖动且不打开编辑面板", async () => {
    const nodes: CanvasNodeData[] = [{ id: "touch", type: CanvasNodeType.Text, title: "文本", position: { x: 100, y: 100 }, width: 100, height: 80 }];
    let written = nodes;
    let opened = 0;
    function Harness() {
        const containerRef = useRef<HTMLDivElement>(null);
        const controller = useCanvasSelectionController({
            containerRef,
            nodesRef: useRef(nodes),
            viewportRef: useRef({ x: 0, y: 0, k: 1 }),
            selectedNodeIdsRef: useRef(new Set<string>()),
            historyPausedRef: useRef(false),
            screenToCanvas: (x, y) => ({ x, y }),
            setNodes: (update) => {
                written = typeof update === "function" ? update(nodes) : update;
            },
            setSelectedNodeIds: noop,
            setSelectedConnectionId: noop,
            connectionsRef: useRef([]),
            selectedConnectionIdsRef: useRef(new Set<string>()),
            setSelectedConnectionIds: noop,
            cancelPendingConnectionCreate: noop,
            onCanvasSelectionStart: noop,
            onNodeInteractionStart: noop,
            onNodeClick: () => {
                opened++;
            },
            onDeselect: noop,
        });
        return (
            <div ref={containerRef} data-canvas-viewport>
                <div data-node-id="touch" onPointerDown={(event) => controller.handleNodeMouseDown(event, "touch")} />
            </div>
        );
    }
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
        await act(async () => root.render(<Harness />));
        const node = host.querySelector<HTMLElement>("[data-node-id]")!;
        node.setPointerCapture = noop;
        const pointer = (target: EventTarget, type: string, id: number, x: number, y: number) =>
            act(async () => {
                target.dispatchEvent(new dom.PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerType: "touch", pointerId: id, isPrimary: id === 1, clientX: x, clientY: y }) as unknown as Event);
                const pending = [...frames.values()];
                frames.clear();
                pending.forEach((callback) => callback(performance.now()));
            });
        await pointer(node, "pointerdown", 1, 110, 110);
        const initialTranslate = node.style.translate;
        await pointer(window, "pointermove", 2, 900, 900);
        expect(node.style.translate).toBe(initialTranslate);
        await pointer(window, "pointermove", 1, 150, 170);
        await pointer(window, "pointerup", 1, 150, 170);
        expect(written[0].position).toEqual({ x: 140, y: 160 });
        expect(opened).toBe(0);
        await pointer(node, "pointerdown", 1, 110, 110);
        await pointer(window, "pointerdown", 2, 200, 200);
        await pointer(window, "pointermove", 1, 700, 700);
        expect(host.querySelector<HTMLElement>("[data-canvas-viewport]")!.dataset.canvasNodeDragging).toBeUndefined();
        expect(opened).toBe(0);
    } finally {
        await act(async () => root.unmount());
        host.remove();
        frames.clear();
    }
});
// happy-dom 的 WheelEvent 未初始化 MouseEvent 坐标，显式补齐浏览器会提供的字段。
function wheelAt(point: { x: number; y: number }, deltaY: number) {
    const event = new dom.WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY });
    Object.defineProperties(event, { clientX: { value: point.x }, clientY: { value: point.y }, ctrlKey: { value: true } });
    return event;
}

test("跨吸附线时只刷新绘制预览，松手提交最后的位置并清理手势", async () => {
    const nodes: CanvasNodeData[] = [100, 400].map((left) => ({ id: `node-${left}`, type: CanvasNodeType.Text, title: "镜头", position: { x: left, y: 100 }, width: 100, height: 80, metadata: {} }));
    let commits = 0;
    let written: CanvasNodeData[] | undefined;
    const guides: Array<number | undefined> = [];
    const activity: boolean[] = [];
    function Harness() {
        const containerRef = useRef<HTMLDivElement>(null);
        const controller = useCanvasSelectionController({
            containerRef,
            nodesRef: useRef(nodes),
            viewportRef: useRef({ x: 0, y: 0, k: 1 }),
            selectedNodeIdsRef: useRef(new Set<string>()),
            historyPausedRef: useRef(false),
            screenToCanvas: (x, y) => ({ x, y }),
            setNodes: (update) => {
                written = typeof update === "function" ? update(nodes) : update;
            },
            setSelectedNodeIds: noop,
            setSelectedConnectionId: noop,
            connectionsRef: useRef([]),
            selectedConnectionIdsRef: useRef(new Set<string>()),
            setSelectedConnectionIds: noop,
            cancelPendingConnectionCreate: noop,
            onCanvasSelectionStart: noop,
            onNodeInteractionStart: noop,
            onNodeClick: noop,
            onDeselect: noop,
        });
        useLayoutEffect(() => {
            commits++;
        });
        useLayoutEffect(() => subscribeCanvasNodeDragPreview(containerRef.current!, (preview) => guides.push(preview?.guides?.vertical)), []);
        return (
            <div ref={containerRef} data-canvas-viewport>
                <div data-node-id="node-100" style={{ width: 100, height: 80 }} onMouseDown={(event) => controller.handleNodeMouseDown(event, "node-100")} />
            </div>
        );
    }
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const stop = observeCanvasGestureActive(document, (active) => activity.push(active));
    try {
        await act(async () => root.render(<Harness />));
        const node = host.querySelector<HTMLElement>("[data-node-id]")!;
        await act(async () => node.dispatchEvent(new dom.MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 140, clientY: 140 })));
        const afterDown = commits;
        await act(async () => window.dispatchEvent(new dom.MouseEvent("mousemove", { clientX: 142, clientY: 143 })));
        expect(guides).toEqual([]);
        expect(node.style.translate).toBe("");
        const flush = () => {
            const pending = [...frames.values()];
            frames.clear();
            pending.forEach((callback) => callback(performance.now()));
        };
        for (const clientX of [338, 441, 467, 443]) {
            await act(async () => {
                window.dispatchEvent(new dom.MouseEvent("mousemove", { clientX, clientY: 177 }));
                flush();
            });
        }
        expect(guides.slice(-4)).toEqual([undefined, 400, undefined, 400]);
        expect(commits).toBe(afterDown + 1);
        const [previewX, previewY] = node.style.translate.split(" ").map(parseFloat);
        expect(previewX).toBeCloseTo(300);
        expect(previewY).toBeCloseTo(37);
        expect(node.dataset.canvasNodeDragging).toBeUndefined();
        await act(async () => window.dispatchEvent(new dom.MouseEvent("mouseup", { clientX: 443, clientY: 177 })));
        await act(async () => flush());
        // Without grid rounding only the horizontal offset is near a matching guide.
        expect(written?.[0].position).toEqual({ x: 400, y: 137 });
        expect(node.style.translate).toBe("");
        expect(activity).toEqual([false, true, false]);
    } finally {
        stop();
        await act(async () => root.unmount());
        host.remove();
    }
});

test.each([0.5, 1.2])("Ctrl+滚轮、多选拖拽和松手在初始缩放 %s 保持鼠标锚点", async (scale) => {
    let latestNodes: CanvasNodeData[] = [];
    let latestViewport: ViewportTransform = { x: 60, y: 40, k: scale };
    const original = [
        { x: 100, y: 160 },
        { x: 500, y: 600 },
    ];
    function Harness() {
        const containerRef = useRef<HTMLDivElement>(null);
        const [nodes, setNodes] = useState<CanvasNodeData[]>(original.map((position, i) => ({ id: `node-${i}`, type: CanvasNodeType.Text, title: `node-${i}`, position, width: 100, height: 80, metadata: {} })));
        latestNodes = nodes;
        const nodesRef = useRef(nodes);
        nodesRef.current = nodes;
        const [viewport, setViewport] = useState(latestViewport);
        const viewportRef = useRef(viewport);
        const selectedNodeIdsRef = useRef(new Set(["node-0", "node-1"]));
        const historyPausedRef = useRef(false);
        const controller = useCanvasSelectionController({
            containerRef,
            nodesRef,
            viewportRef,
            selectedNodeIdsRef,
            historyPausedRef,
            screenToCanvas: (x, y) => ({ x: (x - viewportRef.current.x) / viewportRef.current.k, y: (y - viewportRef.current.y) / viewportRef.current.k }),
            setNodes,
            setSelectedNodeIds: noop,
            setSelectedConnectionId: noop,
            connectionsRef: useRef([]),
            selectedConnectionIdsRef: useRef(new Set<string>()),
            setSelectedConnectionIds: noop,
            cancelPendingConnectionCreate: noop,
            onCanvasSelectionStart: noop,
            onNodeInteractionStart: noop,
            onNodeClick: noop,
            onDeselect: noop,
        });
        const preview = (next: ViewportTransform) => {
            latestViewport = next;
            viewportRef.current = next;
        };
        return (
            <CanvasViewport
                containerRef={containerRef}
                viewport={viewport}
                onViewportPreviewChange={preview}
                onViewportChange={(next) => {
                    preview(next);
                    setViewport(next);
                }}
            >
                {nodes.map((node) => (
                    <div key={node.id} data-node-id={node.id} onMouseDown={(event) => controller.handleNodeMouseDown(event, node.id)}>
                        {node.title}
                    </div>
                ))}
            </CanvasViewport>
        );
    }
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const flush = () => {
        const pending = [...frames.values()];
        frames.clear();
        pending.forEach((callback) => callback(performance.now()));
    };
    await act(async () => root.render(<Harness />));
    try {
        const node = host.querySelector<HTMLElement>('[data-node-id="node-0"]')!;
        const grab = { x: 20, y: 30 };
        let mouse = { x: 60 + 120 * scale, y: 40 + 190 * scale };
        await act(async () => node.dispatchEvent(new dom.MouseEvent("mousedown", { bubbles: true, button: 0, clientX: mouse.x, clientY: mouse.y })));
        mouse = { x: mouse.x + 110, y: mouse.y + 77 };
        await act(async () => {
            window.dispatchEvent(new dom.MouseEvent("mousemove", { clientX: mouse.x, clientY: mouse.y }));
            flush();
        });
        expect(host.querySelector<HTMLElement>("[data-canvas-viewport]")?.dataset.canvasNodeDragging).toBe("true");
        for (const deltaY of [-120, 120, -120]) {
            await act(async () => {
                const wheel = wheelAt(mouse, deltaY);
                node.dispatchEvent(wheel);
                expect(wheel.defaultPrevented).toBe(true);
                flush();
            });
            mouse = { x: mouse.x + 31, y: mouse.y + 19 };
            await act(async () => {
                window.dispatchEvent(new dom.MouseEvent("mousemove", { clientX: mouse.x, clientY: mouse.y }));
                flush();
            });
            const [dx, dy] = node.style.translate.split(" ").map(parseFloat);
            expect(node.style.translate, host.innerHTML).not.toBe("");
            expect(latestViewport.x + (original[0].x + dx + grab.x) * latestViewport.k).toBeCloseTo(mouse.x, 6);
            expect(latestViewport.y + (original[0].y + dy + grab.y) * latestViewport.k).toBeCloseTo(mouse.y, 6);
        }
        // 最后一次缩放后直接松手，不依赖补发 mousemove。
        await act(async () => {
            node.dispatchEvent(wheelAt(mouse, 120));
            flush();
        });
        await act(async () => {
            window.dispatchEvent(new dom.MouseEvent("mouseup", { clientX: mouse.x, clientY: mouse.y }));
            flush();
        });
        expect(latestViewport.x + (latestNodes[0].position.x + grab.x) * latestViewport.k).toBeCloseTo(mouse.x, 6);
        expect(latestViewport.y + (latestNodes[0].position.y + grab.y) * latestViewport.k).toBeCloseTo(mouse.y, 6);
        expect(latestNodes[1].position.x - latestNodes[0].position.x).toBeCloseTo(400, 6);
        expect(latestNodes[1].position.y - latestNodes[0].position.y).toBeCloseTo(440, 6);
    } finally {
        await act(async () => root.unmount());
        host.remove();
        frames.clear();
    }
});

test("平移中补入新视区，折返或结束后不累积预览节点", async () => {
    const nodes: CanvasNodeData[] = [1600, 1650, 3000].map((left) => ({ id: String(left), type: CanvasNodeType.Text, title: "镜头", position: { x: left, y: 60 }, width: 40, height: 30 }));
    const index = buildCanvasSpatialIndex(nodes.map((node) => ({ id: node.id, value: node, bounds: canvasNodeBounds(node) })));
    const connection = { connection: { id: "adjacent", fromNodeId: "1600", toNodeId: "1650" }, from: nodes[0], to: nodes[1] };
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    let queryCount = 0;
    let pageCommits = 0;
    let edgePan: ReturnType<typeof useCanvasEdgePan>;
    function Harness() {
        const containerRef = useRef<HTMLDivElement>(null);
        edgePan = useCanvasEdgePan({ containerRef, viewportRef: useRef({ x: 0, y: 0, k: 1 }), isActive: () => true, getPointer: () => ({ x: 400, y: 100 }), onPan: noop });
        useLayoutEffect(() => {
            pageCommits++;
        });
        return (
            <CanvasGestureRenderWindow
                containerRef={containerRef}
                viewport={{ x: 0, y: 0, k: 1 }}
                size={{ width: 400, height: 200 }}
                connections={[]}
                sourceConnections={[connection.connection]}
                filterConnections={(entries) => entries}
                query={(_view, bounds, _scale, moving) => {
                    queryCount++;
                    const visible = index.query(bounds).filter((node) => !moving || moving.has(node.id));
                    return { nodes: visible, connections: visible.includes(nodes[0]) ? [connection] : [] };
                }}
            >
                {(incoming, edges) => (
                    <div ref={containerRef} data-canvas-viewport>
                        {[...incoming.map((node) => node.id), ...edges.map((edge) => edge.connection.id)].join(",")}
                        {incoming.map((node) => (
                            <span key={node.id} data-node-id={node.id} />
                        ))}
                    </div>
                )}
            </CanvasGestureRenderWindow>
        );
    }
    try {
        await act(async () => root.render(<Harness />));
        const container = host.querySelector<HTMLDivElement>("[data-canvas-viewport]")!;
        const move = (x: number) => act(async () => applyCanvasLiveViewport(container, { x, y: 0, k: 1 }));
        await act(async () => setCanvasGestureActive(container, "canvasViewportInteracting", true));
        await move(-1400);
        expect(container.textContent).toBe("1600,1650,adjacent");
        await move(-1410);
        expect(queryCount).toBe(1);
        await move(-2800);
        expect(container.textContent).toBe("3000");
        await move(0);
        expect(container.textContent).toBe("");
        await move(-1400);
        await act(async () => setCanvasGestureActive(container, "canvasViewportInteracting", false));
        expect(container.textContent).toBe("");
        const selected = new Set(["1600", "3000", ...Array.from({ length: 1000 }, (_, i) => "offscreen-" + i)]);
        const drag = (x: number) => act(async () => applyCanvasNodeDragPreview(container, { x, y: 0, nodeIds: selected }));
        await drag(-1400);
        expect(container.textContent).toBe("1600,adjacent");
        refreshCanvasNodeDragPreview(container);
        const first = container.querySelector<HTMLElement>("[data-node-id]")!;
        expect(first.style.translate).toBe("-1400px 0px");
        await drag(-1450);
        expect(first.style.translate).toBe("-1450px 0px");
        await drag(-2800);
        expect(container.textContent).toBe("3000");
        await act(async () => applyCanvasNodeDragPreview(container, null));
        expect(container.textContent).toBe("");
        // 框选和拖线触发的边缘平移没有节点拖动标记，仍应在松手前补入屏外目标。
        container.getBoundingClientRect = () => new dom.DOMRect(0, 0, 400, 200);
        await act(async () => {
            edgePan.startEdgePan();
            for (let time = 0; time <= 2000; time += 50) {
                const pending = [...frames.values()];
                frames.clear();
                pending.forEach((callback) => callback(time));
            }
        });
        expect(container.textContent).toBe("1600,1650,adjacent");
        await act(async () => edgePan.stopEdgePan());
        expect(container.dataset.canvasViewportInteracting).toBeUndefined();
        expect(container.textContent).toBe("");
        expect(pageCommits).toBe(1);
    } finally {
        await act(async () => root.unmount());
        host.remove();
    }
});
