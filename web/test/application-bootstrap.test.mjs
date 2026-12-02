import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";

import { isIsolatedPrevisRepro } from "../src/lib/dev-repro";

// Execute the real entry point; replace only its font, network and UI side effects.
async function prepareEntry(dev, pathname, { waitForLanguage = false, waitForUI = false } = {}) {
    const build = await Bun.build({
        entrypoints: [fileURLToPath(new URL("../src/main.tsx", import.meta.url))],
        target: "browser",
        format: "iife",
        define: { "import.meta.env.DEV": JSON.stringify(dev) },
        plugins: [
            {
                name: "entry-side-effects",
                setup(builder) {
                    builder.onResolve({ filter: /^(@fontsource-variable\/|@\/i18n(?:\/ui-locale)?$|@\/services\/appearance-bootstrap$|\.\/(welcome-)?application$)/ }, ({ path }) => ({ path, namespace: "entry-test" }));
                    builder.onLoad({ filter: /.*/, namespace: "entry-test" }, ({ path }) => {
                        if (path.startsWith("@fontsource-variable/")) return { contents: "", loader: "js" };
                        if (path === "@/i18n") return { contents: 'export const i18nReady = languageReady; export const currentLocale = () => "zh-CN";', loader: "js" };
                        if (path === "@/i18n/ui-locale") return { contents: 'export const loadUILocale = () => { events.push("ui-locale"); return uiReady; };', loader: "js" };
                        if (path === "@/services/appearance-bootstrap") {
                            return { contents: 'export function bootstrapAppearance() { events.push("appearance"); return appearanceReady; }', loader: "js" };
                        }
                        return { contents: `events.push(${JSON.stringify(path)}); entryLoaded();`, loader: "js" };
                    });
                },
            },
        ],
    });
    expect(build.success).toBe(true);

    const events = [];
    let resolveAppearance;
    let resolveLanguage;
    let rejectLanguage;
    let resolveUI;
    let entryLoaded;
    const appearanceReady = new Promise((resolve) => (resolveAppearance = resolve));
    const languageReady = new Promise((resolve, reject) => {
        resolveLanguage = resolve;
        rejectLanguage = reject;
    });
    const uiReady = new Promise((resolve) => (resolveUI = resolve));
    if (!waitForLanguage) resolveLanguage();
    if (!waitForUI) resolveUI();
    const loaded = new Promise((resolve) => (entryLoaded = resolve));
    const failures = [];
    runInNewContext(await build.outputs[0].text(), {
        window: { location: { pathname }, dispatchEvent: (event) => failures.push(event.detail) },
        CustomEvent: class {
            constructor(type, options) {
                this.type = type;
                this.detail = options.detail;
            }
        },
        console: { error() {} },
        events,
        appearanceReady,
        languageReady,
        uiReady,
        entryLoaded,
    });
    return { events, resolveAppearance, resolveLanguage, rejectLanguage, resolveUI, loaded, failures };
}

test("DEV previs lab loads without calling the appearance backend", async () => {
    const entry = await prepareEntry(true, "/dev/previs-repro");
    await entry.loaded;
    expect(entry.events).toEqual(["ui-locale", "./application"]);
});

for (const [dev, pathname] of [
    [false, "/dev/previs-repro"],
    [true, "/login"],
    [false, "/login"],
    [true, "/dev/previs-repro/"],
    [true, "/dev/previs-repro-other"],
]) {
    test(`appearance loads in parallel with normal startup: dev=${dev} path=${pathname}`, async () => {
        const entry = await prepareEntry(dev, pathname);
        await entry.loaded;
        expect(entry.events).toEqual(["appearance", "ui-locale", "./application"]);
        entry.resolveAppearance();
    });
}

test("business modules wait for both text and component locales", async () => {
    const entry = await prepareEntry(false, "/", { waitForLanguage: true, waitForUI: true });
    expect(entry.events).toEqual(["appearance", "ui-locale"]);
    entry.resolveLanguage();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(entry.events).toEqual(["appearance", "ui-locale"]);
    entry.resolveUI();
    await entry.loaded;
    expect(entry.events.at(-1)).toBe("./application");
});

test("welcome waits for text while keeping component locales unloaded", async () => {
    const entry = await prepareEntry(false, "/welcome", { waitForLanguage: true, waitForUI: true });
    expect(entry.events).toEqual(["appearance"]);
    entry.resolveLanguage();
    await entry.loaded;
    expect(entry.events).toEqual(["appearance", "./welcome-application"]);
});

test("language loading failure reaches startup recovery without executing the app", async () => {
    const entry = await prepareEntry(false, "/", { waitForLanguage: true });
    entry.rejectLanguage(new Error("Language chunk unavailable"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(entry.events).toEqual(["appearance", "ui-locale"]);
    expect(entry.failures).toHaveLength(1);
});

for (const pathname of ["/welcome", "/welcome/"]) {
    test(`public film entry remains independent: ${pathname}`, async () => {
        const entry = await prepareEntry(false, pathname);
        await entry.loaded;
        // 欢迎页沿用站点外观（#683），但外观请求不阻塞欢迎页入口加载。
        expect(entry.events).toEqual(["appearance", "./welcome-application"]);
    });
}

test("provider isolation shares the exact DEV-only route boundary", () => {
    expect(isIsolatedPrevisRepro(true, "/dev/previs-repro")).toBe(true);
    expect(isIsolatedPrevisRepro(false, "/dev/previs-repro")).toBe(false);
    for (const path of ["/", "/login", "/dev/previs-repro/", "/dev/previs-repro-other"]) {
        expect(isIsolatedPrevisRepro(true, path)).toBe(false);
    }
});
