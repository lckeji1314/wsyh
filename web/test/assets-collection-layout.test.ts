import { describe, expect, test } from "bun:test";
import { zhCN as libraryZh } from "../src/i18n/messages/areas/library/zh-CN";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { moduleGroupSource } from "./helpers/module-group-source";

describe("asset library filtering", () => {
    test("keeps type navigation and folder and business filters accessible above the grid", () => {
        const page = moduleGroupSource("pages/assets/index.tsx");
        const css = readFileSync(resolve(import.meta.dir, "../src/pages/assets/assets.css"), "utf8");
        expect(page).toContain('className="asset-workspace-page"');
        expect(page).toContain('className="asset-workspace-kind-nav"');
        expect(page).toContain('aria-label={t("library.assets.page.kindFilter")}');
        expect(page).toContain("aria-pressed={kindFilter === option.value}");
        expect(libraryZh.assets.page.filters).toBe("素材分类");
        expect(page).toContain('ariaLabel={t("library.assets.batch.category")}');
        expect(page).toContain('t("library.assets.page.myFolders")');
        expect(page).toContain('className="asset-workspace-toolbar"');
        expect(page).toContain('className="asset-workspace-grid"');
        expect(libraryZh.assets.page).toMatchObject({ kindFilter: "素材类型", myFolders: "我的分类" });
        expect(libraryZh.assets.batch.category).toBe("业务分类");
        expect(JSON.stringify(libraryZh)).not.toContain("全部自定义分类");
        expect(css).toContain(".asset-workspace-kind-nav");
        expect(css).toContain(".asset-workspace-grid");
        expect(page).not.toContain("assets-collection-layout");
    });
});

describe("wallet history pagination", () => {
    test("keeps ledger pagination in the full page scroll flow", () => {
        const modal = readFileSync(resolve(import.meta.dir, "../src/components/layout/workspace-wallet-modal.tsx"), "utf8");
        const css = readFileSync(resolve(import.meta.dir, "../src/styles/globals.css"), "utf8");
        expect(modal).toContain("workspace-wallet-history-scroll");
        expect(modal).toContain("workspace-wallet-pagination");
        expect(modal).not.toContain("wallet.total > 20");
        expect(css).toMatch(/\.workspace-wallet-shell\s*\{[^}]*overflow-y:\s*auto/s);
        expect(css).not.toMatch(/\.workspace-wallet-history-scroll\s*\{[^}]*overflow(?:-y)?:\s*(?:scroll|auto)/s);
        expect(css).toMatch(/\.workspace-wallet-pagination\s*\{[^}]*margin-top:\s*auto/s);
    });
});
