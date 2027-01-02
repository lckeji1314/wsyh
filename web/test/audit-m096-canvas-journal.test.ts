import { afterEach, beforeEach, expect, test } from "bun:test";
import localforage from "localforage";
import { scopedStorageKey, setActiveUserScope } from "@/lib/user-scope";
import { CANVAS_STORE_KEY, flushCanvasStorePersistence, useCanvasStore, withCanvasStorePersistenceSuppressed } from "@/stores/canvas/use-canvas-store";
import { hasUnpersistedCanvasInput, useSyncProgressStore } from "@/stores/use-sync-progress-store";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

const originalWindow = globalThis.window;
const originalGet = localforage.getItem;
const originalSet = localforage.setItem;
const originalRemove = localforage.removeItem;
const originalKeys = localforage.keys;
const disk = new Map<string, unknown>();
const local = new Map<string, string>();
let sequence = 0;
let scope: string;

beforeEach(async () => {
    disk.clear();
    local.clear();
    scope = `canvas-journal-audit-${++sequence}`;
    Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: {
            addEventListener: () => {},
            removeEventListener: () => {},
            localStorage: {
                getItem: (key: string) => local.get(key) ?? null,
                setItem: (key: string, value: string) => local.set(key, value),
                removeItem: (key: string) => local.delete(key),
                key: (index: number) => [...local.keys()][index] ?? null,
                get length() {
                    return local.size;
                },
            },
        },
    });
    localforage.getItem = (async (key: string) => disk.get(key) ?? null) as typeof localforage.getItem;
    localforage.setItem = (async (key: string, value: unknown) => {
        disk.set(key, value);
        return value;
    }) as typeof localforage.setItem;
    localforage.removeItem = async (key: string) => {
        disk.delete(key);
    };
    localforage.keys = async () => [...disk.keys()];
    setActiveUserScope(scope);
    withCanvasStorePersistenceSuppressed(() => useCanvasStore.setState({ projects: [], drafts: {} }));
    await useCanvasStore.persist.rehydrate();
    await flushCanvasStorePersistence();
});

afterEach(async () => {
    await flushCanvasStorePersistence();
    useSyncProgressStore.getState().clearAll();
    localforage.getItem = originalGet;
    localforage.setItem = originalSet;
    localforage.removeItem = originalRemove;
    localforage.keys = originalKeys;
    Object.defineProperty(globalThis, "window", { configurable: true, value: originalWindow });
});

