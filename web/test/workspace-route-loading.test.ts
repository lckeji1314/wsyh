import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement, Suspense } from "react";
import { renderToString } from "react-dom/server";
import { preloadableLazy } from "../src/lib/preloadable-lazy";
import { mcpDevicesPath } from "../src/lib/workspace-routes";
import { ClientRootInit, UserLayout, loadCanvasProjectPage, preloadInitialWorkspace, preloadWorkspaceRoute, workspaceRoutePages } from "../src/lib/workspace-route-modules";

function source(path: string) {
    return readFileSync(resolve(import.meta.dir, path), "utf8");
}

describe("workspace route loading", () => {
    test("keeps lazy workspace routes inside the workspace stage", () => {
        const router = source("../src/router.tsx");
        const deferred = router.slice(router.indexOf("function deferred"), router.indexOf("function fullScreenDeferred"));

        expect(deferred).toContain("<WorkspaceRouteLoader />");
        expect(deferred).not.toContain("FullScreenLoader");
        expect(router).toContain("fullScreenDeferred(<AuthScene />)");
        expect(router).toContain("fullScreenDeferred(<SharedCanvasPage />)");
    });

    test("MCP 接入保留唯一侧栏入口，旧的本地设备链接保留配对参数与锚点", () => {
        const navigation = source("../src/components/layout/workspace-sidebar-nav.tsx");
        expect(navigation.match(/toolItem\("mcp", "\/mcp", t\)/g)).toHaveLength(1);
        expect(navigation).not.toContain('to: "/bridge"');
        expect(mcpDevicesPath()).toBe("/mcp?tab=devices");

        const link = new URL(mcpDevicesPath({ search: "?code=A%2BB&guide=cli&tab=works&batch=a&operation=b&work=c&accessRequest=d&pair=1", hash: "#bridge-guide" }), "https://example.com");
        expect(link.pathname).toBe("/mcp");
        expect(Object.fromEntries(link.searchParams)).toEqual({ tab: "devices", code: "A+B", guide: "cli", pair: "1" });
        expect(link.hash).toBe("#bridge-guide");
    });

    test("preloads the reported workspace routes before navigation", () => {
        const modules = source("../src/lib/workspace-route-modules.ts");
        const navigation = source("../src/components/layout/workspace-sidebar-nav.tsx");

        for (const route of ["projects", "canvas", "assets", "create"]) {
            expect(modules).toContain(`${route}: preloadableLazy(() => import`);
        }
        expect(modules).toContain('projectDetail: preloadableLazy(() => import("@/pages/projects/detail"))');
        expect(modules).toContain('slug === "projects" && segments.length > 1');
        expect(navigation).toContain("onPointerEnter={() => preloadWorkspaceRoute(linkTo)}");
        expect(navigation).toContain('onPointerDown={() => preloadWorkspaceRoute(linkTo, "navigate")}');
        expect(navigation).toContain("onFocus={() => preloadWorkspaceRoute(linkTo)}");
    });

    test("loads only the direct destination on a constrained network and skips speculative imports", async () => {
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
        const loaded: string[] = [];
        const entries = { ClientRootInit, UserLayout, ...workspaceRoutePages };
        const restore = Object.entries(entries).map(([name, page]) => {
            const original = page.preload;
            page.preload = async () => loaded.push(name);
            return () => {
                page.preload = original;
            };
        });
        try {
            for (const network of [{ onLine: false }, { connection: { saveData: true } }, { connection: { effectiveType: "slow-2g" } }, { connection: { effectiveType: "2g" } }]) {
                Object.defineProperty(globalThis, "navigator", { configurable: true, value: network });
                preloadWorkspaceRoute("/projects");
                await loadCanvasProjectPage();
                expect(loaded).toEqual([]);
            }
            preloadInitialWorkspace({ pathname: "/canvas/shot", search: "" }, false);
            preloadInitialWorkspace({ pathname: "/", search: "?inspiration=demo" }, false);
            expect(loaded).toEqual([]);
            preloadInitialWorkspace({ pathname: "/canvas/shot", search: "" }, true);
            expect(loaded.splice(0)).toEqual(["ClientRootInit", "UserLayout", "canvasProject"]);
            for (const [pathname, page] of [
                ["/mcp", "mcp"],
                ["/bridge", "mcp"],
                ["/bridge/pair", "bridgePair"],
                ["/ecommerce", "ecommerce"],
                ["/assets", "assets"],
                ["/tasks", "tasks"],
                ["/projects", "projects"],
                ["/projects/one/e/two", "projectDetail"],
            ]) {
                expect(preloadInitialWorkspace({ pathname, search: "" }, false)).toBe(false);
                expect(loaded).toEqual([]);
                expect(preloadInitialWorkspace({ pathname, search: "" }, true)).toBe(true);
                expect(loaded.splice(0)).toEqual(["ClientRootInit", "UserLayout", page]);
            }
            for (const pathname of ["/teams/group/canvas", "/admin", "/share/canvas/token", "/constructor"]) {
                expect(preloadInitialWorkspace({ pathname, search: "" }, true)).toBe(false);
                expect(loaded.splice(0)).toEqual(["ClientRootInit"]);
            }
            preloadInitialWorkspace({ pathname: "/", search: "" }, false);
            expect(loaded.splice(0)).toEqual(["UserLayout", "create"]);
            preloadWorkspaceRoute("/canvas", "navigate");
            expect(loaded).toEqual(["canvas"]);
        } finally {
            for (const reset of restore) reset();
            if (descriptor) Object.defineProperty(globalThis, "navigator", descriptor);
            else Reflect.deleteProperty(globalThis, "navigator");
        }
    });

    test("shares pending imports and retries a failed navigation preview", async () => {
        let calls = 0;
        const Page = preloadableLazy(async () => {
            if (++calls === 1) throw new Error("temporary network failure");
            return { default: () => createElement("div", null, "recovered") };
        });
        const first = Page.preload();
        expect(Page.preload()).toBe(first);
        await expect(first).rejects.toThrow("temporary network failure");
        await Page.preload();
        expect(renderToString(createElement(Page))).toContain("recovered");
        expect(calls).toBe(2);
    });

    test("renders preloaded workspace pages without suspending the layout", async () => {
        const router = source("../src/router.tsx");
        const layout = source("../src/layouts/user-layout.tsx");
        const html = source("../index.html");

        // 功能守卫在页面 Suspense 之外，懒加载会把整个工作区换成全屏加载页。
        expect(router).toContain('import { RequireFeature } from "@/components/auth/require-feature";');
        expect(router).not.toContain("const RequireFeature = lazy(");
        expect(router).not.toMatch(/const \w+Page = lazy\(load\w+Page\)/);
        expect(layout).not.toContain("preloadWorkspaceNavigationPages");
        expect(source("../src/lib/workspace-route-modules.ts")).not.toContain("preloadWhenIdle");
        expect(html).not.toContain('style="background:#ffffff"');
        expect(html).toContain("html.dark body");

        function Loaded() {
            return createElement("div", null, "route ready");
        }
        let calls = 0;
        const Page = preloadableLazy(async () => {
            calls += 1;
            return { default: Loaded };
        });
        await Page.preload();
        expect(renderToString(createElement(Suspense, { fallback: "loading" }, createElement(Page)))).toContain("route ready");
        expect(calls).toBe(1);
    });

    test("keeps the creation page at root and preserves the create compatibility route", () => {
        const router = source("../src/router.tsx");
        const navigation = source("../src/components/layout/workspace-sidebar-nav.tsx");

        expect(router).toContain('{ path: "/", element: deferred(<CreatePage />) }');
        expect(router).toContain('{ path: "/create", element: deferred(<CreatePage />) }');
        expect(router).toContain("<RequireAuth allowAnonymous={isGuestWorkspacePath(pathname)}>");
        expect(router).toContain('{ path: "/assets", element: <RequireAuth>{deferred(<AssetsPage />)}</RequireAuth> }');
        expect(router).toMatch(/path: "\/canvas\/:id",\s+element: \(\s+<RequireAuth>\s+<CanvasProjectPage \/>\s+<\/RequireAuth>\s+\),/);
        expect(router).not.toContain('path: "/home"');
        expect(router).not.toContain("HomePage");
        expect(navigation).toContain('{ ...toolItem("create", "/", t), id: "home", title: t("nav.sidebar.home") }');
        expect(navigation).not.toContain('to: "/create"');
        expect(navigation).not.toContain('to: "/home"');
    });

    test("preloads canvas detail and paints opening feedback before navigation", () => {
        const modules = source("../src/lib/workspace-route-modules.ts");
        const router = source("../src/router.tsx");
        const canvasLibrary = source("../src/pages/canvas/index.tsx");
        const canvasCard = source("../src/components/canvas/canvas-folder-card.tsx");

        expect(modules).toContain('canvasProject: preloadableLazy(() => import("@/pages/canvas/project"))');
        expect(modules).toContain("return workspaceRoutePages.canvasProject.preload()");
        expect(router).toContain("const CanvasProjectPage = workspaceRoutePages.canvasProject;");
        expect(canvasLibrary).toContain("setOpeningProjectId(id)");
        expect(canvasLibrary).toContain("window.requestAnimationFrame(() => navigate(");
        expect(canvasCard).toContain("onPointerEnter={onPrefetch}");
        expect(canvasCard).toContain("正在打开");
    });

    test("keeps drama views in-page and lazily hosts shared canvas deletion in workspace chrome", () => {
        const detail = source("../src/pages/projects/detail.tsx");
        const layout = source("../src/layouts/user-layout.tsx");
        const canvas = source("../src/pages/canvas/index.tsx");
        const chrome = source("../src/components/layout/app-top-nav.tsx");

        // 角色、待处理、设置都是制作台内的整页视图，不再用抽屉遮挡分镜。
        for (const panel of ["CastPanel", "InboxPanel", "SettingsPanel"]) expect(detail).toContain(`<${panel}`);
        expect(detail).not.toContain("AppDrawer");
        expect(layout).not.toContain("useCanvasUiStore");
        expect(layout).not.toContain("CanvasDeleteProjectsDialog");
        expect(canvas).not.toContain("CanvasDeleteProjectsDialog");
        expect(chrome).toContain('lazy(() => import("@/components/canvas/canvas-delete-projects-dialog")');
        expect(chrome).toMatch(/sessionHydrated\s*&&\s*deleteDialogOpen\s*\?\s*\(?\s*<Suspense/);
        expect(chrome).toContain('<CanvasDeleteProjectsDialog key={userId || "guest"} />');
    });

    test("does not poll wallet balance from permanent workspace chrome", () => {
        const wallet = source("../src/hooks/use-wallet-balance.ts");
        expect(wallet).not.toContain("refetchInterval:");
        expect(wallet).toContain("wallet:updated");
        expect(wallet).toContain("WALLET_STALE_TIME_MS");
    });

    test("defers modal-only markdown runtimes until interaction", () => {
        const changelogButton = source("../src/components/layout/app-changelog-modal.tsx");
        const announcements = source("../src/components/layout/system-announcement-center.tsx");

        expect(changelogButton).toContain('lazy(() => import("@/components/layout/app-changelog-dialog")');
        expect(changelogButton).not.toContain('from "react-markdown"');
        expect(announcements).toContain('lazy(() => import("@/components/ui/aceternity/announcement-timeline-modal")');
    });

    test("uses a quiet top hairline loader for initial hydration without brand or copy mask", () => {
        const loader = source("../src/components/ui/aceternity/full-screen-loader.tsx");
        const css = source("../src/styles/globals.css");

        expect(loader).toContain("LoadingSignal");
        expect(loader).not.toContain("full-screen-loader-copy");
        expect(loader).not.toContain("YINGCE STUDIO");
        expect(loader).not.toContain("loading-cue");
        expect(css).toContain("@keyframes loading-signal-sweep");
        expect(css).toContain("@media (prefers-reduced-motion: reduce)");
        expect(css).not.toContain("@keyframes loading-cue-pulse");
    });
});

describe("workspace wallet entry", () => {
    test("opens the credits modal instead of a dedicated wallet page", () => {
        const router = source("../src/router.tsx");
        const modules = source("../src/lib/workspace-route-modules.ts");
        const host = source("../src/components/layout/workspace-wallet-modal.tsx");
        const shell = source("../src/components/layout/app-top-nav.tsx");
        const sidebar = source("../src/components/layout/workspace-sidebar-nav.tsx");
        const canvasTopBar = source("../src/pages/canvas/canvas-project-top-bar.tsx");
        const topBar = source("../src/components/layout/workspace-top-bar.tsx");
        const css = source("../src/styles/globals.css");

        expect(router).toContain('path: "/wallet"');
        expect(router).toContain("element: <RequireAuth>{null}</RequireAuth>");
        expect(router).not.toMatch(/\bWalletPage\b/);
        expect(router).not.toContain("loadWalletPage");
        expect(modules).not.toContain("pages/wallet");
        expect(host).toContain("WorkspaceWalletModal");
        expect(shell).toContain('pathname !== "/wallet"');
        expect(shell).toContain("openWorkspaceWallet");
        expect(shell).toMatch(/preloadableLazy(?:<[^>]+>)?\(\(\) => import\("@\/components\/layout\/workspace-wallet-modal"\)/);
        expect(shell).not.toContain("WorkspaceCommandPalette");
        expect(sidebar).not.toContain("app-workspace-sidebar-search-pill");
        expect(canvasTopBar).toContain("openWorkspaceWallet()");
        expect(canvasTopBar).not.toContain('to="/wallet"');
        expect(topBar).toContain("openWorkspaceWallet()");
        expect(css).not.toContain(".wallet-library-page");
        expect(css).not.toContain(".wallet-market-page");
    });
});
