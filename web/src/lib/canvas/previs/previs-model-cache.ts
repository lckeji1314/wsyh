import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { loadPrevisModelTemplate, type PrevisModelSource, type PrevisModelTemplate } from "./previs-model-loader";
import { previsOptimizationEnabled, recordPrevisTiming } from "./previs-performance";
import { disposePrevisTemplateScenes } from "./previs-resources";

/** 仅用于内存内比较。临时签名地址不覆盖稳定存储键，不记录日志或写入场景。 */
export function previsModelSourceKey(source: PrevisModelSource) {
    if (source.libraryId) return "library:" + source.libraryId;
    if (source.storageKey) return "storage:" + source.storageKey;
    return "url:" + (source.url ?? "");
}

type TemplateEntry = {
    key: string;
    refs: number;
    controller: AbortController;
    promise: Promise<PrevisModelTemplate>;
    template?: PrevisModelTemplate;
    timer?: ReturnType<typeof setTimeout>;
};

export type PrevisModelLease = { promise: Promise<PrevisModelTemplate>; release: () => void };

const MAX_IDLE_TEMPLATES = 4;
const MAX_IDLE_BYTES = 128 * 1024 * 1024;

export function createPrevisModelCache(load = loadPrevisModelTemplate, concurrency = 3) {
    const entries = new Map<string, TemplateEntry>();
    const idle = new Set<TemplateEntry>();
    let idleBytes = 0;
    const queue = new Set<() => void>();
    let available = Math.max(1, Math.floor(concurrency));

    // 限制下载和解析共同占用的槽位。排队期间隐藏对象或切换账号，立即撤销其等待。
    async function scheduled(source: PrevisModelSource, signal: AbortSignal) {
        const queued = performance.now();
        if (available > 0) available--;
        else {
            await new Promise<void>((resolve, reject) => {
                const start = () => {
                    queue.delete(start);
                    signal.removeEventListener("abort", cancel);
                    resolve();
                };
                const cancel = () => {
                    queue.delete(start);
                    reject(signal.reason);
                };
                queue.add(start);
                signal.addEventListener("abort", cancel, { once: true });
            });
        }
        try {
            signal.throwIfAborted();
            recordPrevisTiming("queue", performance.now() - queued);
            return await load(source, signal);
        } finally {
            const next = queue.values().next().value;
            if (next) next();
            else available++;
        }
    }

    function leaveIdle(entry: TemplateEntry) {
        if (!idle.delete(entry)) return;
        idleBytes -= entry.template?.estimatedBytes ?? 0;
        clearTimeout(entry.timer);
        entry.timer = undefined;
    }

    function evict(entry: TemplateEntry) {
        if (entry.refs > 0) return;
        if (entries.get(entry.key) === entry) entries.delete(entry.key);
        leaveIdle(entry);
        entry.controller.abort();
        if (entry.template) {
            disposePrevisTemplateScenes(entry.template.scenes);
            entry.template = undefined;
        }
    }

    function acquire(source: PrevisModelSource, shared = previsOptimizationEnabled("cache")): PrevisModelLease {
        const started = performance.now();
        const session = captureUserSession();
        const key = JSON.stringify([session.scope, session.version, previsModelSourceKey(source)]);
        let entry = shared ? entries.get(key) : undefined;
        if (entry) {
            leaveIdle(entry);
            recordPrevisTiming("cacheHit", performance.now() - started);
        } else {
            const controller = new AbortController();
            const signal = AbortSignal.any([session.signal, controller.signal]);
            const created: TemplateEntry = { key, refs: 0, controller, promise: scheduled(source, signal) };
            created.promise = created.promise
                .then((template) => {
                    try {
                        signal.throwIfAborted();
                        assertCurrentUserSession(session);
                        created.template = template;
                        recordPrevisTiming("modelLoad", performance.now() - started);
                        return template;
                    } catch (error) {
                        disposePrevisTemplateScenes(template.scenes);
                        throw error;
                    }
                })
                .catch((error) => {
                    // 失败不缓存，旧代晚到的异常也不得删除新请求。
                    if (entries.get(key) === created) entries.delete(key);
                    throw error;
                });
            if (shared) entries.set(key, created);
            entry = created;
        }
        const owned = entry;
        owned.refs++;
        let released = false;
        return {
            promise: owned.promise,
            release() {
                if (released) return;
                released = true;
                if (--owned.refs) return;
                if (!shared || !owned.template || session.signal.aborted) return evict(owned);
                // 允许整批道具在预览与场景之间交接。只对闲置模板计费，超大模板直接回收。
                const bytes = owned.template.estimatedBytes ?? 0;
                if (bytes > MAX_IDLE_BYTES) return evict(owned);
                idle.add(owned);
                idleBytes += bytes;
                owned.timer = setTimeout(() => evict(owned), 250);
                while (idle.size > MAX_IDLE_TEMPLATES || idleBytes > MAX_IDLE_BYTES) {
                    const oldest = idle.values().next().value;
                    if (!oldest) break;
                    evict(oldest);
                }
            },
        };
    }

    return acquire;
}

export const acquirePrevisModel = createPrevisModelCache();
