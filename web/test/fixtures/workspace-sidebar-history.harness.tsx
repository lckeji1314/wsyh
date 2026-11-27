import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import type { CanvasLibrarySummary } from "@/services/api/user-data";
import type { CreationSidebarHistorySource } from "@/hooks/use-creation-sidebar-history";

const dom = new Window({ url: "http://localhost/" });
for (const [key, value] of Object.entries({
    window: dom,
    document: dom.document,
    navigator: dom.navigator,
    localStorage: dom.localStorage,
    HTMLElement: dom.HTMLElement,
    HTMLInputElement: dom.HTMLInputElement,
    SVGElement: dom.SVGElement,
    ShadowRoot: dom.ShadowRoot,
    Element: dom.Element,
    Node: dom.Node,
    Event: dom.Event,
    MouseEvent: dom.MouseEvent,
    KeyboardEvent: dom.KeyboardEvent,
    ResizeObserver: dom.ResizeObserver,
    MutationObserver: dom.MutationObserver,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
    cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
    IS_REACT_ACT_ENVIRONMENT: true,
})) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}

let canSelect = true;
let activeId = "conversation-1";
const conversations = Array.from({ length: 12 }, (_, index) => ({
    id: `conversation-${index + 1}`,
    title: `创作 ${index + 1}`,
    mode: (["video", "image", "text"] as const)[index % 3],
    updatedAt: "2026-11-10T00:00:00Z",
    pinnedAt: undefined as string | undefined,
    searchable: `创作 ${index + 1} ${index >= 5 ? "海边分镜" : "室内分镜"}`,
}));
const renameConversation = mock(async (_id: string, _title: string) => {});
const togglePin = mock(async (_id: string) => {});
const exportConversation = mock((_id: string) => {});
const deleteConversation = mock((_id: string) => {});
const renameCanvas = mock(async (_id: string, _title: string) => {});
const exportProject = mock(async (_id: string) => {});
const deleteProject = mock((_id: string) => {});
const newConversation = mock(() => {});
const selectConversation = mock((_id: string) => {});
const useHistory = mock((_userId: string, source?: CreationSidebarHistorySource) => ({
    items: conversations,
    loading: false,
    error: "",
    refetch: () => {},
    activeId,
    canSelect,
    rename: renameConversation,
    togglePin,
    exportConversation,
    deleteConversation,
    onNew: source ? newConversation : undefined,
    onSelect: source ? selectConversation : undefined,
}));
mock.module("@/hooks/use-creation-sidebar-history", () => ({ useCreationSidebarHistory: useHistory }));
mock.module("@/hooks/use-sidebar-canvas-actions", () => ({ useSidebarCanvasActions: () => ({ rename: renameCanvas, exportProject, deleteProject, busyId: "" }) }));
mock.module("@/stores/use-user-store", () => ({ useUserStore: (selector: (state: { hydrated: boolean }) => unknown) => selector({ hydrated: true }) }));
mock.module("@/lib/workspace-route-modules", () => ({ loadCanvasProjectPage: async () => ({}) }));
mock.module("@/stores/use-config-store", () => ({ resolveBackendApiUrl: (url: string) => url }));
mock.module("@/components/cached-resource-image", () => ({ CachedResourceImage: () => null }));

