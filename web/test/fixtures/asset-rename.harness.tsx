import { afterAll, expect, mock, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import type { VideoAsset } from "@/stores/use-asset-store";
import type { OfficialAsset, OfficialAssetImportResult, OfficialAssetPage } from "@/services/api/official-assets";

const dom = new Window({ url: "http://localhost/assets" });
Object.defineProperty(dom.Element.prototype, "animate", { configurable: true, value: undefined });
Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    navigator: dom.navigator,
    HTMLElement: dom.HTMLElement,
    HTMLInputElement: dom.HTMLInputElement,
    HTMLBodyElement: dom.HTMLBodyElement,
    HTMLHtmlElement: dom.HTMLHtmlElement,
    Element: dom.Element,
    Node: dom.Node,
    SVGElement: dom.SVGElement,
    ShadowRoot: dom.ShadowRoot,
    Event: dom.Event,
    MouseEvent: dom.MouseEvent,
    KeyboardEvent: dom.KeyboardEvent,
    MutationObserver: dom.MutationObserver,
    ResizeObserver: dom.ResizeObserver,
    requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
    cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
    getComputedStyle: dom.getComputedStyle.bind(dom),
    IS_REACT_ACT_ENVIRONMENT: true,
});
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App, ConfigProvider } = await import("antd");
const { AssetRenameModal } = await import("@/pages/assets/asset-rename-modal");
const { OfficialAssetsPanel } = await import("@/pages/assets/official-assets-panel");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { useUserStore } = await import("@/stores/use-user-store");
const { getActiveUserScope, setActiveUserScope } = await import("@/lib/user-scope");
const { ApiError } = await import("@/services/api/request");
const officialApi = await import("@/services/api/official-assets");
const resourceApi = await import("@/services/api/resources");
const assets = await import("@/stores/use-asset-store");
const sync = await import("@/services/user-data-sync");
const api = await import("@/services/api/user-data");

afterAll(() => dom.happyDOM.abort());

test("读取完整素材再改名；远端失败保持原名和弹窗，成功保留视频与业务引用", async () => {
    const full: VideoAsset = {
        id: "video-1",
        kind: "video",
        title: "生成视频",
        coverUrl: "",
        tags: ["样片"],
        folderId: "folder-1",
        createdAt: "2026-11-01",
        updatedAt: "2026-11-02",
        metadata: { taskId: "task-1", projectIds: ["project-1"] },
        data: { url: "/api/resources/video-1/file", storageKey: "resource:video-1", width: 1280, height: 720, durationMs: 5000, bytes: 100, mimeType: "video/mp4" },
    };
    const load = spyOn(sync, "loadAssetsForUse").mockImplementation(async () => {
        assets.withAssetStorePersistenceSuppressed(() => assets.useAssetStore.setState({ assets: [full] }));
    });
    const persist = spyOn(assets, "flushAssetStorePersistence").mockResolvedValue(undefined);
    const write = spyOn(api, "upsertRemoteAsset").mockRejectedValue(new Error("保存失败"));
    const updated: string[] = [];
    let closed = false;
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
        await act(async () =>
            root.render(
                <App>
                    <AssetRenameModal
                        asset={{ ...full, metadata: {} }}
                        onClose={() => {
                            closed = true;
                        }}
                        onSaved={async (_id, name) => {
                            updated.push(name);
                        }}
                    />
                </App>,
            ),
        );
        const field = document.querySelector<HTMLInputElement>("#asset-rename-title")!;
        await act(async () => {
            Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(field, "雨夜重逢");
            field.dispatchEvent(new dom.Event("input", { bubbles: true }));
        });
        const save = async () => {
            await act(async () => {
                field.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true }));
            });
        };
        await save();
        expect(load).toHaveBeenCalledWith(["video-1"], { refresh: true });
        expect(assets.useAssetStore.getState().assets[0].title).toBe("生成视频");
        expect(closed).toBe(false);
        expect(updated).toEqual([]);
        expect(write.mock.calls[0][0]).toMatchObject({ title: "雨夜重逢", kind: "video", data: full.data, metadata: full.metadata, folderId: full.folderId });
        write.mockResolvedValue({ asset: { id: full.id, title: "雨夜重逢", createdAt: full.createdAt, updatedAt: full.updatedAt } });
        await save();
        expect(updated).toEqual(["雨夜重逢"]);
        expect(closed).toBe(true);
        expect(assets.useAssetStore.getState().assets[0]).toMatchObject({ title: "雨夜重逢", data: full.data, metadata: full.metadata });
    } finally {
        load.mockRestore();
        persist.mockRestore();
        write.mockRestore();
        await act(async () => root.unmount());
        host.remove();
    }
});

