import { expect, mock, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { openPrevisMonitorWindow, type PrevisMonitorHandle } from "../src/components/canvas/previs/previs-monitor-window";
import { createPrevisShotSequence, resolvePrevisSequenceFrame } from "../src/lib/canvas/previs/previs-shot-sequence";
import { previsBatchPlan, writePrevisBatch, type PrevisBatchSettings } from "../src/lib/canvas/previs/previs-batch-export";
import { BoxGeometry, Group, Matrix4, Mesh, MeshBasicMaterial, PerspectiveCamera, Scene } from "three";
import { createPrevisShotSurface, encodePrevisFrames, resolvePrevisShotDepthRange, waitForPrevisAssets } from "../src/components/canvas/previs/previs-viewport-capture";
import type { CaptureContext } from "../src/components/canvas/previs/previs-viewport";
import { createPrevisActor, createPrevisModel, createPrevisObject, createPrevisScene } from "../src/lib/canvas/previs/previs-scene";
import { evaluatePrevisBindings } from "../src/lib/canvas/previs/previs-object-bindings";
import type { PrevisObject, PrevisShot } from "../src/types/previs";

test("回写视频按帧号送入转码器，显隐切点不受墙钟和静帧去重影响，取消后释放编码器", async () => {
    const canvas = { width: 1280, height: 720 } as HTMLCanvasElement;
    const times = [0];
    const closed = mock(() => {});
    const frameClosed = mock(() => {});
    class Frame {
        init: VideoFrameInit;
        constructor(_canvas: HTMLCanvasElement, init: VideoFrameInit) {
            this.init = init;
        }
        close = frameClosed;
    }
    class Encoder {
        static isConfigSupported = async () => ({ supported: true });
        state = "configured";
        init: VideoEncoderInit;
        constructor(init: VideoEncoderInit) {
            this.init = init;
        }
        configure() {}
        encode(frame: Frame) {
            this.init.output({ timestamp: frame.init.timestamp, byteLength: 1, copyTo: (dest: Uint8Array) => dest.fill(times.at(-1)! >= 2 ? 1 : 0) } as unknown as EncodedVideoChunk, {});
        }
        async flush() {}
        close() {
            this.state = "closed";
            closed();
        }
    }
    const globals = { document: new EventTarget(), VideoFrame: Frame, VideoEncoder: Encoder };
    const restore = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
    try {
        for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value });
        const blob = await encodePrevisFrames(canvas, (time) => times.push(time), 120, 24);
        expect(blob?.type).toBe("video/x-ivf");
        const data = new DataView(await blob!.arrayBuffer());
        expect(data.getUint32(16, true)).toBe(24);
        expect(data.getUint32(24, true)).toBe(120);
        for (const i of [0, 47, 48, 119]) {
            expect(data.getUint32(32 + i * 13 + 4, true)).toBe(i);
            expect(data.getUint8(32 + i * 13 + 12)).toBe(i >= 48 ? 1 : 0);
        }
        expect(times.at(-1)).toBe(119 / 24);
        expect(frameClosed).toHaveBeenCalledTimes(120);
        const controller = new AbortController();
        await expect(encodePrevisFrames(canvas, () => controller.abort(new Error("取消导出")), 5, 24, controller.signal)).rejects.toThrow("取消导出");
        expect(closed).toHaveBeenCalledTimes(2);
    } finally {
        for (const [key, descriptor] of restore) {
            if (descriptor) Object.defineProperty(globalThis, key, descriptor);
            else Reflect.deleteProperty(globalThis, key);
        }
    }
});

function sequenceFixture(): PrevisBatchSettings {
    const first: PrevisShot = { id: "a", name: "演员/近景", cameraId: "one", duration: 1, fps: 24, shotSize: "medium", cameraMove: "static", prompt: "" };
    return { shots: [first, { ...first, id: "b", cameraId: "two", duration: 0.5, fps: 25 }], channels: ["beauty", "depth"], points: "ends", video: false, longEdge: 1280 };
}

test("sequence cuts at the exact boundary, clamps scrubbing and keeps each shot's own frame rate", () => {
    const sequence = createPrevisShotSequence(sequenceFixture().shots);
    expect(resolvePrevisSequenceFrame(sequence, -1)).toMatchObject({ index: 0, localTime: 0 });
    expect(resolvePrevisSequenceFrame(sequence, 0.999)).toMatchObject({ index: 0, localTime: 23 / 24 });
    expect(resolvePrevisSequenceFrame(sequence, 1)).toMatchObject({ index: 1, localTime: 0 });
    expect(resolvePrevisSequenceFrame(sequence, 1.04)).toMatchObject({ index: 1, localTime: 1 / 25 });
    expect(resolvePrevisSequenceFrame(sequence, 10)).toMatchObject({ index: 1, localTime: 12 / 25 });
    expect(() => createPrevisShotSequence([])).toThrow();
});

