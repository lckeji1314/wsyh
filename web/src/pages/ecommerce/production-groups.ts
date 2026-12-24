import type { EcommerceDraft, EcommerceProductionGroup, EcommerceProductionGroupId } from "@/services/api/ecommerce";

export const commerceGroupLabels = { main: "商品主图", set: "产品套图", detail: "商品详情页", other: "其他图片" } as const;
export const productionGroupOrder: EcommerceProductionGroupId[] = ["main", "set", "detail"];

export function commerceGroupSummary(draft: EcommerceDraft) {
    return draft.productionGroups?.map(({ id, count }) => `${commerceGroupLabels[id]} ${count} ${id === "detail" ? "屏" : "张"}`).join(" · ") ?? "";
}

/** 套图中的细节特写也可能标为 detail。只有真实的详情页组参加逐屏编排。 */
export function commerceImageGroup(image: { groupId?: string; imageType: string }, draft?: EcommerceDraft, index?: number): keyof typeof commerceGroupLabels {
    if (image.groupId === "main" || image.groupId === "set" || image.groupId === "detail") return image.groupId;
    if (image.imageType === "main" || image.imageType === "white") return "main";
    if (draft?.imageType === "set") return index === 0 && image.imageType === "set" ? "main" : "set";
    if (image.imageType === "detail" || image.imageType === "set") return image.imageType;
    return image.imageType === "single" && (!draft?.typeOptions?.purpose || draft.typeOptions.purpose === "商品主图") ? "main" : "other";
}

export function commerceGroupDraft(draft: EcommerceDraft, image: { groupId?: string }): EcommerceDraft {
    const group = draft.productionGroups?.find((entry) => entry.id === image.groupId);
    if (!group) return draft;
    return {
        ...draft,
        productionGroups: undefined,
        imageType: group.id,
        count: group.count,
        ratio: group.ratio,
        instruction: [draft.instruction, group.instruction].filter(Boolean).join("\n"),
    };
}

export function productionGroupIssue(draft: EcommerceDraft) {
    const groups = draft.productionGroups;
    if (!groups?.length) return null;
    if (draft.imageType !== "set" || draft.cloneOptions || (draft.referenceMode && draft.referenceMode !== "product")) return "风格借鉴、逐屏参考、版式复刻及专用创作请单独制作。";
    const seen = new Set<string>();
    let count = 0;
    for (const group of groups) {
        if (!productionGroupOrder.includes(group.id) || seen.has(group.id)) return "制作分组重复或无效，请检查清单。";
        seen.add(group.id);
        if (!Number.isInteger(group.count) || group.count < 1 || !group.ratio?.trim() || (group.instruction?.length ?? 0) > 500) return "请核对每组的制作数量、画幅和要求。";
        count += group.count;
    }
    if (count > 20) return "整套最多制作 20 张，请减少张数或分批制作。";
    return count !== draft.count ? "制作清单合计与当前张数不一致，请调整清单。" : null;
}

export function groupedCommerceDraft(draft: EcommerceDraft, productionGroups: EcommerceProductionGroup[]): EcommerceDraft {
    return {
        ...draft,
        imageType: "set",
        productionGroups,
        count: productionGroups.reduce((total, item) => total + item.count, 0),
        typeOptions: {},
        creativeDirectionId: undefined,
        creativeRecommendationId: undefined,
    };
}

const chineseDigits: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

export function commerceQuantity(value: string) {
    if (/^\d+$/.test(value)) return Number(value);
    if (!/^[一二两三四五六七八九]?十[一二三四五六七八九]?$/.test(value)) return chineseDigits[value] ?? NaN;
    const [tens, units] = value.split("十");
    return (tens ? chineseDigits[tens] : 1) * 10 + (units ? chineseDigits[units] : 0);
}

/** 只定位一个明确的修改目标。由页面在当前作品中解析分组歧义并确认费用。 */
export function commerceEditIntent(instruction: string): { groupId?: EcommerceProductionGroupId; number: number; instruction: string } | null {
    const text = instruction.replace(/\s+/g, "");
    const targets = [...text.matchAll(/第([0-9一二两三四五六七八九十]+)[张屏]/g)];
    if (targets.length !== 1 || !/(?:修改|换|改|调整|重做|重绘|重画|重新生成|重新制作|修正|替换|移除|去掉|保留|加亮|调亮|调暗)/.test(text)) return null;
    if (/(?:别|不要|无需|不必|不用|禁止)(?:再)?(?:改|修改|调整|重做|重绘|动)第|第[0-9一二两三四五六七八九十]+[张屏]?[、,，和及与到至-]+[0-9一二两三四五六七八九十]+[张屏]/.test(text)) return null;
    const number = commerceQuantity(targets[0][1]);
    if (!Number.isInteger(number) || number < 1) return null;
    const prefix = text.slice(0, targets[0].index);
    const groupId = /详情(?:页|图)?的?$/.test(prefix) || targets[0][0].endsWith("屏") ? "detail" : /套图的?$/.test(prefix) ? "set" : /主图的?$/.test(prefix) ? "main" : undefined;
    return { groupId, number, instruction: instruction.trim() };
}

/** 按屏号选择待制作项，保留清单顺序。明确的越界序号由页面反馈，不能降级为整套生成。 */
export function commerceScreenIntent(instruction: string): number[] | null {
    const text = instruction.replace(/\s+/g, "");
    const selection = /^(?:请|帮我|麻烦)?(?:只|仅|继续|再)?(?:做|制作|生成|出|选中|选|补做)(详情[页图]?)?第([0-9一二两三四五六七八九十]+(?:[屏张]?[、,，和及与+]第?[0-9一二两三四五六七八九十]+)*)([屏张])[。！!]?$/u.exec(text);
    if (!selection || (!selection[1] && selection[3] === "张")) return null;
    return [...new Set(selection[2].split(/[张屏]?[、,，和及与+]第?/).map(commerceQuantity))].sort((a, b) => a - b);
}
