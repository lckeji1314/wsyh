import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import type { CreationConversation } from "@/pages/create/creation-types";
import type { CreationSidebarHistorySource } from "@/hooks/use-creation-sidebar-history";
import type { HistoryDetail, HistoryMutation } from "@/services/api/creation-history";

const dom = new Window({ url: "http://localhost/" });
for (const [key, value] of Object.entries({
    window: dom,
    document: dom.document,
    navigator: dom.navigator,
    localStorage: dom.localStorage,
    HTMLElement: dom.HTMLElement,
    SVGElement: dom.SVGElement,
    ShadowRoot: dom.ShadowRoot,
    Element: dom.Element,
    Node: dom.Node,
    Event: dom.Event,
    MouseEvent: dom.MouseEvent,
    ResizeObserver: dom.ResizeObserver,
    MutationObserver: dom.MutationObserver,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    IS_REACT_ACT_ENVIRONMENT: true,
}))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
mock.module("@/stores/use-user-store", () => ({ useUserStore: (selector: (state: { hydrated: boolean }) => unknown) => selector({ hydrated: true }) }));
mock.module("@/stores/use-appearance-store", () => ({ useAppearanceStore: (selector: (state: { appearance: { brandName: string } }) => unknown) => selector({ appearance: { brandName: "影策" } }) }));
let load: () => Promise<CreationConversation[] | null> = async () => [];
let saveFailure: Error | null = null;
let saveGate: Promise<void> | null = null;
const save = mock(async (_conversations: CreationConversation[]) => {
    if (saveGate) await saveGate;
    if (saveFailure) throw saveFailure;
});
let syncCache: string | null = null;
const remoteRows = new Map<string, HistoryDetail>();
const { removeCreationConversationSnapshot, updateCreationConversationSnapshot, persistableCreationConversations } = await import("@/services/creation-conversation-store");
mock.module("@/services/creation-conversation-store", () => ({ loadCreationConversations: () => load(), saveCreationConversations: save, removeCreationConversationSnapshot, updateCreationConversationSnapshot, persistableCreationConversations }));
mock.module("@/lib/localforage-storage", () => ({
    localForageStorageForScope: () => ({
        getItem: async () => syncCache || JSON.stringify({ version: 1, conversations: await load(), bases: {}, deleted: [], removedMessages: {}, conflicts: [] }),
        setItem: async (_key: string, value: string) => {
            await save(JSON.parse(value).conversations);
            syncCache = value;
        },
    }),
}));
mock.module("@/services/creation-history-media", () => ({
    creationHistoryMedia: () => async (message: unknown) => message,
    restoreHistoryMedia: (message: unknown) => message,
}));
mock.module("@/services/api/creation-history", () => ({
    creationHistoryAPI: () => ({
        list: async () => ({ items: [...remoteRows.values()], next: "" }),
        get: async (id: string) => structuredClone(remoteRows.get(id)),
        sync: async (id: string, mutation: HistoryMutation) => {
            const existing = (await load())?.find((item) => item.id === id);
            const row = structuredClone(remoteRows.get(id) || { id, title: existing?.title || id, updatedAt: existing?.updatedAt || "2026-11-10T00:00:00Z", revision: 0, metadataRevision: 0, deleted: false, messages: [], conflicts: [] });
            if (mutation.metadata) {
                row.title = mutation.metadata.title;
                row.canvasId = mutation.metadata.canvasId;
                row.metadataRevision++;
            }
            if (mutation.delete) row.deleted = true;
            for (const message of mutation.messages || []) row.messages = [...row.messages.filter((item) => item.id !== message.id), { ...message, revision: message.revision + 1 }];
            row.revision++;
            remoteRows.set(id, row);
            return structuredClone(row);
        },
    }),
}));
const { act, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App, ConfigProvider } = await import("antd");
const { MemoryRouter, useLocation, useNavigate } = await import("react-router");
const { setActiveUserScope } = await import("@/lib/user-scope");
const { clearCreationConversationSnapshot, writeCreationConversationSnapshot, readCreationConversationSnapshot, readCreationConversationNavigation } = await import("@/services/creation-conversation-snapshot");
const { useCreationSidebarHistory } = await import("@/hooks/use-creation-sidebar-history");
const { waitForCreationHistoryWrites } = await import("@/services/creation-conversation-history");
const { useCreationConversationRoute } = await import("@/pages/create/use-creation-conversation-route");
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let history: ReturnType<typeof useCreationSidebarHistory>;
let newCount = 0;
let selected: string[] = [];
const video: CreationConversation = { id: "video", title: "视频对话", updatedAt: "2026-11-10T01:00:00Z", messages: [{ id: "m1", role: "user", mode: "video", content: "镜头", createdAt: "2026-11-10T00:00:00Z" }] };
const text: CreationConversation = { ...video, id: "text", title: "文本对话", updatedAt: "2026-11-10T00:00:00Z", messages: [{ ...video.messages[0], mode: "text" }] };
function History({ userId, source }: { userId: string; source?: CreationSidebarHistorySource }) {
    history = useCreationSidebarHistory(userId, source);
    return <p>{history.items.map((item) => item.title).join("|")}</p>;
}
function Page({ ready, busy }: { ready: boolean; busy: boolean }) {
    const [activeId, setActiveId] = useState("text");
    const location = useLocation();
    const navigate = useNavigate();
    const selectRoute = useCreationConversationRoute({
        scope: "user-a",
        ready,
        activeId,
        canSelect: !busy,
        ids: ["text", "video", "new-id"],
        onSelect: (id) => {
            selected.push(id);
            setActiveId(id);
        },
        onNew: () => {
            newCount++;
            setActiveId("new-id");
            return "new-id";
        },
    });
    return (
        <>
            <output>
                {activeId}|{location.search}
            </output>
            <button onClick={() => navigate("/?conversation=video")}>video</button>
            <button
                onClick={() => {
                    setActiveId("text");
                    selectRoute("text");
                }}
            >
                drawer
            </button>
        </>
    );
}
async function renderPage(initial: string, ready = true, busy = false) {
    await act(async () =>
        root.render(
            <MemoryRouter initialEntries={[initial]}>
                <Page ready={ready} busy={busy} />
            </MemoryRouter>,
        ),
    );
}
async function renderHistory(userId = "user-a", source?: CreationSidebarHistorySource, pathname = "/") {
    await act(async () =>
        root.render(
            <MemoryRouter initialEntries={[pathname]}>
                <ConfigProvider theme={{ token: { motion: false } }}>
                    <App>
                        <History userId={userId} source={source} />
                    </App>
                </ConfigProvider>
            </MemoryRouter>,
        ),
    );
}
async function eventually(check: () => void) {
    const deadline = Date.now() + 1500;
    let failure: unknown;
    do {
        try {
            check();
            return;
        } catch (error) {
            failure = error;
        }
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 10));
        });
    } while (Date.now() < deadline);
    throw failure;
}
beforeEach(() => {
    setActiveUserScope("user-a");
    clearCreationConversationSnapshot();
    newCount = 0;
    selected = [];
    save.mockClear();
    saveFailure = null;
    saveGate = null;
    syncCache = null;
    remoteRows.clear();
    load = async () => [text, video];
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
});
afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    clearCreationConversationSnapshot();
});
afterAll(() => dom.happyDOM.abort());

