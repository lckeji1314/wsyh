import type { EcommerceDraft, EcommercePlan, EcommerceProductionGroupId } from "@/services/api/ecommerce";
import { commerceInputSignature } from "./planner";
import { marketingPlanSlots } from "./marketing-materials";
import { commerceAllowsText, commercePeopleMode } from "./creative-controls";
import { commerceSceneDraft, commerceScenes } from "./scenes";
import { commerceGroupDraft, commerceGroupLabels, commerceQuantity, groupedCommerceDraft, productionGroupIssue, productionGroupOrder } from "./production-groups";

/** 套图张数通常已包含主图。只有明确要求额外主图时才在套图数量之外追加。 */
function groupedIntent(text: string, existingMain: boolean) {
    const parts = [...text.matchAll(/(?:([0-9一二两三四五六七八九十]+)[张屏])?(?:[产商]品)?(主图|套图|详情[页图])(?:[：:]?([0-9一二两三四五六七八九十]+)[张屏])?/g)];
    const supplement = existingMain && parts.some((part) => part[2] === "套图");
    if ((!supplement && parts.length < 2) || /白底图|主副图|副图|营销物料|单图|SKU/i.test(text)) return;
    // “根据主图做详情页”中的主图是素材，不能当成一张额外订单。
    if (parts.length > 1 && !parts.every((part) => part[1] || part[3]) && !/[，,。；;、+和及与]/.test(text.slice(parts[0].index, parts.at(-1)!.index))) return;
    const counts = new Map<EcommerceProductionGroupId, number>();
    for (const [, before, label, after] of parts) {
        const id = label === "主图" ? "main" : label === "套图" ? "set" : "detail";
        if (counts.has(id) || (before && after)) return;
        const count = before || after ? commerceQuantity(before || after) : { main: 1, set: supplement ? 7 : 8, detail: 9 }[id];
        if (!Number.isInteger(count) || count < 1 || count > 20) return;
        counts.set(id, count);
    }
    if (counts.has("set") && !supplement) {
        const extra = counts.has("main") && /额外|另(?:外|加|做|要|增)|独立主图|不含主图|不包括主图/.test(text);
        const included = counts.get("main") ?? 1;
        const set = counts.get("set")! - (extra ? 0 : included);
        if (set < 0) return;
        counts.set("main", included);
        if (set === 0) counts.delete("set");
        else counts.set("set", set);
    }
    return productionGroupOrder.filter((id) => counts.has(id)).map((id) => ({ id, count: counts.get(id)! }));
}

function requestIntent(instruction: string) {
    const existing = /(?:已有|已经有|复用|保留|沿用|用已有|用原来|无需|不需要|不要)(?:已有|现有|原来|原有)?的?(?:[1一]张)?(?:[产商]品)?主图|主图(?:已有|已做好|已生成|已完成|已经有了)/;
    const request = instruction.replace(/\s+/g, "");
    const existingMain = existing.test(request);
    // 忽略否定的制作要求和“第 N 张”等序号，不把它们当作本轮数量。
    const text = (existingMain ? request.replace(existing, "").replace(/((?:补齐|补做|剩余|其余|剩下)[0-9一二两三四五六七八九十]+张)(?=$|[，,。；;、])/g, "$1套图") : request)
        .replace(/(?:根据|参考|对照|基于|照着)(?:上传的?)?(?:[产商]品)?主图/g, "")
        .replace(/详情(?=[0-9一二两三四五六七八九十]+[张屏])/g, "详情图")
        .replace(/(?:不要|无需|不需要|不用|别|禁止|取消|不做)(?:再|给我|制作|做|生成|出)?(?:[0-9一二两三四五六七八九十]+[张屏])?(?:(?:详情[页图]|主副图|主图|副图|白底图|[产商]品套图|套图|单图)(?:[0-9一二两三四五六七八九十]+[张屏])?)?/g, "");
    const groups = Array.from(text.matchAll(/(?:^|[，,。；;、+和及与]|生成|制作|做|再来|继续|需要|要|改为|改成|共|白底图|主图|副图|套图|详情[页图])([0-9一二两三四五六七八九十]+)[张屏]/g));
    const detail = /详情[页图]/.test(text);
    const white = /白底图/.test(text);
    const pair = /主副图|主图[和与及、]副图/.test(text);
    const set = /套图/.test(text) || pair;
    const count = groups.length ? commerceQuantity(groups[0][1]) : undefined;
    const productionGroups = groupedIntent(text, existingMain);
    const mixed = detail && (set || white || /主图[和与及、+]|[和与及、+]主图/.test(text));
    const imageType = detail ? "detail" : white ? "white" : set ? "set" : /单图/.test(text) ? "single" : undefined;
    return { imageType, count, pair, productionGroups, mixed: mixed || groups.length > 1 || Boolean(productionGroups), fullSet: /一套|整套/.test(text) };
}

function fixedQuantity(draft: EcommerceDraft) {
    return draft.imageType === "sku" || draft.imageType === "marketing" || draft.referenceMode === "detail" || Boolean(draft.cloneOptions);
}

