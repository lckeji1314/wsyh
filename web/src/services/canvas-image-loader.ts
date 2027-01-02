import { getActiveUserScope } from "@/lib/user-scope";

const MAX_ACTIVE_IMAGE_PREPARATIONS = 4;
const IMAGE_PREPARATION_TIMEOUT_MS = 60_000;
const MAX_CACHED_IMAGES = 48;
const MAX_CACHED_PIXELS = 16_000_000;
const IMAGE_CACHE_TTL_MS = 60_000;

/** 屏内为 0，近屏缓冲区为 (0, 1]，更远按距离递增，手势期间的屏外请求暂缓。 */
type ImageDistance = () => number;
type SharedPreparation = { controller: AbortController; promise: Promise<HTMLImageElement>; consumers: Set<ImageDistance> };
const preparations = new Map<string, SharedPreparation>();
const preparedImages = new Map<string, { image: HTMLImageElement; pixels: number; expiresAt: number }>();
let preparedPixels = 0;
let preparationScope = "";

/** Share work across nodes and LOD remounts without letting one consumer cancel the others. */
export function prepareCanvasImage(src: string, signal: AbortSignal, timeoutMs = IMAGE_PREPARATION_TIMEOUT_MS, distance?: ImageDistance): Promise<HTMLImageElement> {
    if (signal.aborted) return Promise.reject(abortError());
    const scope = getActiveUserScope();
    if (scope !== preparationScope) {
        preparationScope = scope;
        preparedImages.clear();
        preparedPixels = 0;
        for (const pending of preparations.values()) pending.controller.abort();
        preparations.clear();
    }
    for (const [key, value] of preparedImages) {
        if (value.expiresAt <= Date.now()) {
            preparedPixels -= value.pixels;
            preparedImages.delete(key);
        }
    }
    const cached = preparedImages.get(src);
    if (cached) {
        preparedImages.delete(src);
        preparedImages.set(src, cached);
        return Promise.resolve(cached.image);
    }
    let pending = preparations.get(src);
    if (!pending) {
        const controller = new AbortController();
        const consumers = new Set<ImageDistance>();
        const entry: SharedPreparation = { controller, consumers, promise: enqueueCanvasImage(src, controller.signal, timeoutMs, consumers) };
        entry.promise = entry.promise
            .then((image) => {
                if (controller.signal.aborted || scope !== getActiveUserScope() || preparations.get(src) !== entry) throw abortError();
                const pixels = image.naturalWidth * image.naturalHeight;
                if (pixels > 0 && pixels <= MAX_CACHED_PIXELS && !src.startsWith("blob:")) {
                    while (preparedImages.size >= MAX_CACHED_IMAGES || preparedPixels + pixels > MAX_CACHED_PIXELS) {
                        const oldest = preparedImages.keys().next().value;
                        if (oldest === undefined) break;
                        preparedPixels -= preparedImages.get(oldest)!.pixels;
                        preparedImages.delete(oldest);
                    }
                    preparedImages.set(src, { image, pixels, expiresAt: Date.now() + IMAGE_CACHE_TTL_MS });
                    preparedPixels += pixels;
                }
                return image;
            })
            .finally(() => {
                if (preparations.get(src) === entry) preparations.delete(src);
            });
        pending = entry;
        preparations.set(src, pending);
    }
    const shared = pending;
    // 同一 URL 可同时出现在屏内、屏外。出队时读取所有仍然存在的消费者，取最近者。
    const consumer = () => distance?.() ?? 0;
    shared.consumers.add(consumer);
    refreshCanvasImageQueue();
    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (image?: HTMLImageElement, error?: unknown) => {
            if (settled) return;
            settled = true;
            signal.removeEventListener("abort", onAbort);
            shared.consumers.delete(consumer);
            if (error !== undefined) reject(error);
            else resolve(image!);
        };
        const onAbort = () => {
            finish(undefined, abortError());
            // React can immediately remount the same image. Allow that consumer
            // to join before cancelling an otherwise unreferenced job.
            queueMicrotask(() => {
                if (shared.consumers.size === 0 && preparations.get(src) === shared) {
                    preparations.delete(src);
                    shared.controller.abort();
                }
            });
        };
        signal.addEventListener("abort", onAbort, { once: true });
        shared.promise.then(
            (image) => finish(image),
            (error) => finish(undefined, error),
        );
    });
}

type ImagePreparationJob = {
    src: string;
    consumers: Set<ImageDistance>;
    signal: AbortSignal;
    resolve: (image: HTMLImageElement) => void;
    reject: (error: unknown) => void;
    started: boolean;
    settled: boolean;
    image?: HTMLImageElement;
    timeout?: ReturnType<typeof setTimeout>;
    timeoutMs: number;
    onAbort: () => void;
};

const queue: ImagePreparationJob[] = [];
let activePreparations = 0;

// 正在真正下载/解码的图片地址（受并发上限约束，最多 MAX_ACTIVE_IMAGE_PREPARATIONS 个）。
// 加载骨架只给这些节点播放微光：排队中的上百个节点若同时播放整块尺寸的动画图层，平移缩放会明显掉帧。
const activeSources = new Map<string, number>();
// 同一地址的多个节点共享任务，加载状态只通知订阅该地址的骨架。
const activeListeners = new Map<string, Set<() => void>>();