test("真实历史 hook 读取创作记录，过滤空对话，按时间与最近模式展示", async () => {
    await renderHistory();
    await eventually(() =>
        expect(history.items.map((item) => [item.id, item.mode])).toEqual([
            ["video", "video"],
            ["text", "text"],
        ]),
    );
    await act(async () => writeCreationConversationSnapshot("user-a", [text, { ...video, messages: [...video.messages, { ...video.messages[0], mode: "image" }] }, { ...text, id: "empty", messages: [] }]));
    expect(history.items.map((item) => [item.id, item.mode])).toEqual([
        ["video", "image"],
        ["text", "text"],
    ]);
});

test("磁盘迟到结果不能覆盖首页新快照；切换账号立即隐藏旧记录", async () => {
    let resolveLoad!: (value: CreationConversation[]) => void;
    load = () =>
        new Promise((resolve) => {
            resolveLoad = resolve;
        });
    await renderHistory();
    await act(async () => writeCreationConversationSnapshot("user-a", [video]));
    await act(async () => resolveLoad([text]));
    expect(history.items.map((item) => item.id)).toEqual(["video"]);
    setActiveUserScope("user-b");
    load = async () => [];
    await renderHistory("user-b");
    await eventually(() => expect(history.loading).toBe(false));
    expect(history.items).toEqual([]);
    expect(readCreationConversationSnapshot("user-a")).toBeNull();
});

test("历史加载失败显示错误，重试后恢复", async () => {
    load = async () => {
        throw new Error("storage unavailable");
    };
    await renderHistory();
    await eventually(() => expect(history.error).toBe("storage unavailable"));
    expect(history.loading).toBe(false);
    load = async () => [video];
    await act(async () => history.refetch());
    await eventually(() => expect(history.items[0]?.id).toBe("video"));
    expect(history.error).toBe("");
});

