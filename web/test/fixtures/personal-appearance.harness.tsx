import { afterAll, afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DEFAULT_CANVAS_APPEARANCE, normalizeCanvasAppearance } from "../../src/lib/canvas/agent-appearance";
import { useAppearanceStore } from "../../src/stores/use-appearance-store";
import { useUserStore } from "../../src/stores/use-user-store";

const dom = new Window({ url: "https://canvas.example/settings" });
const originals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({ window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage, HTMLElement: dom.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
const { useEffectiveCanvasAppearance } = await import("../../src/stores/use-appearance-preferences-store");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { MemoryRouter } = await import("react-router");
const { BannerAnnouncementsSlider } = await import("../../src/components/layout/banner-announcements-slider");
const { apiClient } = await import("../../src/services/api/request");
const initialAppearance = useAppearanceStore.getState().appearance;
const initialUser = useUserStore.getState().user;
let root: Root | undefined;
let container: HTMLDivElement;

function Preview() {
    const brand = useAppearanceStore((state) => state.appearance.brandName);
    const canvas = useEffectiveCanvasAppearance();
    return <output data-brand={brand} data-type={canvas.avatarType} data-bundle={canvas.avatarBundleResourceId} data-name={canvas.agentName} data-entry={canvas.live2dEntry} />;
}

async function render() {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
        root!.render(<Preview />);
    });
    return container.querySelector("output")!;
}

async function account(id: string | null) {
    await act(async () => {
        useUserStore.setState({ user: id ? ({ ...initialUser, id, role: "user", status: "active" } as NonNullable<typeof initialUser>) : null });
    });
}

afterEach(async () => {
    if (root)
        await act(async () => {
            root!.unmount();
        });
    root = undefined;
    container?.remove();
    useUserStore.setState({ user: initialUser });
    useAppearanceStore.setState({ appearance: initialAppearance });
    dom.localStorage.clear();
});

afterAll(() => {
    dom.happyDOM.abort();
    for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
    }
});

test("accounts follow the site brand and assistant when the administrator changes the appearance", async () => {
    const siteCanvas = { ...DEFAULT_CANVAS_APPEARANCE, agentName: "测试助手", avatarBundleResourceId: "site-bundle" };
    const site = { ...initialAppearance, brandName: "测试影棚", canvas: siteCanvas };
    useAppearanceStore.setState({ appearance: site });
    await account("creator-a");
    const output = await render();
    expect(output.dataset.brand).toBe(site.brandName);
    expect(output.dataset.type).toBe("bundle");
    expect(output.dataset.bundle).toBe("site-bundle");
    expect(output.dataset.name).toBe("测试助手");

    await account("creator-b");
    expect(output.dataset.brand).toBe(site.brandName);
    expect(output.dataset.bundle).toBe("site-bundle");

    const updatedSite = { ...site, brandName: "新影棚", canvas: { ...siteCanvas, agentName: "更新后的助手", avatarBundleResourceId: "new-bundle" } };
    await act(async () => {
        useAppearanceStore.setState({ appearance: updatedSite });
    });
    expect(output.dataset.brand).toBe(updatedSite.brandName);
    expect(output.dataset.name).toBe("更新后的助手");
    expect(output.dataset.bundle).toBe("new-bundle");
    await account(null);
    expect(output.dataset.brand).toBe(updatedSite.brandName);
    expect(output.dataset.bundle).toBe("new-bundle");
    expect(useAppearanceStore.getState().appearance).toBe(updatedSite);
});

test("legacy orb or incomplete live2d settings normalize cleanly to character roles", async () => {
    expect(normalizeCanvasAppearance({ avatarType: "orb" }).avatarType).toBe("bundle");
    expect(normalizeCanvasAppearance({ avatarType: "live2d", live2dResourceId: "", live2dEntry: "" }).avatarType).toBe("bundle");
    expect(normalizeCanvasAppearance({ avatarType: "live2d", live2dResourceId: "res-1", live2dEntry: "char.model3.json" }).avatarType).toBe("live2d");
});

