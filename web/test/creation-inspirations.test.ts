import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import localforage from "localforage";
import { creationInspirationAttachments } from "../src/pages/create/creation-inspirations";
import { curatedInspirations, inspirationSources } from "../src/lib/inspirations/catalog";
import { inspirationReferenceResourceId, inspirationReferenceUrl, normalizeInspirationReferences, normalizeInspirationReferenceUrl } from "../src/lib/inspirations/references";
import { resolveInspirations } from "../src/lib/inspirations/resolve";
import { resourceFileUrl } from "../src/services/api/resources";
import * as resourceAPI from "../src/services/api/resources";
import { useUserStore } from "../src/stores/use-user-store";
import { flushInspirationPersistence, hydrateInspirationScope, INSPIRATION_STORE_KEY, prepareInspirationScope, useInspirationStore } from "../src/stores/use-inspiration-store";
import { captureUserSession, setActiveUserScope, withUserScopedPersistenceSuppressed } from "../src/lib/user-scope";

describe("curated creation inspirations", () => {
    test("all templates have unique titles, usable prompts and local cover assets", () => {
        expect(curatedInspirations.length).toBe(22);
        expect(new Set(curatedInspirations.map((item) => item.title)).size).toBe(22);
        for (const item of curatedInspirations) {
            expect(["image", "video", "text"]).toContain(item.mode);
            expect(item.prompt.length).toBeGreaterThan(35);
            expect(existsSync(resolve(import.meta.dir, "../public", item.image.slice(1)))).toBe(true);
        }
    });
    test("adapted prompts retain provenance and the data license", () => {
        expect(curatedInspirations.filter((item) => item.sourceId === "chatgpt-prompts").length).toBe(8);
        const source = inspirationSources["chatgpt-prompts"];
        expect(source.license).toBe("CC0-1.0");
        expect(source.revision).toMatch(/^[a-f0-9]{40}$/);
        expect(source.notice).toContain("不代表实际生成结果");
    });
});

describe("inspiration category editing", () => {
    const builtIn = {
        id: "seedance:category-edit",
        title: "分类编辑",
        description: "分类保存校验",
        image: "/cover.webp",
        mode: "image" as const,
        prompt: "保留分类编辑以外的内容。",
        category: "原分类",
        sourceId: "seedance" as const,
    };

    test("category can be cleared while empty title and undefined fields keep existing values", () => {
        const previous = useInspirationStore.getState();
        try {
            useInspirationStore.setState({ scope: "alice", overrides: {}, favorites: [] });
            useInspirationStore.getState().updateEntry(builtIn.id, { category: "" });
            expect(resolveInspirations([builtIn], useInspirationStore.getState()).map((item) => item.category)).toEqual([""]);

            useInspirationStore.getState().updateEntry(builtIn.id, { category: "  新分类  ", title: "", prompt: undefined });
            expect(useInspirationStore.getState().overrides[builtIn.id]).toEqual({ category: "新分类" });
            const resolved = resolveInspirations([builtIn], useInspirationStore.getState())[0];
            expect(resolved.title).toBe(builtIn.title);
            expect(resolved.category).toBe("新分类");
            expect(resolved.sourceId).toBe("seedance");

            useInspirationStore.getState().updateEntry(builtIn.id, { description: "", prompt: "" });
            const cleared = resolveInspirations([builtIn], useInspirationStore.getState())[0];
            expect(cleared.description).toBe("");
            expect(cleared.prompt).toBe("");
        } finally {
            useInspirationStore.setState(previous);
        }
    });
});