test("置顶优先并保留当前空对话，搜索内容包含消息正文和创作模式", async () => {
    const pinned: CreationConversation = { ...text, pinnedAt: "2026-11-09T00:00:00Z", messages: [{ ...text.messages[0], content: "夜晚的海边分镜" }] };
    const empty: CreationConversation = { ...text, id: "empty-active", messages: [] };
    const source: CreationSidebarHistorySource = {
        conversations: [video, pinned, empty, { ...empty, id: "empty-hidden" }],
        activeId: empty.id,
        canSelect: true,
        onNew: () => {},
        onSelect: () => {},
        onRename: () => {},
        onTogglePin: () => {},
        onDelete: () => {},
    };
    load = mock(async () => []);
    await renderHistory("user-a", source);
    expect(load).not.toHaveBeenCalled();
    expect(history.items.map((item) => item.id)).toEqual(["text", "video", "empty-active"]);
    expect(history.items[0].searchable).toContain("夜晚的海边分镜");
    expect(history.items[0].searchable).toContain("agent");
    expect(history.items[1].searchable).toContain("视频");
    expect(history.items[0].pinnedAt).toBe(pinned.pinnedAt);
    expect(history.activeId).toBe(empty.id);
});

test("首页 source 操作使用最新完整对话，不另写本地快照，切换账号后拒绝旧操作", async () => {
    const source: CreationSidebarHistorySource = {
        conversations: [video, text],
        activeId: "video",
        canSelect: true,
        onNew: mock(() => {}),
        onSelect: mock((_conversation: CreationConversation) => {}),
        onRename: mock(async (_conversation: CreationConversation, _title: string) => {}),
        onTogglePin: mock(async (_conversation: CreationConversation) => {}),
        onDelete: mock((_conversation: CreationConversation) => {}),
    };
    await renderHistory("user-a", source);
    const updated = { ...video, title: "更新后的完整对话" };
    await renderHistory("user-a", { ...source, conversations: [updated, text] });
    await act(async () => {
        await history.rename("video", "  海边镜头  ");
        await history.togglePin("video");
        history.deleteConversation("video");
        history.onSelect?.("video");
        history.onNew?.();
    });
    expect(source.onRename).toHaveBeenCalledWith(updated, "海边镜头");
    expect(source.onTogglePin).toHaveBeenCalledWith(updated);
    expect(source.onDelete).toHaveBeenCalledWith(updated);
    expect(source.onSelect).toHaveBeenCalledWith(updated);
    expect(source.onNew).toHaveBeenCalledTimes(1);
    expect(save).not.toHaveBeenCalled();
    setActiveUserScope("user-b");
    await expect(history.rename("video", "跨账号修改")).rejects.toThrow();
    await expect(history.togglePin("video")).rejects.toThrow();
    history.onSelect?.("text");
    history.onNew?.();
    expect(source.onRename).toHaveBeenCalledTimes(1);
    expect(source.onTogglePin).toHaveBeenCalledTimes(1);
    expect(source.onSelect).toHaveBeenCalledTimes(1);
    expect(source.onNew).toHaveBeenCalledTimes(1);
});

test("跨页重命名与置顶串行保存最新快照，保留消息与更新时间", async () => {
    await renderHistory("user-a", undefined, "/canvas");
    await eventually(() => expect(history.items).toHaveLength(2));
    await act(async () => {
        await Promise.all([history.rename("video", "海边分镜"), history.togglePin("video")]);
    });
    expect(save.mock.calls.length).toBeGreaterThanOrEqual(2);
    const saved = readCreationConversationSnapshot<CreationConversation>("user-a")!.find((conversation) => conversation.id === "video")!;
    expect(saved.title).toBe("海边分镜");
    expect(saved.pinnedAt).toBeDefined();
    expect(saved.messages).toEqual(video.messages);
    expect(saved.updatedAt).toBe(video.updatedAt);
    expect(save.mock.calls.at(-1)![0].find((conversation) => conversation.id === "video")).toEqual(saved);
    expect(remoteRows.get("video")?.title).toBe("海边分镜");
});