test("batch orders duplicate shot names safely, carries shot, time and mask to capture and cancels before the next item", async () => {
    const settings = sequenceFixture();
    settings.channels = ["mask", "beauty"];
    expect(() => previsBatchPlan(settings)).toThrow();
    settings.objectMaskId = "actor";
    const jobs = previsBatchPlan(settings);
    expect(new Set(jobs.map((job) => job.stem)).size).toBe(8);
    expect(jobs.every((job) => job.stem.split("/").length === 2)).toBe(true);
    const stop = new AbortController();
    const add = mock(async () => {});
    const capture = mock(async () => {
        if (add.mock.calls.length) stop.abort();
        return new Blob(["image"]);
    });
    const recordVideo = mock(async () => new Blob(["video"]));
    await expect(writePrevisBatch(settings, { capture, recordVideo }, stop.signal, add, () => {})).rejects.toThrow();
    expect(add).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledTimes(2);
    expect(capture).toHaveBeenNthCalledWith(1, "beauty", expect.objectContaining({ objectMaskId: "actor", shotId: "a", time: 0 }));
    expect(capture).toHaveBeenNthCalledWith(2, "beauty", expect.objectContaining({ objectMaskId: undefined }));
    expect(recordVideo).not.toHaveBeenCalled();
});

test("video batch records each whole shot once, preserves the browser format and writes an ordered manifest", async () => {
    const settings = { ...sequenceFixture(), video: true };
    const files = new Map<string, Blob>();
    const recordVideo = mock(async () => new Blob(["video"], { type: "video/webm;codecs=vp9" }));
    await writePrevisBatch(
        settings,
        {
            capture: async () => {
                throw new Error("unexpected still");
            },
            recordVideo,
        },
        new AbortController().signal,
        async (path, blob) => {
            files.set(path, blob);
        },
        () => {},
    );
    expect(recordVideo).toHaveBeenCalledTimes(4);
    expect(recordVideo).toHaveBeenNthCalledWith(4, 0.5, 25, "depth", expect.objectContaining({ shotId: "b", primeEncoder: true, longEdge: 1280 }));
    expect([...files.keys()].filter((path) => path.endsWith(".webm"))).toHaveLength(4);
    const manifest = JSON.parse(await files.get("镜头清单.json")!.text());
    expect(manifest.items.map((item: { fps: number }) => item.fps)).toEqual([24, 24, 25, 25]);
});

function captureFixture(objects: PrevisObject[]) {
    const document = createPrevisScene();
    document.objects = objects;
    const scene = new Scene();
    const roots = objects.map((object) => {
        const root = new Group();
        root.userData.previsObjectId = object.id;
        scene.add(root);
        return root;
    });
    const gl = {
        getContext: () => ({ isContextLost: () => false }),
        domElement: { clientWidth: 640, clientHeight: 360 },
        getRenderTarget: () => null,
        getViewport: (target: unknown) => target,
        getScissor: (target: unknown) => target,
        getScissorTest: () => false,
        getClearColor: (target: unknown) => target,
        getClearAlpha: () => 1,
        setClearColor: () => {},
        setRenderTarget: () => {},
        setScissorTest: () => {},
        setViewport: () => {},
        setScissor: () => {},
        clear: () => {},
        render: mock(() => {}),
        readRenderTargetPixels: () => {},
        shadowMap: { enabled: true, needsUpdate: false, autoUpdate: true },
        info: { render: { frame: 0 } },
    };
    const assets = new Map<string, "ready" | "error">();
    const source = (): CaptureContext => ({
        document,
        scene,
        gl: gl as unknown as CaptureContext["gl"],
        camera: new PerspectiveCamera(),
        suspendDisplayMaterialOverride: () => () => {},
        playhead: 3,
        assetStates: assets,
    });
    return { source, roots, document, scene, gl, assets };
}

// 用真实 Three.js 场景和导出求值器检查状态转换。具体颜色、视频时长另由浏览器验证。
function withCaptureCanvas(check: (fill: ReturnType<typeof mock>) => void) {
    const oldDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    const oldImageData = Object.getOwnPropertyDescriptor(globalThis, "ImageData");
    const fill = mock(() => {});
    const canvas = { width: 0, height: 0, getContext: () => ({ canvas, fillRect: fill, save: () => {}, restore: () => {}, putImageData: () => {} }) };
    Object.defineProperty(globalThis, "document", { configurable: true, value: { createElement: () => canvas } });
    Object.defineProperty(globalThis, "ImageData", {
        configurable: true,
        value: class {
            data: Uint8Array;
            constructor(w: number, h: number) {
                this.data = new Uint8Array(w * h * 4);
            }
        },
    });
    try {
        check(fill);
    } finally {
        for (const [key, descriptor] of [
            ["document", oldDocument],
            ["ImageData", oldImageData],
        ] as const) {
            if (descriptor) Object.defineProperty(globalThis, key, descriptor);
            else Reflect.deleteProperty(globalThis, key);
        }
    }
}

