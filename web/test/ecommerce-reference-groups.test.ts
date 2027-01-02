import { describe, expect, test } from "bun:test";
import { emptyEcommerceDraft, normalizeEcommerceReferenceGroups, projectDraft, type EcommerceProject, type EcommerceDraft, type EcommercePlanImage, type EcommercePlan } from "../src/services/api/ecommerce";
import { commercePlanningReferenceCount, commerceProductReferenceIssue } from "../src/pages/ecommerce/model-context";
import { commerceEditReferences, commerceImageReferences, commerceMinimumImageReferenceCount, commerceRequiredImageReferenceCount, commerceSampleInput, commerceScopedSample, allowCommerceReuseLanguage } from "../src/pages/ecommerce/workflow";
import { commerceInputSignature, plannerPrompt } from "../src/pages/ecommerce/planner";
import { commerceQuoteSignature } from "../src/pages/ecommerce/conversation-context";
import { commerceVersionImage, versionedCommerceImage } from "../src/pages/ecommerce/image-versions";

const restore = (draft: Partial<EcommerceDraft>) => projectDraft({ draftJson: JSON.stringify(draft) } as EcommerceProject);

describe("商品素材和借鉴图片的持久化分组", () => {
    test("普通与批量同一图位只引用同一轮、同语种、同款和已选组的样稿；文字降级仍标明来源", () => {
        const draft = restore({
            imageType: "sku",
            language: "zh-CN",
            references: [
                { role: "primary", resourceId: "front" },
                { role: "sku", resourceId: "red" },
                { role: "sku", resourceId: "blue" },
            ],
            skus: [
                { id: "r", resourceId: "red" },
                { id: "b", resourceId: "blue" },
            ] as EcommerceDraft["skus"],
        });
        const source = { id: "first", taskId: "v3", imageType: "sku", skuId: "r", language: "zh-CN", groupId: "set", versions: [{ id: "v2", taskId: "v2" }] } as EcommercePlanImage;
        const target = { ...source, id: "next", taskId: undefined, versions: undefined };
        const sample = { imageId: "first", taskId: "v2", resourceId: "sample", groupId: "set", description: "暖色柔光" };
        const scoped = (image: EcommercePlanImage) => commerceScopedSample([source, target], image, sample);
        expect(scoped(source)).toBeUndefined();
        expect(scoped(target)).toEqual(sample);
        const use = (image: EcommercePlanImage, capacity: number, quoting = false) => commerceSampleInput(draft, image, 1, scoped(image), capacity, quoting);
        expect(use(target, 3).refs.map((r) => r.resourceId)).toEqual(["front", "red", "sample"]);
        expect(use(target, 3, true).count).toBe(use(target, 3).refs.length);
        expect(use(target, 2)).toMatchObject({ textOnly: true, sampleDescriptionTaskId: "v2" });
        expect(use(target, 2).sampleTaskId).toBeUndefined();
        expect(use(target, 2).prompt).toContain("暖色柔光");
        for (const image of [
            { ...target, skuId: "b" },
            { ...target, skuId: undefined },
            { ...target, language: "en" },
            { ...target, groupId: "detail" as const },
            { ...target, roundId: "old" },
        ]) {
            for (const capacity of [2, 3]) {
                const input = use(image, capacity);
                expect(input.prompt).toBe("");
                expect(input.sampleDescriptionTaskId).toBeUndefined();
                expect(input.sampleTaskId).toBeUndefined();
                expect(input.refs.some((r) => r.resourceId === "sample")).toBe(false);
                expect(use(image, capacity, true).count).toBe(input.refs.length);
            }
        }
        expect(use({ ...target, skuId: "b" }, 3).refs.map((ref) => ref.resourceId)).toEqual(["front", "blue"]);
        expect(commerceScopedSample([source], target, { ...sample, taskId: "stale" })).toBeUndefined();
        expect(commerceScopedSample([source], target, { ...sample, imageId: "other" })).toBeUndefined();
    });
    test("跨语言带字作品与指定 SKU 作品不可复用到普通图位", () => {
        const draft = restore({ language: "en" });
        const image = { language: "zh-CN", copy: "", sourceDraft: restore({ noText: true }) } as EcommercePlanImage;
        expect(allowCommerceReuseLanguage(draft, image)).toBe(true);
        expect(allowCommerceReuseLanguage(draft, { ...image, copy: "活动价" })).toBe(false);
        expect(allowCommerceReuseLanguage(draft, { ...image, sourceDraft: restore({ noText: false }) })).toBe(false);
        expect(allowCommerceReuseLanguage(draft, { ...image, language: "" })).toBe(false);
        expect(allowCommerceReuseLanguage(draft, { ...image, language: "en", copy: "New" })).toBe(true);
        expect(allowCommerceReuseLanguage(draft, { ...image, language: "en", skuId: "blue" })).toBe(false);
    });

    test("套图试做、续做和历史微调使用对应案例和本轮商品素材", () => {
        const draft = restore({
            imageType: "set",
            referenceMode: "style",
            count: 2,
            cloneOptions: { kind: "set", focus: "overall", copyMode: "rewrite", ratioMode: "selected" },
            references: [
                { role: "primary", resourceId: "front" },
                { role: "detail", resourceId: "close" },
                { role: "package", resourceId: "box" },
                { role: "sku", resourceId: "other-color" },
            ],
            layoutReferences: [
                { role: "style", resourceId: "first" },
                { role: "competitor", resourceId: "second" },
            ],
        });
        const image = { id: "second-slot", imageType: "scene", layoutReferenceId: "second", prompt: "桌面展示" } as EcommercePlanImage;
        const refs = ["front", "close", "box", "second"];
        expect(draft.references.some((ref) => ref.resourceId === "other-color")).toBe(true);
        expect(commerceRequiredImageReferenceCount(draft)).toBe(refs.length);
        expect(commerceSampleInput(draft, image, 1, undefined, 4, true).count).toBe(refs.length);
        expect(commerceSampleInput(draft, image, 1, undefined, 4).refs.map((ref) => ref.resourceId)).toEqual(refs);
        expect(commerceEditReferences(draft, image, "selected-version").map((ref) => ref.resourceId)).toEqual(["selected-version", ...refs]);
        expect(() => commerceEditReferences(draft, { ...image, layoutReferenceId: "missing" })).toThrow("缺少版式模板");
    });
    test("备用图随商品恢复，逐图清单及样稿在报价、出图、改稿时保持一致", () => {
        const draft = restore({
            imageType: "set",
            references: [
                { role: "primary", resourceId: "front" },
                { role: "primary", resourceId: "back" },
                { role: "package", resourceId: "box" },
            ],
            reserveReferences: [{ role: "detail", resourceId: "not-in-this-round" }],
        });
        expect(draft.reserveReferences?.[0].resourceId).toBe("not-in-this-round");
        expect(plannerPrompt(draft)).not.toContain("not-in-this-round");
        expect(commercePlanningReferenceCount(draft)).toBe(3);
        expect(commerceRequiredImageReferenceCount(draft)).toBe(3);
        expect(commerceMinimumImageReferenceCount(draft)).toBe(1);
        const image = { id: "scene", taskId: "v1", imageType: "scene", prompt: "商品", productReferenceIds: ["front", "box"] } as EcommercePlanImage;
        expect(commerceProductReferenceIssue(draft, image)).toBe("");
        for (const ids of [[], ["front", "front"], ["box"], ["front", "not-in-this-round"]]) {
            expect(commerceProductReferenceIssue(draft, { productReferenceIds: ids })).not.toBe("");
        }
        const sample = { imageId: "hero", taskId: "sample-task", resourceId: "sample", description: "柔和日光" };
        const quote = commerceSampleInput(draft, image, 1, sample, 3, true);
        const submit = commerceSampleInput(draft, image, 1, sample, 3);
        expect(quote.count).toBe(submit.refs.length);
        expect(submit.refs.map((ref) => ref.resourceId)).toEqual(["front", "box", "sample"]);
        expect(commerceSampleInput(draft, image, 1, sample, 2).textOnly).toBe(true);
        expect(commerceEditReferences(draft, image, "original").map((ref) => ref.resourceId)).toEqual(["original", "front", "box"]);
        const alternative = { ...image, productReferenceIds: ["back", "box"] };
        const key = (item: EcommercePlanImage) => commerceQuoteSignature(draft, { images: [item], inputSignature: commerceInputSignature(draft) } as EcommercePlan, 1);
        expect(key(image)).not.toBe(key(alternative));
        const pending = versionedCommerceImage(image, alternative, "v2");
        expect(pending.productReferenceIds).toEqual(["front", "box"]);
        const adopted = commerceVersionImage(pending, "v2");
        expect(adopted.productReferenceIds).toEqual(["back", "box"]);
        expect(commerceVersionImage(adopted, "v1").productReferenceIds).toEqual(["front", "box"]);
    });

    test("商品图筛选不覆盖模特、SKU 或逐屏参考裁片", () => {
        const draft = restore({
            imageType: "set",
            modelEnabled: true,
            references: [
                { role: "primary", resourceId: "product" },
                { role: "package", resourceId: "box" },
                { role: "model", resourceId: "person" },
            ],
        });
        const image = { id: "s", imageType: "scene", prompt: "真人模特手持商品", productReferenceIds: ["product"] } as EcommercePlanImage;
        expect(commerceImageReferences(draft, image, 0, false).map((ref) => ref.resourceId)).toEqual(["product", "person"]);
        const skuDraft = { ...draft, imageType: "sku", modelEnabled: false, references: [...draft.references, { role: "sku" as const, resourceId: "sku-photo" }], skus: [{ id: "a", resourceId: "sku-photo" }] } as EcommerceDraft;
        expect(commerceProductReferenceIssue(skuDraft, image)).not.toBe("");
        expect(commerceImageReferences(skuDraft, { ...image, skuId: "a" }, 0, false).map((ref) => ref.resourceId)).toEqual(["product", "box", "sku-photo"]);
        const screen = { ...image, referenceScreen: { resourceId: "crop" } } as EcommercePlanImage;
        expect(commerceImageReferences({ ...draft, referenceMode: "detail", modelEnabled: false }, screen, 0, false).map((ref) => ref.resourceId)).toEqual(["product", "box", "crop"]);
    });
    test("旧项目只迁移风格与竞品素材，保留资源元数据及商品身份", () => {
        const references: EcommerceDraft["references"] = [
            { resourceId: "product", role: "primary", name: "商品.png" },
            { resourceId: "style", role: "style", name: "排版.png", width: 750, height: 4200 },
            { resourceId: "detail", role: "detail", name: "商品细节.png" },
            { resourceId: "competitor", role: "competitor", name: "借鉴.png", width: 800, height: 5000 },
            { resourceId: "model", role: "model", catalogId: "model-catalog" },
        ];
        const restored = restore({ references, referenceMode: "detail", layoutReferenceId: "style" });
        expect(restored.references).toEqual([references[0], references[2], references[4]]);
        expect(restored.layoutReferences).toEqual([references[1], references[3]]);
        expect(restored.layoutReferenceId).toBe("style");
        expect(new Set([...restored.references, ...restored.layoutReferences!].map((ref) => ref.resourceId)).size).toBe(references.length);
        expect(normalizeEcommerceReferenceGroups(restored)).toEqual(restored);
    });

    test("显式借鉴数组优先，不从旧混合列表重新添加已经移除的来源", () => {
        const references: EcommerceDraft["references"] = [
            { resourceId: "product", role: "primary" },
            { resourceId: "old-style", role: "style" },
        ];
        const current = { resourceId: "chosen", role: "competitor" as const, name: "新借鉴.png" };
        expect(restore({ references, layoutReferences: [current] }).layoutReferences).toEqual([current]);
        expect(restore({ references, layoutReferences: [] }).layoutReferences).toEqual([]);
        expect(restore({ references, layoutReferences: [] }).references).toEqual([references[0]]);
    });

    test("旧单张商品长图的选择字段不能把商品图自动变为借鉴图", () => {
        const primary = { resourceId: "old-primary", role: "primary" as const, height: 6000, width: 750 };
        const restored = restore({ referenceMode: "detail", references: [primary], layoutReferenceId: primary.resourceId });
        expect(restored.references).toEqual([primary]);
        expect(restored.layoutReferences).toEqual([]);
        expect(restored.layoutReferenceId).toBe(primary.resourceId);
    });

    test("只有借鉴素材时不推断商品主图，自主策划也保留独立借鉴数组", () => {
        const layout = { resourceId: "inspiration", role: "style" as const };
        const restored = restore({ referenceMode: "product", references: [layout] });
        expect(restored.references).toEqual([]);
        expect(restored.layoutReferences).toEqual([layout]);
        expect(restored.referenceMode).toBe("product");
        expect(restored.references.some((reference) => reference.role === "primary")).toBe(false);
    });

    test("空草稿显式区分两组，归一化不修改原始对象", () => {
        expect(emptyEcommerceDraft().layoutReferences).toEqual([]);
        const original = { ...emptyEcommerceDraft(), layoutReferences: undefined, references: [{ resourceId: "style", role: "style" as const }] };
        const snapshot = structuredClone(original);
        const normalized = normalizeEcommerceReferenceGroups(original);
        expect(original).toEqual(snapshot);
        expect(normalized.references).toEqual([]);
        expect(normalized.layoutReferences).toEqual(snapshot.references);
        expect(restore({}).references).toEqual([]);
        expect(restore({}).layoutReferences).toEqual([]);
    });
});
