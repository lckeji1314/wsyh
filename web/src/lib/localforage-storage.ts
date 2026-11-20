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

export function localForageStorageForScope(scope?: string): StateStorage {
    const keyFor = (name: string) => scopedStorageKey(name, scope);
    return {
        getItem: async (name) => {
            if (!browserStorageAvailable()) return null;
            const session = captureUserSession(true);
            const value = await localforage.getItem<string>(scopedStorageKey(name, scope ?? session.scope));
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