describe("inspiration reference links", () => {
    let previousUser: ReturnType<typeof useUserStore.getState>;
    let previousUserId: string;
    beforeEach(() => {
        previousUser = useUserStore.getState();
        previousUserId = captureUserSession(true).userId;
        setActiveUserScope("reader");
        useUserStore.setState({ hydrated: true, user: { id: "reader", username: "reader", displayName: "Reader", role: "user", status: "active" } });
    });
    afterEach(() => {
        setActiveUserScope(previousUserId === "guest" ? undefined : previousUserId);
        useUserStore.setState(previousUser);
    });
    const draft = { title: "多素材灵感", description: "", image: "/inspirations/cover.webp", mode: "video" as const, prompt: "参考图片与视频制作短片" };
    const references = [
        { kind: "image" as const, url: "https://example.com/one.png" },
        { kind: "video" as const, url: "https://example.com/clip.mp4" },
        { kind: "image" as const, url: "", resourceId: "image-two" },
        { kind: "audio" as const, url: "https://example.com/music.mp3" },
    ];

    test("multiple kinds and uploaded resource identity survive normalization", () => {
        expect(normalizeInspirationReferences(references)).toEqual(references);
        expect(inspirationReferenceResourceId(references[2])).toBe("image-two");
        expect(inspirationReferenceUrl(references[2])).toBe(resourceFileUrl("image-two"));
        expect(inspirationReferenceUrl({ kind: "image", url: "/api/public/resources/public-image/file?signature=temporary" })).toBe("/api/public/resources/public-image/file?signature=temporary");
    });

    test("creation receives every reference in order and reuses the author's own resource identity", async () => {
        const attachments = await creationInspirationAttachments({ ...draft, ownerId: "reader", references }, new AbortController().signal);
        expect(attachments.map((item) => item.url)).toEqual([references[0].url, references[1].url, resourceFileUrl("image-two"), references[3].url]);
        expect(attachments.map((item) => item.name)).toEqual(["参考图片 1", "参考视频 1", "参考图片 2", "参考音频 1"]);
        expect(attachments[2].storageKey).toBe("resource:image-two");
        expect(attachments[0].storageKey).toBeUndefined();
        expect(new Set(attachments.map((item) => item.id)).size).toBe(4);
    });

    test("another author's controlled reference is read and uploaded for the current account", async () => {
        const controlledURL = "/api/inspirations/user:shared/revisions/3/resources/source-image";
        const read = spyOn(globalThis, "fetch").mockResolvedValue(new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "image/png", "Content-Length": "3" } }));
        const upload = spyOn(resourceAPI, "uploadResourceFile").mockResolvedValue({
            id: "reader-image",
            userId: "reader",
            kind: "image",
            status: "ready",
            provider: "local",
            endpoint: "",
            bucket: "",
            objectKey: "reader-image.png",
            publicUrl: "",
            mimeType: "image/png",
            size: 3,
        });
        try {
            const attachments = await creationInspirationAttachments({ ...draft, id: "user:shared", ownerId: "author", revision: 3, references: [{ kind: "image", resourceId: "source-image", url: controlledURL }] }, new AbortController().signal);
            expect(read).toHaveBeenCalledTimes(1);
            expect(String(read.mock.calls[0][0])).toContain("/api/inspirations/user:shared/revisions/3/resources/source-image");
            expect(read.mock.calls[0][1]?.credentials).toBe("include");
            expect(read.mock.calls[0][1]?.redirect).toBe("error");
            expect(upload).toHaveBeenCalledTimes(1);
            expect(upload.mock.calls[0][2]?.expectedUserId).toBe("reader");
            expect(upload.mock.calls[0][2]?.idempotencyKey).toBe("inspiration:user:shared:3:source-image");
            expect(attachments[0].storageKey).toBe("resource:reader-image");
            expect(attachments[0].url).toBe(resourceFileUrl("reader-image"));
        } finally {
            read.mockRestore();
            upload.mockRestore();
        }
    });

    test("another author's private resource cannot be adopted without a matching reviewed URL", async () => {
        await expect(creationInspirationAttachments({ ...draft, id: "user:shared", ownerId: "author", revision: 3, references: [{ kind: "image", resourceId: "source-image", url: "" }] }, new AbortController().signal)).rejects.toThrow("可授权");
        await expect(
            creationInspirationAttachments(
                { ...draft, id: "user:shared", ownerId: "author", revision: 4, references: [{ kind: "image", resourceId: "source-image", url: "/api/inspirations/user:shared/revisions/3/resources/source-image" }] },
                new AbortController().signal,
            ),
        ).rejects.toThrow("版本不匹配");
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
        expect(() => normalizeInspirationReferences([references[2], references[2]])).toThrow("重复");
        expect(() => normalizeInspirationReferences(Array.from({ length: 31 }, (_, index) => ({ kind: "image", url: `https://example.com/${index}.png` })))).toThrow("30");
    });
});

describe("inspiration account isolation", () => {
    const key = (scope: string) => `${INSPIRATION_STORE_KEY}:user:${scope}`;
    const snapshot = (favorites: string[] = []) => JSON.stringify({ state: { overrides: {}, favorites }, version: 0 });
    const snapshots = new Map<string, string>();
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
        useInspirationStore.getState().toggleFavorite("user:exported");

        prepareInspirationScope("bob");
        expect(useInspirationStore.getState().favorites).toEqual([]);
        expect(useInspirationStore.getState().overrides).toEqual({});
        await flushInspirationPersistence();
        await hydrateInspirationScope("bob");
        expect(useInspirationStore.getState().favorites).toEqual([]);
        expect(snapshots.has(key("bob"))).toBe(false);

        prepareInspirationScope("alice");
        await hydrateInspirationScope("alice");
        expect(useInspirationStore.getState().favorites).toEqual(["user:exported"]);
        const stored = JSON.parse(snapshots.get(key("alice"))!).state;
        expect(stored).not.toHaveProperty("hidden");
        expect(stored).not.toHaveProperty("custom");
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

    test("hydration keeps only supported override fields and ignores retired preferences", async () => {
        snapshots.set(
            key("alice"),
            JSON.stringify({
                state: {
                    custom: "obsolete",
                    hidden: ["seedance:one"],
                    overrides: { "seedance:one": { title: " 新标题 ", category: "", promptZh: "旧中文", tags: ["旧标签"], ratio: "16:9" } },
                    favorites: ["seedance:one"],
                },
                version: 0,
            }),
        );
        prepareInspirationScope("alice");
        await hydrateInspirationScope("alice");
        const state = useInspirationStore.getState();
        expect(state.hydrationError).toBeNull();
        expect(state.favorites).toEqual(["seedance:one"]);
        expect(state.overrides).toEqual({ "seedance:one": { title: "新标题", category: "" } });
        expect(state).not.toHaveProperty("hidden");
        expect(state).not.toHaveProperty("custom");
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