test("截图按指定帧判断绑定物，录制与连播按各镜头真正覆盖的帧等待资源", async () => {
    const parent = createPrevisObject();
    parent.visibleRange = { start: 2, end: 5 };
    const model = createPrevisModel({ name: "杯子", url: "/cup.glb" });
    model.binding = { parentId: parent.id, reference: new Matrix4().toArray() };
    model.visibleRange = { start: 1, end: 2.03 };
    const { assets, source } = captureFixture([parent, model]);
    assets.set(model.id, "error");
    await expect(waitForPrevisAssets(source, undefined, 1.99)).resolves.toBeUndefined();
    await expect(waitForPrevisAssets(source, undefined, 2)).rejects.toThrow("杯子");
    await expect(waitForPrevisAssets(source, undefined, 2.03)).resolves.toBeUndefined();
    const short = { fps: 24, duration: 2 };
    await expect(waitForPrevisAssets(source, undefined, [short])).resolves.toBeUndefined();
    await expect(waitForPrevisAssets(source, undefined, [short, { fps: 24, duration: 5 }])).rejects.toThrow("杯子");
    await expect(waitForPrevisAssets(source)).rejects.toThrow("杯子");
    assets.set(model.id, "ready");
    await expect(waitForPrevisAssets(source)).resolves.toBeUndefined();
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(waitForPrevisAssets(source, cancelled.signal, 0)).rejects.toThrow();
});

test("镜头全程未入画的物件不扩张米制深度范围", () => {
    const origin = createPrevisObject();
    const absent = createPrevisObject("box", "远景", [0, 0, 90]);
    absent.visibleRange = { start: 2, end: 5 };
    const { document } = captureFixture([origin, absent]);
    document.shots[0].duration = 2;
    expect(resolvePrevisShotDepthRange(document)).toEqual(resolvePrevisShotDepthRange({ ...document, objects: [origin] }));
});

test("深度按父子各自的可见关键帧计算世界位置，保留绑定参考系、缩放及旋转", () => {
    const parent = createPrevisObject("box", "主物", [0, 0, -5]);
    parent.transform.rotation = [0, Math.PI / 2, 0];
    parent.transform.scale = [2, 1, 1];
    parent.keyframes = [
        [0, -5],
        [2, -40],
        [4, -5],
    ].map(([time, z]) => ({
        id: String(time),
        time,
        easing: "step",
        transform: { ...parent.transform, position: [0, 0, z] },
    }));
    const prop = createPrevisObject("box", "子物", [6, 0, 0]);
    prop.binding = { parentId: parent.id, reference: new Matrix4().makeTranslation(1, 0, 0).toArray() };
    prop.visibleRange = { start: 1.5, end: 4.5 };
    const { document } = captureFixture([parent, prop]);
    document.cameras[0].transform.position = [0, 0, 0];
    // 第 2 秒子物位于 -40 - 2 × (6 - 1) = -50 米。
    expect(resolvePrevisShotDepthRange(document)).toEqual({ near: 3.5, far: 53 });
    prop.keyframes = [
        [1.5, 6],
        [2.5, 12],
        [3, 6],
        [4.5, 200],
    ].map(([time, x]) => ({
        id: String(time),
        time,
        easing: "step",
        transform: { ...prop.transform, position: [x, 0, 0] },
    }));
    // 第 2.5 秒子物更远，出画切点的 200 米关键帧不参与测距。
    expect(resolvePrevisShotDepthRange(document)).toEqual({ near: 3.5, far: 65 });
});

test("出画或镜头结束后的机位不参与深度测距", () => {
    const item = createPrevisObject("box", "目标", [0, 0, -10]);
    const { document } = captureFixture([item]);
    const camera = document.cameras[0];
    camera.keyframes = [
        { id: "start", time: 0, easing: "step", transform: { ...camera.transform, position: [0, 0, 0] } },
        { id: "end", time: 2, transform: { ...camera.transform, position: [0, 0, 70] } },
    ];
    item.visibleRange = { start: 1, end: 2 };
    expect(resolvePrevisShotDepthRange(document)).toEqual({ near: 8.5, far: 13 });
    item.visibleRange = undefined;
    camera.keyframes[1].time = document.shots[0].duration;
    expect(resolvePrevisShotDepthRange(document)).toEqual({ near: 8.5, far: 13 });
});