test("announcement rotation pauses for reading and preserves the selected notice when the feed changes", async () => {
    const now = Date.now();
    const makeNotice = (id: string) => ({
        id,
        title: `Notice ${id}`,
        titleRuns: [],
        noticeType: "notice",
        stylePreset: "graphite",
        palette: null,
        labelText: "",
        ctaLabel: "",
        countdownMode: "none",
        countdownAt: null,
        status: "active",
        createdAt: new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString(),
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
    const key = ["active-banner-announcements"];
    const feed = (ids: string[]) => ({ banners: ids.map(makeNotice), serverTime: new Date().toISOString(), nextChangeAt: null });
    queryClient.setQueryData(key, feed(["a", "b"]));
    const originalTimeout = window.setTimeout.bind(window);
    const originalClear = window.clearTimeout.bind(window);
    const timers = new Map<number, () => void>();
    let serial = 900000;
    window.setTimeout = ((callback: TimerHandler, delay?: number, ...args: unknown[]) => {
        if (delay === 6000) {
            const id = ++serial;
            timers.set(id, callback as () => void);
            return id;
        }
        return originalTimeout(callback, delay, ...args);
    }) as typeof window.setTimeout;
    window.clearTimeout = ((id: number) => {
        if (!timers.delete(id)) originalClear(id);
    }) as typeof window.clearTimeout;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    try {
        await act(async () =>
            root!.render(
                <MemoryRouter>
                    <QueryClientProvider client={queryClient}>
                        <BannerAnnouncementsSlider />
                    </QueryClientProvider>
                </MemoryRouter>,
            ),
        );
        expect(container.querySelector(".banner-title")?.textContent).toBe("Notice a");
        expect(timers.size).toBe(1);
        const fire = async () => {
            const [id, callback] = [...timers.entries()][0]!;
            timers.delete(id);
            await act(async () => callback());
        };
        await fire();
        expect(container.querySelector(".banner-title")?.textContent).toBe("Notice b");
        const banner = container.querySelector(".announcement-banner")!;
        await act(async () => banner.dispatchEvent(new dom.MouseEvent("mouseover", { bubbles: true })));
        expect(timers.size).toBe(0);
        await act(async () => {
            queryClient.setQueryData(key, feed(["new", "a", "b"]));
            await new Promise((resolve) => originalTimeout(resolve, 0));
        });
        expect(container.querySelector(".banner-title")?.textContent).toBe("Notice b");
        await act(async () => banner.dispatchEvent(new dom.MouseEvent("mouseout", { bubbles: true })));
        expect(timers.size).toBe(1);
        const next = container.querySelectorAll<HTMLButtonElement>(".banner-step")[1]!;
        await act(async () => next.focus());
        expect(timers.size).toBe(0);
        await act(async () => next.click());
        expect(container.querySelector(".banner-title")?.textContent).toBe("Notice new");
        await act(async () => {
            queryClient.setQueryData(key, feed(["a", "b"]));
            await new Promise((resolve) => originalTimeout(resolve, 0));
        });
        expect(document.activeElement).toBe(next);
        expect(container.querySelector(".banner-title")?.textContent).toBe("Notice a");
        expect(timers.size).toBe(0);
        await act(async () => next.blur());
        expect(timers.size).toBe(1);
        expect(container.querySelector(".banner-control[aria-pressed]")).toBeNull();
        expect(container.querySelectorAll(".banner-controls button")).toHaveLength(3);
        await fire();
        expect(container.querySelector(".banner-title")?.textContent).toBe("Notice b");
        const previous = container.querySelectorAll<HTMLButtonElement>(".banner-step")[0]!;
        await act(async () => previous.click());
        expect(container.querySelector(".banner-title")?.textContent).toBe("Notice a");
        const dismiss = container.querySelector<HTMLButtonElement>(".banner-controls > button:last-child")!;
        await act(async () => dismiss.click());
        expect(container.querySelector(".announcement-banner")).toBeNull();
        expect(timers.size).toBe(0);
    } finally {
        await act(async () => root!.unmount());
        root = undefined;
        window.setTimeout = originalTimeout;
        window.clearTimeout = originalClear;
        queryClient.clear();
    }
});

test("announcement expiry remains local after a failed refresh and stops clocks while hidden or dismissed", async () => {
    const originalNow = Date.now;
    const originalTimeout = window.setTimeout.bind(window);
    const originalClearTimeout = window.clearTimeout.bind(window);
    const originalInterval = window.setInterval.bind(window);
    const originalClearInterval = window.clearInterval.bind(window);
    const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
    const originalAdapter = apiClient.defaults.adapter;
    const timers = new Map<number, { callback: () => void; due: number; repeat: number }>();
    let serial = 910000;
    let time = originalNow();
    let requests = 0;
    Date.now = () => time;
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    apiClient.defaults.adapter = async () => {
        requests += 1;
        throw new Error("offline boundary refresh");
    };
    window.setTimeout = ((callback: TimerHandler, delay = 0, ...args: unknown[]) => {
        if (typeof callback === "function" && delay > 0) {
            const id = ++serial;
            timers.set(id, { callback: () => callback(...args), due: time + delay, repeat: 0 });
            return id;
        }
        return originalTimeout(callback, delay, ...args);
    }) as typeof window.setTimeout;
    window.clearTimeout = ((id: number) => {
        if (!timers.delete(id)) originalClearTimeout(id);
    }) as typeof window.clearTimeout;
    window.setInterval = ((callback: TimerHandler, delay = 0, ...args: unknown[]) => {
        if (typeof callback === "function" && delay > 0) {
            const id = ++serial;
            timers.set(id, { callback: () => callback(...args), due: time + delay, repeat: delay });
            return id;
        }
        return originalInterval(callback, delay, ...args);
    }) as typeof window.setInterval;
    window.clearInterval = ((id: number) => {
        if (!timers.delete(id)) originalClearInterval(id);
    }) as typeof window.clearInterval;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
    const key = ["active-banner-announcements"];
    const baseTime = time;
    const makeNotice = (id: string, expires: number, countdown = false) => ({
        id,
        title: `Expiry ${id}`,
        titleRuns: [],
        noticeType: "notice",
        stylePreset: "graphite",
        palette: null,
        labelText: "",
        ctaLabel: "",
        countdownMode: countdown ? "end" : "none",
        countdownAt: countdown ? new Date(expires).toISOString() : null,
        endsAt: countdown ? null : new Date(expires).toISOString(),
        status: "active",
        createdAt: new Date(baseTime).toISOString(),
        updatedAt: new Date(baseTime).toISOString(),
    });
    queryClient.setQueryData(key, { banners: [makeNotice("a", baseTime + 10000), makeNotice("b", baseTime + 20000)], serverTime: new Date(baseTime).toISOString(), nextChangeAt: new Date(baseTime + 10000).toISOString() });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const advance = async (milliseconds: number) => {
        const target = time + milliseconds;
        for (;;) {
            const next = [...timers.entries()].filter(([, timer]) => timer.due <= target).sort((left, right) => left[1].due - right[1].due)[0];
            if (!next) break;
            const [id, timer] = next;
            time = timer.due;
            if (timer.repeat) timer.due += timer.repeat;
            else timers.delete(id);
            await act(async () => {
                timer.callback();
                await new Promise((resolve) => originalTimeout(resolve, 0));
            });
        }
        time = target;
    };
    const visibility = async (value: "hidden" | "visible") => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value });
        await act(async () => document.dispatchEvent(new dom.Event("visibilitychange")));
    };
    try {
        await act(async () =>
            root!.render(
                <MemoryRouter>
                    <QueryClientProvider client={queryClient}>
                        <BannerAnnouncementsSlider />
                    </QueryClientProvider>
                </MemoryRouter>,
            ),
        );
        expect(container.querySelector(".banner-title")?.textContent).toBe("Expiry a");
        await visibility("hidden");
        expect(timers.size).toBe(0);
        await advance(1000);
        await visibility("visible");
        await advance(9000);
        expect(container.querySelector(".banner-title")?.textContent).toBe("Expiry b");
        await advance(25);
        expect(requests).toBe(1);
        await advance(9975);
        expect(container.querySelector(".announcement-banner")).toBeNull();
        expect(timers.size).toBe(0);
        await act(async () => {
            queryClient.setQueryData(key, { banners: [makeNotice("c", time + 10000, true)], serverTime: new Date(time).toISOString(), nextChangeAt: new Date(time + 10000).toISOString() });
            await new Promise((resolve) => originalTimeout(resolve, 0));
        });
        expect(container.querySelector(".banner-title")?.textContent).toBe("Expiry c");
        expect(timers.size).toBeGreaterThan(0);
        await visibility("hidden");
        expect(timers.size).toBe(0);
        await visibility("visible");
        const dismiss = container.querySelector<HTMLButtonElement>(".banner-controls > button:last-child")!;
        await act(async () => dismiss.click());
        expect(container.querySelector(".announcement-banner")).toBeNull();
        expect(timers.size).toBe(0);
    } finally {
        await act(async () => root!.unmount());
        root = undefined;
        queryClient.clear();
        Date.now = originalNow;
        window.setTimeout = originalTimeout;
        window.clearTimeout = originalClearTimeout;
        window.setInterval = originalInterval;
        window.clearInterval = originalClearInterval;
        apiClient.defaults.adapter = originalAdapter;
        if (originalVisibility) Object.defineProperty(document, "visibilityState", originalVisibility);
        else Reflect.deleteProperty(document, "visibilityState");
    }
});
