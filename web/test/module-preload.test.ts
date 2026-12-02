import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { resilientPreload } from "../build/resilient-preload";
import { getModuleLoadPriority, importWithResourceRecovery, loadStylesheetWithRecovery, PageResourceError, prioritizeModuleLoad, retryPageResources, withModuleLoadPriority } from "../src/lib/module-preload";

test("有效的资源下载不受前端总时限中止", async () => {
    const original = globalThis.fetch;
    try {
        globalThis.fetch = (async (_input, init) => {
            expect(init?.signal).toBeUndefined();
            return new Response("export default 1", { headers: { "Content-Type": "application/javascript" } });
        }) as typeof fetch;
        await retryPageResources(["https://assets.example/slow.js"]);
    } finally {
        globalThis.fetch = original;
    }
});

test("失败恢复合并并发请求，最多四路下载，503 重试后完成正文读取", async () => {
    const original = globalThis.fetch;
    let active = 0;
    let peak = 0;
    const attempts = new Map<string, number>();
    globalThis.fetch = (async (input) => {
        const url = String(input);
        const count = (attempts.get(url) || 0) + 1;
        attempts.set(url, count);
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        if (url.endsWith("/0.js") && count === 1) return new Response("unavailable", { status: 503 });
        return new Response("export default 1", { headers: { "Content-Type": "application/javascript" } });
    }) as typeof fetch;
    try {
        const urls = Array.from({ length: 8 }, (_, i) => `https://assets.example/${i}.js`);
        await Promise.all([retryPageResources(urls), retryPageResources(urls)]);
        expect(peak).toBeLessThanOrEqual(4);
        expect(attempts.get(urls[0])).toBe(2);
        expect([...attempts.values()].reduce((a, b) => a + b)).toBe(9);
    } finally {
        globalThis.fetch = original;
    }
});

test("404 与 HTML 响应立即失败，失败请求不会永久缓存", async () => {
    const original = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
        calls += 1;
        return calls === 1 ? new Response("missing", { status: 404 }) : new Response("<html/>", { headers: { "Content-Type": "text/html" } });
    }) as typeof fetch;
    try {
        const urls = ["https://assets.example/missing.js"];
        await expect(retryPageResources(urls)).rejects.toThrow("404");
        await expect(retryPageResources(urls)).rejects.toThrow("错误的脚本或样式类型");
        expect(calls).toBe(2);
    } finally {
        globalThis.fetch = original;
    }
});

test("后台最多三路，打开预取中的页面时提升排队资源优先级且复用请求", async () => {
    const original = globalThis.fetch;
    const downloads = new Map<string, () => void>();
    globalThis.fetch = ((input) =>
        new Promise<Response>((resolve) => {
            downloads.set(String(input), () => resolve(new Response("export default 1", { headers: { "Content-Type": "application/javascript" } })));
        })) as typeof fetch;
    const files = Array.from({ length: 6 }, (_, index) => `https://assets.example/priority-${index}.js`);
    try {
        const first = withModuleLoadPriority({ foreground: false }, () => retryPageResources(files.slice(0, 4)));
        const priority = { foreground: false };
        const second = withModuleLoadPriority(priority, () => retryPageResources([files[0], files[4]]));
        expect([...downloads.keys()]).toEqual(files.slice(0, 3));
        prioritizeModuleLoad(priority);
        expect([...downloads.keys()]).toEqual([files[0], files[1], files[2], files[4]]);
        const foreground = retryPageResources([files[5]]);
        expect(downloads.size).toBe(4);
        downloads.get(files[4])!();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(downloads.has(files[5])).toBe(true);
        expect(downloads.has(files[3])).toBe(false);
        for (const finish of downloads.values()) finish();
        await new Promise((resolve) => setTimeout(resolve, 0));
        downloads.get(files[3])!();
        await Promise.all([first, second, foreground]);
    } finally {
        globalThis.fetch = original;
    }
});

