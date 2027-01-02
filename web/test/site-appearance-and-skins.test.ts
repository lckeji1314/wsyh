import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";

import { applyAppearanceMetadata, normalizePublicAppearance } from "../src/stores/use-appearance-store";
import { moduleGroupSource } from "./helpers/module-group-source";

describe("site appearance with light and dark modes", () => {
    test("old skin settings are discarded while custom site metadata, footer and filing survive", () => {
        const saved = {
            brandName: "HIMA Studio",
            brandSlug: "hima-studio",
            seoTitle: "HIMA Studio - AI 影视工作台",
            seoDescription: "面向 AI 影视与短剧生产的一体化创作工作台。",
            seoKeywords: "AI 影视,短剧,画布",
            footerCopyright: "© 2026 HIMA Studio. All rights reserved.",
            icpFilingEnabled: true,
            icpFilingNumber: "蜀ICP备2026000000号-1",
        };
        const legacy = { ...saved, schemaVersion: 12, skinId: "previous", activeSkin: { id: "previous" }, skinThemes: [{ id: "previous" }] };
        const appearance = normalizePublicAppearance(legacy);
        expect(appearance).toMatchObject({ ...saved, schemaVersion: 13 });
        for (const key of ["skinId", "activeSkin", "skinThemes"]) expect(appearance).not.toHaveProperty(key);
    });

    test("mode changes update browser color while tab icons follow browser prefers-color-scheme", () => {
        const dom = new Window({ url: "https://canvas.example/" });
        let systemDark = false;
        Object.defineProperty(dom, "matchMedia", {
            configurable: true,
            value: (query: string) => ({
                matches: query === "(prefers-color-scheme: dark)" ? systemDark : false,
                media: query,
                addEventListener: () => {},
                removeEventListener: () => {},
            }),
        });
        const appearance = normalizePublicAppearance({
            brandName: "HIMA Studio",
            logoUrl: "/brand-light.webp",
            darkLogoUrl: "/brand-dark.webp",
            seoTitle: "HIMA Studio - AI 影视工作台",
            seoDescription: "面向 AI 影视与短剧生产的一体化创作工作台。",
        });
        const doc = dom.document;
        try {
            for (const [pageMode, color, browserMode] of [
                ["dark", "#0a0a0a", "light"],
                ["dark", "#0a0a0a", "dark"],
                ["light", "#ffffff", "dark"],
                ["light", "#ffffff", "light"],
            ] as const) {
                systemDark = browserMode === "dark";
                doc.documentElement.classList.toggle("dark", pageMode === "dark");
                applyAppearanceMetadata(appearance, doc as unknown as Document);
                expect(doc.querySelector('meta[name="theme-color"]')?.getAttribute("content")).toBe(color);
                expect(doc.querySelector('meta[name="description"]')?.getAttribute("content")).toBe(appearance.seoDescription);
                expect(doc.querySelector('meta[property="og:title"]')?.getAttribute("content")).toBe(appearance.seoTitle);
                expect(doc.querySelector('meta[property="og:site_name"]')?.getAttribute("content")).toBe(appearance.brandName);
                for (const rel of ["icon", "apple-touch-icon"]) expect(doc.querySelector(`link[rel="${rel}"]`)?.getAttribute("href")).toBe(`/brand-${browserMode}.webp`);
                expect(doc.documentElement.hasAttribute("data-skin")).toBe(false);
                expect(doc.documentElement.style.getPropertyValue("--button-primary-bg")).toBe("");
            }
        } finally {
            dom.happyDOM.abort();
        }
    });

    test("appearance settings keep brand, SEO, filing, assistant, and announcement controls", async () => {
        const page = moduleGroupSource("pages/admin/settings/appearance-settings-page.tsx");
        for (const section of ["brand", "seo", "footer", "canvas", "updates"]) expect(page).toContain(`key: "${section}"`);
        expect(page).toContain("updateAdminAppearance(");
        expect(page).not.toMatch(/SkinThemeEditor|skin-theme-editor|皮肤主题|skinId|skinThemes/);
        const api = await Bun.file(new URL("../src/services/api/appearance.ts", import.meta.url)).text();
        expect(api).not.toMatch(/skinId|skinThemes|activeSkin/);
        const footer = await Bun.file(new URL("../src/components/layout/site-compliance-footer.tsx", import.meta.url)).text();
        expect(footer).toContain("https://beian.miit.gov.cn/");
        expect(footer).toContain('rel="noopener noreferrer"');
    });

    test("base switch, tooltip and admin colors remain available in the shared styles", async () => {
        const [globalStyles, adminStyles] = await Promise.all([Bun.file(new URL("../src/styles/globals.css", import.meta.url)).text(), Bun.file(new URL("../src/styles/admin-ui.css", import.meta.url)).text()]);
        expect(globalStyles).toContain("--control-switch-checked-bg: #16a34a");
        expect(globalStyles).toContain("--control-switch-checked-bg: #22c55e");
        expect(globalStyles).toContain("--plugin-switch-checked-bg: var(--control-switch-checked-bg)");
        expect(globalStyles).toContain("--ant-tooltip-arrow-background-color: var(--popover) !important");
        expect(globalStyles).toContain("--ant-tooltip-overlay-color: var(--popover-foreground) !important");
        expect(globalStyles).toContain(":where(.ant-tooltip-container, .ant-tooltip-inner)");
        expect(globalStyles).toContain("color: var(--popover-foreground) !important");
        expect(adminStyles).toContain("var(--admin-status-warning)");
        expect(adminStyles).toContain("border-radius: var(--menu-radius);");
    });
});