const officialAsset: OfficialAsset = {
    id: "official-character",
    resourceId: "official-resource",
    title: "官方视频示例",
    description: "视频创作参考",
    mediaType: "video",
    category: "material",
    tags: ["视频"],
    sourceName: "示例来源",
    sourceUrl: "https://source.example/character",
    licenseNote: "列表中的旧授权",
    usageNote: "列表中的旧使用说明",
    status: "published",
    sortOrder: 0,
    coverStorageKey: "",
    width: 0,
    height: 0,
    durationMs: 0,
    size: 0,
    publishedAt: "2026-11-01",
    updatedAt: "2026-11-02",
    imported: false,
};
const importedOfficial: OfficialAssetImportResult = {
    alreadyImported: false,
    asset: {
        id: "personal-import",
        kind: "video",
        category: "material",
        status: "confirmed",
        primaryVersionId: "version-1",
        title: officialAsset.title,
        coverUrl: "",
        tags: [],
        data: {
            storageKey: "resource:official-resource",
            width: 0,
            height: 0,
            bytes: 0,
            mimeType: "video/mp4",
            officialAssetId: officialAsset.id,
            officialTitle: officialAsset.title,
            sourceName: officialAsset.sourceName,
            sourceUrl: officialAsset.sourceUrl,
            licenseNote: officialAsset.licenseNote,
            usageNote: officialAsset.usageNote,
            importedAt: "2026-11-30",
            resourceId: officialAsset.resourceId,
        },
        createdAt: "2026-11-30",
        updatedAt: "2026-11-30",
    },
};
const officialPage = (): OfficialAssetPage => ({ items: [{ ...officialAsset }], kindCounts: { video: 1 }, categoryCounts: { material: 1 }, page: 1, pageSize: 40, total: 1, hasMore: false });

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((yes, no) => {
        resolve = yes;
        reject = no;
    });
    return { promise, resolve, reject };
}

async function settleOfficial(milliseconds = 15) {
    await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, milliseconds));
    });
}

async function waitForOfficial(condition: () => boolean) {
    for (let attempt = 0; attempt < 50; attempt++) {
        if (condition()) return;
        await settleOfficial();
    }
    throw new Error(`官方库界面没有进入预期状态：${document.body.textContent}`);
}

function officialButton(label: string, scope: ParentNode = document) {
    const button = [...scope.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.getAttribute("aria-label") === label || item.textContent?.trim() === label);
    expect(button, `找不到按钮 ${label}`).toBeDefined();
    return button!;
}

function createOfficialHarness() {
    const originalUser = useUserStore.getState().user;
    const originalScope = getActiveUserScope();
    const originalAssets = assets.useAssetStore.getState().assets;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity, refetchOnWindowFocus: false } } });
    const list = spyOn(officialApi, "fetchOfficialAssets").mockImplementation(async () => officialPage());
    const detail = spyOn(officialApi, "fetchOfficialAsset").mockResolvedValue({ ...officialAsset, licenseNote: "详情接口当前授权", usageNote: "详情接口当前使用说明" });
    const write = spyOn(officialApi, "importOfficialAssetToLibrary").mockResolvedValue(importedOfficial);
    const media = spyOn(resourceApi, "getResourceAccess").mockResolvedValue({
        resourceId: officialAsset.resourceId,
        requestedVariant: "playback",
        actualVariant: "playback",
        url: "/api/resources/official-resource/file",
        delivery: "platform-local",
        issuedAt: "2026-11-30",
        refreshAt: "2026-12-01",
        revision: "fixture",
    });
    const onImported = mock(() => {});
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    let unmounted = false;
    const account = (id: string) => {
        setActiveUserScope(id);
        useUserStore.setState({ user: { id, username: id, displayName: id, role: "user", status: "active" } });
    };
    return {
        client,
        list,
        detail,
        write,
        media,
        onImported,
        host,
        account,
        async render() {
            await act(async () => {
                account("official-user-a");
                root.render(
                    <QueryClientProvider client={client}>
                        <ConfigProvider theme={{ token: { motion: false } }}>
                            <App>
                                <OfficialAssetsPanel gridDensity={8} onGridDensityChange={() => {}} onImported={onImported} />
                            </App>
                        </ConfigProvider>
                    </QueryClientProvider>,
                );
            });
            await waitForOfficial(() => Boolean(host.querySelector(".official-asset-card")));
        },
        async unmount() {
            if (!unmounted) await act(async () => root.unmount());
            unmounted = true;
        },
        async dispose() {
            if (!unmounted) await act(async () => root.unmount());
            list.mockRestore();
            detail.mockRestore();
            write.mockRestore();
            media.mockRestore();
            client.clear();
            host.remove();
            assets.withAssetStorePersistenceSuppressed(() => assets.useAssetStore.setState({ assets: originalAssets }));
            useUserStore.setState({ user: originalUser });
            setActiveUserScope(originalScope);
        },
    };
}

