import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Window } from "happy-dom";
import { applyAppearanceMetadata, normalizePublicAppearance } from "../src/stores/use-appearance-store";

const readProjectFile = (relative: string) => readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");

describe("app icon bootstrap", () => {
    const indexHtml = readProjectFile("index.html");

    test("index.html keeps one crawlable default inside both replacement boundaries", () => {
        const block = indexHtml.match(/<!--site-metadata:start-->\s*<!--# block name="default_meta" -->([\s\S]*?)<!--# endblock -->\s*<!--# include virtual="\/_home\/head" stub="default_meta" -->\s*<!--site-metadata:end-->/)?.[1];
        expect(block).toContain("<title>万世映画</title>");
        expect(block).toContain('<link rel="icon" href="/logo.webp" media="(prefers-color-scheme: light)" />');
        expect(block).toContain('<link rel="icon" href="/logo-dark.webp" media="(prefers-color-scheme: dark)" />');
        expect(block).toContain('<link rel="apple-touch-icon" href="/logo.webp" />');
        expect(indexHtml.match(/<title>/g)).toHaveLength(1);
        expect(indexHtml.match(/<link rel="icon"[^>]*>/g)).toHaveLength(2);
        expect(indexHtml).not.toContain('href="data:,"');
        expect(indexHtml).not.toContain('href="/logo.svg"');
    });

    test("a configured logo replaces every candidate and its format hints", async () => {
        const browser = new Window({ url: "https://canvas.example/create?mode=1" });
        try {
            const doc = browser.document as unknown as Document;
            let systemDark = true;
            Object.defineProperty(browser, "matchMedia", {
                configurable: true,
                value: (query: string) => ({
                    matches: query === "(prefers-color-scheme: dark)" ? systemDark : false,
                    media: query,
                    addEventListener: () => {},
                    removeEventListener: () => {},
                }),
            });
            doc.head.innerHTML =
                '<link rel="icon" href="/logo.webp" media="(prefers-color-scheme: light)"><link rel="icon" href="/favicon.ico" type="image/png" sizes="32x32" media="(prefers-color-scheme: dark)"><link rel="apple-touch-icon" href="/logo.webp">';
            const appearance = normalizePublicAppearance({ logoConfigured: true, logoUrl: "/light.png", darkLogoUrl: "/dark.png", revision: "rev1" });
            doc.documentElement.classList.add("dark");
            applyAppearanceMetadata(appearance, doc);
            const icons = doc.querySelectorAll<HTMLLinkElement>('link[rel~="icon"], link[rel="apple-touch-icon"]');
            expect(icons).toHaveLength(3);
            for (const icon of icons) {
                expect(icon.href).toBe("https://canvas.example/dark.png");
                expect(icon.hasAttribute("media")).toBe(false);
                expect(icon.hasAttribute("type")).toBe(false);
                expect(icon.hasAttribute("sizes")).toBe(false);
            }
            expect(doc.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.href).toBe("https://canvas.example/");
            expect(doc.querySelector<HTMLMetaElement>('meta[property="og:image"]')?.content).toBe("https://canvas.example/brand-icon?v=rev1");
            expect(doc.querySelector<HTMLMetaElement>('meta[name="twitter:card"]')?.content).toBe("summary_large_image");
            systemDark = false;
            applyAppearanceMetadata(normalizePublicAppearance({}), doc);
            expect(doc.querySelector('meta[property="og:image"]')).toBeNull();
            expect(doc.querySelector('meta[name="twitter:image"]')).toBeNull();
            for (const icon of icons) expect(icon.href).toBe("https://canvas.example/logo.webp");
        } finally {
            await browser.happyDOM.close();
        }
    });
});
