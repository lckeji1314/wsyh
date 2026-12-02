import { SUPPORTED_LOCALES } from "../../src/i18n/locales";
import { afterAll, afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createJSONStorage } from "zustand/middleware";
import { DEFAULT_CANVAS_APPEARANCE } from "../../src/lib/canvas/agent-appearance";
import { DEFAULT_CLASSIC_SKIN } from "../../src/lib/skin-themes";
import { useAppearanceStore } from "../../src/stores/use-appearance-store";
import { useUserStore } from "../../src/stores/use-user-store";
import { personalAppearanceMessages } from "../../src/i18n/personal-appearance-messages";
import { longyingInkTheme } from "../../src/themes/longying-ink";
import { useThemePack } from "../../src/themes/use-theme-pack";
import { registerThemePack } from "../../src/themes/registry";

const dom = new Window({ url: "https://canvas.example/settings" });
const originals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({ window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage, HTMLElement: dom.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
const { useAppearancePreferencesStore, useEffectiveCanvasAppearance, usePersonalAppearancePreferences } = await import("../../src/stores/use-appearance-preferences-store");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { MemoryRouter } = await import("react-router");
const { BannerAnnouncementsSlider } = await import("../../src/components/layout/banner-announcements-slider");
const { apiClient } = await import("../../src/services/api/request");
useAppearancePreferencesStore.persist.setOptions({ storage: createJSONStorage(() => dom.localStorage) });
const initialAppearance = useAppearanceStore.getState().appearance;
const initialUser = useUserStore.getState().user;
let root: Root | undefined;
let container: HTMLDivElement;

function Preview() {
    const skin = useAppearanceStore((state) => state.appearance.activeSkin);
    const themePack = useThemePack();
    const canvas = useEffectiveCanvasAppearance();
    const preferences = usePersonalAppearancePreferences();
    return (
        <output
            data-skin={skin.id}
            data-pack={themePack?.id ?? ""}
            data-avatar={preferences.avatar}
            data-type={canvas.avatarType}
            data-bundle={canvas.avatarBundleResourceId}
            data-name={canvas.agentName}
            data-scope={canvas.avatarAssetScope ?? "public"}
            data-entry={canvas.live2dEntry}
        />
    );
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
    useAppearancePreferencesStore.setState({ byUser: {} });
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

test("account avatar preferences never override the active site theme", async () => {
    const siteSkin = longyingInkTheme.skin;
    const siteCanvas = { ...DEFAULT_CANVAS_APPEARANCE, agentName: "测试助手", avatarBundleResourceId: "site-bundle" };
    const site = { ...initialAppearance, activeSkin: siteSkin, canvas: siteCanvas };
    useAppearanceStore.setState({ appearance: site });
    await account("creator-a");
    const output = await render();
    expect(output.dataset.skin).toBe(siteSkin.id);
    expect(output.dataset.pack).toBe(longyingInkTheme.id);
    expect(output.dataset.bundle).toBe("site-bundle");
    await act(async () => {
        useAppearancePreferencesStore.getState().update("creator-a", { avatar: "classic" });
    });
    expect(output.dataset.skin).toBe(siteSkin.id);
    expect(output.dataset.pack).toBe(longyingInkTheme.id);
    expect(output.dataset.type).toBe("bundle");
    expect(output.dataset.bundle).toBe("");
    expect(output.dataset.name).toBe("测试助手");
    expect(useAppearanceStore.getState().appearance).toBe(site);
    await account("creator-b");
    expect(output.dataset.skin).toBe(siteSkin.id);
    expect(output.dataset.bundle).toBe("site-bundle");
    await act(async () => {
        useAppearancePreferencesStore.getState().update("creator-b", { avatar: "orb" });
    });
    expect(output.dataset.type).toBe("orb");
    const updatedSite = { ...site, activeSkin: DEFAULT_CLASSIC_SKIN };
    await act(async () => {
        useAppearanceStore.setState({ appearance: updatedSite });
    });
    expect(output.dataset.skin).toBe(DEFAULT_CLASSIC_SKIN.id);
    expect(output.dataset.pack).toBe("");
    await account("creator-a");
    expect(output.dataset.type).toBe("bundle");
    expect(output.dataset.skin).toBe(DEFAULT_CLASSIC_SKIN.id);
    expect(output.dataset.pack).toBe("");
    await account(null);
    expect(output.dataset.bundle).toBe("site-bundle");
    expect(output.dataset.skin).toBe(DEFAULT_CLASSIC_SKIN.id);
    expect(useAppearanceStore.getState().appearance).toBe(updatedSite);

    const pendingSkin = { ...siteSkin, id: "site-lazy-theme" };
    await act(async () => useAppearanceStore.setState({ appearance: { ...site, activeSkin: pendingSkin } }));
    expect(output.dataset.pack).toBe("");
    await act(async () => registerThemePack({ ...longyingInkTheme, id: pendingSkin.id, skin: pendingSkin }));
    expect(output.dataset.pack).toBe(pendingSkin.id);
    await act(async () => useAppearanceStore.setState({ appearance: updatedSite }));
    await act(async () => registerThemePack({ ...longyingInkTheme, id: "inactive-theme" }));
    expect(output.dataset.pack).toBe("");
});

test("avatar preferences survive reload without restoring a personal theme", async () => {
    const site = { ...initialAppearance, activeSkin: { ...DEFAULT_CLASSIC_SKIN, id: "site-custom" } };
    useAppearanceStore.setState({ appearance: site });
    await account("creator-a");
    useAppearancePreferencesStore.getState().update("creator-a", { avatar: "orb" });
    const serialized = dom.localStorage.getItem("canvas:personal-appearance");
    expect(serialized).toContain("creator-a");
    expect(serialized).not.toContain("skinId");
    const saved = JSON.parse(serialized!);
    saved.state.byUser["creator-a"].skinId = "longying-ink";
    useAppearancePreferencesStore.setState({ byUser: {} });
    dom.localStorage.setItem("canvas:personal-appearance", JSON.stringify(saved));
    await useAppearancePreferencesStore.persist.rehydrate();
    const output = await render();
    expect(output.dataset.avatar).toBe("orb");
    expect(output.dataset.skin).toBe("site-custom");
    expect(output.dataset.pack).toBe("");
    expect(useAppearancePreferencesStore.getState().byUser["creator-a"]).not.toHaveProperty("skinId");
    expect(() => useAppearancePreferencesStore.getState().update("", { avatar: "orb" })).toThrow();
    await act(async () => {
        useAppearancePreferencesStore.getState().update("creator-a", { avatar: "site" });
    });
    expect(output.dataset.skin).toBe("site-custom");
    expect(output.dataset.avatar).toBe("site");
    expect(useAppearanceStore.getState().appearance).toBe(site);
});

test("all supported interface languages include the personal appearance controls", () => {
    expect(Object.keys(personalAppearanceMessages)).toHaveLength(SUPPORTED_LOCALES.length);
    for (const messages of Object.values(personalAppearanceMessages)) {
        expect(Object.keys(messages).sort()).toEqual(Object.keys(personalAppearanceMessages["zh-CN"]).sort());
        expect(Object.values(messages).every((message) => message.trim().length > 0)).toBe(true);
    }
});

test("custom uploads keep private URLs, state mapping and account isolation after reload", async () => {
    await account("creator-a");
    const output = await render();
    await act(async () => {
        useAppearancePreferencesStore.getState().update("creator-a", { avatar: "custom", customAvatar: { type: "bundle", resourceId: "private-bundle", clipStates: { idle: "idle", running: "work" } } });
    });
    expect(output.dataset.scope).toBe("personal");
    expect(output.dataset.bundle).toBe("private-bundle");
    const serialized = dom.localStorage.getItem("canvas:personal-appearance")!;
    await act(async () => {
        useAppearancePreferencesStore.setState({ byUser: {} });
        dom.localStorage.setItem("canvas:personal-appearance", serialized);
        await useAppearancePreferencesStore.persist.rehydrate();
    });
    expect(output.dataset.bundle).toBe("private-bundle");
    expect(useAppearancePreferencesStore.getState().byUser["creator-a"].customAvatar?.clipStates?.running).toBe("work");
    await account("creator-b");
    expect(output.dataset.scope).toBe("public");
    expect(output.dataset.bundle).not.toBe("private-bundle");
    await account("creator-a");
    await act(async () => {
        useAppearancePreferencesStore.getState().update("creator-a", { avatar: "custom", customAvatar: { type: "live2d", resourceId: "private-model", entry: "model/avatar.model3.json" } });
    });
    expect(output.dataset.type).toBe("live2d");
    expect(output.dataset.entry).toBe("model/avatar.model3.json");
    expect(output.dataset.scope).toBe("personal");
    await account(null);
    expect(output.dataset.scope).toBe("public");
});

test("custom avatar preferences reject unowned URL inputs, missing uploads and invalid clip names", () => {
    const update = useAppearancePreferencesStore.getState().update;
    expect(() => update("creator-a", { avatar: "custom" })).toThrow();
    expect(() => update("creator-a", { customAvatar: { type: "live2d", resourceId: "model", entry: "../avatar.model3.json" } })).toThrow();
    expect(() => update("creator-a", { customAvatar: { type: "bundle", resourceId: "https://other.example/avatar" } })).toThrow();
    expect(() => update("creator-a", { customAvatar: { type: "bundle", resourceId: "private-bundle", clipStates: { idle: "../video" } } })).toThrow();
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
