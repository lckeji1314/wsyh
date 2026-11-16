import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import localforage from "localforage";
import { creationFeaturedWorks, inspirationSource, creationInspirationAttachments } from "../src/pages/create/creation-inspirations";
import { normalizeInspirationReferences, normalizeInspirationReferenceUrl } from "../src/lib/inspirations/references";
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

describe("inspiration reference links", () => {
    const draft = { title: "多素材灵感", description: "", image: "/inspirations/cover.webp", mode: "video" as const, prompt: "参考图片与视频制作短片" };
    const references = [
        { kind: "image" as const, url: "https://example.com/one.png" },
        { kind: "video" as const, url: "https://example.com/clip.mp4" },
        { kind: "image" as const, url: "/api/resources/image-two/file" },
        { kind: "audio" as const, url: "https://example.com/music.mp3" },
    ];

    test("multiple kinds survive saving, exporting, importing and clearing an override", () => {
        const previous = useInspirationStore.getState();
        try {
            const entry = { ...normalizeDraft({ ...draft, references }), id: "user:references" };
            expect(entry.references).toEqual(references);
            const imported = parseInspirationPayload(useInspirationStore.getState().exportPayload([entry]));
            expect(imported.entries[0].references).toEqual(references);
            useInspirationStore.getState().updateEntry(entry.id, { references: [] });
            expect(resolveInspirations([entry], useInspirationStore.getState())[0].references).toEqual([]);
            const exported = parseInspirationPayload(useInspirationStore.getState().exportPayload([]));
            expect(exported.overrides[entry.id].references).toEqual([]);
        } finally {
            useInspirationStore.setState(previous);
        }
    });

    test("creation receives every link in order and keeps platform resource identity", () => {
        const attachments = creationInspirationAttachments({ ...draft, references });
        expect(attachments.map((item) => item.url)).toEqual(references.map((item) => item.url));
        expect(attachments.map((item) => item.name)).toEqual(["参考图片 1", "参考视频 1", "参考图片 2", "参考音频 1"]);
        expect(attachments[2].storageKey).toBe("resource:image-two");
        expect(attachments[0].storageKey).toBeUndefined();
        expect(new Set(attachments.map((item) => item.id)).size).toBe(4);
    });

    test("platform signed links become stable while unsafe and duplicate links are rejected", () => {
        expect(normalizeInspirationReferenceUrl(" /api/public/resources/my-image/file?signature=temporary&expires=1 ")).toBe("/api/resources/my-image/file");
        for (const url of [
            "javascript:alert(1)",
            "data:image/png;base64,abcd",
            "blob:https://example.com/a",
            "//example.com/a.png",
            "https://user:pass@example.com/a",
            "https://example.com/a?token=secret",
            "/api/users/current",
            "/inspirations/../api/resources/id/file",
        ]) {
            expect(() => normalizeInspirationReferenceUrl(url)).toThrow();
        }
        expect(() => normalizeInspirationReferences([references[0], references[0]])).toThrow("重复");
        expect(() => normalizeInspirationReferences(Array.from({ length: 31 }, (_, index) => ({ kind: "image", url: `https://example.com/${index}.png` })))).toThrow("30");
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
