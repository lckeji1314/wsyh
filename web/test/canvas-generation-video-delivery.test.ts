import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import localforage from "localforage";

import { buildGenerationTaskNodeResult } from "@/lib/canvas/canvas-generation-task-sync";
import { getActiveUserScope, setActiveUserScope } from "@/lib/user-scope";
import { apiClient } from "@/services/api/request";
import { updateAdminOSSSetting } from "@/services/api/admin-settings";
import { clearResourceAccessCache, getResourceAccess, getResourceAccessInvalidationSnapshot, invalidateResourceAccessForSettings, subscribeResourceAccessInvalidation, updateUserOSSSetting } from "@/services/api/resources";
import type { GenerationTask } from "@/services/api/task-center";
import { applyCanvasGenerationTaskNodeEffect } from "@/services/canvas-generation-consumer";
import * as resourceCache from "@/services/resource-blob-cache";
import { useAssetStore, withAssetStorePersistenceSuppressed } from "@/stores/use-asset-store";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

const originalAdapter = apiClient.defaults.adapter;
const originalAssets = useAssetStore.getState().assets;
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
let cacheRead: ReturnType<typeof spyOn<typeof resourceCache, "getCachedResourceBlob">>;

const node: CanvasNodeData = { id: "video-node", title: "视频", type: CanvasNodeType.Video, position: { x: 0, y: 0 }, width: 320, height: 180, metadata: { taskId: "video-task", status: "loading" } };
const task: GenerationTask = {
    id: "video-task",
    type: "canvas_video",
    status: "succeeded",
    prompt: "镜头",
    attempts: 1,
    createdAt: "",
    updatedAt: "",
    resultJson: JSON.stringify({ video: { dataUrl: "https://stale.invalid/video.mp4", storageKey: "resource:generated-video", width: 1920, height: 1080, bytes: 12345, durationMs: 5000, mimeType: "video/mp4" } }),
};

beforeEach(() => {
    clearResourceAccessCache();
    cacheRead = spyOn(resourceCache, "getCachedResourceBlob").mockRejectedValue(new DOMException("Download timed out", "TimeoutError"));
});

function resourceCacheBrowser(scope: string) {
    const values = new Map<string, string>([["yingce:active-user-scope", scope]]);
    let blocked = false;
    const listeners = new Map<string, ((event: { key: string | null }) => void)[]>();
    const localStorage = {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => {
            if (blocked) throw new DOMException("Storage is full", "QuotaExceededError");
            values.set(key, value);
        },
        removeItem: (key: string) => values.delete(key),
    };
    Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: {
            localStorage,
            addEventListener: (name: string, listener: (event: { key: string | null }) => void) => listeners.set(name, [...(listeners.get(name) || []), listener]),
            removeEventListener: (name: string, listener: (event: { key: string | null }) => void) =>
                listeners.set(
                    name,
                    (listeners.get(name) || []).filter((registered) => registered !== listener),
                ),
        },
    });
    return {
        values,
        blockWrites: () => {
            blocked = true;
        },
        storageEvent: (key: string) => listeners.get("storage")?.forEach((listener) => listener({ key })),
    };
}

function accessResponse(config: Parameters<Exclude<typeof originalAdapter, unknown[] | string | undefined>>[0], url: string) {
    const requests = JSON.parse(config.data);
    return {
        config,
        headers: {},
        status: 200,
        statusText: "OK",
        data: { code: 0, data: { items: requests.map((item: { resourceId: string }) => ({ access: { resourceId: item.resourceId, url, delivery: "cdn", refreshAt: new Date(Date.now() + 60_000).toISOString() } })) } },
    };
}