test("官方素材搜索、媒体类型和业务分类通过真实控件传入列表请求", async () => {
    const harness = createOfficialHarness();
    try {
        await harness.render();
        const field = harness.host.querySelector<HTMLInputElement>('input[aria-label="搜索官方素材"]')!;
        expect(field).not.toBeNull();
        await act(async () => {
            Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(field, "  雨夜  ");
            field.dispatchEvent(new dom.Event("input", { bubbles: true }));
            const video = [...harness.host.querySelectorAll<HTMLButtonElement>('nav[aria-label="官方素材类型"] button')].find((button) => button.querySelector("span")?.textContent === "视频")!;
            video.click();
        });
        await waitForOfficial(() => harness.list.mock.calls.some(([params]) => params.q === "雨夜" && params.mediaType === "video"));
        const category = harness.host.querySelector<HTMLInputElement>('[role="combobox"][aria-label="官方素材业务分类"]')!;
        expect(category).not.toBeNull();
        await act(async () => category.dispatchEvent(new dom.MouseEvent("mousedown", { bubbles: true })));
        await waitForOfficial(() => Boolean(document.querySelector('.ant-select-item-option[title="场景"]')));
        await act(async () => (document.querySelector('.ant-select-item-option[title="场景"]') as HTMLElement).click());
        await waitForOfficial(() => harness.list.mock.calls.some(([params]) => params.category === "environment" && params.q === "雨夜" && params.mediaType === "video"));
        expect(harness.list.mock.calls.at(-1)?.[0]).toMatchObject({ page: 1, pageSize: 40, q: "雨夜", mediaType: "video", category: "environment" });
        await act(async () => officialButton("清除筛选", harness.host).click());
        await waitForOfficial(() => harness.list.mock.calls.at(-1)?.[0].q === undefined && harness.list.mock.calls.at(-1)?.[0].mediaType === "all");
        expect(harness.list.mock.calls.at(-1)?.[0].category).toBe("all");
    } finally {
        await harness.dispose();
    }
});

test("官方素材导入失败不标已加入，重试成功前阻止重复提交", async () => {
    const harness = createOfficialHarness();
    const first = deferred<OfficialAssetImportResult>();
    const second = deferred<OfficialAssetImportResult>();
    harness.write.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
    try {
        await harness.render();
        await act(async () => {
            const add = officialButton(`加入我的素材：${officialAsset.title}`, harness.host);
            add.click();
            add.click();
        });
        expect(harness.write).toHaveBeenCalledTimes(1);
        expect(harness.onImported).not.toHaveBeenCalled();
        await act(async () => first.reject(new Error("导入请求失败")));
        await waitForOfficial(() => document.body.textContent?.includes("导入请求失败") === true);
        expect(harness.host.textContent).not.toContain("已加入");
        expect(harness.client.getQueriesData<OfficialAssetPage>({ queryKey: ["official-assets-library", "official-user-a"] })[0]?.[1]?.items[0].imported).toBe(false);
        await act(async () => {
            const add = officialButton(`加入我的素材：${officialAsset.title}`, harness.host);
            add.click();
            add.click();
        });
        expect(harness.write).toHaveBeenCalledTimes(2);
        const staleList = deferred<OfficialAssetPage>();
        harness.list.mockImplementation(async () => ({ ...officialPage(), items: [{ ...officialAsset, imported: true }] })).mockImplementationOnce(() => staleList.promise);
        await act(async () => {
            void harness.client.refetchQueries({ queryKey: ["official-assets-library", "official-user-a"] });
        });
        await act(async () => second.resolve(importedOfficial));
        await waitForOfficial(() => harness.host.textContent?.includes("已加入") === true);
        await act(async () => staleList.resolve(officialPage()));
        await settleOfficial();
        expect(officialButton(`已加入：${officialAsset.title}`, harness.host).disabled).toBe(true);
        expect(harness.onImported).toHaveBeenCalledTimes(1);
        expect(harness.client.getQueriesData<OfficialAssetPage>({ queryKey: ["official-assets-library", "official-user-a"] })[0]?.[1]?.items[0].imported).toBe(true);
    } finally {
        await harness.dispose();
    }
});

