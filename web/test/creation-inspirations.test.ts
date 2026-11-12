import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import localforage from "localforage";
import { creationFeaturedWorks, inspirationSource } from "../src/pages/create/creation-inspirations";
import { resolveInspirations } from "../src/lib/inspirations/resolve";
import { flushInspirationPersistence, hydrateInspirationScope, INSPIRATION_STORE_KEY, normalizeDraft, parseInspirationPayload, prepareInspirationScope, useInspirationStore } from "../src/stores/use-inspiration-store";
import { withUserScopedPersistenceSuppressed } from "../src/lib/user-scope";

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

    test("cleared categories survive exporting server entries and importing catalog preferences", () => {
        const previous = useInspirationStore.getState();
        const builtIn = { ...draft, id: "seedance:category-edit", sourceId: "seedance" as const };
        try {
            useInspirationStore.setState({ scope: "alice", overrides: {}, hidden: [], favorites: [] });
            const clearedDraft = normalizeDraft({ ...draft, category: "" });
            useInspirationStore.getState().updateEntry(builtIn.id, clearedDraft);

            const resolved = resolveInspirations([builtIn], useInspirationStore.getState());
            expect(resolved.map((item) => item.category)).toEqual([""]);
            expect(resolved.map((item) => item.sourceId)).toEqual(["seedance"]);

            const exported = useInspirationStore.getState().exportPayload([{ ...clearedDraft, id: "user:category-edit" }]);
            const payload = parseInspirationPayload(exported);
            expect(payload.entries[0].category).toBe("");
            useInspirationStore.getState().resetCustomizations();
            useInspirationStore.getState().importPreferences(payload, new Map([["user:category-edit", "user:copy"]]), "alice");
            expect(resolveInspirations([builtIn], useInspirationStore.getState()).map((item) => item.category)).toEqual([""]);
        } finally {
            useInspirationStore.setState(previous);
        }
    });

    test("only category accepts an empty override; other empty or undefined fields keep their values", () => {
        const previous = useInspirationStore.getState();
        const builtIn = { ...draft, id: "seedance:category-override", sourceId: "seedance" as const };
        try {
            useInspirationStore.setState({ overrides: {}, hidden: [], favorites: [] });
            useInspirationStore.getState().updateEntry(builtIn.id, { category: "", title: "", prompt: undefined });
            expect(useInspirationStore.getState().overrides[builtIn.id]).toEqual({ category: "" });
            expect(resolveInspirations([builtIn], { overrides: { [builtIn.id]: { category: "", title: "", prompt: undefined } }, hidden: [] })[0]).toEqual({ ...builtIn, category: "" });
        } finally {
            useInspirationStore.setState(previous);
        }
    });
});

