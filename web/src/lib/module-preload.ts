const MAX_ACTIVE_PRELOADS = 4;
const MAX_BACKGROUND_PRELOADS = MAX_ACTIVE_PRELOADS - 1;

export class PageResourceError extends Error {
    constructor(
        readonly resource: string,
        message: string,
        readonly status?: number,
        cause?: unknown,
        readonly requiresReload = false,
    ) {
        super(message, { cause });
        this.name = "PageResourceError";
    }
}

export type ModuleLoadPriority = { foreground: boolean };

type Download = {
    owners: Set<ModuleLoadPriority>;
    start: () => void;
    promise: Promise<void>;
};

const foreground: ModuleLoadPriority = { foreground: true };
let currentPriority = foreground;
const requests = new Map<string, Download>();
const queue: Download[] = [];
const active = new Set<Download>();

export function withModuleLoadPriority<T>(priority: ModuleLoadPriority, load: () => Promise<T>): Promise<T> {
    const previous = currentPriority;
    currentPriority = priority;
    try {
        // Vite's generated helper captures the priority before its first await.
        return load();
    } finally {
        currentPriority = previous;
    }
}

export function prioritizeModuleLoad(priority: ModuleLoadPriority) {
    priority.foreground = true;
    drain();
}

export function getModuleLoadPriority() {
    return currentPriority;
}

/** Probe transport only after a browser load fails; successful imports need no second download. */
export async function retryPageResources(urls: string[], priority = currentPriority) {
    const pending = urls.map((url) => {
        let download = requests.get(url);
        if (!download) {
            let start!: () => void;
            const promise = new Promise<void>((resolve, reject) => {
                start = () => {
                    void fetchResource(url, isForeground(download!))
                        .finally(() => {
                            active.delete(download!);
                            requests.delete(url);
                            drain();
                        })
                        .then(resolve, reject);
                };
            });
            download = { owners: new Set(), start, promise };
            requests.set(url, download);
            queue.push(download);
        }
        download.owners.add(priority);
        return download.promise;
    });
    drain();
    await Promise.all(pending);
}

export async function importWithResourceRecovery<T>(load: () => Promise<T>, urls: string[], priority: ModuleLoadPriority): Promise<T> {
    try {
        return await load();
    } catch (error) {
        if (!isModuleTransportFailure(error)) throw error;
        const failed = urls.filter((url) => error.message.includes(url));
        const resources = failed.length ? failed : urls.filter((url) => !new URL(url).pathname.endsWith(".css"));
        try {
            await retryPageResources(resources, priority);
        } catch (failure) {
            if (failure instanceof PageResourceError) throw new PageResourceError(failure.resource, failure.message, failure.status, error, true);
            throw failure;
        }
        try {
            return await load();
        } catch (failure) {
            // Some browsers retain a rejected module map entry even after transport recovers.
            if (!isModuleTransportFailure(failure)) throw failure;
            throw new PageResourceError(resources[0] || "", "页面脚本未能恢复，请保存手头的内容后重新加载页面。", undefined, failure, true);
        }
    }
}

function isModuleTransportFailure(error: unknown): error is TypeError {
    return error instanceof TypeError && /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Failed to load module script/i.test(error.message);
}

export function loadStylesheetWithRecovery(initialLink: HTMLLinkElement, url: string, priority: ModuleLoadPriority, clear: () => void): Promise<void> {
    let link = initialLink;
    const waitForLink = () =>
        new Promise<void>((resolve, reject) => {
            const loaded = () => {
                link.removeEventListener("error", failed);
                resolve();
            };
            const failed = () => {
                link.removeEventListener("load", loaded);
                reject(new PageResourceError(url, "页面样式加载失败"));
            };
            link.addEventListener("load", loaded, { once: true });
            link.addEventListener("error", failed, { once: true });
        });
    return waitForLink()
        .catch(async () => {
            link.remove();
            await retryPageResources([url], priority);
            link = initialLink.cloneNode() as HTMLLinkElement;
            const pending = waitForLink();
            initialLink.ownerDocument.head.appendChild(link);
            await pending;
        })
        .catch((error: unknown) => {
            link.remove();
            clear();
            throw error;
        });
}

function isForeground(download: Download) {
    return [...download.owners].some((owner) => owner.foreground);
}

function drain() {
    while (active.size < MAX_ACTIVE_PRELOADS && queue.length) {
        const next = queue.findIndex(isForeground);
        if (next === -1 && [...active].filter((download) => !isForeground(download)).length >= MAX_BACKGROUND_PRELOADS) return;
        const [download] = queue.splice(next === -1 ? 0 : next, 1);
        active.add(download);
        download.start();
    }
}

async function fetchResource(url: string, foreground: boolean) {
    const expectedType = new URL(url).pathname.endsWith(".css") ? /^text\/css(?:;|$)/i : /(?:javascript|ecmascript)/i;
    for (let attempt = 0; attempt < 3; attempt += 1) {
        let retryable = true;
        try {
            const response = await fetch(url, { credentials: "same-origin", priority: foreground ? "high" : "low" });
            if (!response.ok) {
                retryable = response.status >= 500 || response.status === 408 || response.status === 429;
                await response.body?.cancel().catch(() => undefined);
                throw new PageResourceError(url, `页面资源读取失败（${response.status}）`, response.status);
            }
            const type = response.headers.get("Content-Type") || "";
            if (!expectedType.test(type)) {
                retryable = false;
                await response.body?.cancel().catch(() => undefined);
                throw new PageResourceError(url, "页面资源返回了错误的脚本或样式类型", response.status);
            }
            // Complete the body so the subsequent module/link load can reuse the immutable HTTP cache.
            await response.arrayBuffer();
            return;
        } catch (error) {
            if (!retryable || attempt === 2 || globalThis.navigator?.onLine === false) {
                throw error instanceof PageResourceError ? error : new PageResourceError(url, "页面资源下载中断", undefined, error);
            }
            await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
        }
    }
}
