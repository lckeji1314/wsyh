import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

describe("assets page batch toolbar", () => {
    const styles = readFileSync(resolve(import.meta.dir, "../src/styles/globals.css"), "utf8");
    const pageStyles = readFileSync(resolve(import.meta.dir, "../src/pages/assets/assets.css"), "utf8");

    test("keeps card selection in the top left with badge clearance", () => {
        const checkbox = styles.match(/\.assets-select-check\s*\{([^}]+)\}/)?.[1] ?? "";
        const badges = styles.match(/\.assets-cover-badges\s*\{([^}]+)\}/)?.[1] ?? "";
        expect(checkbox).toContain("left: 8px;");
        expect(checkbox).toContain("top: 8px;");
        expect(checkbox).not.toMatch(/(?:right|bottom):/);
        expect(badges).toContain("left: 38px;");
        expect(badges).toContain("right: 44px;");
    });

    test("keeps batch actions in the toolbar flow without covering selected cards", () => {
        const toolbarRules = [...pageStyles.matchAll(/\.asset-browser-batch\s*\{([^}]+)\}/g)].map((match) => match[1]).join("\n");
        expect(toolbarRules).not.toBe("");
        expect(toolbarRules).not.toMatch(/position:\s*(?:sticky|fixed|absolute)/);
        expect(toolbarRules).not.toContain("z-index:");
        const actions = pageStyles.match(/\.assets-batch-actions\s*\{([^}]+)\}/)?.[1] ?? "";
        expect(actions).toContain("flex-wrap: wrap;");
        const page = readFileSync(resolve(import.meta.dir, "../src/pages/assets/index.tsx"), "utf8");
        expect(page).toMatch(/className="asset-workspace-toolbar"[^>]*>\s*\{selectionMode\s*\?\s*\(\s*<AssetsBatchBar/s);
        expect(styles).not.toContain(".assets-batch-bar {");
    });

    test("places select all before cancel selection", () => {
        // 批量操作条随素材库拆分移到 asset-library-panels.tsx。
        const source = readFileSync(resolve(import.meta.dir, "../src/pages/assets/asset-library-panels.tsx"), "utf8");
        const selectAllIndex = source.search(/>\s*全选本页\s*<\/Button>/);
        const clearSelectionIndex = source.search(/>\s*取消选择\s*<\/Button>/);

        expect(selectAllIndex).toBeGreaterThanOrEqual(0);
        expect(clearSelectionIndex).toBeGreaterThanOrEqual(0);
        expect(selectAllIndex).toBeLessThan(clearSelectionIndex);
    });
});
