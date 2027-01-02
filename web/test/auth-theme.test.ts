import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { useThemeStore } from "../src/stores/use-theme-store";

const source = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");

describe("authentication follows the application theme", () => {
    test("login surfaces have distinct light and dark palettes", () => {
        const css = source("styles/globals.css");
        const darkStart = css.search(/^\.dark\s*\{\s*--background:/m);
        expect(darkStart).toBeGreaterThan(0);
        for (const [modeCSS, background, panel, card, muted] of [
            [css.slice(0, darkStart), "#ffffff", "#f7f7f7", "#ffffff", "#737373"],
            [css.slice(darkStart), "#08090c", "#0b0c10", "#121318", "#8a8b91"],
        ] as const) {
            expect(modeCSS).toContain(`--auth-page-bg: ${background};`);
            expect(modeCSS).toContain(`--auth-panel-bg: ${panel};`);
            expect(modeCSS).toContain(`--auth-card-bg: ${card};`);
            expect(modeCSS).toContain(`--auth-muted: ${muted};`);
        }
    });

    test("auth inherits the global Ant Design provider instead of forcing dark controls", () => {
        const dialog = source("components/auth/auth-dialog.tsx");
        const panel = source("components/auth/auth-panel.tsx");
        expect(dialog + panel).not.toMatch(/ConfigProvider|getAntThemeConfig|auth-card-dark|text-white/);
        expect(dialog).toContain("<AppModal");
        expect(dialog).not.toContain("auth-dialog-stage");
        expect(panel).toContain("<BrandLogoFrame");
        const style = source("components/auth/auth-dialog.css");
        expect(style).toContain("var(--auth-card-bg)");
        expect(style).toContain("var(--auth-page-bg)");
        const provider = source("components/layout/app-providers.tsx");
        expect(provider).toContain("useAppearanceStore");
        expect(provider).toContain("useActiveTheme()");
        expect(provider).toContain("getAntThemeConfig(dark)");
        expect(provider).not.toMatch(/activeSkin|useEffectiveSkin|applySkinTheme|loadThemePack/);
        expect(panel).not.toContain("useThemePack");
    });

    test("form links, tabs and notices do not assume white text", () => {
        for (const form of ["auth-login-form", "auth-register-form", "auth-recovery-form", "auth-form-parts", "auth-panel", "auth-dialog", "verification-fields"]) {
            const code = source(`components/auth/${form}.tsx`);
            expect(code).not.toMatch(/(?:text|border|bg)-white/);
            expect(code).not.toMatch(/text-(?:blue|amber)-[123]00/);
        }
        // 提示条统一走主题感知的 auth-scene-notice，注册与找回密码都经 AuthNotice 渲染。
        expect(source("components/auth/auth-form-parts.tsx")).toContain("auth-scene-notice");
        expect(source("components/auth/auth-login-form.tsx")).toContain("<AuthNotice");
        expect(source("components/auth/auth-recovery-form.tsx")).toContain("<AuthNotice");
    });

    test("focus and autofill keep theme-aware foregrounds and visible focus", () => {
        const css = source("styles/globals.css");
        const panel = source("components/auth/auth-panel.css");
        expect(css).not.toContain(".auth-card-dark");
        expect(panel).toContain(".auth-panel input:-webkit-autofill");
        expect(panel).toContain("-webkit-text-fill-color: var(--foreground)");
        expect(panel).toContain("box-shadow: 0 0 0 1000px var(--auth-card-bg) inset");
        expect(panel).toContain(".auth-tab:focus-visible");
        expect(panel).toContain(".auth-form-link:focus-visible");
        // 选中只改颜色与下划线，不改字重。
        expect(panel).not.toMatch(/\.auth-tab\[aria-selected="true"\][^}]*font-weight/);
    });

    test("the default is dark and the global provider follows the active color mode", () => {
        expect(useThemeStore.getInitialState().theme).toBe("dark");
        const provider = source("components/layout/app-providers.tsx");
        expect(provider).toContain('document.documentElement.classList.toggle("dark", dark)');
        expect(provider).toContain("document.documentElement.style.colorScheme = theme");
    });
});
