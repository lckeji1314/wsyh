/**
 * 内置目录保持只读，个人改写按稳定的目录 ID 叠加。
 */
import { catalogIdOf, type CreationInspiration } from "./catalog";

/** 用户可以改写的字段。id 与 sourceId 是归属标识，不参与改写。 */
export type InspirationOverride = Partial<Pick<CreationInspiration, "title" | "description" | "image" | "mode" | "prompt" | "category" | "references">>;

export type InspirationOverlay = {
    /** 按 id 覆盖内置条目。 */
    overrides: Record<string, InspirationOverride>;
};

function withoutUndefined<T extends object>(value: T): T {
    const allowEmpty = new Set(["category", "description", "prompt"]);
    return Object.fromEntries(Object.entries(value).filter(([key, item]) => item !== undefined && (item !== "" || allowEmpty.has(key)))) as T;
}

/** 把个人改写应用到内置目录。 */
export function resolveInspirations(builtIn: CreationInspiration[], overlay: InspirationOverlay): CreationInspiration[] {
    return builtIn.map((item) => {
        const override = overlay.overrides[catalogIdOf(item)];
        return override ? { ...item, ...withoutUndefined(override) } : item;
    });
}

/** 一键填入创作时使用的提示词正文；服务端已统一为正文，不再区分中英文。 */
export function fillablePrompt(item: CreationInspiration): string {
    return (item.prompt || "").trim();
}
