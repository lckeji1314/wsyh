import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CreditStar } from "../src/components/ui/credit-star";

describe("工作区积分标识", () => {
    test("顶栏和画布使用同一枚主题彩色四角星，保留无障碍积分名称", () => {
        const topBar = readFileSync(resolve(import.meta.dir, "../src/components/layout/workspace-top-bar.tsx"), "utf8");
        const canvas = readFileSync(resolve(import.meta.dir, "../src/pages/canvas/canvas-project-top-bar.tsx"), "utf8");
        const mark = readFileSync(resolve(import.meta.dir, "../src/components/layout/workspace-credit-gift-mark.tsx"), "utf8");
        const css = readFileSync(resolve(import.meta.dir, "../src/styles/globals.css"), "utf8");

        expect(topBar).toContain('<CreditStar className="app-workspace-credit-icon"');
        expect(topBar).toContain("打开积分中心");
        expect(topBar).not.toContain("app-workspace-credit-label");
        expect(canvas).toContain('<WorkspaceCreditGiftMark className="is-compact" />');
        expect(canvas).toContain('aria-label="打开积分中心"');
        expect(canvas).toContain("openWorkspaceWallet()");
        expect(canvas).not.toContain("Coins");
        expect(mark).toContain("<CreditStar");
        expect(mark).not.toContain("useThemePack");
        expect(css).toContain("--credit-star-start:");
        expect(css).toContain("--credit-star-end:");
    });

    test("多个积分图标各自引用自己的渐变，单色模式沿用文字颜色", () => {
        const markup = renderToStaticMarkup(createElement("div", null, createElement(CreditStar), createElement(CreditStar)));
        const gradients = Array.from(markup.matchAll(/<linearGradient id="([^"]+)"/g), (match) => match[1]);
        expect(new Set(gradients).size).toBe(2);
        for (const id of gradients) expect(markup).toContain(`fill="url(#${id})"`);
        expect(markup.match(/aria-hidden="true"/g)).toHaveLength(2);
        const mono = renderToStaticMarkup(createElement(CreditStar, { monochrome: true }));
        expect(mono).toContain('fill="currentColor"');
        expect(mono).not.toContain("<linearGradient");
    });
});
