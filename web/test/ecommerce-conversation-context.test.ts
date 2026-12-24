import { expect, test } from "bun:test";
import { emptyEcommerceDraft } from "../src/services/api/ecommerce";
import { commerceFollowupDraft, commerceQuoteSignature, commerceRequestIssue } from "../src/pages/ecommerce/conversation-context";
import { commerceSceneDraft, commerceScenes } from "../src/pages/ecommerce/scenes";
import { commerceAllowsText, commercePeopleMode } from "../src/pages/ecommerce/creative-controls";
import { commerceInputSignature } from "../src/pages/ecommerce/planner";
import { commerceDisplayDirective, commerceDisplaySlots } from "../src/pages/ecommerce/display-slots";
import { commerceEditIntent, commerceGroupDraft, commerceImageGroup, commerceScreenIntent, groupedCommerceDraft } from "../src/pages/ecommerce/production-groups";
import type { EcommercePlan } from "../src/services/api/ecommerce";

test("follow-ups inherit references and verified product data and parse explicit 1–20 page requests", () => {
    const draft = { ...emptyEcommerceDraft(), imageType: "set", count: 5, description: "已核实资料", references: ["a", "b", "c"].map((resourceId) => ({ resourceId, role: "primary" as const })) };
    for (const [instruction, count] of [
        ["继续生成九张详情页", 9],
        ["继续做20张详情图", 20],
        ["制作一张详情页", 1],
        ["再来十二张主副图", 12],
    ] as const) {
        const next = commerceFollowupDraft(draft, instruction);
        expect(next.count).toBe(count);
        expect(next.references).toEqual(draft.references);
        expect(next.description).toBe("已核实资料");
    }
    expect(commerceFollowupDraft(draft, "商品4cm，11cm，继续做详情页").count).toBe(5);
});

test("typing leaves quote inputs and historical regeneration prices stable", () => {
    const draft = { ...emptyEcommerceDraft(), count: 5, imageType: "set" };
    const plan = { inputSignature: commerceInputSignature(draft), images: Array.from({ length: 5 }, () => ({ imageModel: draft.imageModel, ratio: draft.ratio, resolution: draft.resolution })) } as EcommercePlan;
    const original = commerceQuoteSignature(draft, plan, 5);
    for (const instruction of ["继", "继续", "继续生成", "继续生成一套新画面"]) expect(commerceQuoteSignature({ ...draft, instruction }, plan, 5)).toBe(original);
    expect(commerceQuoteSignature({ ...draft, ratio: "9:16" }, plan, 5)).not.toBe(original);
});

test("创作建议遵从否定和场景预设，手动配置与固定数量不被覆盖", () => {
    const draft = emptyEcommerceDraft("single");
    expect(commerceFollowupDraft(draft, "做一套淘宝详情页")).toMatchObject({ imageType: "detail", count: 9 });
    expect(commerceFollowupDraft(draft, "做一套产品套图")).toMatchObject({ imageType: "set", count: 8 });
    expect(commerceFollowupDraft(draft, "不要详情图，只要白底图")).toMatchObject({ imageType: "white", count: 1, noText: true });
    expect(commerceFollowupDraft(draft, "不要做九张详情页，只做一张白底图")).toMatchObject({ imageType: "white", count: 1 });
    const detail = { ...draft, imageType: "detail", count: 4 };
    expect(
        commerceSceneDraft(
            detail,
            commerceScenes.find((item) => item.imageType === "detail")!,
        ),
    ).toBe(detail);
    expect(commerceFollowupDraft(detail, "一套详情页").count).toBe(4);
    expect(commerceFollowupDraft(detail, "只修改第3张的背景").count).toBe(4);
    for (const fixed of [
        { ...detail, referenceMode: "detail" as const },
        { ...detail, imageType: "marketing" },
        { ...detail, imageType: "sku" },
    ]) {
        expect(commerceFollowupDraft(fixed, "需要九张详情页").count).toBe(4);
    }
    expect(draft).toMatchObject({ imageType: "single", count: 1, instruction: "" });
});

test("组合制作按清单确认数量，默认套图已含主图，明确额外要求才增加", () => {
    const draft = emptyEcommerceDraft("single");
    for (const [instruction, counts] of [
        ["主图1张，详情图6张", [1, 6]],
        ["主图1张，详情6张", [1, 6]],
        ["先做一张主图，再来三张详情图", [1, 3]],
        ["8张套图和9屏详情页", [1, 7, 9]],
        ["商品主图、产品套图和九屏详情页，不要人物", [1, 7, 9]],
        ["额外1张主图、8张套图、9屏详情页", [1, 8, 9]],
    ] as const) {
        const next = commerceFollowupDraft(draft, instruction);
        expect(commerceRequestIssue(next)).toBe("");
        expect(next.count).toBe(counts.reduce<number>((sum, count) => sum + count, 0));
        expect(next.productionGroups?.map((group) => group.count)).toEqual([...counts]);
        expect(next.productionGroups?.map((group) => group.id)).toEqual(counts.length === 3 ? ["main", "set", "detail"] : ["main", "detail"]);
    }
    expect(draft.productionGroups).toBeUndefined();
    expect(commerceFollowupDraft(draft, "请根据主图做九屏详情页").productionGroups).toBeUndefined();
    const selected = commerceFollowupDraft(draft, "8张套图和9屏详情页");
    const changed = groupedCommerceDraft(selected, [
        { id: "main", count: 1, ratio: "1:1" },
        { id: "detail", count: 5, ratio: "3:4", instruction: "不要人物" },
    ]);
    expect(commerceGroupDraft(changed, { groupId: "detail" })).toMatchObject({ imageType: "detail", count: 5, ratio: "3:4" });
    expect(commerceFollowupDraft(changed, changed.instruction).count).toBe(6);
    expect(
        commerceSceneDraft(
            changed,
            commerceScenes.find((item) => item.label === "产品套图")!,
        ).productionGroups,
    ).toBeUndefined();
    expect(commerceImageGroup({ imageType: "detail", groupId: "set" })).toBe("set");
    expect(commerceImageGroup({ imageType: "detail" }, selected)).toBe("set");
    expect(commerceImageGroup({ imageType: "detail", groupId: "detail" }, selected)).toBe("detail");
    expect(commerceRequestIssue(commerceFollowupDraft(draft, "12张套图和9屏详情页"))).toContain("20");
});

