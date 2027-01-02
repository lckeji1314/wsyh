import { expect, test } from "bun:test";
import { emptyEcommerceDraft, type EcommerceDraft, type EcommercePlan, type EcommerceProject, type EcommerceSku } from "../src/services/api/ecommerce";
import { assertHandoffSnapshot, handoffIdentity, handoffShotIssue, skuForHandoff, templateProduct } from "../src/pages/ecommerce/handoff-identity";
import { commerceImageReferences } from "../src/pages/ecommerce/workflow";

const sku = (id: string, color: string): EcommerceSku => ({ id, name: color + "杯", color, spec: id === "blue" ? "350 ml" : "500 ml", resourceId: "photo-" + id, claims: id === "blue" ? "不锈钢" : "", price: "", packaging: "", count: 1 });
const draft: EcommerceDraft = {
    ...emptyEcommerceDraft(),
    productName: "随行杯",
    skus: [sku("red", "红色"), sku("blue", "蓝色")],
    references: [
        { role: "primary", resourceId: "front" },
        { role: "sku", resourceId: "photo-red" },
        { role: "sku", resourceId: "photo-blue", view: "front" },
    ],
};
const owner = { projectId: "shop", projectRevision: 4, activeRoundId: "round-A", draft };
const project: EcommerceProject = { id: "shop", name: "商品", revision: 4, activeRoundId: "round-A", createdAt: "", updatedAt: "", status: "draft", draftJson: JSON.stringify(draft), planJson: "{}" };
const speak = { resourceId: "photo-blue", seconds: 3, description: "杯身特写", goal: "外观", voiceover: "不锈钢", camera: "固定" };

test("移交按保存修订、项目和轮次复核，本地临时草稿也不可越过项目冲突", () => {
    expect(() => assertHandoffSnapshot(owner, project)).not.toThrow();
    for (const stale of [{ revision: 5 }, { id: "other" }, { activeRoundId: "round-B" }]) {
        expect(() => assertHandoffSnapshot(owner, { ...project, ...stale })).toThrow();
        expect(() => assertHandoffSnapshot(owner, { ...project, ...stale }, true)).toThrow();
    }
    expect(() => assertHandoffSnapshot({ ...owner, projectRevision: undefined }, project)).toThrow();
});

test("移交复核独立商品事实、语言、SKU 规格与实物角度，排除展示名和出图张数", () => {
    const cases: Partial<EcommerceDraft>[] = [
        { language: "en" },
        { brandText: "Changed" },
        { skus: [draft.skus[0], { ...draft.skus[1], spec: "250 ml" }] },
        { references: draft.references.slice(0, 2) },
        { references: draft.references.map((ref) => ({ ...ref, view: "back" })) },
    ];
    for (const patch of cases) {
        const edited = { ...owner, draft: { ...draft, ...patch } };
        expect(() => assertHandoffSnapshot(edited, project)).toThrow();
        expect(() => assertHandoffSnapshot(edited, project, true)).not.toThrow();
    }
    expect(handoffIdentity({ ...draft, skus: draft.skus.map((row) => ({ ...row, count: 3 })), references: draft.references.map((row) => ({ ...row, name: "封面" })) })).toEqual(handoffIdentity(draft));
});

test("模板通用模式不绑定款式，指定 SKU 仅分配本款张数和对应实物专图", () => {
    expect(templateProduct(draft, 1).imageType).toBe("main");
    expect(templateProduct(draft, 2).imageType).toBe("set");
    const selected = { ...draft, ...templateProduct(draft, 3, "blue") };
    expect(selected.imageType).toBe("sku");
    expect(selected.skus.map((row) => row.count)).toEqual([0, 3]);
    expect(draft.skus.map((row) => row.count)).toEqual([1, 1]);
    const image = { skuId: "blue", imageType: "sku" } as EcommercePlan["images"][number];
    expect(commerceImageReferences(selected, image, 0, false).map((ref) => ref.resourceId)).toEqual(["front", "photo-blue"]);
    expect(skuForHandoff(draft, "blue")?.resourceId).toBe("photo-blue");
    expect(() => skuForHandoff(draft, "missing")).toThrow();
    expect(() => skuForHandoff({ ...draft, references: draft.references.slice(0, 2) }, "blue")).toThrow();
    expect(() => skuForHandoff({ ...draft, skus: draft.skus.map((row) => ({ ...row, resourceId: "photo-blue" })) }, "blue")).toThrow();
});

test("数字人讲解对照专图校验声明，拒绝跨款换图和跨语言首帧", () => {
    expect(handoffShotIssue(speak, draft, null, "photo-blue")).toBe("");
    expect(handoffShotIssue(speak, draft, null, "photo-red")).toContain("SKU");
    expect(handoffShotIssue({ ...speak, resourceId: "photo-red" }, draft, null, "photo-red")).toContain("不锈钢");
    const plan = { images: [{ resourceId: "photo-blue", skuId: "blue", language: "en" }] } as EcommercePlan;
    expect(handoffShotIssue(speak, draft, plan)).toContain("语言");
});
