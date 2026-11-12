import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { creationFeaturedWorks, inspirationSource } from "../src/pages/create/creation-inspirations";
import { resolveInspirations } from "../src/lib/inspirations/resolve";
import { normalizeDraft, useInspirationStore } from "../src/stores/use-inspiration-store";

describe("curated creation inspirations", () => {
    test("all templates have unique titles, usable prompts and local cover assets", () => {
        expect(creationFeaturedWorks.length).toBe(22);
        expect(new Set(creationFeaturedWorks.map((item) => item.title)).size).toBe(22);
        for (const item of creationFeaturedWorks) {
            expect(["image", "video", "text"]).toContain(item.mode);
            expect(item.prompt.length).toBeGreaterThan(35);
            expect(existsSync(resolve(import.meta.dir, "../public", item.image.slice(1)))).toBe(true);
        }
    });
    test("adapted prompts retain provenance and the data license", () => {
        expect(creationFeaturedWorks.filter((item) => item.source).length).toBe(8);
        expect(inspirationSource.license).toBe("CC0-1.0");
        expect(inspirationSource.revision).toMatch(/^[a-f0-9]{40}$/);
        expect(inspirationSource.notice).toContain("不代表实际生成结果");
    });
});

describe("inspiration category editing", () => {
    const draft = { title: "分类编辑", description: "分类保存校验", image: "/cover.webp", mode: "image" as const, prompt: "保留分类编辑以外的内容。", category: "原分类" };

    test("new category names stay a single trimmed string and an omitted category stays absent", () => {
        expect(normalizeDraft({ ...draft, category: "  新分类  " }).category).toBe("新分类");
        expect(normalizeDraft({ ...draft, category: undefined }).category).toBeUndefined();
        expect(normalizeDraft({ ...draft, category: "  " }).category).toBe("");
    });

    test("cleared categories survive saving and export/import for custom and built-in entries", () => {
        const previous = useInspirationStore.getState();
        const builtIn = { ...draft, id: "seedance:category-edit", sourceId: "seedance" as const };
        try {
            useInspirationStore.setState({ custom: [], overrides: {}, hidden: [], favorites: [] });
            const customId = useInspirationStore.getState().createEntry(draft);
            const clearedDraft = normalizeDraft({ ...draft, category: "" });
            for (const id of [customId, builtIn.id]) useInspirationStore.getState().updateEntry(id, clearedDraft);

            const resolved = resolveInspirations([builtIn], useInspirationStore.getState());
            expect(resolved.map((item) => item.category)).toEqual(["", ""]);
            expect(resolved.map((item) => item.sourceId)).toEqual(["original", "seedance"]);

            const exported = useInspirationStore.getState().exportPayload();
            useInspirationStore.getState().resetCustomizations();
            useInspirationStore.getState().importPayload(exported);
            expect(resolveInspirations([builtIn], useInspirationStore.getState()).map((item) => item.category)).toEqual(["", ""]);
        } finally {
            useInspirationStore.setState(previous);
        }
    });

    test("only category accepts an empty override; other empty or undefined fields keep their values", () => {
        const previous = useInspirationStore.getState();
        const builtIn = { ...draft, id: "seedance:category-override", sourceId: "seedance" as const };
        try {
            useInspirationStore.setState({ custom: [], overrides: {}, hidden: [], favorites: [] });
            useInspirationStore.getState().updateEntry(builtIn.id, { category: "", title: "", prompt: undefined });
            expect(useInspirationStore.getState().overrides[builtIn.id]).toEqual({ category: "" });
            expect(resolveInspirations([builtIn], { custom: [], overrides: { [builtIn.id]: { category: "", title: "", prompt: undefined } }, hidden: [] })[0]).toEqual({ ...builtIn, category: "" });
        } finally {
            useInspirationStore.setState(previous);
        }
    });
});
