import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";

import { readWorkspaceSidebarCollapsed, WORKSPACE_SIDEBAR_STORAGE_KEY, writeWorkspaceSidebarCollapsed } from "../src/components/layout/workspace-sidebar-state";

function memoryStorage(initial?: string) {
    const values = new Map<string, string>();
    if (initial !== undefined) values.set(WORKSPACE_SIDEBAR_STORAGE_KEY, initial);
    return {
        values,
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
    };
}

describe("workspace sidebar state", () => {
    test("restores the persisted collapsed state after refresh", () => {
        expect(readWorkspaceSidebarCollapsed(memoryStorage("1"))).toBe(true);
        expect(readWorkspaceSidebarCollapsed(memoryStorage("0"))).toBe(false);
        expect(readWorkspaceSidebarCollapsed(memoryStorage())).toBe(false);
    });

    test("persists both collapsed and expanded states", () => {
        const storage = memoryStorage();

        writeWorkspaceSidebarCollapsed(true, storage);
        expect(storage.values.get(WORKSPACE_SIDEBAR_STORAGE_KEY)).toBe("1");

        writeWorkspaceSidebarCollapsed(false, storage);
        expect(storage.values.get(WORKSPACE_SIDEBAR_STORAGE_KEY)).toBe("0");
    });

    test("keeps sidebar interaction available when storage is blocked", () => {
        const blockedStorage = {
            getItem: () => {
                throw new Error("blocked");
            },
            setItem: () => {
                throw new Error("blocked");
            },
        };

        expect(readWorkspaceSidebarCollapsed(blockedStorage)).toBe(false);
        expect(() => writeWorkspaceSidebarCollapsed(true, blockedStorage)).not.toThrow();
    });
});

test("收起侧栏的 Logo 只展开菜单，展开后品牌回首页并保留收起入口", async () => {
    const source = readFileSync(resolve(import.meta.dir, "../src/components/layout/workspace-sidebar-nav.tsx"), "utf8");
    const start = source.indexOf("function WorkspaceBrand(");
    const end = source.indexOf("\nfunction NavItem(", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const code = new Bun.Transpiler({ loader: "tsx", tsconfig: { compilerOptions: { jsx: "react" } } }).transformSync(source.slice(start, end));
    const appearance = { brandName: "自定义网站标题", logoConfigured: true };
    const labels: Record<string, string> = { "shell.expandSidebarMenu": "展开侧栏菜单", "shell.collapseSidebar": "收起侧栏" };
    const dom = new Window({ url: "https://canvas.example/teams/example/canvas" });
    const WorkspaceBrand = runInNewContext(`${code}; WorkspaceBrand`, {
        React,
        document: dom.document,
        useRef: React.useRef,
        useLayoutEffect: React.useLayoutEffect,
        Link: ({ to, onClick, children, ...props }: { to: string; onClick: () => void; children?: React.ReactNode }) =>
            React.createElement(
                "a",
                {
                    ...props,
                    href: to,
                    onClick: (event: React.MouseEvent) => {
                        event.preventDefault();
                        onClick();
                    },
                },
                children,
            ),
        BrandLogoFrame: () => React.createElement("span", { "data-brand-logo": true }),
        PanelLeftClose: () => React.createElement("svg"),
        cn: (...parts: unknown[]) => parts.filter(Boolean).join(" "),
        useAppearanceStore: (selector: (state: { appearance: typeof appearance }) => unknown) => selector({ appearance }),
        useTranslation: () => ({ t: (key: string, values?: { brand: string }) => labels[key] || `返回${values?.brand}首页` }),
    }) as React.ComponentType<{ collapsed: boolean; onNavigate: () => void; onExpand: () => void; onCollapse: () => void }>;
    const environment = { window: dom, document: dom.document, navigator: dom.navigator, IS_REACT_ACT_ENVIRONMENT: true };
    const original = new Map(Object.keys(environment).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
    for (const [key, value] of Object.entries(environment)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    const host = dom.document.createElement("div");
    dom.document.body.append(host);
    const root = createRoot(host as unknown as HTMLElement);
    const actions: string[] = [];
    const render = (collapsed: boolean) =>
        root.render(
            React.createElement(WorkspaceBrand, {
                collapsed,
                onNavigate: () => {
                    actions.push("navigate");
                },
                onExpand: () => {
                    actions.push("expand");
                },
                onCollapse: () => {
                    actions.push("collapse");
                },
            }),
        );
    try {
        await act(async () => render(true));
        expect(host.querySelectorAll("button")).toHaveLength(1);
        expect(host.querySelector("a")).toBeNull();
        const expand = host.querySelector("button")!;
        expect(expand.querySelector("[data-brand-logo]")).not.toBeNull();
        expect(expand.getAttribute("aria-label")).toBe("展开侧栏菜单");
        expect(expand.getAttribute("title")).toBe("展开侧栏菜单");
        expect(expand.getAttribute("aria-expanded")).toBe("false");
        expand.focus();
        await act(async () => expand.click());
        expect(actions).toEqual(["expand"]);

        await act(async () => render(false));
        const home = host.querySelector("a")!;
        expect(home.getAttribute("href")).toBe("/");
        expect(home.textContent).toBe(appearance.brandName);
        expect(home.querySelector("[data-brand-logo]")).not.toBeNull();
        expect(host.querySelectorAll("button")).toHaveLength(1);
        const collapse = host.querySelector("button")!;
        expect(collapse.getAttribute("aria-label")).toBe("收起侧栏");
        expect(collapse.getAttribute("aria-expanded")).toBe("true");
        expect(dom.document.activeElement).toBe(collapse);
        await act(async () => collapse.click());
        await act(async () => render(true));
        expect(dom.document.activeElement).toBe(host.querySelector("button"));

        const outside = dom.document.createElement("input");
        dom.document.body.append(outside);
        outside.focus();
        await act(async () => render(false));
        expect(dom.document.activeElement).toBe(outside);
        await act(async () => host.querySelector("a")!.click());
        expect(actions).toEqual(["expand", "collapse", "navigate"]);
        await act(async () => render(true));
        await act(async () => host.querySelector("button")!.click());
        await act(async () => render(false));
        expect(dom.document.activeElement).toBe(outside);
    } finally {
        await act(async () => root.unmount());
        await dom.happyDOM.abort();
        for (const [key, descriptor] of original) {
            if (descriptor) Object.defineProperty(globalThis, key, descriptor);
            else Reflect.deleteProperty(globalThis, key);
        }
    }
});
