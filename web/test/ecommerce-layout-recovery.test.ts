import { afterEach, beforeEach, expect, test } from "bun:test";
import { captureUserSession, setActiveUserScope } from "@/lib/user-scope";
import type { EcommerceDeliverable } from "@/services/api/ecommerce-delivery";
import { layoutDraftKey, layoutRecoveryState, openLayoutDraft, sameLayoutTarget, type LayoutCheckpoint } from "@/pages/ecommerce/layout-recovery";

const identity = { projectId: "project", roundId: "round-a", imageId: "hero", taskId: "task", outputIndex: 1, sourceResourceId: "source" };
const selection = { projectRevision: 4, expectedVersion: 2, expectedSelectionRevision: 5, previousDeliverableId: "adopted-2" };
const draft: LayoutCheckpoint = { operationId: "operation-1", selection, options: { copy: "旅行杯\n500 ml", font: "serif", size: 25, position: "top", anchor: { x: 0.55, y: 0.3, line: 2 } } };
const upload = { ...draft, pngDigest: "e".repeat(64), resourceId: "layout-upload" };
const registered = { ...upload, assetId: "layout-asset" };
const saved: EcommerceDeliverable = {
    ...identity,
    id: "adopted-3",
    assetId: registered.assetId,
    resourceId: registered.resourceId,
    operationId: draft.operationId,
    layout: draft.options,
    adopted: true,
    version: 3,
    selectionRevision: 6,
    createdAt: "2026-12-31T00:00:00Z",
};
function isolatedStore() {
    const store = new Map<string, string>();
    return {
        getItem: async (key: string) => store.get(key) ?? null,
        setItem: async (key: string, value: string) => {
            store.set(key, value);
        },
        removeItem: async (key: string) => {
            store.delete(key);
        },
    };
}

beforeEach(() => {
    setActiveUserScope("layout-account");
});
afterEach(() => {
    setActiveUserScope(null);
});

test("草稿隔离账户、轮次、图位、任务、输出、底图、SKU、语言和参考版本", async () => {
    const account = "layout-account";
    const facts = JSON.stringify(["black", "zh", "primary"]);
    const key = await layoutDraftKey(account, identity, facts, "etag");
    expect(key).not.toContain("black");
    for (const override of [{ projectId: "p2" }, { roundId: "other" }, { imageId: "other" }, { taskId: "other" }, { outputIndex: 0 }, { sourceResourceId: "other" }]) {
        expect(await layoutDraftKey(account, { ...identity, ...override }, facts, "etag")).not.toBe(key);
        expect(sameLayoutTarget(saved, { ...identity, ...override })).toBe(false);
    }
    for (const changed of [
        ["white", "zh", "primary"],
        ["black", "en", "primary"],
        ["black", "zh", "detail"],
    ]) {
        expect(await layoutDraftKey(account, identity, JSON.stringify(changed), "etag")).not.toBe(key);
    }
    expect(await layoutDraftKey("other-account", identity, facts, "etag")).not.toBe(key);
    expect(await layoutDraftKey(account, identity, facts, "revision")).not.toBe(key);
    expect(sameLayoutTarget(saved, identity)).toBe(true);
});

test("编辑、上传、登记中断逐段找回，绝不恢复批准或图片大对象", async () => {
    const storage = isolatedStore();
    const reopen = () => openLayoutDraft(captureUserSession(), "key", storage);
    let editor = await reopen();
    expect(editor.checkpoint).toBeUndefined();
    for (const row of [draft, { ...draft, pngDigest: upload.pngDigest }, upload, registered]) {
        const write = editor.write({ ...row, approved: true, canvas: "no-media" } as LayoutCheckpoint);
        editor = await reopen();
        await write;
        expect(editor.checkpoint).toMatchObject(row);
        expect(editor.checkpoint).not.toHaveProperty("approved");
        expect(editor.checkpoint).not.toHaveProperty("canvas");
        expect(layoutRecoveryState(editor.checkpoint, selection, [])).toBe("restore");
    }
    // The HTTP response was lost. Recover the already adopted record without resubmitting.
    expect(layoutRecoveryState(editor.checkpoint, { ...selection, expectedVersion: 3 }, [saved])).toBe("saved");
    expect(layoutRecoveryState(editor.checkpoint, { ...selection, expectedSelectionRevision: 8 }, [{ ...saved, adopted: false }])).toBe("superseded");
    expect(() => layoutRecoveryState(editor.checkpoint, selection, [{ ...saved, assetId: "other" }])).toThrow();
    expect(() => layoutRecoveryState(editor.checkpoint, selection, [{ ...saved, layout: { ...saved.layout, copy: "改过的配文" } }])).toThrow();
    await editor.clear();
    expect((await reopen()).checkpoint).toBeUndefined();
});

test("别处切换后即使再次采用同一成品也须重新确认，旧窗口不能抹掉较新草稿", async () => {
    for (const changed of [{ expectedSelectionRevision: 7 }, { projectRevision: 5 }, { expectedVersion: 3 }, { previousDeliverableId: "other" }]) {
        expect(layoutRecoveryState(registered, { ...selection, ...changed }, [])).toBe("conflict");
    }
    const storage = isolatedStore();
    const open = () => openLayoutDraft(captureUserSession(), "key", storage);
    const older = await open(),
        newer = await open();
    await Promise.all([newer.write(draft), newer.write(upload), newer.write(registered)]);
    await expect(older.write(draft)).rejects.toThrow();
    await expect(older.clear()).rejects.toThrow();
    expect((await open()).checkpoint).toMatchObject(registered);
    setActiveUserScope("other-account");
    await expect(newer.clear()).rejects.toThrow();
    await expect(newer.write(draft)).rejects.toThrow();
});

test("存储丢写、损坏回执和未登记上传不能伪装为已保存", async () => {
    const storage = isolatedStore();
    const session = captureUserSession();
    const editor = await openLayoutDraft(session, "key", storage);
    await expect(editor.write({ ...draft, assetId: "orphan" })).rejects.toThrow();
    await storage.setItem("key", "bad-json");
    await expect(openLayoutDraft(session, "key", storage)).rejects.toThrow();
    const lost = await openLayoutDraft(session, "other", { ...storage, setItem: async () => {} });
    await expect(lost.write(draft)).rejects.toThrow();
});