const calls: Array<{ page: number; pageSize: number; signal?: AbortSignal }> = [];
let failPage = 0;
let holdPage = 0;
let releasePage: (() => void) | undefined;
let overlapping = false;
const projects: CanvasLibrarySummary[] = Array.from({ length: 12 }, (_, index) => ({ id: `canvas-${index + 1}`, title: `画布 ${index + 1}`, createdAt: "2026-11-10T00:00:00Z", updatedAt: "2026-11-10T00:00:00Z", nodeCount: 0, previewNodes: [] }));
mock.module("@/services/api/user-data", () => ({
    listRemoteCanvasProjectsPage: async (options: { page: number; pageSize: number; signal?: AbortSignal }) => {
        calls.push(options);
        if (holdPage === options.page)
            await new Promise<void>((resolve) => {
                releasePage = resolve;
            });
        if (failPage === options.page) throw new Error("offline");
        const start = (options.page - 1) * options.pageSize;
        const pageProjects = projects.slice(start, start + options.pageSize);
        if (overlapping && options.page === 2) pageProjects[0] = projects[4];
        return { projects: pageProjects, page: options.page, pageSize: options.pageSize, total: projects.length, hasMore: options.page < 3 };
    },
}));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App, ConfigProvider } = await import("antd");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { MemoryRouter, useLocation } = await import("react-router");
await import("@/i18n");
const { WorkspaceSidebarHistory } = await import("@/components/layout/workspace-sidebar-history");
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
let client: InstanceType<typeof QueryClient>;
let navigated = 0;
function Location() {
    const location = useLocation();
    return (
        <output>
            {location.pathname}
            {location.search}
        </output>
    );
}
async function render(userId = "user-a", conversationSource?: CreationSidebarHistorySource) {
    await act(async () =>
        root.render(
            <QueryClientProvider client={client}>
                <MemoryRouter>
                    <ConfigProvider theme={{ token: { motion: false } }}>
                        <App>
                            <WorkspaceSidebarHistory
                                userId={userId}
                                conversationSource={conversationSource}
                                onNavigate={() => {
                                    navigated++;
                                }}
                            />
                            <Location />
                        </App>
                    </ConfigProvider>
                </MemoryRouter>
            </QueryClientProvider>,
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
function section(label: string) {
    return host.querySelector<HTMLElement>(`section[aria-label="${label}"]`)!;
}
function rows(label: string) {
    return section(label).querySelectorAll("li");
}
function button(label: string, group: string) {
    const found = [...section(group).querySelectorAll("button")].find((element) => element.textContent?.trim() === label);
    expect(found).toBeDefined();
    return found!;
}
async function click(label: string, group: string) {
    await act(async () => button(label, group).click());
}
async function type(input: HTMLInputElement, value: string) {
    await act(async () => {
        input.focus();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
    });
}
async function menuAction(group: string, index: number, label: string) {
    await eventually(() => expect(document.querySelectorAll('.ant-dropdown:not(.ant-dropdown-hidden) [role="menuitem"]')).toHaveLength(0));
    await act(async () => rows(group)[index].querySelector<HTMLButtonElement>(".workspace-history-actions")!.click());
    let item: HTMLElement | undefined;
    await eventually(() => {
        item = [...document.querySelectorAll<HTMLElement>('.ant-dropdown:not(.ant-dropdown-hidden) [role="menuitem"]')].find((element) => element.textContent?.trim() === label);
        expect(item).toBeDefined();
    });
    await act(async () => item!.click());
}
async function startRename(group: string, index = 0) {
    await act(async () => rows(group)[index].querySelector<HTMLButtonElement>(".workspace-history-rename-action")!.click());
    const input = section(group).querySelector<HTMLInputElement>(".workspace-history-rename-input");
    expect(input).not.toBeNull();
    return input!;
}

beforeEach(() => {
    calls.length = 0;
    failPage = 0;
    holdPage = 0;
    releasePage = undefined;
    overlapping = false;
    canSelect = true;
    activeId = "conversation-1";
    navigated = 0;
    for (const action of [renameConversation, togglePin, exportConversation, deleteConversation, renameCanvas, exportProject, deleteProject, newConversation, selectConversation, useHistory]) action.mockClear();
    for (const conversation of conversations) conversation.pinnedAt = undefined;
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
});
afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    host.remove();
});
afterAll(() => dom.happyDOM.abort());

test("两组首屏最多五条，创作对话用视频、图片、文本图标并链接到首页", async () => {
    await render();
    await eventually(() => expect(rows("画布项目")).toHaveLength(5));
    expect(rows("创作记录")).toHaveLength(5);
    expect(calls.map(({ page, pageSize }) => [page, pageSize])).toEqual([[1, 5]]);
    expect(calls[0].signal).toBeInstanceOf(AbortSignal);
    expect([...section("创作记录").querySelectorAll('.workspace-history-thumb[role="img"]')].slice(0, 3).map((node) => node.getAttribute("aria-label"))).toEqual(["视频", "图片", "文本"]);
    await act(async () => section("创作记录").querySelectorAll<HTMLAnchorElement>("li a")[1].click());
    expect(host.querySelector("output")?.textContent).toBe("/?conversation=conversation-2");
    expect(navigated).toBe(1);
});

test("每次追加五条，末页停止，收起后重新展开复用缓存", async () => {
    await render();
    await eventually(() => expect(rows("画布项目")).toHaveLength(5));
    await click("加载更多", "创作记录");
    expect(rows("创作记录")).toHaveLength(10);
    await click("加载更多", "画布项目");
    await eventually(() => expect(rows("画布项目")).toHaveLength(10));
    await click("加载更多", "画布项目");
    await eventually(() => expect(rows("画布项目")).toHaveLength(12));
    expect([...section("画布项目").querySelectorAll("button")].some((node) => node.textContent?.includes("加载更多"))).toBe(false);
    await click("收起", "画布项目");
    expect(rows("画布项目")).toHaveLength(5);
    await click("加载更多", "画布项目");
    expect(rows("画布项目")).toHaveLength(10);
    expect(calls.map((call) => call.page)).toEqual([1, 2, 3]);
});

test("下一页失败保留已加载记录，重试同一页且不重复条目", async () => {
    await render();
    await eventually(() => expect(rows("画布项目")).toHaveLength(5));
    failPage = 2;
    await click("加载更多", "画布项目");
    await eventually(() => expect(section("画布项目").querySelector('[role="alert"]')).not.toBeNull());
    expect(rows("画布项目")).toHaveLength(5);
    failPage = 0;
    overlapping = true;
    await click("重试", "画布项目");
    await eventually(() => expect(rows("画布项目")).toHaveLength(9));
    expect(new Set([...rows("画布项目")].map((row) => row.textContent)).size).toBe(9);
    expect(calls.map((call) => call.page)).toEqual([1, 2, 2]);
});

test("加载中禁止重复点击，完成后只追加一页", async () => {
    await render();
    await eventually(() => expect(rows("画布项目")).toHaveLength(5));
    holdPage = 2;
    await click("加载更多", "画布项目");
    await eventually(() => expect(button("加载中…", "画布项目").disabled).toBe(true));
    await click("加载中…", "画布项目");
    expect(calls.map((call) => call.page)).toEqual([1, 2]);
    await act(async () => releasePage?.());
    await eventually(() => expect(rows("画布项目")).toHaveLength(10));
});

test("创作中阻止切换和新建，账号切换将两组重置为五条", async () => {
    canSelect = false;
    await render();
    await eventually(() => expect(rows("画布项目")).toHaveLength(5));
    const second = section("创作记录").querySelectorAll<HTMLAnchorElement>("li a")[1];
    expect(second.getAttribute("aria-disabled")).toBe("true");
    await act(async () => second.click());
    await act(async () => section("创作记录").querySelector<HTMLAnchorElement>('a[aria-label="新建对话"]')!.click());
    expect(host.querySelector("output")?.textContent).toBe("/");
    expect(navigated).toBe(0);
    await click("加载更多", "创作记录");
    await click("加载更多", "画布项目");
    await eventually(() => expect(rows("画布项目")).toHaveLength(10));
    await render("user-b");
    await eventually(() => expect(rows("画布项目")).toHaveLength(5));
    expect(rows("创作记录")).toHaveLength(5);
    expect(calls.map((call) => call.page)).toEqual([1, 2, 1]);
});

test("对话全文搜索先过滤再分页，修改搜索词后重置首屏", async () => {
    await render();
    const search = section("创作记录").querySelector<HTMLInputElement>('input[aria-label="搜索历史对话"]')!;
    await type(search, "海边分镜");
    expect(rows("创作记录")).toHaveLength(5);
    expect(section("创作记录").querySelector("li a")?.getAttribute("href")).toBe("/?conversation=conversation-6");
    await click("加载更多", "创作记录");
    expect(rows("创作记录")).toHaveLength(7);
    await type(search, "室内分镜");
    expect(rows("创作记录")).toHaveLength(5);
    expect(section("创作记录").querySelector("li a")?.getAttribute("href")).toBe("/?conversation=conversation-1");
    await type(search, "不存在的内容");
    expect(rows("创作记录")).toHaveLength(0);
    expect(section("创作记录").textContent).toContain("没有找到匹配的对话");
    await type(search, "");
    expect(rows("创作记录")).toHaveLength(5);
});

test("对话更多菜单按记录 ID 调用置顶、取消置顶、导出和删除，不触发导航", async () => {
    await render();
    await menuAction("创作记录", 1, "置顶对话");
    expect(togglePin).toHaveBeenLastCalledWith("conversation-2");
    conversations[1].pinnedAt = "2026-11-11T00:00:00Z";
    await render();
    await menuAction("创作记录", 1, "取消置顶");
    expect(togglePin).toHaveBeenCalledTimes(2);
    await menuAction("创作记录", 1, "导出对话");
    expect(exportConversation).toHaveBeenCalledWith("conversation-2");
    await menuAction("创作记录", 1, "删除对话");
    expect(deleteConversation).toHaveBeenCalledWith("conversation-2");
    expect(navigated).toBe(0);
    expect(host.querySelector("output")?.textContent).toBe("/");
});

test("铅笔入口重命名：输入法 Enter 不提交，普通 Enter 提交一次，Escape 取消", async () => {
    await render();
    const input = await startRename("创作记录", 1);
    await type(input, "新的分镜标题");
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true })));
    expect(renameConversation).not.toHaveBeenCalled();
    expect(section("创作记录").querySelector(".workspace-history-rename-input")).toBe(input);
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(renameConversation).toHaveBeenCalledTimes(1);
    expect(renameConversation).toHaveBeenCalledWith("conversation-2", "新的分镜标题");
    const cancelled = await startRename("创作记录", 1);
    await type(cancelled, "不保存的标题");
    await act(async () => cancelled.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(renameConversation).toHaveBeenCalledTimes(1);
    expect(section("创作记录").querySelector(".workspace-history-rename-input")).toBeNull();
    expect(navigated).toBe(0);
});

