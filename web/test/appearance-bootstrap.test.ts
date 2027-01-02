import { expect, test } from "bun:test";

import { resolvePublicAppearance } from "../src/services/appearance-bootstrap";
import { appearanceLogoURL, brandStudioLabel, normalizePublicAppearance, useAppearanceStore } from "../src/stores/use-appearance-store";
import { moduleGroupSource } from "./helpers/module-group-source";

test("initial HTML exposes crawlable default metadata before the public appearance is resolved", async () => {
    const [html, mainSource] = await Promise.all([Bun.file(new URL("../index.html", import.meta.url)).text(), Bun.file(new URL("../src/main.tsx", import.meta.url)).text()]);

    expect(html).not.toContain("影策");
    expect(html).toContain("<title>万世映画</title>");
    expect(html).toContain('<meta name="description" content="万世映画，面向 AI 影视与短剧创作的工作台。" />');
    expect(html).toContain('include virtual="/_home/head" stub="default_meta"');
    expect(html).toContain('include virtual="/_home/summary"');
    expect(html).toContain('<meta name="robots" content="index,follow" />');
    expect(html).toContain('<link rel="canonical" href="/" vite-ignore />');
    expect(html).toContain('<link rel="sitemap" type="application/xml" href="/sitemap.xml" />');
    expect(mainSource).toContain("bootstrapAppearance()");
    expect(mainSource).toContain('import("./application")');
    expect(mainSource.indexOf("bootstrapAppearance()")).toBeLessThan(mainSource.indexOf('import("./application")'));
});

test("pending and failed appearance requests use the same site name and bundled logo", async () => {
    const initial = useAppearanceStore.getInitialState();
    expect(initial.resolved).toBe(false);
    const offline = await resolvePublicAppearance(async () => {
        throw new Error("offline");
    });
    for (const appearance of [initial.appearance, normalizePublicAppearance(offline), normalizePublicAppearance({})]) {
        expect(appearance.brandName).toBe("万世映画");
        expect(appearance.brandSlug).toBe("wsyh");
        expect(appearance.canvas?.agentName).toBe("万世映画");
        expect(brandStudioLabel(appearance)).toBe("万世映画");
        expect(appearance.seoTitle).toBe("万世映画");
        expect(appearance.seoDescription).toContain("万世映画");
        expect(appearance.footerCopyright).toContain("万世映画");
        expect(appearanceLogoURL(appearance, "light")).toBe("/logo.webp");
        expect(appearanceLogoURL(appearance, "dark")).toBe("/logo-dark.webp");
    }
    expect(await Bun.file(new URL("../public/logo.webp", import.meta.url)).exists()).toBe(true);
    expect(await Bun.file(new URL("../public/logo-dark.webp", import.meta.url)).exists()).toBe(true);
});

test("a custom login video never falls back to the built-in poster", () => {
    const appearance = normalizePublicAppearance({
        brandName: "HIMA Studio",
        brandSlug: "hima-studio",
        authHeroTitle: "把灵感，\n变成可见的故事。",
        authHeroDescription: "从同一个创作空间持续推进。",
        authVideoConfigured: true,
        authVideoUrl: "/api/public/appearance/assets/video?v=next",
        authVideoPosterConfigured: false,
        authVideoPosterUrl: "",
    });

    expect(appearance.brandName).toBe("HIMA Studio");
    expect(appearance.brandSlug).toBe("hima-studio");
    expect(brandStudioLabel(appearance)).toBe("HIMA STUDIO");
    expect(appearance.authHeroTitle).toBe("把灵感，\n变成可见的故事。");
    expect(appearance.authHeroDescription).toBe("从同一个创作空间持续推进。");
    expect(appearance.authVideoPosterUrl).toBe("");
    expect(appearance.authVideoAutoplay).toBe(true);
});

test("login video autoplay defaults on and can be disabled explicitly", () => {
    expect(normalizePublicAppearance({}).authVideoAutoplay).toBe(true);
    expect(normalizePublicAppearance({ authVideoAutoplay: false }).authVideoAutoplay).toBe(false);
});

test("appearance URLs reject executable and insecure remote schemes", () => {
    const appearance = normalizePublicAppearance({
        logoConfigured: true,
        logoUrl: "javascript:alert(1)",
        authVideoConfigured: true,
        authVideoUrl: "http://example.com/brand.mp4",
    });

    expect(appearance.logoUrl).toBe("/logo.webp");
    expect(appearance.darkLogoUrl).toBe("/logo-dark.webp");
    expect(appearance.authVideoUrl).not.toContain("example.com");
});

