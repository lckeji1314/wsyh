import localforage from "localforage";
import type { StateStorage } from "zustand/middleware";

import { assertCurrentUserSession, captureUserSession, getActiveUserScope, isUserScopedPersistenceSuppressed, scopedStorageKey } from "@/lib/user-scope";

localforage.config({
    name: "yingce",
    storeName: "app_state",
});

// localforage 需要 localStorage / indexedDB 等浏览器存储驱动；测试进程等环境可能只有 window 而无存储 API，
// 此时直接跳过读写，避免 localforage 内部回退并输出 "No available storage method found"。
function browserStorageAvailable(): boolean {
    if (typeof window === "undefined") return false;
    try {
        return typeof window.indexedDB !== "undefined" || typeof window.localStorage !== "undefined";
    } catch {
        return false;
    }
}

let hydrationReads: Map<string, Promise<string | null>> | undefined;

// 仅同一轮同步发起的快照检查与 rehydrate 共用读取。第一次 await 后，
// 日志恢复、加锁复读和普通操作都必须看到最新的持久化内容。
export function withSharedHydrationReads<T>(start: () => T): T {
    const previous = hydrationReads;
    hydrationReads = new Map();
    try {
        return start();
    } finally {
        hydrationReads = previous;
    }
}

export function localForageStorageForScope(scope?: string): StateStorage {
    const keyFor = (name: string) => scopedStorageKey(name, scope);
    return {
        getItem: async (name) => {
            if (!browserStorageAvailable()) return null;
            const session = captureUserSession(true);
            const key = scopedStorageKey(name, scope ?? session.scope);
            const readKey = `${session.version}:${key}`;
            const request = hydrationReads?.get(readKey) ?? localforage.getItem<string>(key);
            hydrationReads?.set(readKey, request);
            const value = await request;
            assertCurrentUserSession(session, true);
            return value || null;
        },
        setItem: async (name, value) => {
            if (!browserStorageAvailable()) return;
            if (isUserScopedPersistenceSuppressed()) return;
            await localforage.setItem(keyFor(name), value);
        },
        removeItem: async (name) => {
            if (!browserStorageAvailable()) return;
            if (isUserScopedPersistenceSuppressed()) return;
            await localforage.removeItem(keyFor(name));
        },
    };
}

export const localForageStorage: StateStorage = localForageStorageForScope();

/**
 * Remove only entries owned by one scope whose logical name starts with the
 * given prefix. Used to invalidate cached signed display addresses without
 * deleting unrelated app state.
 */
export async function removeScopedStorageByPrefix(prefix: string, scope = getActiveUserScope(), tokenSegment = "") {
    if (!browserStorageAvailable() || isUserScopedPersistenceSuppressed()) return;
    try {
        const suffix = `:user:${scope}`;
        const token = tokenSegment ? `:${tokenSegment}:` : "";
        const keys = await localforage.keys();
        await Promise.all(keys.filter((key) => key.startsWith(prefix) && key.endsWith(suffix) && (!token || key.includes(token))).map((key) => localforage.removeItem(key)));
    } catch {
        // Cache cleanup is best-effort; callers must not fail because storage is unavailable.
    }
}
