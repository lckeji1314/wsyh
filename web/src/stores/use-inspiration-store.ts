/** 灵感点赞按账号持久化，切换账号时隔离读取与排队写入。 */
import { create } from "zustand";
import { createJSONStorage, persist, type StateStorage } from "zustand/middleware";

import { localForageStorageForScope } from "@/lib/localforage-storage";
import { isUserScopedPersistenceSuppressed, withUserScopedPersistenceSuppressed } from "@/lib/user-scope";

export const INSPIRATION_STORE_KEY = "open_ai_canvas:inspirations";

type InspirationStore = {
    scope: string | null;
    hydrated: boolean;
    hydrationError: string | null;
    favorites: string[];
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

export const useInspirationStore = create<InspirationStore>()(
    persist(
        (set) => ({
            scope: null,
            hydrated: false,
            hydrationError: null,
            favorites: [],

            toggleFavorite: (id) => {
                if (!id.startsWith("user:") || id.length <= 5) throw new Error("缺少要收藏的灵感 ID");
                set((state) => ({ favorites: state.favorites.includes(id) ? state.favorites.filter((item) => item !== id) : [id, ...state.favorites] }));
            },
        }),
        {
            name: INSPIRATION_STORE_KEY,
            storage: createJSONStorage(() => inspirationStorage),
            partialize: (state) => ({ favorites: state.favorites }),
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
        useInspirationStore.setState({ scope: inspirationScope, hydrated: false, hydrationError: null, favorites: [] });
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
        if ((stored.favorites ?? []).some((id: unknown) => typeof id !== "string")) throw new Error("本地灵感引用格式不正确");
        const favorites = (stored.favorites ?? []).filter((id: string) => id.startsWith("user:") && id.length > 5);
        withUserScopedPersistenceSuppressed(() => {
            useInspirationStore.setState({ favorites, hydrated: true, hydrationError: null });
        });
    } catch (error) {
        if (!isCurrent()) return;
        withUserScopedPersistenceSuppressed(() => {
            useInspirationStore.setState({ hydrated: true, hydrationError: error instanceof Error ? error.message : "本地灵感读取失败" });
        });
    }
}