describe("存储分发配置与访问缓存", () => {
    for (const kind of ["user", "platform"] as const) {
        test(`${kind}保存成功后通知消费者并重新签发地址`, async () => {
            resourceCacheBrowser(`save-${kind}`);
            let url = "https://old.example.test/image.png";
            let calls = 0;
            apiClient.defaults.adapter = async (config) => {
                if (config.method === "patch") {
                    url = "https://new.example.test/image.png";
                    return { config, headers: {}, status: 200, statusText: "OK", data: { code: 0, data: { setting: {} } } };
                }
                calls += 1;
                return accessResponse(config, url);
            };
            let notifications = 0;
            const unsubscribe = subscribeResourceAccessInvalidation(() => (notifications += 1));
            try {
                expect((await getResourceAccess("resource:image", "copy")).url).toContain("old.example");
                if (kind === "platform") await updateAdminOSSSetting({ cdnBaseUrl: "https://new.example.test" });
                else
                    await updateUserOSSSetting({
                        enabled: true,
                        provider: "s3",
                        s3Preset: "custom",
                        region: "auto",
                        endpoint: "https://origin.example.test",
                        cdnBaseUrl: "https://new.example.test",
                        bucket: "bucket",
                        accessKeyId: "test",
                        pathPrefix: "assets",
                        pathStyle: true,
                    });
                expect(notifications).toBe(1);
                expect((await getResourceAccess("resource:image", "copy")).url).toContain("new.example");
                expect(calls).toBe(2);
            } finally {
                unsubscribe();
            }
        });
    }

    test("localStorage不可写时并发读取使用稳定的内存代号", async () => {
        const browser = resourceCacheBrowser("quota-concurrent");
        browser.blockWrites();
        apiClient.defaults.adapter = async (config) => accessResponse(config, "https://media.example.test/image.png");
        const results = await Promise.all([getResourceAccess("resource:first", "copy"), getResourceAccess("resource:second", "copy")]);
        expect(results.map((item) => item.resourceId)).toEqual(["first", "second"]);
    });

    test("localStorage写入失败后展示地址不读写持久缓存", async () => {
        const browser = resourceCacheBrowser("quota-display");
        browser.blockWrites();
        const getItem = spyOn(localforage, "getItem").mockResolvedValue(null);
        const setItem = spyOn(localforage, "setItem").mockResolvedValue(null);
        apiClient.defaults.adapter = async (config) => accessResponse(config, "https://media.example.test/image.png");
        try {
            expect((await getResourceAccess("resource:image", "display")).resourceId).toBe("image");
            expect(getItem.mock.calls.some(([key]) => String(key).startsWith("resource-access-v1:"))).toBe(false);
            expect(setItem.mock.calls.some(([key]) => String(key).startsWith("resource-access-v1:"))).toBe(false);
        } finally {
            getItem.mockRestore();
            setItem.mockRestore();
        }
    });

    test("失效期间的旧持久化写入不会替换新代地址", async () => {
        resourceCacheBrowser("persist-race");
        const stored = new Map<string, unknown>();
        const started = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        let writes = 0;
        let calls = 0;
        const getItem = spyOn(localforage, "getItem").mockImplementation(async (key) => stored.get(key) ?? null);
        const setItem = spyOn(localforage, "setItem").mockImplementation(async (key, value) => {
            if (key.startsWith("resource-access-v1:") && ++writes === 1) {
                started.resolve();
                await release.promise;
            }
            stored.set(key, value);
            return value;
        });
        const removeItem = spyOn(localforage, "removeItem").mockImplementation(async (key) => {
            stored.delete(key);
        });
        const keys = spyOn(localforage, "keys").mockImplementation(async () => [...stored.keys()]);
        apiClient.defaults.adapter = async (config) => accessResponse(config, `https://media.example.test/${++calls}.png`);
        try {
            const stale = getResourceAccess("resource:image", "display").then(
                () => "unexpected success",
                (error: DOMException) => error.name,
            );
            await started.promise;
            invalidateResourceAccessForSettings("user");
            const fresh = await getResourceAccess("resource:image", "display");
            release.resolve();
            expect(await stale).toBe("AbortError");
            expect(fresh.url).toEndWith("/2.png");
            expect((await getResourceAccess("resource:image", "display")).url).toBe(fresh.url);
            expect([...stored.values()].some((value) => typeof value === "string" && value.includes(fresh.url))).toBe(true);
        } finally {
            release.resolve();
            getItem.mockRestore();
            setItem.mockRestore();
            removeItem.mockRestore();
            keys.mockRestore();
        }
    });

    test("跨标签广播被禁用时仍可读取资源和保存后失效", async () => {
        resourceCacheBrowser("blocked-channel");
        Object.defineProperty(window, "BroadcastChannel", {
            value: class {
                constructor() {
                    throw new DOMException("Blocked", "SecurityError");
                }
            },
        });
        apiClient.defaults.adapter = async (config) => accessResponse(config, "https://media.example.test/image.png");
        expect((await getResourceAccess("resource:image", "copy")).resourceId).toBe("image");
        expect(() => invalidateResourceAccessForSettings("user")).not.toThrow();
    });

    test("轮换写入失败时强制刷新仍丢弃旧in-flight", async () => {
        const browser = resourceCacheBrowser("quota-refresh");
        const started = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        let calls = 0;
        apiClient.defaults.adapter = async (config) => {
            const call = ++calls;
            if (call === 1) {
                started.resolve();
                await release.promise;
            }
            return accessResponse(config, `https://media.example.test/${call}.png`);
        };
        const stale = getResourceAccess("resource:image", "copy").then(
            () => "unexpected success",
            (error: DOMException) => error.name,
        );
        await started.promise;
        browser.blockWrites();
        const refreshed = await getResourceAccess("resource:image", "copy", "original", "", { forceRefresh: true });
        release.resolve();
        expect(refreshed.url).toEndWith("/2.png");
        expect(await stale).toBe("AbortError");
        expect(calls).toBe(2);
    });

    test("其他标签的当前epoch驱动订阅且延迟事件不会回退", async () => {
        const browser = resourceCacheBrowser("other-tab");
        apiClient.defaults.adapter = async (config) => accessResponse(config, "https://media.example.test/image.png");
        let notifications = 0;
        const unsubscribe = subscribeResourceAccessInvalidation(() => (notifications += 1));
        try {
            await getResourceAccess("resource:image", "copy");
            const key = "resource-access-epoch-v1:other-tab";
            browser.values.set(key, "new-unique-epoch");
            browser.storageEvent(key);
            const revision = getResourceAccessInvalidationSnapshot();
            browser.storageEvent(key);
            expect(notifications).toBe(1);
            expect(getResourceAccessInvalidationSnapshot()).toBe(revision);
        } finally {
            unsubscribe();
        }
    });

    test("其他资源的版本事件不会覆盖排队中的请求", async () => {
        const browser = resourceCacheBrowser("version-event");
        let calls = 0;
        apiClient.defaults.adapter = async (config) => {
            calls += 1;
            return accessResponse(config, "https://media.example.test/image.png");
        };
        const first = getResourceAccess("resource:image", "copy");
        browser.storageEvent("resource-access-version-v1:version-event:another-resource");
        const second = getResourceAccess("resource:image", "copy");
        const results = await Promise.all([first, second]);
        expect(results.map((item) => item.url)).toEqual(["https://media.example.test/image.png", "https://media.example.test/image.png"]);
        expect(calls).toBe(1);
    });

    test("保存期间的旧响应不得交给订阅后的消费者", async () => {
        resourceCacheBrowser("stale-result");
        const started = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        apiClient.defaults.adapter = async (config) => {
            started.resolve();
            await release.promise;
            return accessResponse(config, "https://old.example.test/image.png");
        };
        const stale = getResourceAccess("resource:image", "copy").then(
            () => "unexpected success",
            (error: DOMException) => error.name,
        );
        await started.promise;
        invalidateResourceAccessForSettings("user");
        release.resolve();
        expect(await stale).toBe("AbortError");
    });
});

