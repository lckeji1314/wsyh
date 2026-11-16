/**
 * 灵感库的本地偏好：收藏、隐藏与内置目录改写。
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
/** 导入导出文件的格式版本，字段变化时递增并在这里做迁移。 */
export const INSPIRATION_PAYLOAD_VERSION = 1;

/** 用户可以自己填的部分；id、来源和署名由系统生成。 */
export type InspirationDraft = {
    title: string;
    description: string;
    image: string;
    mode: CreationInspiration["mode"];
    prompt: string;
    promptZh?: string;
    category?: string;
    tags?: string[];
    ratio?: string;
    references?: CreationInspiration["references"];
};

export type InspirationPayload = {
    version: number;
    exportedAt: string;
    custom: CreationInspiration[];
    overrides: Record<string, InspirationOverride>;
    hidden: string[];
    favorites: string[];
};

export type InspirationImportPayload = {
    entries: Array<InspirationDraft & { id: string }>;
    skipped: number;
    overrides: Record<string, InspirationOverride>;
    hidden: string[];
    favorites: string[];
};

type InspirationStore = {
    scope: string | null;
    hydrated: boolean;
    hydrationError: string | null;
    overrides: Record<string, InspirationOverride>;
    hidden: string[];
    favorites: string[];
    updateEntry: (id: string, patch: InspirationOverride) => void;
    /** 内置条目转为隐藏；自建条目的删除由服务端处理。 */
    removeEntry: (id: string) => void;
    restoreEntry: (id: string) => void;
    toggleFavorite: (id: string) => void;
    exportPayload: (entries: CreationInspiration[]) => string;
    importPreferences: (payload: InspirationImportPayload, importedIds: ReadonlyMap<string, string>, expectedScope: string) => void;
    resetCustomizations: () => void;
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

function nonEmpty(value: unknown, field: string): string {
    if (typeof value !== "string" || !value.trim()) throw new Error(`缺少必填字段 ${field}`);
    return value.trim();
}

function asStringArray(value: unknown): string[] | undefined {
    if (!Array.isArray(value)) return undefined;
    const items = value.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map((item) => item.trim());
    return items.length ? items : undefined;
}

/** 编辑器传来的草稿按同一套规则收敛；分类的空字符串表示用户明确清空。 */
export function normalizeDraft(input: unknown): InspirationDraft {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("灵感内容格式不正确");
    const raw = input as Record<string, unknown>;
    if (raw.mode !== "text" && raw.mode !== "image" && raw.mode !== "video") throw new Error("创作类型只能是 text、image 或 video");
    return {
        title: nonEmpty(raw.title, "标题"),
        description: typeof raw.description === "string" ? raw.description.trim() : "",
        image: nonEmpty(raw.image, "封面地址"),
        mode: raw.mode,
        prompt: nonEmpty(raw.prompt, "提示词正文"),
        ...(typeof raw.promptZh === "string" && raw.promptZh.trim() ? { promptZh: raw.promptZh.trim() } : {}),
        ...(typeof raw.category === "string" ? { category: raw.category.trim() } : {}),
        ...(asStringArray(raw.tags) ? { tags: asStringArray(raw.tags) } : {}),
        ...(typeof raw.ratio === "string" && raw.ratio.trim() ? { ratio: raw.ratio.trim() } : {}),
        ...(raw.references !== undefined ? { references: normalizeInspirationReferences(raw.references) } : {}),
    };
}

function normalizeOverride(input: unknown): InspirationOverride {
    if (!input || typeof input !== "object" || Array.isArray(input)) return {};
    const raw = input as Record<string, unknown>;
    const result: InspirationOverride = {};
    for (const field of ["title", "description", "image", "prompt", "promptZh", "category", "ratio"] as const) {
        if (typeof raw[field] === "string" && (raw[field].trim() || field === "category")) result[field] = raw[field].trim();
    }
    if (raw.mode === "text" || raw.mode === "image" || raw.mode === "video") result.mode = raw.mode;
    const tags = asStringArray(raw.tags);
    if (tags) result.tags = tags;
    if (raw.references !== undefined) result.references = normalizeInspirationReferences(raw.references);
    return result;
}

/** 文件只提供内容和个人偏好；作者、来源和可见性由导入请求决定。 */
export function parseInspirationPayload(text: string): InspirationImportPayload {
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw new Error("文件不是合法的 JSON");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("文件结构不是灵感导出格式");
    const raw = parsed as Record<string, unknown>;
    if (raw.version !== INSPIRATION_PAYLOAD_VERSION) throw new Error(`不支持的文件版本：${String(raw.version)}，当前支持 ${INSPIRATION_PAYLOAD_VERSION}`);
    if (!Array.isArray(raw.custom)) throw new Error("文件缺少 custom 列表");

    const entries: InspirationImportPayload["entries"] = [];
    const sourceIds = new Set<string>();
    const acceptedIds = new Set<string>();
    for (const item of raw.custom) {
        const id = item && typeof item === "object" && typeof item.id === "string" ? item.id.trim() : "";
        if (id) sourceIds.add(id);
        if (!id || id.length > 193 || acceptedIds.has(id)) continue;
        try {
            entries.push({ ...normalizeDraft(item), id });
            acceptedIds.add(id);
        } catch {
            // 单条损坏的内容不影响其余有效条目，但其偏好引用也不能导入。
        }
    }
    const keepReference = (id: string) => !sourceIds.has(id) || acceptedIds.has(id);
    const overrides =
        raw.overrides && typeof raw.overrides === "object" && !Array.isArray(raw.overrides)
            ? Object.fromEntries(
                  Object.entries(raw.overrides)
                      .filter(([id]) => keepReference(id))
                      .map(([id, value]) => [id, normalizeOverride(value)]),
              )
            : {};
    return {
        entries,
        skipped: raw.custom.length - entries.length,
        overrides,
        hidden: [...new Set((asStringArray(raw.hidden) ?? []).filter(keepReference))],
        favorites: [...new Set((asStringArray(raw.favorites) ?? []).filter(keepReference))],
    };
}

export const useInspirationStore = create<InspirationStore>()(
    persist(
        (set, get) => ({
            scope: null,
            hydrated: false,
            hydrationError: null,
            overrides: {},
            hidden: [],
            favorites: [],

            updateEntry: (id, patch) => {
                if (!id) throw new Error("缺少要修改的灵感 ID");
                const sanitized = Object.fromEntries(Object.entries(patch).filter(([key, value]) => value !== undefined && (value !== "" || key === "category")));
                if (!Object.keys(sanitized).length) return;
                set((state) => ({ overrides: { ...state.overrides, [id]: { ...state.overrides[id], ...sanitized } } }));
            },

            removeEntry: (id) => {
                if (!id) throw new Error("缺少要删除的灵感 ID");
                set((state) => ({
                    hidden: state.hidden.includes(id) ? state.hidden : [...state.hidden, id],
                    favorites: state.favorites.filter((item) => item !== id),
                    overrides: Object.fromEntries(Object.entries(state.overrides).filter(([key]) => key !== id)),
                }));
            },

            restoreEntry: (id) => set((state) => ({ hidden: state.hidden.filter((item) => item !== id) })),

            toggleFavorite: (id) => {
                if (!id) throw new Error("缺少要收藏的灵感 ID");
                set((state) => ({ favorites: state.favorites.includes(id) ? state.favorites.filter((item) => item !== id) : [id, ...state.favorites] }));
            },

            exportPayload: (entries) => {
                const state = get();
                const payload: InspirationPayload = {
                    version: INSPIRATION_PAYLOAD_VERSION,
                    exportedAt: new Date().toISOString(),
                    custom: entries,
                    overrides: state.overrides,
                    hidden: state.hidden,
                    favorites: state.favorites,
                };
                return JSON.stringify(payload, null, 2);
            },

            importPreferences: (payload, importedIds, expectedScope) => {
                if (get().scope !== expectedScope) return;
                const entryIds = new Set(payload.entries.map((entry) => entry.id));
                const resolveId = (id: string) => (entryIds.has(id) ? importedIds.get(id) : id);
                const references = (ids: string[]) => ids.map(resolveId).filter((id): id is string => Boolean(id));
                const overrides = Object.fromEntries(
                    Object.entries(payload.overrides).flatMap(([id, value]) => {
                        const resolvedId = resolveId(id);
                        return resolvedId ? [[resolvedId, value]] : [];
                    }),
                );
                set((state) => ({
                    overrides: { ...state.overrides, ...overrides },
                    hidden: [...new Set([...state.hidden, ...references(payload.hidden)])],
                    favorites: [...new Set([...state.favorites, ...references(payload.favorites)])],
                }));
            },

            resetCustomizations: () => set({ overrides: {}, hidden: [], favorites: [] }),
        }),
        {
            name: INSPIRATION_STORE_KEY,
            storage: createJSONStorage(() => inspirationStorage),
            partialize: (state) => ({ overrides: state.overrides, hidden: state.hidden, favorites: state.favorites }),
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
        useInspirationStore.setState({ scope: inspirationScope, hydrated: false, hydrationError: null, overrides: {}, hidden: [], favorites: [] });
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
        if ((stored.hidden !== undefined && !Array.isArray(stored.hidden)) || (stored.favorites !== undefined && !Array.isArray(stored.favorites))) {
            throw new Error("本地灵感数据格式不正确");
        }
        if (stored.overrides !== undefined && (!stored.overrides || typeof stored.overrides !== "object" || Array.isArray(stored.overrides))) throw new Error("本地灵感改写格式不正确");
        if ([...(stored.hidden ?? []), ...(stored.favorites ?? [])].some((id) => typeof id !== "string")) throw new Error("本地灵感引用格式不正确");
        withUserScopedPersistenceSuppressed(() => {
            useInspirationStore.setState({ overrides: stored.overrides ?? {}, hidden: stored.hidden ?? [], favorites: stored.favorites ?? [], hydrated: true, hydrationError: null });
        });
    } catch (error) {
        if (!isCurrent()) return;
        withUserScopedPersistenceSuppressed(() => {
            useInspirationStore.setState({ hydrated: true, hydrationError: error instanceof Error ? error.message : "本地灵感读取失败" });
        });
    }
}