test("appearance selects theme logos and falls back to the single configured logo", () => {
    const dual = normalizePublicAppearance({
        logoConfigured: true,
        darkLogoConfigured: true,
        logoUrl: "/api/public/appearance/assets/logo?v=dual",
        darkLogoUrl: "/api/public/appearance/assets/logo-dark?v=dual",
        logoFrameEnabled: false,
    });
    expect(appearanceLogoURL(dual, "light")).toContain("/logo?");
    expect(appearanceLogoURL(dual, "dark")).toContain("/logo-dark?");
    expect(dual.logoFrameEnabled).toBe(false);

    const single = normalizePublicAppearance({ logoConfigured: true, logoUrl: "/api/public/appearance/assets/logo?v=single" });
    expect(appearanceLogoURL(single, "light")).toBe(single.logoUrl);
    expect(appearanceLogoURL(single, "dark")).toBe(single.logoUrl);
    expect(single.logoFrameEnabled).toBe(true);
});

test("auth links open a branded dialog without the standalone hero or video", async () => {
    const [scene, dialog, panel] = await Promise.all([
        Bun.file(new URL("../src/pages/auth/auth-scene.tsx", import.meta.url)).text(),
        Bun.file(new URL("../src/components/auth/auth-dialog.tsx", import.meta.url)).text(),
        Bun.file(new URL("../src/components/auth/auth-panel.tsx", import.meta.url)).text(),
    ]);

    const content = dialog + panel;
    expect(content).toContain("<BrandLogoFrame");
    expect(content).toContain("appearance.brandName");
    expect(content).toContain("<SiteComplianceFooter");
    for (const source of [scene, content]) {
        expect(source).not.toContain("<video");
        expect(source).not.toContain("authVideo");
        expect(source).not.toContain("authHero");
    }
});

test("appearance management exposes light and dark logo uploads plus the frame switch", async () => {
    const [pageSource, brandSource, adminStyles, globalStyles] = await Promise.all([
        Promise.resolve(moduleGroupSource("pages/admin/settings/appearance-settings-page.tsx")),
        Bun.file(new URL("../src/components/brand/brand-logo.tsx", import.meta.url)).text(),
        Bun.file(new URL("../src/styles/admin-ui.css", import.meta.url)).text(),
        Bun.file(new URL("../src/styles/globals.css", import.meta.url)).text(),
    ]);

    expect(pageSource).toContain('slot="logo-dark"');
    expect(pageSource).toContain("浅色模式 Logo");
    expect(pageSource).toContain("深色模式 Logo（可选）");
    expect(pageSource).toContain("禁用 Logo 后面的圆角矩形外框");
    expect(pageSource).toContain("<Switch");
    expect(pageSource).toContain("checked={!logoFrameEnabled}");
    expect(pageSource).toContain("setLogoFrameEnabled(!checked)");
    expect(pageSource).not.toContain("<Checkbox");
    expect(pageSource).toContain("深浅模式 Logo 预览");
    expect(pageSource).not.toContain('key: "auth"');
    expect(pageSource).not.toContain('slot="video"');
    expect(pageSource).not.toContain('slot="poster"');
    for (const field of ["authHeroTitle", "authHeroDescription", "authVideoResourceId", "authVideoPosterResourceId", "authVideoAutoplay"]) {
        expect(pageSource).toContain(`${field}: setting.${field}`);
    }
    expect(brandSource).toContain("useActiveTheme");
    expect(brandSource).toContain("data-logo-frame-enabled");
    expect(brandSource).toContain("failedSource === source");
    expect(brandSource).toContain('aria-hidden="true"');
    expect(brandSource).toContain('style.visibility = "hidden"');
    expect(brandSource).toContain("setFailedSource(source)");
    expect(adminStyles).toContain(".admin-appearance-logo-preview-mark.is-unframed img");
    expect(globalStyles).toContain('.brand-logo-frame[data-logo-frame-enabled="false"] > :is(img, svg)');
});

test("object storage can adopt the configured English brand identifier without replacing saved prefixes automatically", async () => {
    const source = await Promise.resolve(moduleGroupSource("pages/admin/settings/storage-settings-page.tsx"));

    expect(source).toContain("state.appearance.brandSlug");
    expect(source).toContain("使用品牌标识");
    expect(source).toContain('form.setFieldValue("pathPrefix", brandSlug)');
    expect(source).toContain("setting.pathPrefix || DEFAULT_OSS_PATH_PREFIX");
});

test("appearance management exposes a server-side reset to the default brand", async () => {
    const [pageSource, apiSource] = await Promise.all([Promise.resolve(moduleGroupSource("pages/admin/settings/appearance-settings-page.tsx")), Bun.file(new URL("../src/services/api/appearance.ts", import.meta.url)).text()]);

    expect(pageSource).toContain("恢复默认外观");
    expect(pageSource).toContain("DEFAULT_PUBLIC_APPEARANCE.brandName");
    expect(pageSource).toContain("resetAdminAppearance()");
    expect(pageSource).toContain("已上传文件仍保留在存储资源中");
    expect(apiSource).toContain('http.delete<{ setting: AdminAppearance }>("/admin/settings/appearance")');
});