afterEach(() => {
    cacheRead.mockRestore();
    apiClient.defaults.adapter = originalAdapter;
    clearResourceAccessCache();
    withAssetStorePersistenceSuppressed(() => useAssetStore.setState({ assets: originalAssets }));
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else delete (globalThis as { window?: unknown }).window;
});

function playbackAdapter(onAccess?: () => void) {
    apiClient.defaults.adapter = async (config) => {
        expect(config.url).toBe("/resources/access");
        const requests = JSON.parse(config.data);
        expect(requests).toEqual([{ resourceId: "generated-video", purpose: "display", variant: "playback" }]);
        onAccess?.();
        return { config, headers: {}, status: 200, statusText: "OK", data: { code: 0, data: { items: [{ access: { url: "https://media.example.test/playback.mp4", delivery: "origin" } }] } } };
    };
}

describe("生成视频交付", () => {
    test("整段缓存超时不影响已持久化视频通过播放地址回填", async () => {
        playbackAdapter();
        const result = await buildGenerationTaskNodeResult(node, task);
        expect(result.metadata).toMatchObject({
            content: "https://media.example.test/playback.mp4",
            storageKey: "resource:generated-video",
            status: "success",
            taskStatus: "succeeded",
            bytes: 12345,
            durationMs: 5000,
            naturalWidth: 1920,
            naturalHeight: 1080,
        });
        expect(cacheRead).not.toHaveBeenCalled();
    });

    test("缺少字节数时保留未知值，不依赖整段下载补齐元数据", async () => {
        playbackAdapter();
        const result = await buildGenerationTaskNodeResult(node, { ...task, resultJson: JSON.stringify({ video: { storageKey: "resource:generated-video" } }) });
        expect(result.metadata).toMatchObject({ bytes: 0, mimeType: "video/mp4", status: "success" });
    });

    for (const message of ["资源不存在或已被删除", "无权访问资源"]) {
        test(`${message}时仍报告失败，不回退任务旧地址`, async () => {
            apiClient.defaults.adapter = async (config) => ({ config, headers: {}, status: 200, statusText: "OK", data: { code: 0, data: { items: [{ error: { msg: message } }] } } });
            await expect(buildGenerationTaskNodeResult(node, task)).rejects.toThrow(message);
            expect(cacheRead).not.toHaveBeenCalled();
        });
    }

    test("播放地址解析期间取消后不提交画布或发布成功节点", async () => {
        const controller = new AbortController();
        playbackAdapter(() => controller.abort());
        withAssetStorePersistenceSuppressed(() =>
            useAssetStore.setState({
                assets: [
                    {
                        id: "generated-asset",
                        kind: "video",
                        title: "视频",
                        coverUrl: "",
                        tags: [],
                        createdAt: "",
                        updatedAt: "",
                        data: { url: "https://stale.invalid/video.mp4", storageKey: "resource:generated-video", width: 1920, height: 1080, bytes: 12345, mimeType: "video/mp4" },
                    },
                ],
            }),
        );
        let publications = 0;
        await expect(
            applyCanvasGenerationTaskNodeEffect({
                projectId: "canvas",
                nodeId: node.id,
                task,
                output: { outputIndex: 0, mediaType: "video", materializedAssetId: "generated-asset" },
                effectKey: "attach-node:video-task:video-node:0",
                signal: controller.signal,
                nodesRef: { current: [node] },
                setNodes: () => {
                    publications += 1;
                },
            }),
        ).rejects.toMatchObject({ name: "AbortError" });
        expect(publications).toBe(0);
    });

    test("播放地址解析期间切换账号会保留AbortError", async () => {
        const values = new Map<string, string>();
        Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) } } });
        setActiveUserScope("video-owner");
        playbackAdapter(() => setActiveUserScope("other-owner"));
        await expect(buildGenerationTaskNodeResult(node, task)).rejects.toMatchObject({ name: "AbortError" });
        expect(getActiveUserScope()).toBe("other-owner");
    });
});