test("画布铅笔入口失焦保存到对应画布，不切换页面", async () => {
    await render();
    await eventually(() => expect(rows("画布项目")).toHaveLength(5));
    const input = await startRename("画布项目", 2);
    expect(input.getAttribute("aria-label")).toBe("画布名称");
    await type(input, "重命名画布");
    await act(async () => input.blur());
    expect(renameCanvas).toHaveBeenCalledWith("canvas-3", "重命名画布");
    expect(renameConversation).not.toHaveBeenCalled();
    expect(navigated).toBe(0);
});

test("画布菜单导出与删除使用画布文案，并传递正确 ID", async () => {
    await render();
    await eventually(() => expect(rows("画布项目")).toHaveLength(5));
    await menuAction("画布项目", 2, "导出画布");
    expect(exportProject).toHaveBeenCalledWith("canvas-3");
    await menuAction("画布项目", 2, "删除");
    expect(deleteProject).toHaveBeenCalledWith("canvas-3");
    expect(exportConversation).not.toHaveBeenCalled();
    expect(deleteConversation).not.toHaveBeenCalled();
    expect(navigated).toBe(0);
});

test("首页传入 source 时新建与选择调用共享 hook，创作中仍阻止切换", async () => {
    const source: CreationSidebarHistorySource = {
        conversations: [],
        activeId: "conversation-1",
        canSelect: true,
        onNew: () => {},
        onSelect: () => {},
        onRename: () => {},
        onTogglePin: () => {},
        onDelete: () => {},
    };
    await render("user-a", source);
    expect(useHistory).toHaveBeenLastCalledWith("user-a", source);
    await act(async () => section("创作记录").querySelectorAll<HTMLAnchorElement>("li a")[1].click());
    expect(selectConversation).toHaveBeenCalledWith("conversation-2");
    await act(async () => section("创作记录").querySelector<HTMLAnchorElement>('a[aria-label="新建对话"]')!.click());
    expect(newConversation).toHaveBeenCalledTimes(1);
    expect(navigated).toBe(2);
    expect(host.querySelector("output")?.textContent).toBe("/");
    canSelect = false;
    await render("user-a", source);
    await act(async () => section("创作记录").querySelectorAll<HTMLAnchorElement>("li a")[1].click());
    await act(async () => section("创作记录").querySelector<HTMLAnchorElement>('a[aria-label="新建对话"]')!.click());
    expect(selectConversation).toHaveBeenCalledTimes(1);
    expect(newConversation).toHaveBeenCalledTimes(1);
    expect(navigated).toBe(2);
});
