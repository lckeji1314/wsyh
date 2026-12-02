import type { ThemePack } from "./types";

const packs = new Map<string, ThemePack>();
const listeners = new Set<() => void>();

/** 主题包在自己的 index.ts 里调用；同一 id 重复登记时以后一次为准。 */
export function registerThemePack(pack: ThemePack) {
    packs.set(pack.id, pack);
    for (const listener of listeners) listener();
}

export function subscribeThemePacks(listener: () => void) {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function themePackFor(skinId: string | null | undefined): ThemePack | undefined {
    return skinId ? packs.get(skinId) : undefined;
}