/** 只生成可确认的建议，输入中的原草稿由页面独立保留。 */
export function commerceFollowupDraft(draft: EcommerceDraft, instruction: string): EcommerceDraft {
    const current = { ...draft, instruction };
    if (fixedQuantity(current) || current.productionGroups?.length) return current;
    const intent = requestIntent(instruction);
    if (intent.productionGroups && current.referenceMode !== "style") {
        const count = intent.productionGroups.reduce((total, group) => total + group.count, 0);
        if (count > 20) return current;
        const base = commerceSceneDraft(
            current,
            commerceScenes.find((item) => item.imageType === "set" && !item.distribution)!,
        );
        return groupedCommerceDraft(
            base,
            intent.productionGroups.map((group) => ({ ...group, ratio: draft.ratio })),
        );
    }
    if (intent.mixed || (intent.count != null && (!Number.isInteger(intent.count) || intent.count < 1 || intent.count > 20))) return current;
    const scene = commerceScenes.find((item) => item.imageType === intent.imageType && Boolean(item.distribution) === intent.pair);
    const next = scene ? commerceSceneDraft(current, scene) : current;
    const inherit = !intent.fullSet && !intent.pair && (next.imageType === "detail" || next.imageType === "set") && draft.count > 1;
    const count = intent.count ?? (inherit ? draft.count : next.count);
    if (next.imageType === "single" && count !== 1) return current;
    if (count === next.count) return next;
    const distribution = next.typeOptions?.distribution === "主图 1 张、副图 1 张" && count !== 2 ? "" : next.typeOptions?.distribution;
    return { ...next, count, ...(distribution === "" ? { typeOptions: { ...next.typeOptions, distribution } } : {}) };
}

export function commerceRequestIssue(draft: EcommerceDraft): string {
    const intent = requestIntent(draft.instruction);
    const groupIssue = productionGroupIssue(draft);
    if (groupIssue) return groupIssue;
    if (intent.mixed && !draft.productionGroups?.length) {
        if ((intent.productionGroups?.reduce((count, group) => count + group.count, 0) ?? 0) > 20) return "整套最多制作 20 张，请减少张数或分批制作。";
        return "请在制作清单中确认各组的用途和张数。白底图、逐屏参考等专用类型请分开制作。";
    }
    if (!fixedQuantity(draft) && !draft.productionGroups?.length && intent.count != null) {
        if (!Number.isInteger(intent.count) || intent.count < 1 || intent.count > 20) return "请选择 1–20 张图片，更多图片请分组制作。";
        if (draft.imageType === "single" && intent.count > 1) return "单图只能生成 1 张。请改选产品套图，再按要求制作多张图片。";
    }
    for (const group of draft.productionGroups ?? []) {
        const issue = commerceRequirementsIssue(commerceGroupDraft(draft, { groupId: group.id }));
        if (issue) return `${commerceGroupLabels[group.id]} · ${issue}`;
    }
    return commerceRequirementsIssue(draft);
}

function commerceRequirementsIssue(draft: EcommerceDraft): string {
    // 整句禁止项优先，但另一分句明确要求相反内容时必须先让商家解决冲突。
    const clauses = draft.instruction.split(/[，,。；;！!\n]|但是?|同时|并且/).map((part) => part.trim());
    const people = commercePeopleMode(draft);
    if (people === "none" || people === "hands") {
        for (const instruction of clauses) {
            const requested = commercePeopleMode({ imageType: "single", instruction });
            if (requested === "required" || (people === "none" && requested === "hands")) return "人物要求与当前设置或其他描述冲突，请明确是否需要人物。";
        }
    }
    if (!commerceAllowsText(draft) && clauses.some((clause) => /^(?:请|需要|要求|必须|希望)?(?:添加|加上|写上|显示)(?:标题|文字|文案)/.test(clause))) return "当前设置不添加文字，请修改文字要求或切换图文设置。";
    return "";
}

/** Only inputs that affect quoted quantities or model parameters belong here. */
export function commerceQuoteSignature(draft: EcommerceDraft, plan: EcommercePlan | null, count: number): string {
    const rows =
        plan?.inputSignature === commerceInputSignature(draft) && plan.images.length
            ? plan.images
            : draft.imageType === "sku"
              ? draft.skus.flatMap((sku) => Array.from({ length: sku.count }, () => ({ ...draft, skuId: sku.id })))
              : draft.imageType === "marketing"
                ? marketingPlanSlots(draft).map((slot) => ({ ...draft, ratio: slot.ratio }))
                : Array.from({ length: count }, () => draft);
    return JSON.stringify([
        draft.platform,
        draft.imageType,
        draft.typeOptions?.purpose,
        draft.referenceMode,
        draft.references,
        draft.layoutReferences,
        draft.skus,
        draft.productionGroups,
        plan?.sample,
        rows.map((row) => [row.imageModel, row.ratio, row.resolution, "skuId" in row ? row.skuId : undefined, ["自动", "auto"].includes(row.ratio) ? row.imageType : undefined, "productReferenceIds" in row ? row.productReferenceIds : undefined]),
    ]);
}
