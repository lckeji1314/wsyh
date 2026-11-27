/**
 * 灵感库的本地偏好：收藏与内置目录改写。
 *
 * 内置目录（public/inspirations 与 lib/inspirations/highlights）始终只读，
 * 这里只保存叠加层，重新导入外部目录后用户的改动仍然对得上 id。
 * 落盘走 localforage 的用户作用域，切换账号不会串数据；理由见 AGENTS 第 4 节。
 */
import { create } from "zustand";
import { createJSONStorage, persist, type StateStorage } from "zustand/middleware";

import type { CreationInspiration } from "@/lib/inspirations/catalog";
import { normalizeInspirationReferences } from "@/lib/inspirations/references";
import type { InspirationOverride } from "@/lib/inspirations/resolve";
import { localForageStorageForScope } from "@/lib/localforage-storage";
import { isUserScopedPersistenceSuppressed, withUserScopedPersistenceSuppressed } from "@/lib/user-scope";

export const INSPIRATION_STORE_KEY = "open_ai_canvas:inspirations";

type InspirationStore = {
    scope: string | null;
    hydrated: boolean;
    hydrationError: string | null;
    overrides: Record<string, InspirationOverride>;
    favorites: string[];
    updateEntry: (id: string, patch: InspirationOverride) => void;
    toggleFavorite: (id: string) => void;
};

let inspirationScope: string | null = null;
let inspirationGeneration = 0;
let persistenceTail: Promise<void> = Promise.resolve();

// 在发起写入时绑定账号；登录状态变化不能让尚未落盘的内容写进下一个账号。
const inspirationStorage: StateStorage = {
    getItem: (name) => (inspirationScope === null ? null : localForageStorageForScope(inspirationScope).getItem(name)),
    setItem: (name, value) => {
        const scope = inspirationScope;
        if (scope === null || isUserScopedPersistenceSuppressed() || useInspirationStore.getState().hydrationError) return;
        persistenceTail = persistenceTail
            .then(async () => {
                await localForageStorageForScope(scope).setItem(name, value);
            })
            .catch((error) => console.warn("本地灵感保存失败", error));
    },
    removeItem: (name) => {
        const scope = inspirationScope;
        if (scope === null || isUserScopedPersistenceSuppressed()) return;
        persistenceTail = persistenceTail
            .then(async () => {
                await localForageStorageForScope(scope).removeItem(name);
            })
            .catch((error) => console.warn("本地灵感移除失败", error));
    },
};

function normalizeOverride(input: unknown): InspirationOverride {
    if (!input || typeof input !== "object" || Array.isArray(input)) return {};
    const raw = input as Record<string, unknown>;
    const result: InspirationOverride = {};
    for (const field of ["title", "image"] as const) {
        if (typeof raw[field] === "string" && raw[field].trim()) result[field] = raw[field].trim();
    }
    for (const field of ["description", "prompt"] as const) {
        if (typeof raw[field] === "string") result[field] = raw[field].trim();
    }
    if (typeof raw.category === "string") result.category = raw.category.trim();
    if (raw.mode === "text" || raw.mode === "image" || raw.mode === "video") result.mode = raw.mode;
    if (raw.references !== undefined) result.references = normalizeInspirationReferences(raw.references);
    return result;
}

function sanitizePatch(patch: InspirationOverride): InspirationOverride {
    const result: InspirationOverride = {};
    for (const field of ["title", "image"] as const) {
        if (typeof patch[field] === "string" && patch[field].trim()) result[field] = patch[field].trim();
    }
    for (const field of ["description", "prompt"] as const) {
        if (typeof patch[field] === "string") result[field] = patch[field].trim();
    }
    if (typeof patch.category === "string") result.category = patch.category.trim();
    if (patch.mode === "text" || patch.mode === "image" || patch.mode === "video") result.mode = patch.mode;
    if (patch.references !== undefined) result.references = normalizeInspirationReferences(patch.references);
    return result;
}

export const useInspirationStore = create<InspirationStore>()(
    persist(
        (set) => ({
            scope: null,
            hydrated: false,
            hydrationError: null,
            overrides: {},
            favorites: [],

            updateEntry: (id, patch) => {
                if (!id) throw new Error("缺少要修改的灵感 ID");
                const sanitized = sanitizePatch(patch);
                if (!Object.keys(sanitized).length) return;
                set((state) => ({ overrides: { ...state.overrides, [id]: { ...state.overrides[id], ...sanitized } } }));
            },

            toggleFavorite: (id) => {
                if (!id) throw new Error("缺少要收藏的灵感 ID");
                set((state) => ({ favorites: state.favorites.includes(id) ? state.favorites.filter((item) => item !== id) : [id, ...state.favorites] }));
            },
        }),
        {
            name: INSPIRATION_STORE_KEY,
            storage: createJSONStorage(() => inspirationStorage),
            partialize: (state) => ({ overrides: state.overrides, favorites: state.favorites }),
            skipHydration: true,
        },
    ),
);

export async function flushInspirationPersistence() {
    await persistenceTail;
}

export function prepareInspirationScope(userId?: string | null) {
    inspirationScope = userId || "guest";
    inspirationGeneration += 1;
    withUserScopedPersistenceSuppressed(() => {
        useInspirationStore.setState({ scope: inspirationScope, hydrated: false, hydrationError: null, overrides: {}, favorites: [] });
    });
}

export async function hydrateInspirationScope(userId?: string | null) {
    const scope = userId || "guest";
    const generation = inspirationGeneration;
    if (scope !== inspirationScope) return;
    const isCurrent = () => scope === inspirationScope && generation === inspirationGeneration;
    try {
        const text = await localForageStorageForScope(scope).getItem(INSPIRATION_STORE_KEY);
        if (!isCurrent()) return;
        const stored = text ? JSON.parse(text).state : {};
        if (!stored || typeof stored !== "object" || Array.isArray(stored)) throw new Error("本地灵感数据格式不正确");
        if (stored.favorites !== undefined && !Array.isArray(stored.favorites)) throw new Error("本地灵感数据格式不正确");
        if (stored.overrides !== undefined && (!stored.overrides || typeof stored.overrides !== "object" || Array.isArray(stored.overrides))) throw new Error("本地灵感改写格式不正确");
        if ((stored.favorites ?? []).some((id: unknown) => typeof id !== "string")) throw new Error("本地灵感引用格式不正确");
        const overrides: Record<string, InspirationOverride> = {};
        for (const [id, value] of Object.entries(stored.overrides ?? {})) {
            if (!id) continue;
            try {
                overrides[id] = normalizeOverride(value);
            } catch {
                // 单条旧改写损坏时跳过，不影响其余收藏和改写。
            }
        }
        withUserScopedPersistenceSuppressed(() => {
            useInspirationStore.setState({ overrides, favorites: stored.favorites ?? [], hydrated: true, hydrationError: null });
        });
    } catch (error) {
        if (!isCurrent()) return;
        withUserScopedPersistenceSuppressed(() => {
            useInspirationStore.setState({ hydrated: true, hydrationError: error instanceof Error ? error.message : "本地灵感读取失败" });
        });
    }
}