test("已有主图时只补齐剩余套图，引用主图不视作追加购买", () => {
    for (const text of ["已有主图，补齐剩余7张套图", "沿用主图，补齐剩余七张", "主图已做好，补齐套图"]) {
        const next = commerceFollowupDraft(emptyEcommerceDraft(), text);
        expect(next.count).toBe(7);
        expect(next.productionGroups?.map((group) => group.id)).toEqual(["set"]);
        expect(commerceRequestIssue(next)).toBe("");
    }
    const next = commerceFollowupDraft(emptyEcommerceDraft(), "已有主图，补做7张套图和9屏详情页");
    expect(next.productionGroups?.map((group) => [group.id, group.count])).toEqual([
        ["set", 7],
        ["detail", 9],
    ]);
    const detail = commerceFollowupDraft(emptyEcommerceDraft(), "请参考商品主图，做九屏详情页");
    expect(detail).toMatchObject({ imageType: "detail", count: 9 });
    expect(detail.productionGroups).toBeUndefined();
});

test("定向修改与选择详情屏不扩大制作范围", () => {
    expect(commerceEditIntent("第五张背景换成卧室，其他不要动")).toMatchObject({ number: 5 });
    expect(commerceEditIntent("请修改套图第2张")).toMatchObject({ groupId: "set", number: 2 });
    expect(commerceEditIntent("第十一屏换成场景图")).toMatchObject({ groupId: "detail", number: 11 });
    expect(commerceEditIntent("修改第2张和第3张")).toBeNull();
    expect(commerceEditIntent("不要修改第2张")).toBeNull();
    expect(commerceScreenIntent("只做详情页第3、5、7屏")).toEqual([3, 5, 7]);
    expect(commerceScreenIntent("请生成详情页第七屏、第三屏和第七屏")).toEqual([3, 7]);
    expect(commerceScreenIntent("不要做详情页第1屏")).toBeNull();
    expect(commerceScreenIntent("制作九张详情图")).toBeNull();
});

test("不把专用混合任务、越界张数或单图多张当成有效订单", () => {
    const draft = emptyEcommerceDraft("single");
    for (const text of ["白底图1张，详情图6张", "主图2张，详情图20张", "生成21张", "需要0张", "做三张不同角度的主图"]) {
        const proposal = commerceFollowupDraft(draft, text);
        expect(commerceRequestIssue(proposal)).not.toBe("");
        expect(proposal.count).toBe(1);
    }
});

test("识别详情简写与并列否定，区分独立的正向要求和真正的冲突", () => {
    const request = (text: string) => commerceFollowupDraft(emptyEcommerceDraft("single"), text);
    expect(request("详情六屏")).toMatchObject({ imageType: "detail", count: 6 });
    expect(request("不要详情6张，只要白底图")).toMatchObject({ imageType: "white", count: 1 });
    expect(commerceAllowsText(request("不要人物，文字用红色"))).toBe(true);
    expect(commercePeopleMode(request("不要文字，人物手持商品"))).toBe("required");
    expect(commerceAllowsText(request("不要人物，文字，水印"))).toBe(false);
    expect(commerceRequestIssue(request("不要人物，使用模特展示"))).toContain("人物");
    expect(commerceRequestIssue(request("不要文字，但添加标题"))).toContain("文字");
    expect(commerceRequestIssue(request("不要人物，不使用模特"))).toBe("");
    expect(commerceRequestIssue(request("不要模特，仅展示手部"))).toBe("");
    expect(commerceRequestIssue(request("不需要添加文字，保留包装文字"))).toBe("");
});

test("20-page local fallback and persisted assignments survive non-sequential image IDs", () => {
    for (let count = 1; count <= 20; count++) {
        const slots = commerceDisplaySlots({ ...emptyEcommerceDraft(), count, imageType: "detail" }, () => 0.5);
        expect(slots.length).toBe(count);
        expect(new Set(slots).size).toBe(count);
    }
    const directive = commerceDisplayDirective(emptyEcommerceDraft(), { id: "continued-uuid", displayAssignment: "右前30°，低机位近景" });
    expect(directive).toContain("右前30°");
});