test("遮罩在父物件未入画时保留黑帧，导出后恢复原显隐，目标缺失或手动隐藏须报错", () => {
    const parent = createPrevisObject();
    parent.visibleRange = { start: 2, end: 5 };
    const prop = createPrevisObject();
    prop.binding = { parentId: parent.id, reference: new Matrix4().toArray() };
    const { source, roots, scene, gl } = captureFixture([parent, prop]);
    const mesh = new Mesh(new BoxGeometry(), new MeshBasicMaterial());
    roots[1].add(mesh);
    evaluatePrevisBindings(scene, source().document.objects, 3);
    withCaptureCanvas((fill) => {
        const surface = createPrevisShotSurface(source, { objectMaskId: prop.id, longEdge: 64 });
        const missing = createPrevisShotSurface(source, { objectMaskId: "missing", longEdge: 64 });
        try {
            surface.render("beauty", 0);
            expect(fill).toHaveBeenCalledTimes(1);
            expect(roots[1].visible).toBe(true);
            surface.render("beauty", 2);
            expect(gl.render).toHaveBeenCalledTimes(1);
            surface.render("beauty", 0);
            expect(fill).toHaveBeenCalledTimes(2);
            expect(() => missing.render("beauty", 0)).toThrow("遮罩");
            prop.visible = false;
            expect(() => surface.render("beauty", 0)).toThrow("遮罩");
            expect(gl.shadowMap.enabled).toBe(true);
        } finally {
            surface.dispose();
            missing.dispose();
            mesh.geometry.dispose();
            mesh.material.dispose();
        }
    });
});

test("定时演员离场时姿态图保留黑帧，入画却缺失骨骼时仍报告错误", () => {
    const actor = createPrevisActor();
    actor.visibleRange = { start: 2, end: 5 };
    const { source, roots, assets } = captureFixture([actor]);
    assets.set(actor.id, "ready");
    withCaptureCanvas((fill) => {
        const surface = createPrevisShotSurface(source, { longEdge: 64 });
        try {
            surface.render("pose", 0);
            expect(fill).toHaveBeenCalledTimes(1);
            expect(roots[0].visible).toBe(true);
            expect(() => surface.render("pose", 2)).toThrow("骨骼");
            surface.render("pose", 1.99);
            expect(roots[0].visible).toBe(true);
            actor.visible = false;
            expect(() => surface.render("pose", 0)).toThrow("骨骼");
        } finally {
            surface.dispose();
        }
    });
});

function monitorFixture() {
    const dom = new Window({ url: "http://localhost/" });
    const context = spyOn(dom.HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const popup = {
        document: dom.document,
        closed: false,
        requestAnimationFrame: mock(() => 1),
        cancelAnimationFrame: mock(() => {}),
        addEventListener: mock(() => {}),
        removeEventListener: mock(() => {}),
        close: mock(() => {
            popup.closed = true;
        }),
    };
    const browser = {
        open: mock(() => popup),
        setInterval: mock(() => 1),
        clearInterval: mock(() => {}),
    };
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: browser });
    const onClosed = mock(() => {});
    const handles: PrevisMonitorHandle[] = [];
    return {
        popup,
        onClosed,
        open(brandName: string) {
            const handle = openPrevisMonitorWindow({ brandName, renderFrame: () => null, onClosed });
            handles.push(handle);
            return handle;
        },
        async dispose() {
            for (const handle of handles) handle.close();
            context.mockRestore();
            await dom.happyDOM.abort();
            if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
            else Reflect.deleteProperty(globalThis, "window");
        },
    };
}

test("monitor uses the configured brand and updates an open window without interpreting HTML", async () => {
    const fixture = monitorFixture();
    try {
        const handle = fixture.open("祥子绘境");
        expect(fixture.popup.document.title).toBe("祥子绘境预演台 · 镜头监看");
        const brandName = '<img src="brand.png"> Studio & 影视';
        handle.setBrandName(brandName);
        expect(fixture.popup.document.title).toBe(`${brandName}预演台 · 镜头监看`);
        expect(fixture.popup.document.querySelector("img")).toBeNull();
        expect(fixture.onClosed).not.toHaveBeenCalled();
    } finally {
        await fixture.dispose();
    }
});

test("reusing a monitor window retires the old brand updater and close handle", async () => {
    const fixture = monitorFixture();
    try {
        const first = fixture.open("旧品牌");
        const second = fixture.open("新品牌");
        expect(first.closed()).toBe(true);
        expect(fixture.onClosed).toHaveBeenCalledTimes(1);
        first.setBrandName("过期品牌");
        first.close();
        expect(fixture.popup.document.title).toBe("新品牌预演台 · 镜头监看");
        expect(fixture.popup.closed).toBe(false);
        second.setBrandName("祥子绘境");
        second.close();
        second.setBrandName("关闭后的品牌");
        expect(fixture.popup.document.title).toBe("祥子绘境预演台 · 镜头监看");
        expect(fixture.onClosed).toHaveBeenCalledTimes(2);
    } finally {
        await fixture.dispose();
    }
});