test("保存失败不发布成功快照，后续重试可以恢复", async () => {
    await renderHistory("user-a", undefined, "/canvas");
    await eventually(() => expect(history.items).toHaveLength(2));
    const previous = readCreationConversationSnapshot("user-a");
    saveFailure = new Error("disk full");
    await act(async () => expect(history.rename("video", "暂不能保存")).rejects.toThrow("disk full"));
    expect(readCreationConversationSnapshot("user-a")).toBe(previous);
    saveFailure = null;
    await act(async () => history.rename("video", "已重试保存"));
    expect(history.items.find((item) => item.id === "video")?.title).toBe("已重试保存");
});

test("跨页保存中进入首页，等候完成后保留新快照并拒绝尚未开始的跨页写入", async () => {
    await renderHistory("user-a", undefined, "/canvas");
    await eventually(() => expect(history.items).toHaveLength(2));
    let releaseSave!: () => void;
    saveGate = new Promise<void>((resolve) => {
        releaseSave = resolve;
    });
    const rename = history.rename("video", "回首页仍保留的新标题");
    const queuedPin = history.togglePin("video").then(
        () => null,
        (error: unknown) => error,
    );
    await eventually(() => expect(save).toHaveBeenCalledTimes(1));
    await renderPage("/", false);
    expect(readCreationConversationNavigation("user-a")?.canSelect).toBe(false);
    let restored = false;
    const waiting = waitForCreationHistoryWrites("user-a").then(() => {
        restored = true;
    });
    await act(async () => {
        await Promise.resolve();
    });
    expect(restored).toBe(false);
    await act(async () => {
        releaseSave();
        await rename;
        await waiting;
    });
    expect(await queuedPin).toBeInstanceOf(Error);
    expect(save).toHaveBeenCalledTimes(1);
    const saved = readCreationConversationSnapshot<CreationConversation>("user-a")!.find((conversation) => conversation.id === "video")!;
    expect(saved.title).toBe("回首页仍保留的新标题");
    expect(saved.pinnedAt).toBeUndefined();
    expect(saved.updatedAt).toBe(video.updatedAt);
    expect(restored).toBe(true);
    await renderPage("/", true);
    expect(readCreationConversationNavigation("user-a")?.canSelect).toBe(true);
});

test("跨页在途写入失败会结束首页等待，保留可恢复的原始快照", async () => {
    await renderHistory("user-a", undefined, "/canvas");
    await eventually(() => expect(history.items).toHaveLength(2));
    const previous = readCreationConversationSnapshot("user-a");
    let releaseSave!: () => void;
    saveGate = new Promise<void>((resolve) => {
        releaseSave = resolve;
    });
    saveFailure = new Error("disk unavailable");
    const rename = history.rename("video", "不应发布的标题").then(
        () => null,
        (error: unknown) => error,
    );
    await eventually(() => expect(save).toHaveBeenCalledTimes(1));
    await renderPage("/", false);
    let restored = false;
    const waiting = waitForCreationHistoryWrites("user-a").then(() => {
        restored = true;
    });
    await act(async () => {
        await Promise.resolve();
    });
    expect(restored).toBe(false);
    await act(async () => {
        releaseSave();
        await waiting;
    });
    expect(await rename).toEqual(saveFailure);
    expect(restored).toBe(true);
    expect(readCreationConversationSnapshot("user-a")).toBe(previous);
    await renderPage("/", true);
    expect(readCreationConversationNavigation("user-a")?.canSelect).toBe(true);
});

test("深链接等待首页恢复后选择正确对话，内部抽屉同步 URL", async () => {
    await renderPage("/?conversation=video", false);
    expect(selected).toEqual([]);
    await renderPage("/?conversation=video", true);
    expect(selected).toEqual(["video"]);
    expect(host.querySelector("output")?.textContent).toBe("video|?conversation=video");
    expect(readCreationConversationNavigation("user-a")?.activeId).toBe("video");
    await act(async () => host.querySelectorAll<HTMLButtonElement>("button")[1].click());
    expect(host.querySelector("output")?.textContent).toBe("text|?conversation=text");
});

test("新建只执行一次，URL 替换为真实身份", async () => {
    await renderPage("/?conversation=new");
    await renderPage("/?conversation=new");
    expect(newCount).toBe(1);
    expect(host.querySelector("output")?.textContent).toBe("new-id|?conversation=new-id");
});

test("忙碌时拒绝切换，任务结束不自动执行旧请求", async () => {
    await renderPage("/?conversation=video", true, true);
    expect(selected).toEqual([]);
    expect(host.querySelector("output")?.textContent).toBe("text|?conversation=text");
    await renderPage("/?conversation=video", true, false);
    expect(selected).toEqual([]);
    expect(readCreationConversationNavigation("user-a")?.canSelect).toBe(true);
});
