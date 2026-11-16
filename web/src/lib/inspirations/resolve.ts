/**
 * 内置目录保持只读，个人改写和隐藏按稳定的目录 ID 叠加。
 */
import { catalogIdOf, type CreationInspiration } from "./catalog";

/** 用户可以改写的字段。id 与 sourceId 是归属标识，不参与改写。 */
export type InspirationOverride = Partial<Pick<CreationInspiration, "title" | "description" | "image" | "mode" | "prompt" | "promptZh" | "category" | "tags" | "ratio" | "references">>;

export type InspirationOverlay = {
    /** 按 id 覆盖内置条目。 */
    overrides: Record<string, InspirationOverride>;
    /** 被用户隐藏的内置条目 id。 */
    hidden: string[];
};

export const EMPTY_OVERLAY: InspirationOverlay = { overrides: {}, hidden: [] };

function withoutUndefined<T extends object>(value: T): T {
    return Object.fromEntries(Object.entries(value).filter(([key, item]) => item !== undefined && (item !== "" || key === "category"))) as T;
}

/** 把个人改写与隐藏应用到内置目录。 */
export function resolveInspirations(builtIn: CreationInspiration[], overlay: InspirationOverlay): CreationInspiration[] {
    const hidden = new Set(overlay.hidden);
    return builtIn.flatMap((item) => {
        const id = catalogIdOf(item);
        if (hidden.has(id)) return [];
        const override = overlay.overrides[id];
        return [override ? { ...item, ...withoutUndefined(override) } : item];
    });
}

/** 当前生效条目里属于某个来源的部分，用于灵感页按来源筛选。 */
export function itemsBySource(items: CreationInspiration[], sourceId: string): CreationInspiration[] {
    return items.filter((item) => (item.sourceId ?? "original") === sourceId);
}

/**
 * 一键填入创作时优先用中文正文：外部图片提示词的原文是英文，
 * 中文界面下把英文整段塞进编辑器是坏体验，双语来源就用中文那版。
 */
export function fillablePrompt(item: CreationInspiration): string {
    return (item.promptZh || item.prompt || "").trim();
}