test("接近 450KB 的画布先写入 IndexedDB journal 而不是 localStorage，刷新后可恢复", async () => {
    const store = useCanvasStore.getState();
    const id = store.createProject("大画布");
    const big = "x".repeat(420_000);
    store.updateProject(id, {
        nodes: [{ id: "big", type: CanvasNodeType.Text, title: "big.txt", position: { x: 0, y: 0 }, width: 200, height: 100, metadata: { content: big } } as CanvasNodeData],
    });

    for (let attempt = 0; attempt < 100 && ![...disk.keys()].some((key) => key.includes("canvas_store_journal")); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    expect([...disk.keys()].some((key) => key.includes("canvas_store_journal"))).toBe(true);
    expect([...local.keys()].some((key) => key.includes("canvas_store_journal"))).toBe(false);

    withCanvasStorePersistenceSuppressed(() => useCanvasStore.setState({ projects: [] }));
    await useCanvasStore.persist.rehydrate();
    const restored = useCanvasStore.getState().openProject(id);
    expect(restored?.nodes[0]?.metadata?.content).toBe(big);
});

const progress = (id: string) => useSyncProgressStore.getState().syncingProjects[id];

test("快速连写只更新改动的画布，本机保存保留各画布的同步错误", async () => {
    const store = useCanvasStore.getState();
    const first = store.createProject("一");
    const second = store.createProject("二");
    const other = store.createProject("三");
    await flushCanvasStorePersistence();
    const sync = useSyncProgressStore.getState();
    sync.setProjectProgress(first, { phase: "pending", errorKind: "network", pendingChanges: 1 });
    sync.setProjectProgress(other, { phase: "pending", errorKind: "resources", pendingChanges: 1 });
    const untouched = progress(other);
    store.renameProject(first, "甲");
    store.renameProject(second, "乙");
    expect(progress(first)).toMatchObject({ localPhase: "pending", errorKind: "network" });
    expect(progress(second).localPhase).toBe("pending");
    expect(progress(other)).toBe(untouched);
    await flushCanvasStorePersistence();
    expect(progress(first)).toMatchObject({ localPhase: "saved", phase: "pending", errorKind: "network", pendingChanges: 1 });
    expect(progress(second).localPhase).toBe("saved");
    expect(progress(other)).toBe(untouched);
    sync.setProjectProgress(first, { phase: "done", pendingChanges: 0 });
    expect(progress(first).errorKind).toBeUndefined();
});

test("另一标签页同时改名的冲突不能被紧随其后的本机落盘清除", async () => {
    const store = useCanvasStore.getState();
    const id = store.createProject("初稿");
    await flushCanvasStorePersistence();
    const key = scopedStorageKey(CANVAS_STORE_KEY);
    const document = JSON.parse(String(disk.get(key)));
    document.state.projects[0].title = "其他标签页";
    document.storageRevision++;
    disk.set(key, JSON.stringify(document));
    store.renameProject(id, "当前标签页");
    await flushCanvasStorePersistence();
    expect(progress(id)).toMatchObject({ phase: "pending", errorKind: "conflict", localPhase: "saved" });
});

test("恢复记录超限后直接完整保存，等待期间不显示本地写入失败", async () => {
    const store = useCanvasStore.getState();
    const id = store.createProject("大画布");
    store.updateProject(id, { nodes: [{ id: "big", type: CanvasNodeType.Text, metadata: { content: "x".repeat(250_000) } } as CanvasNodeData] });
    await flushCanvasStorePersistence();
    const phases: Array<string | undefined> = [];
    const unsubscribe = useSyncProgressStore.subscribe(() => phases.push(progress(id)?.localPhase));
    try {
        store.renameProject(id, "改名");
        expect(hasUnpersistedCanvasInput([progress(id)])).toBe(true);
        for (let attempt = 0; attempt < 100 && progress(id).localPhase !== "saved"; attempt++) await new Promise((resolve) => setTimeout(resolve, 5));
        expect(phases).not.toContain("error");
        expect(progress(id).localPhase).toBe("saved");
        expect(JSON.parse(String(disk.get(scopedStorageKey(CANVAS_STORE_KEY)))).state.projects[0].title).toBe("改名");
    } finally {
        unsubscribe();
    }
});

test.each([false, true])("快速恢复日志写入异常仅提示给原账号（切换账号：%s）", async (switched) => {
    const store = useCanvasStore.getState();
    const id = store.createProject("初稿");
    await flushCanvasStorePersistence();
    const save = localforage.setItem;
    localforage.setItem = (async (key: string, value: unknown) => {
        if (key.includes("canvas_store_journal")) throw new Error("journal unavailable");
        return save(key, value);
    }) as typeof localforage.setItem;
    const phases: Array<string | undefined> = [];
    const unsubscribe = useSyncProgressStore.subscribe(() => phases.push(progress(id)?.localPhase));
    try {
        store.renameProject(id, "改稿");
        if (switched) {
            setActiveUserScope(`${scope}-new`);
            useSyncProgressStore.getState().clearAll();
        }
        await flushCanvasStorePersistence();
        expect(phases.includes("error")).toBe(!switched);
        if (switched) expect(progress(id)).toBeUndefined();
        else expect(progress(id).localPhase).toBe("saved");
    } finally {
        unsubscribe();
        localforage.setItem = save;
        setActiveUserScope(scope);
    }
});

test("本机落盘失败保留离开提醒，重试成功后仍保留云端故障", async () => {
    const store = useCanvasStore.getState();
    const id = store.createProject("草稿");
    await flushCanvasStorePersistence();
    useSyncProgressStore.getState().setProjectProgress(id, { phase: "pending", errorKind: "resources" });
    const save = localforage.setItem;
    localforage.setItem = (async (key: string, value: unknown) => {
        if (key === scopedStorageKey(CANVAS_STORE_KEY)) throw new Error("本机容量不足");
        return save(key, value);
    }) as typeof localforage.setItem;
    try {
        store.renameProject(id, "新稿");
        await expect(flushCanvasStorePersistence()).rejects.toThrow("本机容量不足");
        expect(progress(id)).toMatchObject({ localPhase: "error", localError: "本机容量不足", errorKind: "resources" });
        expect(hasUnpersistedCanvasInput([progress(id)])).toBe(true);
    } finally {
        localforage.setItem = save;
    }
    await flushCanvasStorePersistence();
    expect(progress(id)).toMatchObject({ localPhase: "saved", errorKind: "resources" });
    expect(progress(id).localError).toBeUndefined();
    expect(hasUnpersistedCanvasInput([progress(id)])).toBe(false);
});