test("官方详情预览可重试，重新读取返回404时不显示列表或缓存中的旧授权", async () => {
    const harness = createOfficialHarness();
    try {
        await harness.render();
        await act(async () => officialButton(`查看 ${officialAsset.title} 详情`, harness.host).click());
        await waitForOfficial(() => document.querySelector('[role="dialog"]')?.textContent?.includes("详情接口当前授权") === true);
        const dialog = document.querySelector('[role="dialog"]')!;
        expect(dialog.textContent).not.toContain("列表中的旧授权");
        await waitForOfficial(() => Boolean(dialog.querySelector("video")));
        const originalVideo = dialog.querySelector("video")!;
        await act(async () => originalVideo.dispatchEvent(new dom.Event("error")));
        await waitForOfficial(() => dialog.textContent?.includes("此视频暂时无法播放") === true);
        await act(async () => officialButton("重试预览", dialog).click());
        await waitForOfficial(() => Boolean(dialog.querySelector("video")) && dialog.querySelector("video") !== originalVideo);
        expect(dialog.querySelector("video")!.getAttribute("src")).toBe(originalVideo.getAttribute("src"));
        expect(harness.media.mock.calls.at(-1)?.[2]).toBe("original");
        expect(dialog.textContent).not.toContain("此视频暂时无法播放");
        await act(async () => (dialog.querySelector(".ant-drawer-close") as HTMLButtonElement).click());
        await waitForOfficial(() => !document.querySelector('[role="dialog"]'));
        const request = deferred<OfficialAsset>();
        harness.detail.mockImplementationOnce(() => request.promise);
        await act(async () => officialButton(`查看 ${officialAsset.title} 详情`, harness.host).click());
        await waitForOfficial(() => harness.detail.mock.calls.length === 2);
        expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("详情接口当前授权");
        await act(async () => request.reject(new ApiError("此素材已下架", { status: 404, code: 404 })));
        await waitForOfficial(() => document.querySelector('[role="dialog"]')?.textContent?.includes("无法查看此素材") === true);
        const failed = document.querySelector('[role="dialog"]')!;
        expect(failed.textContent).not.toContain("列表中的旧授权");
        expect(failed.textContent).not.toContain("详情接口当前授权");
        expect(failed.textContent).not.toContain("加入我的素材");
        expect(harness.write).not.toHaveBeenCalled();
    } finally {
        await harness.dispose();
    }
});

test("导入响应在账号切换后到达时不写入新账号缓存或通知刷新", async () => {
    const harness = createOfficialHarness();
    const request = deferred<OfficialAssetImportResult>();
    harness.write.mockImplementation(() => request.promise);
    try {
        await harness.render();
        await act(async () => officialButton(`加入我的素材：${officialAsset.title}`, harness.host).click());
        expect(harness.write).toHaveBeenCalledTimes(1);
        await act(async () => harness.account("official-user-b"));
        await waitForOfficial(() => harness.client.getQueriesData<OfficialAssetPage>({ queryKey: ["official-assets-library", "official-user-b"] }).some(([, page]) => Boolean(page?.items.length)));
        const newAccountAssets = assets.useAssetStore.getState().assets;
        const newAccountCache = harness.client.getQueriesData<OfficialAssetPage>({ queryKey: ["official-assets-library", "official-user-b"] });
        await act(async () => request.resolve(importedOfficial));
        await settleOfficial();
        expect(harness.onImported).not.toHaveBeenCalled();
        expect(harness.client.getQueriesData<OfficialAssetPage>({ queryKey: ["official-assets-library", "official-user-b"] })).toEqual(newAccountCache);
        expect(assets.useAssetStore.getState().assets).toBe(newAccountAssets);
        expect(harness.host.textContent).not.toContain("已加入");
    } finally {
        await harness.dispose();
    }
});

test("同账号离开官方面板后导入成功仍刷新个人素材缓存", async () => {
    const harness = createOfficialHarness();
    const request = deferred<OfficialAssetImportResult>();
    harness.write.mockImplementation(() => request.promise);
    try {
        await harness.render();
        harness.client.setQueryData(["asset-library", "official-user-a", 1], { assets: [], total: 0 });
        await act(async () => officialButton(`加入我的素材：${officialAsset.title}`, harness.host).click());
        await harness.unmount();
        await act(async () => request.resolve(importedOfficial));
        await settleOfficial();
        expect(harness.onImported).toHaveBeenCalledTimes(1);
        expect(harness.client.getQueryState(["asset-library", "official-user-a", 1])?.isInvalidated).toBe(true);
        expect(harness.client.getQueriesData<OfficialAssetPage>({ queryKey: ["official-assets-library", "official-user-a"] })[0]?.[1]?.items[0].imported).toBe(true);
    } finally {
        await harness.dispose();
    }
});
