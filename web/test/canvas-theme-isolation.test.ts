import { afterEach, describe, expect, test } from "bun:test";
import { useThemeStore } from "../src/stores/use-theme-store";
import { useCanvasThemeStore } from "../src/stores/canvas/use-canvas-theme-store";

const workspaceBefore = useThemeStore.getState().theme;
const canvasBefore = useCanvasThemeStore.getState().theme;
afterEach(() => {
    useThemeStore.setState({ theme: workspaceBefore });
    useCanvasThemeStore.setState({ theme: canvasBefore, active: false });
});

describe("canvas theme ownership", () => {
    test("workspace surface colors stay scoped without replacing the canvas background", async () => {
        const css = await Bun.file(new URL("../src/styles/globals.css", import.meta.url)).text();
        expect(css.match(/--background:\s*(#[a-f0-9]+);/i)?.[1].toUpperCase()).toBe("#FFFFFF");
        const lightWorkspace = css.match(/\.app-user-workspace,\s*\.app-user-overlays\s*\{([^}]*)\}/)?.[1] ?? "";
        const darkWorkspace = css.match(/\.dark \.app-user-workspace,\s*\.dark \.app-user-overlays\s*\{([^}]*)\}/)?.[1] ?? "";
        expect(lightWorkspace).toContain("--user-shell-bg: #eef1f7;");
        expect(lightWorkspace).toContain("--user-page-bg: #f8fafd;");
        expect(darkWorkspace).toContain("--user-shell-bg: #08090e;");
        expect(darkWorkspace).toContain("--user-page-bg: #0f1117;");
        for (const workspace of [lightWorkspace, darkWorkspace]) expect(workspace).not.toMatch(/--(?:background|workspace-canvas):/);
        expect(css).toContain("--workspace-canvas: var(--background)");
        expect(css).not.toContain("--workspace-canvas: #f4f4f5");
        expect(css).toContain("--background: #0f0f11");
    });

    test("defaults to black while allowing an explicit light theme", () => {
        expect(useCanvasThemeStore.getInitialState().theme).toBe("dark");
        useCanvasThemeStore.getState().setTheme("light");
        expect(useCanvasThemeStore.getState().theme).toBe("light");
    });
    test("editing the canvas theme never mutates the workspace preference", () => {
        useThemeStore.setState({ theme: "light" });
        useCanvasThemeStore.setState({ active: true });
        useCanvasThemeStore.getState().setTheme("dark");
        expect(useThemeStore.getState().theme).toBe("light");
        expect(useCanvasThemeStore.getState().theme).toBe("dark");
        useCanvasThemeStore.setState({ active: false });
        expect(useThemeStore.getState().theme).toBe("light");
    });
    test("workspace switches cannot change canvas preference", () => {
        useCanvasThemeStore.setState({ theme: "light" });
        useThemeStore.getState().setTheme("dark");
        expect(useCanvasThemeStore.getState().theme).toBe("light");
    });
    test("rejects malformed canvas themes", () => {
        useCanvasThemeStore.setState({ theme: "light", active: true });
        useCanvasThemeStore.getState().setTheme("invalid" as "light");
        expect(useCanvasThemeStore.getState().theme).toBe("light");
    });
    test("persistence source contract excludes transient route state", async () => {
        const source = await Bun.file(new URL("../src/stores/canvas/use-canvas-theme-store.ts", import.meta.url)).text();
        expect(source).toContain("partialize: ({ theme }) => ({ theme })");
    });
});