function markActiveSource(src: string, delta: 1 | -1) {
    const next = (activeSources.get(src) || 0) + delta;
    if (next > 0) activeSources.set(src, next);
    else activeSources.delete(src);
    activeListeners.get(src)?.forEach((listener) => listener());
}

export function subscribeCanvasImageActivity(src: string, listener: () => void) {
    if (!src) return () => undefined;
    let listeners = activeListeners.get(src);
    if (!listeners) {
        listeners = new Set();
        activeListeners.set(src, listeners);
    }
    listeners.add(listener);
    return () => {
        if (listeners.delete(listener) && !listeners.size) activeListeners.delete(src);
    };
}

export function isCanvasImageActive(src: string) {
    return Boolean(src && activeSources.has(src));
}

/** Load and decode one image under a shared concurrency budget. Queued work is cancellable. */
function enqueueCanvasImage(src: string, signal: AbortSignal, timeoutMs: number, consumers: Set<ImageDistance>): Promise<HTMLImageElement> {
    if (signal.aborted) return Promise.reject(abortError());
    return new Promise((resolve, reject) => {
        const job: ImagePreparationJob = { src, consumers, signal, resolve, reject, started: false, settled: false, timeoutMs, onAbort: () => {} };
        job.onAbort = () => {
            if (job.settled) return;
            if (!job.started) {
                const index = queue.indexOf(job);
                if (index >= 0) queue.splice(index, 1);
                settle(job, undefined, abortError());
                return;
            }
            job.image?.removeAttribute("src");
            settle(job, undefined, abortError());
        };
        signal.addEventListener("abort", job.onAbort, { once: true });
        queue.push(job);
    });
}

export function canvasImagePreparationStats() {
    return { active: activePreparations, queued: queue.length, limit: MAX_ACTIVE_IMAGE_PREPARATIONS };
}

let pumpPending = false;
let idlePending = false;

/** 合并同轮入队和取消，防止批量卸载时每取消一张又启动下一张。 */
export function refreshCanvasImageQueue() {
    if (pumpPending || !queue.length || activePreparations >= MAX_ACTIVE_IMAGE_PREPARATIONS) return;
    pumpPending = true;
    queueMicrotask(() => {
        pumpPending = false;
        pump(false);
    });
}

function pump(idle: boolean) {
    while (activePreparations < MAX_ACTIVE_IMAGE_PREPARATIONS && queue.length) {
        let best = -1;
        let nearest = Infinity;
        for (let i = 0; i < queue.length && nearest > 0; i++) {
            for (const distance of queue[i].consumers) {
                const value = distance();
                if (value < nearest) {
                    nearest = value;
                    best = i;
                }
            }
        }
        if (best < 0) return;
        // 邻屏只用两个槽，远处仅在空闲时占一个，始终给新入屏的图片预留空间。
        if (nearest > 0 && activePreparations >= 2) return;
        if (nearest > 1) {
            if (activePreparations) return;
            if (!idle) {
                if (!idlePending) {
                    idlePending = true;
                    const run = () => {
                        idlePending = false;
                        pump(true);
                    };
                    if (typeof requestIdleCallback === "function") requestIdleCallback(run, { timeout: 500 });
                    else setTimeout(run, 40);
                }
                return;
            }
        }
        const [job] = queue.splice(best, 1);
        if (job.settled || job.signal.aborted) {
            settle(job, undefined, abortError());
            continue;
        }
        job.started = true;
        activePreparations += 1;
        markActiveSource(job.src, 1);
        job.timeout = setTimeout(() => {
            job.image?.removeAttribute("src");
            settle(job, undefined, new Error("图片加载或解码超时"));
        }, job.timeoutMs);

        const image = new Image();
        job.image = image;
        image.decoding = "async";
        image.onload = () => {
            if (job.settled || job.signal.aborted) return;
            image.onload = null;
            void image.decode().then(
                () => settle(job, image),
                (error) => settle(job, undefined, error),
            );
        };
        image.onerror = () => settle(job, undefined, new Error("图片加载失败"));
        image.src = job.src;
        if (image.complete && image.naturalWidth > 0) image.onload?.call(image, new Event("load"));
    }
}

function settle(job: ImagePreparationJob, image?: HTMLImageElement, error?: unknown) {
    if (job.settled) return;
    job.settled = true;
    job.signal.removeEventListener("abort", job.onAbort);
    if (job.timeout) clearTimeout(job.timeout);
    if (job.image) {
        job.image.onload = null;
        job.image.onerror = null;
    }
    if (job.started) {
        activePreparations = Math.max(0, activePreparations - 1);
        markActiveSource(job.src, -1);
        refreshCanvasImageQueue();
    }
    if (error !== undefined) job.reject(error);
    else if (image) job.resolve(image);
    else job.reject(new Error("图片准备未完成"));
}

function abortError() {
    return new DOMException("图片准备已取消", "AbortError");
}