function preloadHarness() {
    const vite = readFileSync(resolve(import.meta.dir, "../node_modules/vite/dist/node/chunks/node.js"), "utf8");
    const start = vite.indexOf("function preload(baseModule, deps, importerUrl) {");
    const end = vite.indexOf("\nfunction getPreloadCode", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const transform = resilientPreload().transform as Function;
    const transformed = transform(vite.slice(start, end), "\0vite/preload-helper.js")
        .code.replace(/^import[^\n]+\n/, "")
        .replaceAll("import.meta", "importMeta");
    const events: Event[] = [];
    const links: TestLink[] = [];
    const document = {
        getElementsByTagName: () => links,
        querySelector: () => null,
        createElement: () => new TestLink(),
        head: { appendChild: (link: TestLink) => links.push(link) },
    };
    class TestLink extends EventTarget {
        href = "";
        rel = "";
        ownerDocument = document;
        remove() {
            const index = links.indexOf(this);
            if (index >= 0) links.splice(index, 1);
        }
        cloneNode() {
            return Object.assign(new TestLink(), { href: this.href, rel: this.rel });
        }
    }
    const state = { cancel: false };
    const preload = runInNewContext(`${transformed}; preload`, {
        Event,
        URL,
        __VITE_IS_MODERN__: true,
        seen: {},
        scriptRel: "modulepreload",
        document,
        importMeta: { url: "https://assets.example/entry.js" },
        assetsURL: (dep: string) => dep,
        getModuleLoadPriority,
        importWithResourceRecovery,
        loadStylesheetWithRecovery,
        window: {
            dispatchEvent: (event: Event) => {
                events.push(event);
                if (state.cancel) event.preventDefault();
            },
        },
    });
    return { preload, events, links, state };
}

test("真实 Vite helper 正常加载和共享依赖不执行额外 fetch，样式完成后再执行模块", async () => {
    const original = globalThis.fetch;
    let fetches = 0;
    globalThis.fetch = (async () => {
        fetches += 1;
        throw new Error("successful imports must not fetch");
    }) as typeof fetch;
    try {
        const { preload, links } = preloadHarness();
        let imports = 0;
        const load = async () => {
            imports += 1;
            return { default: "ready" };
        };
        const first = preload(load, ["./shared.js", "./shared.css"]);
        const second = preload(load, ["./shared.js", "./shared.css"]);
        await Bun.sleep(0);
        expect(imports).toBe(0);
        expect(links).toHaveLength(2);
        links.find((link) => link.rel === "stylesheet")!.dispatchEvent(new Event("load"));
        await Promise.all([first, second]);
        await preload(load, ["./shared.js", "./shared.css"]);
        expect(imports).toBe(3);
        expect(fetches).toBe(0);
        expect(links).toHaveLength(2);
    } finally {
        globalThis.fetch = original;
    }
});

test("原生模块失败后才探测资源，503 恢复后重试 import", async () => {
    const original = globalThis.fetch;
    let fetches = 0;
    globalThis.fetch = (async () => {
        fetches += 1;
        return fetches === 1 ? new Response("busy", { status: 503 }) : new Response("export default 1", { headers: { "Content-Type": "application/javascript" } });
    }) as typeof fetch;
    try {
        const { preload, events } = preloadHarness();
        let imports = 0;
        const result = await preload(async () => {
            imports += 1;
            if (imports === 1) throw new TypeError("Failed to fetch dynamically imported module: https://assets.example/retry.js");
            return "ready";
        }, ["./retry.js"]);
        expect(result).toBe("ready");
        expect(imports).toBe(2);
        expect(fetches).toBe(2);
        expect(events).toHaveLength(0);
    } finally {
        globalThis.fetch = original;
    }
});

test("模块 404/410 保留状态及可取消恢复事件，不无限重试原生 import", async () => {
    const original = globalThis.fetch;
    try {
        for (const status of [404, 410]) {
            let fetches = 0;
            globalThis.fetch = (async () => {
                fetches += 1;
                return new Response("missing", { status });
            }) as typeof fetch;
            const { preload, events, state } = preloadHarness();
            let imports = 0;
            const load = async () => {
                imports += 1;
                throw new TypeError("Failed to fetch dynamically imported module: https://assets.example/missing.js");
            };
            state.cancel = true;
            await preload(load, ["./missing.js"]);
            const event = events[0] as Event & { payload: PageResourceError };
            expect(event.type).toBe("vite:preloadError");
            expect(event.payload.status).toBe(status);
            expect(event.payload.requiresReload).toBe(true);
            expect(imports).toBe(1);
            expect(fetches).toBe(1);
            state.cancel = false;
            await expect(preload(load, ["./missing.js"])).rejects.toMatchObject({ status });
            expect(imports).toBe(2);
        }
    } finally {
        globalThis.fetch = original;
    }
});

test("浏览器保留失败模块时提供重新加载语义，业务执行错误不触发下载", async () => {
    const original = globalThis.fetch;
    let fetches = 0;
    globalThis.fetch = (async () => {
        fetches += 1;
        return new Response("export default 1", { headers: { "Content-Type": "application/javascript" } });
    }) as typeof fetch;
    try {
        const { preload } = preloadHarness();
        let imports = 0;
        await expect(
            preload(async () => {
                imports += 1;
                throw new TypeError("Importing a module script failed.");
            }, ["./cached-failure.js"]),
        ).rejects.toMatchObject({ requiresReload: true });
        expect(imports).toBe(2);
        expect(fetches).toBe(1);
        const failure = new TypeError("Cannot read properties of undefined");
        await expect(
            preload(async () => {
                throw failure;
            }, ["./business-error.js"]),
        ).rejects.toBe(failure);
        expect(fetches).toBe(1);
    } finally {
        globalThis.fetch = original;
    }
});

test("样式失败后才探测并重建 link，所有共享加载方等待恢复完成", async () => {
    const original = globalThis.fetch;
    let fetches = 0;
    globalThis.fetch = (async () => {
        fetches += 1;
        return new Response("body {}", { headers: { "Content-Type": "text/css" } });
    }) as typeof fetch;
    try {
        const { preload, links } = preloadHarness();
        let imports = 0;
        const load = async () => {
            imports += 1;
        };
        const first = preload(load, ["./retry.css"]);
        const second = preload(load, ["./retry.css"]);
        const originalLink = links[0];
        originalLink.dispatchEvent(new Event("error"));
        await Bun.sleep(0);
        expect(fetches).toBe(1);
        expect(links).toHaveLength(1);
        expect(links[0]).not.toBe(originalLink);
        expect(imports).toBe(0);
        links[0].dispatchEvent(new Event("load"));
        await Promise.all([first, second]);
        expect(imports).toBe(2);
    } finally {
        globalThis.fetch = original;
    }
});

test("样式 404 清理失败 link 和共享状态，用户重试可重新加载", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response("missing", { status: 404 })) as typeof fetch;
    try {
        const { preload, links } = preloadHarness();
        let imports = 0;
        const load = async () => {
            imports += 1;
        };
        const failed = preload(load, ["./missing.css"]);
        const outcome = failed.catch((error: unknown) => error);
        links[0].dispatchEvent(new Event("error"));
        expect(await outcome).toMatchObject({ status: 404 });
        expect(links).toHaveLength(0);
        expect(imports).toBe(0);
        const retry = preload(load, ["./missing.css"]);
        expect(links).toHaveLength(1);
        links[0].dispatchEvent(new Event("load"));
        await retry;
        expect(imports).toBe(1);
    } finally {
        globalThis.fetch = original;
    }
});