describe("inspiration account isolation and file import", () => {
    const exportedEntry = { id: "user:exported", title: "文件灵感", description: "导入内容", image: "/inspirations/cover.webp", mode: "image" as const, prompt: "导入的提示词" };
    const snapshots = new Map<string, string>();
    const key = (scope: string) => `${INSPIRATION_STORE_KEY}:user:${scope}`;
    const snapshot = (favorites: string[] = []) => JSON.stringify({ state: { overrides: {}, hidden: [], favorites }, version: 0 });
    let windowDescriptor: PropertyDescriptor | undefined;
    let previous: ReturnType<typeof useInspirationStore.getState>;
    let read: ReturnType<typeof spyOn<typeof localforage, "getItem">>;
    let write: ReturnType<typeof spyOn<typeof localforage, "setItem">>;

    beforeEach(async () => {
        await flushInspirationPersistence();
        previous = useInspirationStore.getState();
        windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
        Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: {} } });
        snapshots.clear();
        read = spyOn(localforage, "getItem").mockImplementation(async <T>(name: string) => (snapshots.get(name) ?? null) as T | null);
        write = spyOn(localforage, "setItem").mockImplementation(async <T>(name: string, value: T) => {
            snapshots.set(name, String(value));
            return value;
        });
    });

    afterEach(async () => {
        await flushInspirationPersistence();
        read.mockRestore();
        write.mockRestore();
        prepareInspirationScope(previous.scope);
        withUserScopedPersistenceSuppressed(() => useInspirationStore.setState(previous));
        if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
        else Reflect.deleteProperty(globalThis, "window");
    });

    test("switching accounts clears memory while queued writes retain the original account", async () => {
        snapshots.set(key("alice"), snapshot());
        prepareInspirationScope("alice");
        await hydrateInspirationScope("alice");
        useInspirationStore.getState().toggleFavorite(exportedEntry.id);

        prepareInspirationScope("bob");
        expect(useInspirationStore.getState().favorites).toEqual([]);
        expect(useInspirationStore.getState().overrides).toEqual({});
        await flushInspirationPersistence();
        await hydrateInspirationScope("bob");
        expect(useInspirationStore.getState().favorites).toEqual([]);
        expect(snapshots.has(key("bob"))).toBe(false);

        prepareInspirationScope("alice");
        await hydrateInspirationScope("alice");
        expect(useInspirationStore.getState().favorites).toEqual([exportedEntry.id]);
        expect(JSON.parse(snapshots.get(key("alice"))!).state).not.toHaveProperty("custom");
    });

    test("a delayed read cannot replace a newer session even after returning to the same account", async () => {
        const delayed = Promise.withResolvers<string | null>();
        read.mockImplementationOnce(() => delayed.promise);
        snapshots.set(key("alice"), snapshot(["current"]));
        prepareInspirationScope("alice");
        const oldRead = hydrateInspirationScope("alice");
        prepareInspirationScope("bob");
        await hydrateInspirationScope("bob");
        prepareInspirationScope("alice");
        await hydrateInspirationScope("alice");
        delayed.resolve(snapshot(["stale"]));
        await oldRead;
        expect(useInspirationStore.getState().scope).toBe("alice");
        expect(useInspirationStore.getState().favorites).toEqual(["current"]);
    });

    test("preference import maps successful entries, drops failed ones and rejects another account", async () => {
        snapshots.set(key("alice"), snapshot(["existing"]));
        prepareInspirationScope("alice");
        await hydrateInspirationScope("alice");
        const payload = parseInspirationPayload(
            JSON.stringify({
                version: 1,
                custom: [exportedEntry, { ...exportedEntry, id: "user:failed" }],
                favorites: [exportedEntry.id, "user:failed", "seedance:one"],
                hidden: [exportedEntry.id, "user:failed"],
                overrides: { [exportedEntry.id]: { category: "" }, "user:failed": { title: "上传失败" }, "seedance:one": { title: "个人标题" } },
            }),
        );
        const importedIds = new Map([[exportedEntry.id, "user:new"]]);
        useInspirationStore.getState().importPreferences(payload, importedIds, "bob");
        expect(useInspirationStore.getState().favorites).toEqual(["existing"]);
        useInspirationStore.getState().importPreferences(payload, importedIds, "alice");
        expect(useInspirationStore.getState().favorites).toEqual(["existing", "user:new", "seedance:one"]);
        expect(useInspirationStore.getState().hidden).toEqual(["user:new"]);
        expect(useInspirationStore.getState().overrides).toEqual({ "user:new": { category: "" }, "seedance:one": { title: "个人标题" } });
        await flushInspirationPersistence();
        expect(JSON.parse(snapshots.get(key("alice"))!).state).not.toHaveProperty("custom");
    });

    test("parsing keeps stable IDs while dropping permissions, source identity and invalid entry references", () => {
        const state = useInspirationStore.getState();
        const longId = "x".repeat(194);
        const payload = parseInspirationPayload(
            JSON.stringify({
                version: 1,
                custom: [
                    { ...exportedEntry, visibility: "public", ownerId: "other", sourceId: "seedance", credit: "other author", sourceUrl: "https://example.com" },
                    exportedEntry,
                    { ...exportedEntry, id: "" },
                    { ...exportedEntry, id: longId },
                    { ...exportedEntry, id: "broken", prompt: "" },
                ],
                favorites: [exportedEntry.id, "broken", longId, "seedance:one"],
                overrides: { broken: { title: "损坏" }, "seedance:one": { category: "", ownerId: "other", visibility: "public", sourceId: "original" } },
            }),
        );
        expect(payload.entries).toEqual([exportedEntry]);
        expect(payload.skipped).toBe(4);
        expect(payload.favorites).toEqual([exportedEntry.id, "seedance:one"]);
        expect(payload.overrides).toEqual({ "seedance:one": { category: "" } });
        expect(useInspirationStore.getState()).toBe(state);
    });

    test("hydration reads only preferences and ignores obsolete custom content", async () => {
        snapshots.set(key("alice"), JSON.stringify({ state: { custom: "obsolete", overrides: {}, hidden: [], favorites: ["seedance:one"] }, version: 0 }));
        prepareInspirationScope("alice");
        await hydrateInspirationScope("alice");
        expect(useInspirationStore.getState().hydrationError).toBeNull();
        expect(useInspirationStore.getState()).not.toHaveProperty("custom");
        expect(useInspirationStore.getState().favorites).toEqual(["seedance:one"]);
    });

    test("invalid local snapshots remain intact and expose a recoverable read error", async () => {
        snapshots.set(key("alice"), "not-json");
        prepareInspirationScope("alice");
        await hydrateInspirationScope("alice");
        expect(useInspirationStore.getState().hydrated).toBe(true);
        expect(useInspirationStore.getState().hydrationError).toBeTruthy();
        useInspirationStore.getState().toggleFavorite("example");
        await flushInspirationPersistence();
        expect(snapshots.get(key("alice"))).toBe("not-json");
    });
});
