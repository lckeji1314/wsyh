import type { WebGLRenderer, Raycaster } from "three";

type Optimization = "cache" | "spatial" | "bvh" | "instances" | "lod" | "shadow" | "previews";
type Metric =
    | "queue"
    | "fetch"
    | "parse"
    | "bounds"
    | "modelLoad"
    | "cacheHit"
    | "batchBuild"
    | "meshPick"
    | "bvhDispatch"
    | "bvhBuild"
    | "snap"
    | "pick"
    | "snapStart"
    | "frame"
    | "drawCalls"
    | "triangles"
    | "geometries"
    | "textures"
    | "renderCPU"
    | "readPixels"
    | "preview"
    | "capture"
    | "record"
    | "metadata";

// Only collect bounded numeric samples when explicitly enabled on a local development build.
const profiling = Boolean(import.meta.env?.DEV && typeof location !== "undefined" && new URLSearchParams(location.search).get("previsProfile") === "1");
const disabled = new Set<string>();
try {
    if (typeof window !== "undefined") {
        for (const name of window.sessionStorage.getItem("previs.disabledOptimizations")?.split(",") ?? []) disabled.add(name.trim());
    }
} catch {
    // A blocked storage area must not prevent the editor from opening.
}
export function previsOptimizationEnabled(name: Optimization) {
    return !disabled.has(name) && !disabled.has("all");
}

const metrics = new Map<Metric, { values: number[]; count: number }>();
const MAX_SAMPLES = 4096;
export function recordPrevisTiming(name: Metric, value: number) {
    if (!profiling || !Number.isFinite(value) || value < 0) return;
    let record = metrics.get(name);
    if (!record) {
        record = { values: [], count: 0 };
        metrics.set(name, record);
    }
    record.values[record.count++ % MAX_SAMPLES] = value;
}

export function measurePrevis<T>(metric: Metric, operation: () => T): T {
    if (!profiling) return operation();
    const start = performance.now();
    try {
        return operation();
    } finally {
        recordPrevisTiming(metric, performance.now() - start);
    }
}

function snapshot() {
    return Object.fromEntries(
        Array.from(metrics, ([key, { values, count }]) => {
            const sorted = values.toSorted((a, b) => a - b);
            const percentile = (q: number) => sorted[Math.ceil(sorted.length * q) - 1];
            return [key, { count, samples: sorted.length, median: percentile(0.5), p95: percentile(0.95), max: sorted.at(-1) }];
        }),
    );
}

/** 某次 render 的统计不等于整帧。这里只记录主视口，离屏输出单独计时。 */
export function profilePrevisViewport(renderer: WebGLRenderer, raycaster: Raycaster) {
    if (!profiling) return;
    let last = 0;
    const handle = {
        snapshot,
        reset: () => {
            metrics.clear();
            last = 0;
        },
    };
    const owner = window as Window & { __previsProfile?: typeof handle };
    owner.__previsProfile = handle;
    const original = renderer.render;
    const pick = raycaster.intersectObject;
    const render: typeof original = function (scene, camera) {
        if (renderer.getRenderTarget()) return original.call(renderer, scene, camera);
        const now = performance.now();
        if (last) recordPrevisTiming("frame", now - last);
        last = now;
        measurePrevis("renderCPU", () => original.call(renderer, scene, camera));
        const { render: pass, memory } = renderer.info;
        recordPrevisTiming("drawCalls", pass.calls);
        recordPrevisTiming("triangles", pass.triangles);
        recordPrevisTiming("geometries", memory.geometries);
        recordPrevisTiming("textures", memory.textures);
    };
    const intersect: typeof pick = <T extends import("three").Object3D>(object: import("three").Object3D, recursive?: boolean, result?: import("three").Intersection<T>[]) =>
        measurePrevis("pick", () => pick.call(raycaster, object, recursive, result) as import("three").Intersection<T>[]);
    renderer.render = render;
    raycaster.intersectObject = intersect;
    return () => {
        if (renderer.render === render) renderer.render = original;
        if (raycaster.intersectObject === intersect) raycaster.intersectObject = pick;
        if (owner.__previsProfile === handle) {
            delete owner.__previsProfile;
            metrics.clear();
        }
    };
}
